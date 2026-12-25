import fs from 'node:fs';
import http from 'node:http';
import { createRequire, stripTypeScriptTypes } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type pg from 'pg';
import { describeAction, kindOf, type Action } from './driver.ts';
import type { HttpAction } from './http.ts';
import { toSpan } from './live.ts';
import { httpStepView, plumbing, serverFunctions } from './thread.ts';
import { deviationKey, groupDeviations } from './compare.ts';
import { appRunName, createRulesLoader, listen, loadCriteria, loadProject, ports, runDir, type Contract, type Rules } from './config.ts';
import { accountView, type AccountView } from './account-view.ts';
import { all, connect, one } from './db.ts';
import { BenchError, withTimeout } from './common.ts';
import { feedback, settleFeedback } from './feedback.ts';
import { judgmentImage, listJudgments } from './judgment.ts';
import { finishSummary } from './finish/summary.ts';
import { enqueueJob } from './job-queue.ts';
import { coverageMap, projectSelections } from './readings.ts';
import { products } from './products.ts';
import { decide, proposalDetail } from './review.ts';
import { keptSummary } from './site/store.ts';
import { notePresence, presenceDue } from './site/presence.ts';
import { ownName } from './sources.ts';
import { coverageTree, fileCoverage, type CoverageMapView } from './source-coverage.ts';
import { BenchSourceProvider, type SourceFile, type SourceProvider } from './source-provider.ts';
import { cachedCodeStates, standingOf } from './project-status.ts';
import { readRunTrace } from './run-trace.ts';
import type { TraceView } from '../shapes/trace.ts';
import { shownTrace } from './trace-view.ts';

/** Projet inscrit tel que l'écran le lit : son contrat, ses règles, ses sources. */
type ScreenProject = { id: number; name: string; dir: string; contract: Contract; rules: Rules; sources: BenchSourceProvider };

const noRules: Rules = { version: 0, volatile: [], budgets: {} as Rules['budgets'] };

/** Sources de tous les projets : le nom du projet en tête de chaque chemin désigne son fournisseur. */
class ProjectsSourceProvider implements SourceProvider {
  projects: () => ScreenProject[];
  constructor(projects: () => ScreenProject[]) {
    this.projects = projects;
  }
  async list(): Promise<SourceFile[]> {
    return (await Promise.all(this.projects().map((p) => p.sources.list()))).flat();
  }
  async read(path: string, version?: string) {
    const p = this.projects().find((x) => path === x.name || path.startsWith(x.name + '/'));
    return p ? p.sources.read(path, version) : null;
  }
}

/** Dossier d'un paquet installé, trouvé par la résolution de modules de Node : checkout comme paquet installé. */
const requireOf = createRequire(import.meta.url);
const packageOf = (name: string) => path.dirname(requireOf.resolve(`${name}/package.json`));
const monacoDir = path.join(packageOf('monaco-editor'), 'min');
const fontDirs: Record<string, string> = {
  sans: path.join(packageOf('@fontsource/ibm-plex-sans'), 'files'),
  mono: path.join(packageOf('@fontsource/ibm-plex-mono'), 'files'),
};
const assetTypes: Record<string, string> = {
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.ttf': 'font/ttf',
  '.woff2': 'font/woff2',
  '.json': 'application/json',
};

/** Version de la page servie : change dès qu'un de ses fichiers change ; une page ouverte se recharge alors seule. */
function pageVersion(): string {
  return pageFiles()
    .map((f) => {
      try {
        const st = fs.statSync(path.join(staticDir, f));
        return `${st.size}-${st.mtimeMs}`;
      } catch {
        return '0';
      }
    })
    .join('.');
}

function serveFile(res: http.ServerResponse, dir: string, rel: string): boolean {
  const file = path.resolve(dir, '.' + rel);
  if (!file.startsWith(dir + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) return false;
  res.writeHead(200, { 'content-type': assetTypes[path.extname(file)] || 'application/octet-stream', 'cache-control': 'max-age=86400' });
  res.end(fs.readFileSync(file));
  return true;
}

/** Page de l'écran, à côté du dossier de ce module : bench/screen dans le checkout, dist/screen dans le paquet. */
const staticDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'screen');
/** Fichiers de la page, relus à chaque requête : un module nouveau de bench/screen est servi sans relance de l'écran. */
function staticFile(pathname: string): string | null {
  if (pathname === '/') return 'index.html';
  const name = pathname.slice(1);
  if (!/^[a-z0-9-]+\.(ts|css)$/.test(name)) return null;
  return fs.existsSync(path.join(staticDir, name)) ? name : null;
}

const pageFiles = () => (fs.existsSync(staticDir) ? fs.readdirSync(staticDir).filter((f) => /\.(ts|css|html)$/.test(f)).sort() : []);
const mime: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.ts': 'text/javascript; charset=utf-8' };

/** Le code de la page est en TypeScript : ses types sont retirés à la lecture, sans étape de compilation. */
const stripped = new Map<string, { stamp: string; body: string }>();
function pageFile(file: string): string | Buffer {
  if (!file.endsWith('.ts')) return fs.readFileSync(file);
  const st = fs.statSync(file);
  const stamp = `${st.size}-${st.mtimeMs}`;
  const hit = stripped.get(file);
  if (hit?.stamp === stamp) return hit.body;
  const body = stripTypeScriptTypes(fs.readFileSync(file, 'utf8'), { mode: 'strip' });
  stripped.set(file, { stamp, body });
  return body;
}

type Probe = { process: 'en marche' | 'ne répond pas' | 'arrêté'; state: 'en marche' | 'ne répond pas' | 'arrêté'; checkedAt: string; url?: string };
type BaseState = 'en marche' | 'injoignable' | 'lecture trop lente' | 'lecture en erreur';
type LoopState = 'en marche' | 'lecture de la base trop lente' | 'lecture de la base en erreur';

/** Écart minimal entre deux instantanés recalculés sans action à l'écran. */
export const SNAPSHOT_SPACING_MS = 1000;

/** Instantané à recalculer : action à l'écran, ou base changée depuis au moins `SNAPSHOT_SPACING_MS`. */
export function snapshotDue(force: boolean, changed: boolean, lastAt: number, now: number): boolean {
  return force || (changed && now - lastAt >= SNAPSHOT_SPACING_MS);
}

export function baseStateOf(error: any): BaseState {
  const text = String(error?.message || error);
  if (['ENOENT', 'ECONNREFUSED', 'ECONNRESET', '57P01', '57P02', '57P03'].includes(error?.code) || /ENOENT|ECONNREFUSED|terminat|shutting down|starting up|Connection terminated/i.test(text)) {
    return 'injoignable';
  }
  if (error?.code === '57014' || /timeout|sans réponse/i.test(text)) return 'lecture trop lente';
  return 'lecture en erreur';
}

function pidAlive(name: string): boolean {
  try {
    const pid = Number(fs.readFileSync(path.join(runDir, `${name}.pid`), 'utf8'));
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function probe(url: string, init: RequestInit | undefined, pidName: string, timeoutMs = 1500): Promise<Probe> {
  const checkedAt = new Date().toISOString();
  try {
    const res = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
    const state = res.status < 500 ? 'en marche' : 'ne répond pas';
    return { process: state, state, checkedAt };
  } catch {
    const state = pidAlive(pidName) ? 'ne répond pas' : 'arrêté';
    return { process: state, state, checkedAt };
  }
}

const outcomeOrder = ['clean', 'deviations', 'failed', 'interrupted', 'error'];

/** Hôte d'une adresse dans une URL : une adresse IPv6 entre crochets. */
const hostOf = (address: string) => (address.includes(':') ? `[${address}]` : address);

export class Screen {
  pool: pg.Pool;
  reader: pg.Pool;
  projects: ScreenProject[] = [];
  probes: { bench: Probe; apps: Record<string, Probe> } = {
    bench: { process: 'arrêté', state: 'arrêté', checkedAt: new Date().toISOString() },
    apps: {},
  };
  base: { state: BaseState; since: string; checkedAt: string } = { state: 'en marche', since: new Date().toISOString(), checkedAt: new Date().toISOString() };
  loop: { state: LoopState; since: string } = { state: 'en marche', since: new Date().toISOString() };

  setBase(state: BaseState) {
    const now = new Date().toISOString();
    this.base = { state, since: state === this.base.state ? this.base.since : now, checkedAt: now };
  }

  setLoop(state: LoopState) {
    if (state !== this.loop.state) this.loop = { state, since: new Date().toISOString() };
  }

  private readingSince: number | null = null;

  allProbes() {
    const slow = this.readingSince !== null && Date.now() - this.readingSince > 3000;
    return { ...this.probes, base: slow ? { ...this.base, state: 'lecture trop lente' as BaseState } : this.base };
  }
  private clients = new Set<http.ServerResponse>();
  private signature = '';
  private last: unknown = null;
  private coverageCache: { key: string; value: unknown; map: CoverageMapView } | null = null;
  /** Rejeux par parcours et par issue, tenus par tranche de rejeux finis. */
  private outcomes = new OutcomeCounts();
  /** Couverture de chaque projet, gardée tant que ses captures de sélection, ses sources et sa dernière réponse ne changent pas. */
  private projectMaps = new Map<string, { key: string; map: Awaited<ReturnType<typeof coverageMap>> }>();
  private pendingCache = new Map<number, any>();

  constructor() {
    this.pool = connect('bench', 2);
    this.reader = connect('bench_reader', 4);
    for (const p of [this.pool, this.reader]) p.on('error', () => {});
    this.sources = new ProjectsSourceProvider(() => this.projects);
  }

  sources: SourceProvider;

  /** Projets inscrits, relus de la base ; un contrat est relu quand son fichier change. */
  async refreshProjects() {
    const rows = await all<{ id: number; name: string; dir: string }>(this.reader, 'select id, name, dir from project where dir is not null and retired_at is null order by id');
    const next: ScreenProject[] = [];
    for (const r of rows) {
      const known = this.projects.find((p) => p.id === r.id && p.dir === r.dir);
      try {
        const stamp = fs.statSync(path.join(r.dir, 'bench', 'contract.json')).mtimeMs;
        if (known && (known as any).stamp === stamp) {
          next.push(known);
          continue;
        }
        const contract = loadProject(r.dir);
        const getRules = createRulesLoader(contract);
        const project = {
          id: r.id,
          name: r.name,
          dir: r.dir,
          contract,
          get rules() {
            return getRules();
          },
          sources: new BenchSourceProvider(this.reader, contract),
        };
        Object.assign(project, { stamp });
        next.push(project);
      } catch (error) {
        if (known) next.push(known);
        else console.error(`${r.name} : contrat illisible : ${(error as Error).message}`);
      }
    }
    this.projects = next;
  }

  rulesOf(name: string | null | undefined): Rules {
    return this.projects.find((p) => p.name === name)?.rules ?? noRules;
  }

  async refreshProbes() {
    await this.refreshProjects().catch(() => {});
    const [bench, ...apps] = await Promise.all([
      probe(`http://${hostOf(listen)}:${ports.mcp}/mcp`, { method: 'GET' }, 'bench'),
      ...this.projects.map((p) => this.probeApp(p)),
    ]);
    this.probes = { bench, apps: Object.fromEntries(this.projects.map((p, i) => [p.name, apps[i]])) };
  }

  /** État d'une application ; un site externe n'est relu qu'à la cadence de sa présence. */
  private async probeApp({ name, contract }: ScreenProject): Promise<Probe> {
    const known = this.probes.apps[name];
    if (contract.site && known && !presenceDue(name)) return known;
    const read = await probe(contract.baseUrl + contract.health, undefined, appRunName(name), contract.site ? 10_000 : undefined);
    if (contract.site) notePresence(name, read.state === 'en marche');
    return { ...read, url: contract.baseUrl };
  }

  private async currentSignature(): Promise<string> {
    const probes = `${this.probes.bench.process}|${Object.entries(this.probes.apps).map(([k, v]) => `${k}:${v.process}`).join(',')}`;
    this.readingSince ??= Date.now();
    try {
      const row = await one<any>(
        this.reader,
        `select (select coalesce(max(id), 0) from loop_event) as e, (select updated_at from bench_state where id = 1) as s,
                (select coalesce(max(id), 0) || '/' || count(*) || '/' || coalesce(max(settled_at)::text, '') || '/' || count(*) filter (where status = 'ouvert') from feedback) as f,
                (select coalesce(max(id), 0) || '/' || count(*) from judgment) as g,
                (select coalesce(max(id), 0) || '/' || coalesce((select string_agg(o.id || ':' || (select count(*) from capture_step s where s.capture_id = o.id), ',' order by o.id)
                   from capture o where o.finished_at is null), '') from capture) as c,
                (select coalesce(string_agg(id || ':' || dir || ':' || coalesce(retired_at::text, ''), ',' order by id), '') from project) as p,
                (select coalesce(max(id), 0) || '/' || count(*) filter (where state in ('queued', 'running')) || '/' || coalesce(max(started_at)::text, '') || '/' || coalesce(max(finished_at)::text, '') from job) as j,
                (select md5(jsonb_build_array(
                  (select jsonb_agg(to_jsonb(p) order by id) from product p),
                  (select jsonb_agg(to_jsonb(u) order by id) from product_unit u),
                  (select jsonb_agg(to_jsonb(x) order by project_id) from product_project x)
                )::text)) as products`,
      );
      this.verifiedAt = new Date();
      this.readingSince = null;
      this.setBase('en marche');
      this.agentKey = `${row.e}|${row.c}|${row.p}`;
      return `${probes}|${row.e}|${row.s?.toISOString?.() ?? ''}|${row.f}|${row.g}|${row.c}|${row.p}|${row.j}|${row.products}`;
    } catch (error) {
      this.readingSince = null;
      this.setBase(baseStateOf(error));
      console.error(`lecture de la base : ${(error as Error).message}`);
      return `${probes}|base:${this.base.state}`;
    }
  }

  lastSnapshotAt = 0;
  verifiedAt: Date | null = null;

  async tick(force = false) {
    const sig = await this.currentSignature();
    if (!snapshotDue(force, sig !== this.signature, this.lastSnapshotAt, Date.now())) return;
    this.signature = sig;
    this.last = await this.snapshot().catch((error: Error) => {
      this.setBase(baseStateOf(error));
      console.error(`instantané : ${error.message}`);
      return { error: `base ${this.base.state}`, now: new Date(), dataAt: this.verifiedAt, probes: this.allProbes() };
    });
    this.lastSnapshotAt = Date.now();
    const data = `event: snapshot\ndata: ${JSON.stringify(this.last)}\n\n`;
    for (const c of this.clients) c.write(data);
  }

  pulse() {
    const data = `event: pulse\ndata: ${JSON.stringify({
      now: new Date(),
      page: pageVersion(),
      dataAt: this.verifiedAt,
      snapshotAt: (this.last as any)?.now ?? null,
      probes: this.allProbes(),
      refresh: this.loop,
      loopError: this.loop.state === 'en marche' ? null : { at: this.loop.since, message: this.loop.state },
    })}\n\n`;
    for (const c of this.clients) c.write(data);
  }

  /** Signature des lectures de l'activité des agents : événements, captures ouvertes et leurs pas, projets. */
  private agentKey: string | null = null;
  private agentCache: { key: string; value: Promise<{ agents: any[]; recent: any[] }> } | null = null;

  /**
   * Activité des agents : résumé par agent et événements de la frise. Relue seulement quand un événement, un pas de
   * session ou un projet change ; la frise est bornée à sa fenêtre à chaque lecture.
   */
  private agentActivity(): Promise<{ agents: any[]; recent: any[] }> {
    const key = this.agentKey;
    if (!key || this.agentCache?.key !== key) {
      const value = Promise.all([
        all<any>(
          this.reader,
          `with ev as (${agentEvents('')}),
                first as (select agent, project, min(at) as at from ev where project is not null group by agent, project),
                projects as (select agent, array_agg(project order by at) as projects from first group by agent)
           select ev.agent, min(ev.at) as first, max(ev.at) as last,
                  count(*) filter (where kind = 'session-opened')::int as sessions, count(*) filter (where kind = 'action')::int as actions,
                  count(*) filter (where kind = 'proposal')::int as proposals, count(*) filter (where kind = 'replay-started')::int as replays,
                  count(*) filter (where kind = 'feedback')::int as feedback,
                  count(*) filter (where kind not in ('session-opened', 'action', 'proposal', 'replay-started', 'feedback'))::int as decisions,
                  coalesce(min(p.projects), '{}') as projects
             from ev left join projects p on p.agent = ev.agent group by ev.agent order by min(ev.at)`,
        ),
        all<any>(this.reader, `${agentEvents('$1')} order by 1`, [new Date(Date.now() - timelineMs - 60000)]),
      ]).then(([agents, recent]) => ({ agents, recent }));
      value.catch(() => (this.agentCache = null));
      this.agentCache = key ? { key, value } : null;
      return value;
    }
    const since = Date.now() - timelineMs - 60000;
    return this.agentCache.value.then((a) => ({ agents: a.agents, recent: a.recent.filter((r) => new Date(r.at).getTime() >= since) }));
  }

  /** Corps des réponses affichées, allégés, par numéro de réponse : une réponse ne change plus une fois écrite. */
  private responseBodies = new Map<number, unknown>();

  /** Derniers changements et leur réponse ; seuls les corps de réponse encore inconnus sont lus. */
  private async changeRows() {
    const rows = await all<any>(
      this.reader,
      `select c.id, x.name as project, c.detected_at, c.ready_at, c.origin, c.includes, c.files, r.id as response_id, r.delay_ms, r.ready_at as response_at
         from code_change c left join project x on x.id = c.project_id left join response r on r.change_id = c.id order by c.id desc limit ${changesShown}`,
    );
    const missing = rows.filter((r) => r.response_id !== null && !this.responseBodies.has(r.response_id)).map((r) => r.response_id);
    if (missing.length) for (const r of await all<any>(this.reader, 'select id, body from response where id = any($1::int[])', [missing])) this.responseBodies.set(r.id, slimResponse(r.body));
    const shown = new Set(rows.map((r) => r.response_id));
    for (const id of this.responseBodies.keys()) if (!shown.has(id)) this.responseBodies.delete(id);
    return rows.map(({ response_id, ...r }) => ({ ...r, body: response_id === null ? null : (this.responseBodies.get(response_id) ?? null) }));
  }

  async snapshot() {
    await this.refreshProjects();
    const changes = await this.changeRows();
    const [activeProducts, state, proposals, journeys, references, runs, feedback, agentRows, recentEvents, decisions, changeCounts, outcomeCounts] = await Promise.all([
      products(this.reader),
      one<any>(this.reader, 'select to_jsonb(b) as s from bench_state b where id = 1'),
      all<any>(
        this.reader,
        `select p.id, p.unit_id, x.name as project, p.journey_name, p.kind, p.run_id, p.definition->'actions'->0 ? 'request' as http, p.proposed_by, p.reason, p.status, p.created_at, p.withdrawn_by, p.withdrawn_at,
                v.decision, v.validated_by, v.reason as decision_reason, v.at as decided_at
           from proposal p left join project x on x.id = p.project_id left join validation v on v.proposal_id = p.id
          where p.status = 'pending'
             or p.id in (select id from proposal where kind = 'reference' order by created_at desc, id limit ${loopSize})
             or p.run_id in (select id from run order by id desc limit ${runsShown})
             or p.run_id = any($1::int[])
          order by p.id`,
        [responseRuns(changes)],
      ),
      all<any>(this.reader, `select j.id, j.unit_id, x.name as project, j.name, j.account, j.title, j.nature, j.intent, j.step_labels, jsonb_array_length(j.definition->'actions') as steps, j.definition->'actions'->0 ? 'request' as http, j.created_at from journey j left join project x on x.id = j.project_id order by j.name`),
      all<any>(
        this.reader,
        `select r.id, r.journey_id, r.created_at, r.replaced_at, r.replaced_by, r.proposal_id, p.kind, p.proposed_by, v.validated_by, v.reason
           from reference r join proposal p on p.id = r.proposal_id join validation v on v.id = r.validation_id order by r.id`,
      ),
      all<any>(
        this.reader,
        `select r.id, x.name as project, r.journey_id, j.name as journey, r.reference_id, r.change_id, r.trigger, r.requested_by, r.outcome, r.error, r.started_at, r.finished_at, r.state,
                (select count(*) from deviation d where d.run_id = r.id)::int as deviations,
                (select count(*) from capture_step s where s.capture_id = r.capture_id)::int as done_steps
           from run r join journey j on j.id = r.journey_id left join project x on x.id = r.project_id order by r.id desc limit ${runsShown}`,
      ),
      all<any>(
        this.reader,
        `select f.id, x.name as project, f.at, f.agent, f.source, f.nature, f.text, f.about, f.delay_ms, f.status, f.fix_commit, f.reason, f.settled_by, f.settled_at,
                coalesce((select jsonb_agg(jsonb_build_object('at', e.at, 'by', e.actor, 'status', e.detail->>'status', 'commit', e.detail->>'commit', 'reason', e.detail->>'reason') order by e.at)
                            from loop_event e where e.kind = 'feedback-follow-up' and e.detail->>'feedback' = f.id::text), '[]') as history
           from feedback f left join project x on x.id = f.project_id order by f.id desc`,
      ),
      this.agentActivity().then((a) => a.agents),
      this.agentActivity().then((a) => a.recent),
      all<any>(
        this.reader,
        `select v.id, x.name as project, v.proposal_id, v.decision, v.validated_by, v.reason, v.at, p.journey_name, p.kind, p.proposed_by, p.run_id
           from validation v join proposal p on p.id = v.proposal_id left join project x on x.id = p.project_id order by v.id desc limit 40`,
      ),
      all<any>(this.reader, `select x.name as project, count(*)::int as n from code_change c left join project x on x.id = c.project_id group by x.name`),
      this.outcomes.read(this.reader),
    ]);

    const bench = state?.s ?? null;
    const byRun = new Map<number, any[]>();
    for (const p of proposals) if (p.run_id) byRun.set(p.run_id, [...(byRun.get(p.run_id) || []), p]);
    const runById = new Map(runs.map((r) => [r.id, r]));

    const changeItems = changes.map((c) => {
      const body = c.body;
      const respRuns = (body?.runs || []).map((r: any) => {
        const project = r.project ?? runById.get(r.run)?.project ?? c.project;
        const groups = groupDeviations(r.deviations || [], this.rulesOf(project));
        return {
          run: r.run,
          journey: r.journey,
          project,
          outcome: r.outcome,
          error: r.error ?? null,
          deviations: (r.deviations || []).length,
          groups: groups.length,
          functions: [...new Set(groups.flatMap((g: any) => g.changedFunctions.map((f: any) => `${f.file}|${f.function}`)))].map((k) => {
            const [file, fn] = (k as string).split('|');
            return { file, function: fn };
          }),
          proposals: (byRun.get(r.run) || []).map(slimProposal),
        };
      });
      const liveRuns = body ? [] : runs.filter((r) => r.change_id === c.id).map((r) => ({ run: r.id, journey: r.journey, project: r.project, outcome: r.outcome, error: r.error, deviations: r.deviations, groups: 0, functions: [], proposals: [] }));
      return {
        type: 'change',
        id: c.id,
        project: c.project,
        at: c.detected_at,
        origin: c.origin,
        includes: c.includes,
        files: (c.files || []).map((f: any) => ({ path: f.path, side: f.side, functions: f.functions, lines: f.newChanged })),
        responded: Boolean(body),
        delayMs: c.delay_ms,
        responseAt: c.response_at,
        interrupted: body?.interrupted ?? null,
        appDown: body?.appDown ?? null,
        replayed: body?.replayed ?? [],
        notReplayed: body?.notReplayed ?? [],
        runs: body ? respRuns : liveRuns,
        uncovered: body?.uncovered ?? [],
        unlinked: body?.unlinked ?? [],
      };
    });

    const agentRuns = runs
      .filter((r) => r.trigger === 'agent')
      .slice(0, 80)
      .map((r) => ({
        type: 'replay',
        id: r.id,
        project: r.project,
        at: r.started_at,
        journey: r.journey,
        by: r.requested_by,
        outcome: r.outcome,
        error: r.error,
        deviations: r.deviations,
        finishedAt: r.finished_at,
        proposals: (byRun.get(r.id) || []).map(slimProposal),
      }));
    const referenceProposals = proposals.filter((p) => p.kind === 'reference').map((p) => ({ type: 'proposal', id: p.id, at: p.created_at, ...slimProposal(p) }));
    const loop = [...changeItems, ...agentRuns, ...referenceProposals].sort((a: any, b: any) => new Date(b.at).getTime() - new Date(a.at).getTime());

    const activeRuns = (bench?.active_runs || []) as any[];
    const screenJobs = await all<any>(
      this.reader,
      `select distinct on (j.project_id, j.journey, coalesce(j.account, '')) j.id, x.name as project, j.journey, j.account, j.state, j.error, j.run_id, r.outcome as run_outcome, r.error as run_error
         from job j join project x on x.id = j.project_id left join run r on r.id = j.run_id
        where j.kind = 'replay' and j.requested_by = $1 order by j.project_id, j.journey, coalesce(j.account, ''), j.id desc`,
      [screenRequester],
    );
    // Parcours retiré : des références, aucune active, aucune proposition en attente (retrait par ctb retire ou en base).
    const retired = (j: { id: number; name: string }) =>
      !references.some((r) => r.journey_id === j.id && !r.replaced_at) && references.some((r) => r.journey_id === j.id) &&
      !proposals.some((p) => p.journey_name === j.name && p.status === 'pending');
    const code = new Map(await Promise.all(this.projects.map(async (p) => [p.name, await cachedCodeStates(p.contract)] as const)));
    const journeyItems = journeys.filter((j) => !retired(j)).map((j) => {
      const own = runs.filter((r) => r.journey_id === j.id);
      const last = own.find((r) => r.finished_at) ?? null;
      const refs = references.filter((r) => r.journey_id === j.id).reverse();
      const active = refs.find((r) => !r.replaced_at);
      return {
        name: j.name,
        project: j.project,
        title: j.title,
        unit: j.unit_id,
        kind: j.http ? 'http' : 'browser',
        steps: j.steps,
        nature: j.nature,
        intent: j.intent ?? null,
        labels: j.step_labels ?? [],
        state: active ? 'référence' : 'sans référence',
        running: activeRuns.find((r) => r.journey === j.name && (!r.project || r.project === j.project)) ?? null,
        request: screenRequest(screenJobs.find((x) => x.project === j.project && coupleOf(x.journey, x.account) === j.name)),
        lastRun: last ? { id: last.id, at: last.finished_at, durationMs: last.finished_at && last.started_at ? Math.max(0, new Date(last.finished_at).getTime() - new Date(last.started_at).getTime()) : null, outcome: last.outcome, trigger: last.trigger, by: last.requested_by, deviations: last.deviations, error: last.error, code: standingOf(last.state, code.get(j.project) ?? { head: null, working: null }) } : null,
        history: own.slice(0, 40).reverse().map((r) => ({ id: r.id, outcome: r.outcome, at: r.started_at, durationMs: r.finished_at && r.started_at ? Math.max(0, new Date(r.finished_at).getTime() - new Date(r.started_at).getTime()) : null, trigger: r.trigger })),
        account: j.account ?? null,
        counts: Object.fromEntries(outcomeOrder.map((o) => [o, outcomeCounts.find((c) => c.journey_id === j.id && c.outcome === o)?.n ?? 0])),
        references: refs.map((r) => ({
          id: r.id,
          state: r.replaced_at ? 'remplacé' : 'référence',
          since: r.created_at,
          until: r.replaced_at,
          replacedBy: r.replaced_by,
          proposal: r.proposal_id,
          kind: r.kind,
          proposedBy: r.proposed_by,
          validatedBy: r.validated_by,
          reason: r.reason,
        })),
        pending: proposals.filter((p) => p.journey_name === j.name && p.status === 'pending').map((p) => p.id),
      };
    });
    const known = new Set(journeys.map((j) => j.name));
    for (const p of proposals.filter((p) => p.kind === 'reference' && p.status === 'pending' && !known.has(p.journey_name))) {
      journeyItems.push({
        name: p.journey_name,
        project: p.project,
        title: '',
        unit: p.unit_id,
        kind: p.http ? 'http' : 'browser',
        steps: null,
        state: 'candidat',
        running: null,
        request: null,
        lastRun: null,
        history: [],
        counts: {},
        references: [],
        pending: [p.id],
      } as any);
    }

    const judgments = await listJudgments(this.reader, { projects: this.projects.map((p) => p.id) });
    const pending = await this.pendingDetails(proposals.filter((p) => p.status === 'pending').map((p) => p.id));
    for (const id of [...this.pendingCache.keys()]) if (!proposals.some((p) => p.id === id && p.status === 'pending')) this.pendingCache.delete(id);

    const agents = new Map<string, any>();
    for (const r of agentRows) {
      agents.set(r.agent, { agent: r.agent, projects: r.projects, sessions: r.sessions, actions: r.actions, proposals: r.proposals, replays: r.replays, decisions: r.decisions, feedback: r.feedback, first: r.first, last: r.last });
    }
    const openSessions = (bench?.sessions || []) as any[];
    for (const a of agents.values()) a.open = openSessions.filter((s) => s.agent === a.agent);

    const responded = changeItems.filter((c) => c.responded);
    const delays = responded.map((c) => ({ change: c.id, project: c.project, at: c.at, delayMs: c.delayMs, interrupted: Boolean(c.interrupted), replayed: c.replayed.length, deviations: c.runs.some((r: any) => r.outcome !== 'clean'), appDown: Boolean(c.appDown) })).reverse();

    return {
      now: new Date(),
      page: pageVersion(),
      dataAt: this.verifiedAt,
      probes: this.allProbes(),
      refresh: this.loop,
      projects: this.projects.map((p) => ({ name: p.name, ...(p.contract.label ? { label: p.contract.label } : {}), url: p.contract.baseUrl, home: p.contract.home ?? '', app: (bench?.projects || []).find((x: any) => x.project === p.name)?.app ?? null })),
      bench,
      activeRuns: activeRuns.map((r) => ({ ...r, runningMs: Date.now() - new Date(r.startedAt).getTime() })),
      lastChanges: Object.fromEntries(
        [...new Set(changeItems.map((c) => c.project))].map((name) => {
          const c = changeItems.find((x) => x.project === name)!;
          return [name, { id: c.id, project: name, at: c.at, files: c.files.map((f: any) => f.path), responded: c.responded }];
        }),
      ),
      loop: loop.slice(0, loopSize),
      changeCounts: Object.fromEntries(changeCounts.map((c) => [c.project, c.n])),
      products: activeProducts.map((p) => ({
        name: p.name,
        label: p.label,
        projects: p.projects.filter((x) => x.active).map((x) => x.name),
        units: p.units.map(({ id, name, label, ci }) => ({ id, name, label, ci })),
      })),
      journeys: journeyItems,
      judgments,
      criteria: Object.fromEntries(this.projects.map((p) => [p.name, familiesOf(p.contract)])),
      finish: Object.fromEntries(this.projects.flatMap((p) => (p.contract.finish ? [[p.name, finishSummary(p.contract.finish)]] : []))),
      sites: Object.fromEntries(this.projects.flatMap((p) => (p.contract.site ? [[p.name, keptSummary(p.name)]] : []))),
      pending,
      decisions,
      agents: [...agents.values()].sort((a, b) => (a.last < b.last ? 1 : -1)),
      timeline: recentEvents.filter((e) => Date.now() - new Date(e.at).getTime() < timelineMs).map((e) => ({ at: e.at, agent: e.agent, kind: e.kind, project: e.project, journey: e.journey ?? null })),
      feedback,
      delays,
      coverage: await this.coverage(changeItems),
    };
  }

  /** Couverture de chaque projet, et de tous : part exercée, fonctions, code modifié non exercé. */
  private async coverage(changeItems: any[]) {
    const key = await one<any>(
      this.reader,
      `select (select coalesce(max(id), 0) from response) || ':' || (select coalesce(max(id), 0) from reference) || ':' ||
              (select coalesce(string_agg(selection_capture_id::text, ',' order by id), '') from reference where replaced_at is null) ||
              ':' || (select coalesce(max(observed_at)::text, '') from source_head) ||
              ':' || coalesce((select md5(coalesce(jsonb_path_query_array(projects, '$[*].serverLoaded')::text, '')) from bench_state where id = 1), '') as k`,
    );
    const k = `${key?.k}|${this.projects.map((p) => `${p.id}:${p.dir}`).join(',')}`;
    if (this.coverageCache && this.coverageCache.key === k) return this.coverageCache.value;
    type Map = Awaited<ReturnType<typeof coverageMap>>;
    const maps = new globalThis.Map<string, Map>();
    const parts = await all<{ id: number; sh: string | null; sl: string | null; resp: number | null }>(
      this.reader,
      `select p.id, (select max(observed_at)::text from source_head where path like p.name || '/%') as sh,
              (select md5(coalesce(e->'serverLoaded', 'null'::jsonb)::text) from bench_state b cross join lateral jsonb_array_elements(b.projects) e where b.id = 1 and e->>'project' = p.name) as sl,
              (select max(r.id) from response r join code_change c on c.id = r.change_id where c.project_id = p.id) as resp
         from project p where p.id = any($1::int[])`,
      [this.projects.map((p) => p.id)],
    );
    for (const p of this.projects) {
      const part = parts.find((x) => x.id === p.id);
      const selections = await projectSelections(this.reader, p.id, (await p.sources.list()).map((f) => f.path));
      const projectKey = `${selections.key}|${part?.sh}|${part?.sl}|${part?.resp}|${p.dir}`;
      const kept = this.projectMaps.get(p.name);
      const map = kept?.key === projectKey ? kept.map : await coverageMap({ id: p.id, pool: this.reader, contract: p.contract, sources: p.sources });
      this.projectMaps.set(p.name, { key: projectKey, map });
      maps.set(p.name, map);
    }
    for (const name of [...this.projectMaps.keys()]) if (!maps.has(name)) this.projectMaps.delete(name);
    const merged: Map = {
      exercisedShare: 0,
      files: [...maps.values()].flatMap((m) => m.files),
      otherFiles: [...maps.values()].flatMap((m) => m.otherFiles),
      journeys: Object.assign({}, ...[...maps.values()].map((m) => m.journeys)),
      lastUncovered: [],
      withoutDetail: [...maps.values()].flatMap((m) => m.withoutDetail),
    };
    const summary = (map: Map, project: string | null) => {
      const seen = new Set<string>();
      const uncovered: any[] = [];
      for (const c of changeItems) {
        if (!c.responded || c.interrupted || (project && c.project !== project)) continue;
        for (const u of c.uncovered as { file: string; function: string; lines: number[] }[]) {
          const key = `${u.file}|${u.function}`;
          if (seen.has(key)) continue;
          seen.add(key);
          const file = map.files.find((f) => f.file === u.file);
          if (!file) continue;
          const fn = file.functions.find((f) => f.name === ownName(u.function));
          if (fn ? fn.exercised > 0 : u.function !== '(niveau module)' || file.side === 'server' || file.exercised > 0) continue;
          uncovered.push({ ...u, change: c.id, project: c.project, at: c.at });
        }
      }
      const fns = map.files.flatMap((f) => f.functions);
      const lines = map.files.reduce((n, f) => n + f.lines, 0);
      const exercised = map.files.reduce((n, f) => n + f.exercised, 0);
      const sum = (k: 'byStep' | 'startupOnly' | 'notAttested') => map.files.reduce((n, f) => n + ((f as any)[k] ?? 0), 0);
      return {
        key: k,
        exercisedShare: lines ? Math.round((exercised / lines) * 1000) / 10 : 0,
        lines,
        exercised,
        byStep: sum('byStep'),
        startupOnly: sum('startupOnly'),
        notAttested: sum('notAttested'),
        functions: fns.length,
        functionsHit: fns.filter((f) => f.exercised > 0).length,
        journeys: Object.keys(map.journeys),
        uncovered,
      };
    };
    const value = { ...summary(merged, null), byProject: Object.fromEntries([...maps].map(([name, map]) => [name, summary(map, name)])) };
    this.coverageCache = { key: k, value, map: merged };
    this.treeCache = null;
    return value;
  }

  private treeCache: { key: string; body: string } | null = null;

  /** Arbre de couverture du dépôt, servi à part de l'instantané : il grandit avec le dépôt. */
  async coverageTreeBody(): Promise<string> {
    const cache = this.coverageCache;
    if (!cache) {
      await this.tick(true);
      if (!this.coverageCache) throw new BenchError('Couverture indisponible.');
    }
    const { key, map, value } = this.coverageCache!;
    if (this.treeCache?.key === key) return this.treeCache.body;
    const rows = await all<{ path: string; hash: string }>(
      this.reader,
      'select distinct path, hash from reference_seen_source',
    );
    const list = await this.sources.list();
    const heads = new Map(list.map((f) => [f.path, f.version]));
    const modified = new Set(rows.filter((r) => r.hash && heads.has(r.path) && heads.get(r.path) !== r.hash).map((r) => r.path));
    const uncovered = (value as any).uncovered as { file: string; lines: number[] }[];
    for (const u of uncovered) modified.add(u.file);
    const tree = coverageTree(list, map, modified, uncovered);
    const body = JSON.stringify({ key, ...tree });
    this.treeCache = { key, body };
    return body;
  }

  /** Propositions en attente telles que l'écran les montre ; la référence comparée de toutes se lit d'une requête. */
  async pendingDetails(ids: number[]) {
    const views: any[] = [];
    for (const id of ids) {
      const cached: any = this.pendingCache.get(id) ?? (await this.proposalView(id));
      this.pendingCache.set(id, cached);
      views.push(cached);
    }
    const runs = views.filter((v) => v.run).map((v) => v.run);
    const bases = runs.length
      ? await all<{ id: number; reference_id: number; active: number | null }>(
          this.reader,
          `select r.id, r.reference_id, (select id from reference a where a.journey_id = r.journey_id and a.replaced_at is null) as active from run r where r.id = any($1::int[])`,
          [runs],
        )
      : [];
    const byRun = new Map(bases.map((b) => [b.id, b]));
    return views.map((cached) => {
      const base = cached.run ? byRun.get(cached.run) : undefined;
      return { ...cached, comparedTo: base ? { reference: base.reference_id, active: base.active } : null };
    });
  }

  private async proposalView(id: number) {
    const owner = await one<{ project: string; project_id: number; account: string | null; started_at: Date | null; finished_at: Date | null }>(
      this.reader,
      `select x.name as project, p.project_id, p.definition->>'account' as account, c.started_at, c.finished_at
         from proposal p join project x on x.id = p.project_id left join capture c on c.id = p.capture_id where p.id = $1`,
      [id],
    );
    const rules = this.rulesOf(owner?.project);
    const d: any = await proposalDetail(this.reader, rules, id);
    const groups: any[] = [];
    for (const x of d.deviations) {
      const key = JSON.stringify([deviationKey({ ...x, reference: x.before, observed: x.after }, rules).key, x.explanation]);
      const g = groups.find((y) => y.key === key);
      if (g) {
        g.ids.push(x.id);
        if (!g.steps.includes(x.step)) g.steps.push(x.step);
        for (const f of x.changed_functions || []) if (!g.functions.some((y: any) => y.file === f.file && y.function === f.function)) g.functions.push(f);
      } else groups.push({ key, ids: [x.id], steps: [x.step], measure: x.measure, class: x.class, kind: x.kind, before: x.before, after: x.after, explanation: x.explanation, functions: [...(x.changed_functions || [])] });
    }
    const account = await this.accountOf(owner?.project_id, owner?.account, owner?.finished_at ?? null, owner?.started_at ?? null);
    return { ...d.proposal, project: owner?.project ?? null, account, variables: d.variables, groups: groups.map(({ key, ...g }) => g), steps: d.steps };
  }

  /** Compte d'un parcours ou d'une proposition : façon de connexion sans valeur secrète, session obtenue avant `until`. */
  async accountOf(projectId: number | null | undefined, name: string | null | undefined, until: Date | null, since: Date | null): Promise<AccountView | null> {
    if (!name) return null;
    const project = this.projects.find((p) => p.id === projectId);
    const view = project ? accountView(project.contract, name) : { name, method: null, label: null, address: null, masked: false, session: null };
    const row = await one<{ at: Date; renewed: boolean | null }>(
      this.reader,
      `select at, (detail->>'renewed')::boolean as renewed from loop_event
        where kind = 'account-session' and project_id = $1 and detail->>'account' = $2 and ($3::timestamptz is null or at <= $3) order by id desc limit 1`,
      [projectId ?? null, name, until],
    );
    if (row) view.session = { at: row.at.toISOString(), renewed: Boolean(row.renewed), kept: Boolean(since && row.at < since) };
    return view;
  }

  /** Fil d'un parcours HTTP : sa dernière exécution close, sinon sa référence, sinon sa proposition en attente. */
  /** Trace d'un rejeu telle que l'écran la montre : l'arbre par pas, le rejeu et les rejeux du même parcours. */
  async traceView(runId: number): Promise<TraceView> {
    const run = await one<{ id: number; journey_id: number; journey: string; project: string | null; outcome: string | null; started_at: Date; finished_at: Date | null; trigger: string | null; change_id: number | null }>(
      this.reader,
      `select r.id, r.journey_id, j.name as journey, coalesce(jp.name, x.name) as project, r.outcome, r.started_at, r.finished_at, r.trigger, r.change_id
         from run r join journey j on j.id = r.journey_id left join project jp on jp.id = j.project_id left join project x on x.id = r.project_id where r.id = $1`,
      [runId],
    );
    const trace = run ? await readRunTrace(this.reader, runId) : undefined;
    if (!run || !trace) throw new BenchError(`Rejeu inconnu : ${runId}.`);
    const history = await all<{ id: number; at: Date; outcome: string | null }>(
      this.reader,
      'select id, started_at as at, outcome from run where journey_id = $1 order by id desc limit 40',
      [run.journey_id],
    );
    return {
      trace: shownTrace(trace),
      run: { id: run.id, journey: run.journey, project: run.project, outcome: run.outcome, startedAt: run.started_at.toISOString(), finishedAt: run.finished_at?.toISOString() ?? null, trigger: run.trigger, change: run.change_id },
      history: history.map((h) => ({ id: h.id, at: h.at.toISOString(), outcome: h.outcome })),
    };
  }

  /** Trace du dernier rejeu d'un parcours : l'adresse du parcours suit son dernier rejeu. */
  async journeyTrace(name: string, project: string | null): Promise<TraceView> {
    const last = await one<{ id: number }>(
      this.reader,
      `select r.id from run r join journey j on j.id = r.journey_id left join project p on p.id = j.project_id
        where j.name = $1 and ($2::text is null or p.name = $2) order by r.id desc limit 1`,
      [name, project],
    );
    if (!last) throw new BenchError(`Parcours sans rejeu : ${name}.`);
    return this.traceView(last.id);
  }

  async journeyThread(name: string) {
    const run = await one<any>(
      this.reader,
      `select r.id, r.capture_id, r.trigger, r.requested_by, r.change_id, r.outcome, r.error, r.started_at, r.finished_at
         from run r join journey j on j.id = r.journey_id where j.name = $1 and r.finished_at is not null order by r.id desc limit 1`,
      [name],
    );
    const fallback = run
      ? null
      : await one<any>(
          this.reader,
          `select r.capture_id, 'reference' as origin, r.created_at from reference r join journey j on j.id = r.journey_id where j.name = $1 and r.replaced_at is null
           union all
           select capture_id, 'proposal', created_at from proposal where journey_name = $1 and status = 'pending'
           limit 1`,
          [name],
        );
    const captureId = run?.capture_id ?? fallback?.capture_id;
    if (!captureId) throw new BenchError(`Parcours sans exécution : ${name}.`);
    const steps = await all<any>(
      this.reader,
      `select s.ordinal, s.action, s.outcome, s.error, s.measures, s.coverage, s.duration_ms, s.trace_id, s.display,
              coalesce((select jsonb_agg(jsonb_build_object('measure', d.measure, 'kind', d.kind, 'reference', d.reference, 'observed', d.observed, 'functions', d.changed_functions) order by d.id)
                          from deviation d where d.run_id = $2 and d.ordinal = s.ordinal), '[]') as found,
              (select x.volatile_ignored from run_step x where x.run_id = $2 and x.ordinal = s.ordinal) as ignored
         from capture_step s where s.capture_id = $1 and s.ordinal > 0 order by s.ordinal`,
      [captureId, run?.id ?? null],
    );
    const spans = steps.length
      ? await all<any>(this.reader, `select * from span where source = 'server' and trace_id = any($1) order by start_ns`, [steps.map((s) => s.trace_id)])
      : [];
    const owner = await one<{ id: number; project_id: number; account: string | null; step_labels: (string | null)[] | null }>(
      this.reader,
      'select id, project_id, account, step_labels from journey where name = $1',
      [name],
    );
    const common = await plumbing(this.reader, owner?.project_id ?? 0);
    const account = await this.accountOf(owner?.project_id, owner?.account, run?.finished_at ?? fallback?.created_at ?? null, run?.started_at ?? null);
    const variables = (await one<{ variables: Record<string, string> }>(this.reader, 'select variables from capture where id = $1', [captureId]))?.variables ?? {};
    const designated = steps.flatMap((s) => s.found.flatMap((d: any) => d.functions ?? []))[0] ?? null;
    const stepLabels = owner?.step_labels ?? [];
    let screenCaptureId: number | null = captureId;
    let screenRows = await all<{ ordinal: number; width: number; height: number }>(
      this.reader,
      'select ordinal, width, height from step_screen where capture_id = $1 order by ordinal',
      [captureId],
    );
    let screensFromLastClean = false;
    if (!screenRows.length && owner?.id) {
      const cleanCap = await one<{ capture_id: number }>(
        this.reader,
        `select max(q.capture_id) as capture_id from run q join reference f on f.id = q.reference_id and f.replaced_at is null
          where q.journey_id = $1 and q.outcome = 'clean' and exists (select 1 from step_screen t where t.capture_id = q.capture_id)`,
        [owner.id],
      );
      if (cleanCap?.capture_id) {
        screenCaptureId = cleanCap.capture_id;
        screensFromLastClean = true;
        screenRows = await all<{ ordinal: number; width: number; height: number }>(
          this.reader,
          'select ordinal, width, height from step_screen where capture_id = $1 order by ordinal',
          [cleanCap.capture_id],
        );
      } else {
        screenCaptureId = null;
      }
    }
    const screenByOrd = new Map(screenRows.map((r) => [r.ordinal, r]));
    const rawBrowserSteps = steps.filter((s) => kindOf(s.action) !== 'http');
    const browserSourceSteps = rawBrowserSteps.length
      ? rawBrowserSteps
      : screenCaptureId && screenCaptureId !== captureId
        ? (
            await all<any>(
              this.reader,
              `select s.ordinal, s.action, s.outcome, s.error, s.measures, s.duration_ms, s.display, '[]'::jsonb as found
                 from capture_step s where s.capture_id = $1 and s.ordinal > 0 order by s.ordinal`,
              [screenCaptureId],
            )
          ).filter((s) => kindOf(s.action) !== 'http')
        : [];
    return {
      journey: name,
      source: run
        ? { kind: 'run', run: run.id, trigger: run.trigger, by: run.requested_by, change: run.change_id, outcome: run.outcome, error: run.error, at: run.finished_at }
        : { kind: fallback.origin, at: fallback.created_at },
      account,
      durationMs: steps.reduce((n, s) => n + s.duration_ms, 0),
      designated: designated ? { file: designated.file, function: designated.function, line: designated.lines?.[0] ?? null } : null,
      display: steps.some((s) => s.display)
        ? steps.filter((s) => s.display?.defects?.length).map((s) => ({ step: s.ordinal, action: describeAction(s.action), defects: s.display.defects }))
        : null,
      screensInfo: { count: screenRows.length, captureId: screenCaptureId, fromLastClean: screensFromLastClean },
      browserSteps: browserSourceSteps
        .map((s) => {
          const shot = screenByOrd.get(s.ordinal);
          const defectImg = s.display?.defects?.find((d: any) => d.image?.id)?.image ?? null;
          return {
            step: s.ordinal,
            action: describeAction(s.action),
            actionKind: Object.keys(s.action || {}).find((k) => ['goto', 'click', 'fill', 'select', 'press'].includes(k)) ?? 'action',
            label: stepLabels[s.ordinal - 1] ?? null,
            state: s.outcome === 'failed' ? 'impossible' : s.found.length ? 'écarts' : 'fait',
            durationMs: s.duration_ms,
            error: s.error,
            url: s.measures?.url ?? null,
            screen: shot && screenCaptureId ? { url: `/api/step-screen/${screenCaptureId}/${s.ordinal}`, width: shot.width, height: shot.height } : defectImg ? { url: `/api/display/image/${defectImg.id}`, width: defectImg.width, height: defectImg.height } : null,
            defects: s.display?.defects?.length ?? 0,
          };
        }),
      steps: steps
        .filter((s) => kindOf(s.action) === 'http')
        .map((s) => ({
          step: s.ordinal,
          state: s.outcome === 'failed' ? 'impossible' : s.found.length ? 'écarts' : 'fait',
          durationMs: s.duration_ms,
          error: s.error,
          http: httpStepView(s.action as HttpAction, s.measures, {
            diffs: s.found,
            ignored: s.ignored ?? [],
            functions: serverFunctions(s.coverage, common, s.found.flatMap((d: any) => d.functions ?? []), run?.change_id ?? null),
            variables,
          }),
          spans: spans.filter((x) => x.trace_id === s.trace_id).map((x) => toSpan({ ...x, start_ns: String(x.start_ns), end_ns: String(x.end_ns) })),
        })),
    };
  }

  async runDetail(id: number) {
    const run = await one<any>(
      this.reader,
      `select r.*, j.name as journey, x.name as project from run r join journey j on j.id = r.journey_id left join project x on x.id = r.project_id where r.id = $1`,
      [id],
    );
    if (!run) throw new BenchError(`Exécution inconnue : ${id}.`);
    const rows = await all<any>(
      this.reader,
      `select d.id, d.ordinal as step, d.measure, d.class, d.kind, d.reference, d.observed, d.trace_id, d.changed_functions, s.action
         from deviation d left join capture_step s on s.capture_id = $2 and s.ordinal = d.ordinal where d.run_id = $1 order by d.id`,
      [id, run.capture_id],
    );
    const deviations = rows.map((r) => ({
      id: r.id,
      step: r.step,
      action: r.action ? describeAction(r.action) : '',
      measure: r.measure,
      class: r.class,
      kind: r.kind,
      reference: r.reference,
      observed: r.observed,
      traceId: r.trace_id,
      changedFunctions: r.changed_functions,
    }));
    const volatile = await all<any>(this.reader, 'select ordinal, volatile_ignored from run_step where run_id = $1 order by ordinal', [id]);
    const proposals = await all<any>(
      this.reader,
      `select p.id, p.kind, p.proposed_by, p.reason, p.status, p.created_at, p.withdrawn_by, p.withdrawn_at, p.explanations, v.decision, v.validated_by, v.reason as decision_reason, v.at as decided_at
         from proposal p left join validation v on v.proposal_id = p.id where p.run_id = $1 order by p.id`,
      [id],
    );
    const screens = await all<{ ordinal: number; width: number; height: number; action: Action; label: string | null }>(
      this.reader,
      `select s.ordinal, s.width, s.height, c.action, j.step_labels->>(s.ordinal - 1) as label
         from step_screen s join capture_step c on c.capture_id = s.capture_id and c.ordinal = s.ordinal join journey j on j.id = $2 where s.capture_id = $1 order by s.ordinal`,
      [run.capture_id, run.journey_id],
    );
    const steps = await one<any>(this.reader, 'select count(*)::int as n from capture_step where capture_id = $1', [run.capture_id]);
    return {
      run: { id: run.id, journey: run.journey, outcome: run.outcome, error: run.error, trigger: run.trigger, by: run.requested_by, change: run.change_id, reference: run.reference_id, startedAt: run.started_at, finishedAt: run.finished_at, steps: steps?.n ?? 0 },
      groups: groupDeviations(deviations as any, this.rulesOf(run.project)),
      screens: screens.map((s) => ({ step: s.ordinal, label: s.label ?? describeAction(s.action), url: `/api/step-screen/${run.capture_id}/${s.ordinal}`, width: s.width, height: s.height })),
      volatileIgnored: volatile.flatMap((v) => (v.volatile_ignored || []).map((x: any) => ({ step: v.ordinal, ...x }))),
      proposals: proposals.map((p) => ({ ...slimProposal({ ...p, journey_name: run.journey, run_id: id }), explanations: p.explanations })),
    };
  }

  /**
   * Demande au banc le rejeu d'un parcours par la file des tâches, au nom de l'écran ; le banc l'exécute avec ses règles
   * et ses plafonds. Refuse un projet non inscrit, un parcours inconnu ou sans référence active, ou un rejeu déjà demandé.
   */
  async requestReplay(projectName: string, name: string) {
    const project = await one<{ id: number }>(this.reader, 'select id from project where name = $1 and dir is not null and retired_at is null', [projectName]);
    if (!project) throw new BenchError(`Projet non inscrit : ${projectName || 'aucun'}.`);
    const journey = await one<{ reference: number | null }>(
      this.reader,
      'select (select r.id from reference r where r.journey_id = j.id and r.replaced_at is null) as reference from journey j where j.project_id = $1 and j.name = $2',
      [project.id, name],
    );
    if (!journey) throw new BenchError(`Parcours inconnu dans ${projectName} : ${name}.`);
    if (!journey.reference) throw new BenchError(`Le parcours ${name} n'a pas de référence validée.`);
    const split = name.indexOf('@');
    const base = split < 0 ? name : name.slice(0, split);
    const account = split < 0 ? null : name.slice(split + 1);
    const pending = await one<{ id: number }>(
      this.reader,
      `select id from job where kind = 'replay' and project_id = $1 and journey = $2 and account is not distinct from $3 and state in ('queued', 'running') order by id limit 1`,
      [project.id, base, account],
    );
    if (pending) throw new BenchError(`Rejeu de ${name} déjà demandé (tâche ${pending.id}).`);
    const bench = await one<{ active_runs: { journey: string; project?: string }[] }>(this.reader, 'select active_runs from bench_state where id = 1');
    if ((bench?.active_runs ?? []).some((r) => r.journey === name && (!r.project || r.project === projectName))) throw new BenchError(`Rejeu de ${name} en cours.`);
    const { job } = await enqueueJob(this.pool, { kind: 'replay', projectId: project.id, journey: base, account }, { label: screenRequester, tokenId: null, key: null });
    return { job: job.id, state: job.state };
  }

  handle = async (req: http.IncomingMessage, res: http.ServerResponse) => {
    const url = new URL(req.url || '/', 'http://localhost');
    try {
      const page = req.method === 'GET' ? staticFile(url.pathname) : null;
      if (page) {
        const file = path.join(staticDir, page);
        const body = pageFile(file);
        res.writeHead(200, { 'content-type': mime[path.extname(file)], 'cache-control': 'no-store' });
        return res.end(body);
      }
      if (req.method === 'GET' && url.pathname === '/api/events') {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
        res.write('retry: 2000\n\n');
        if (!this.last || Date.now() - this.lastSnapshotAt > 2000) await withTimeout(this.tick(true), 8000).catch(() => {});
        res.write(`event: snapshot\ndata: ${JSON.stringify(this.last)}\n\n`);
        this.clients.add(res);
        req.on('close', () => this.clients.delete(res));
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/snapshot') return json(res, 200, await this.snapshot());
      if (req.method === 'GET' && url.pathname === '/api/live') return relayLive(req, res);
      if (req.method === 'GET' && url.pathname.startsWith('/monaco/')) {
        if (!serveFile(res, monacoDir, decodeURIComponent(url.pathname.slice('/monaco'.length)))) json(res, 404, { error: 'Fichier inconnu.' });
        return;
      }
      const font = url.pathname.match(/^\/fonts\/(sans|mono)(\/[a-z0-9-]+\.woff2)$/);
      if (req.method === 'GET' && font) {
        if (!serveFile(res, fontDirs[font[1]], font[2])) json(res, 404, { error: 'Fichier inconnu.' });
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/sources') return json(res, 200, await this.sources.list());
      if (req.method === 'GET' && url.pathname === '/api/coverage/tree') {
        const body = await this.coverageTreeBody();
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
        return res.end(body);
      }
      if (req.method === 'GET' && url.pathname === '/api/source') {
        const source = await this.sources.read(url.searchParams.get('path') || '', url.searchParams.get('version') || undefined);
        return source ? json(res, 200, source) : json(res, 404, { error: 'Source inconnue.' });
      }
      if (req.method === 'GET' && url.pathname === '/api/coverage/file') {
        const uncovered = ((this.coverageCache?.value as any)?.uncovered || []) as any[];
        const file = url.searchParams.get('path') || '';
        const owner = this.projects.find((p) => file.startsWith(p.name + '/'));
        const value = owner ? await fileCoverage(this.reader, this.sources, owner.contract, file, uncovered) : null;
        return value ? json(res, 200, value) : json(res, 404, { error: 'Fichier inconnu.' });
      }
      const image = url.pathname.match(/^\/api\/display\/image\/(\d+)$/);
      if (req.method === 'GET' && image) {
        const row = await one<{ jpeg: Buffer }>(this.reader, 'select jpeg from display_image where id = $1', [Number(image[1])]);
        if (!row) return json(res, 404, { error: 'Image inconnue.' });
        res.writeHead(200, { 'content-type': 'image/jpeg', 'cache-control': 'max-age=31536000, immutable' });
        return res.end(row.jpeg);
      }
      const judged = url.pathname.match(/^\/api\/judgment\/(\d+)\/(?:image|screen\/(\d+))$/);
      if (req.method === 'GET' && judged) {
        const row = await judgmentImage(this.reader, Number(judged[1]), Number(judged[2] ?? 0));
        if (!row) return json(res, 404, { error: 'Image inconnue.' });
        res.writeHead(200, { 'content-type': row.mime, 'cache-control': 'max-age=31536000, immutable' });
        return res.end(row.content);
      }
      const stepScreen = url.pathname.match(/^\/api\/step-screen\/(\d+)\/(\d+)$/);
      if (req.method === 'GET' && stepScreen) {
        const row = await one<{ jpeg: Buffer }>(this.reader, 'select jpeg from step_screen where capture_id = $1 and ordinal = $2', [Number(stepScreen[1]), Number(stepScreen[2])]);
        if (!row) return json(res, 404, { error: 'Capture inconnue.' });
        res.writeHead(200, { 'content-type': 'image/jpeg', 'cache-control': 'max-age=31536000, immutable' });
        return res.end(row.jpeg);
      }
      const thread = url.pathname.match(/^\/api\/journey\/([a-z0-9-]+(?:(?:@|%40)[a-z0-9-]+)?)\/thread$/);
      if (req.method === 'GET' && thread) return json(res, 200, await this.journeyThread(decodeURIComponent(thread[1])));
      const journeyTrace = url.pathname.match(/^\/api\/journey\/([a-z0-9-]+(?:(?:@|%40)[a-z0-9-]+)?)\/trace$/);
      if (req.method === 'GET' && journeyTrace) return json(res, 200, await this.journeyTrace(decodeURIComponent(journeyTrace[1]), url.searchParams.get('project') || null));
      let m = url.pathname.match(/^\/api\/run\/(\d+)\/trace$/);
      if (req.method === 'GET' && m) return json(res, 200, await this.traceView(Number(m[1])));
      m = url.pathname.match(/^\/api\/run\/(\d+)$/);
      if (req.method === 'GET' && m) return json(res, 200, await this.runDetail(Number(m[1])));
      if (req.method === 'POST' && url.pathname.startsWith('/api/')) {
        const host = req.headers.host || '';
        const name = host.replace(/:\d+$/, '');
        if (!/:\d+$/.test(host) || ![hostOf(listen), '127.0.0.1', 'localhost', '[::1]'].includes(name) || req.headers.origin !== `http://${host}`) {
          return json(res, 403, { error: 'Geste accepté depuis l\'écran de suivi seulement.' });
        }
        if (!String(req.headers['content-type'] || '').startsWith('application/json')) return json(res, 415, { error: 'Corps JSON attendu.' });
      }
      if (req.method === 'POST' && url.pathname === '/api/feedback') {
        const body = JSON.parse(await readBody(req));
        if (!String(body.by || '').trim()) return json(res, 400, { error: 'Le nom de celui qui dépose le retour est obligatoire.' });
        const project = this.projects.find((p) => p.name === body.project)?.id ?? null;
        const result = await feedback(this.pool, { agent: String(body.by), nature: String(body.nature || ''), text: String(body.text || ''), source: 'humain', project });
        void this.tick();
        return json(res, 200, result);
      }
      m = url.pathname.match(/^\/api\/feedback\/(\d+)\/follow-up$/);
      if (req.method === 'POST' && m) {
        const body = JSON.parse(await readBody(req));
        if (!['non retenu', 'ouvert'].includes(body.status)) return json(res, 400, { error: 'Suite attendue depuis l\'écran : non retenu ou ouvert.' });
        if (!String(body.by || '').trim()) return json(res, 400, { error: 'Le nom de celui qui consigne la suite est obligatoire.' });
        if (body.status === 'non retenu' && !String(body.reason || '').trim()) return json(res, 400, { error: 'Une raison est obligatoire.' });
        const result = await settleFeedback(this.pool, { feedback: Number(m[1]), status: body.status, reason: body.status === 'non retenu' ? String(body.reason).trim() : undefined, by: String(body.by).trim() });
        void this.tick();
        return json(res, 200, result);
      }
      m = url.pathname.match(/^\/api\/journey\/([a-z0-9-]+(?:(?:@|%40)[a-z0-9-]+)?)\/replay$/);
      if (req.method === 'POST' && m) {
        const body = JSON.parse(await readBody(req));
        const result = await this.requestReplay(String(body.project || ''), decodeURIComponent(m[1]));
        void this.tick();
        return json(res, 202, result);
      }
      m = url.pathname.match(/^\/api\/proposal\/(\d+)\/decision$/);
      if (req.method === 'POST' && m) {
        const body = JSON.parse(await readBody(req));
        if (!['validated', 'rejected'].includes(body.decision)) return json(res, 400, { error: 'Décision attendue : validated ou rejected.' });
        if (!String(body.by || '').trim()) return json(res, 400, { error: 'Le nom de celui qui décide est obligatoire.' });
        if (!String(body.reason || '').trim()) return json(res, 400, { error: 'Une raison est obligatoire.' });
        const result = await decide(this.pool, Number(m[1]), body.decision, String(body.by).trim(), String(body.reason).trim());
        void this.tick();
        return json(res, 200, result);
      }
      json(res, 404, { error: 'Adresse inconnue.' });
    } catch (error) {
      json(res, error instanceof BenchError ? 400 : 500, { error: (error as Error).message });
    }
  };
}

/** Familles de critères du projet ; aucune quand il n'en déclare pas ou que son fichier est illisible. */
function familiesOf(contract: Contract) {
  try {
    return loadCriteria(contract)?.families ?? [];
  } catch (error) {
    console.error(`critères illisibles : ${(error as Error).message}`);
    return [];
  }
}

/** Corps de réponse sans les images d'affichage des rejeux, que l'écran ne lit pas ici. */
export function slimResponse(body: any): any {
  if (!body || !Array.isArray(body.runs)) return body;
  return { ...body, runs: body.runs.map(({ display, ...run }: any) => run) };
}

/** Numéros des rejeux cités par les réponses des changements lus. */
export function responseRuns(changes: { body?: { runs?: unknown } | null }[]): number[] {
  const out = new Set<number>();
  for (const c of changes) {
    const runs = c.body?.runs;
    if (!Array.isArray(runs)) continue;
    for (const r of runs) if (Number.isInteger(Number(r?.run)) && r?.run !== null && r?.run !== undefined) out.add(Number(r.run));
  }
  return [...out];
}

type OutcomeRow = { journey_id: number; outcome: string; n: number };

/**
 * Rejeux par parcours et par issue. Les rejeux de numéro inférieur au plus ancien rejeu ouvert sont finis : leur décompte est
 * gardé et ne s'augmente que de la tranche nouvellement finie ; le reste, quelques rejeux, se relit à chaque fois.
 */
export class OutcomeCounts {
  private settled = 0;
  private base = new Map<string, OutcomeRow>();

  async read(pool: pg.Pool): Promise<OutcomeRow[]> {
    const bound = await one<{ settled: number }>(
      pool,
      'select coalesce((select min(id) from run where finished_at is null) - 1, (select max(id) from run), 0)::int as settled',
    );
    const settled = bound?.settled ?? 0;
    if (settled < this.settled) {
      this.settled = 0;
      this.base.clear();
    }
    if (settled > this.settled) {
      const rows = await all<OutcomeRow>(
        pool,
        'select journey_id, outcome, count(*)::int as n from run where id > $1 and id <= $2 and outcome is not null group by journey_id, outcome',
        [this.settled, settled],
      );
      for (const r of rows) {
        const k = `${r.journey_id}|${r.outcome}`;
        const was = this.base.get(k);
        this.base.set(k, { journey_id: r.journey_id, outcome: r.outcome, n: (was?.n ?? 0) + r.n });
      }
      this.settled = settled;
    }
    const live = await all<OutcomeRow>(
      pool,
      'select journey_id, outcome, count(*)::int as n from run where id > $1 and outcome is not null group by journey_id, outcome',
      [this.settled],
    );
    const out = new Map([...this.base].map(([k, v]) => [k, { ...v }]));
    for (const r of live) {
      const k = `${r.journey_id}|${r.outcome}`;
      const was = out.get(k);
      out.set(k, { journey_id: r.journey_id, outcome: r.outcome, n: (was?.n ?? 0) + r.n });
    }
    return [...out.values()];
  }
}

/** Bornes de l'instantané : derniers changements, derniers rejeux, entrées de la boucle, durée de la frise. */
const changesShown = 120;
const runsShown = 600;
const loopSize = 150;
const timelineMs = 7 * 24 * 3600 * 1000;

/** Actions des agents : événements nommés et pas de leurs sessions ; `since`, paramètre de date de début, borne la lecture. */
function agentEvents(since: string): string {
  return `select e.at, e.actor as agent, e.kind, e.journey_name as journey, x.name as project from loop_event e left join project x on x.id = e.project_id
           where e.actor is not null and e.kind in ('session-opened', 'proposal', 'proposal-withdrawn', 'validation', 'rejection', 'feedback', 'replay-started')${since ? ` and e.at >= ${since}` : ''}
         union all
         select s.started_at, c.agent, 'action', c.journey_name, x.name from capture_step s join capture c on c.id = s.capture_id left join project x on x.id = c.project_id
           where c.origin = 'session' and c.agent is not null${since ? ` and s.started_at >= ${since} and (c.finished_at is null or c.finished_at >= ${since})` : ''}`;
}

/** Demandeur des rejeux demandés depuis l'écran. */
const screenRequester = 'écran';

const coupleOf = (journey: string, account: string | null) => (account ? `${journey}@${account}` : journey);

/** Dernière tâche de rejeu demandée par l'écran pour un parcours : état, raison d'un échec, rejeu produit. */
function screenRequest(row: any) {
  if (!row) return null;
  return { job: row.id, state: row.state, error: row.error, run: row.run_id, outcome: row.run_outcome, runError: row.run_error };
}

function slimProposal(p: any) {
  return {
    proposal: p.id,
    project: p.project ?? null,
    journey: p.journey_name,
    kind: p.kind,
    run: p.run_id ?? null,
    proposedBy: p.proposed_by,
    reason: p.reason,
    status: p.status,
    createdAt: p.created_at,
    decision: p.decision ? { decision: p.decision, by: p.validated_by, reason: p.decision_reason, at: p.decided_at } : null,
    withdrawal: p.withdrawn_by ? { by: p.withdrawn_by, at: p.withdrawn_at } : null,
  };
}

/** Fil des exécutions en direct : relayé tel quel depuis le banc, qui le tient en mémoire. */
function relayLive(req: http.IncomingMessage, res: http.ServerResponse) {
  const upstream = http.get({ host: listen, port: ports.mcp, path: '/live' }, (live) => {
    if (live.statusCode !== 200) {
      live.resume();
      return json(res, 503, { error: 'Banc injoignable.' });
    }
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
    live.pipe(res);
    live.on('end', () => res.end());
  });
  upstream.on('error', () => {
    if (!res.headersSent) json(res, 503, { error: 'Banc injoignable.' });
    else res.end();
  });
  req.on('close', () => upstream.destroy());
}

function json(res: http.ServerResponse, status: number, value: unknown) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(value));
}

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (c) => {
      data += c;
      if (data.length > 100000) req.destroy();
    });
    req.on('end', () => resolve(data));
    req.on('error', reject);
  });
}

export async function startScreen(port = ports.screen) {
  const screen = new Screen();
  await screen.refreshProbes();
  const server = http.createServer((req, res) => void screen.handle(req, res));
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, listen, resolve);
  });
  let busy = false;
  const loop = setInterval(async () => {
    if (busy) return;
    busy = true;
    try {
      await withTimeout(screen.tick(), 10000);
      screen.setLoop(screen.base.state === 'en marche' ? 'en marche' : 'lecture de la base en erreur');
    } catch (error) {
      screen.setLoop(/sans réponse/.test((error as Error).message) ? 'lecture de la base trop lente' : 'lecture de la base en erreur');
      if (/sans réponse/.test((error as Error).message)) screen.setBase('lecture trop lente');
      console.error(`rafraîchissement de l'écran en erreur : ${(error as Error).message}`);
    } finally {
      busy = false;
    }
  }, 400);
  const probes = setInterval(() => {
    void screen
      .refreshProbes()
      .catch(() => {})
      .finally(() => screen.pulse());
  }, 2000);
  const heartbeat = setInterval(() => {
    for (const c of (screen as any).clients as Set<http.ServerResponse>) c.write(': \n\n');
  }, 15000);
  const stop = async () => {
    clearInterval(loop);
    clearInterval(probes);
    clearInterval(heartbeat);
    server.close();
    await screen.pool.end().catch(() => {});
    await screen.reader.end().catch(() => {});
    process.exit(0);
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
  return { url: `http://${hostOf(listen)}:${port}/`, server };
}
