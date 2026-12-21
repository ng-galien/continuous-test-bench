import fs from 'node:fs';
import type pg from 'pg';
import { createRulesLoader, fileOf, limits, loadInvariants, loadProject, runTimeoutMs, type Contract } from './config.ts';
import { originalSourceOf } from './baseline-sources.ts';
import { hashOf, listSources, sourceDirOf, urlToSource } from './sources.ts';
import type { ServerLoaded, V8Function } from './coverage.ts';
import { executedLinesViaSourceMap, serverSourceMap, unmappedServerReason } from './sourcemap.ts';
import { unmappedBrowserScripts } from './step-trace.ts';
import { Browsers } from './browser.ts';
import { ServerCoverage } from './inspector.ts';
import { BenchSourceProvider } from './source-provider.ts';
import { BenchError, insertEvent, Slots } from './common.ts';
import { all, one } from './db.ts';
import { Live } from './live.ts';
import type { Project, Shared } from './project.ts';
import { loadAccounts } from './accounts.ts';
import { monitorApp } from './replay.ts';
import { onSourcesChanged, parallelReplays, startWatching } from './selection.ts';
import { closeSession } from './sessions.ts';
import * as state from './state.ts';
import { inspectorAddress } from './holder-run.ts';

/** Projet inscrit, tel que la table project le porte. */
export type ProjectRow = { id: number; name: string; dir: string };

/** Moteur d'un projet : son contrat, sa couverture serveur, sa surveillance ; les ressources communes viennent du banc. */
export function createProject(shared: Shared, row: ProjectRow): Project {
  const contract = loadProject(row.dir);
  if (contract.name !== row.name) throw new Error(`Le contrat de ${row.dir} nomme le projet ${contract.name}, inscrit sous le nom ${row.name}.`);
  loadAccounts({ contract });
  const getRules = createRulesLoader(contract);
  return {
    id: row.id,
    name: row.name,
    shared,
    pool: shared.pool,
    reader: shared.reader,
    browsers: shared.browsers,
    live: shared.live,
    contract,
    get rules() {
      return getRules();
    },
    invariants: loadInvariants(contract),
    rulesHash: '',
    invariantsHash: '',
    // Le porteur de mesure de l'application, quand il vit, tient la session d'inspecteur ; sinon le banc se joint à elle.
    server: new ServerCoverage(() => inspectorAddress(contract.name, contract.coverage.server?.address || '127.0.0.1:9229'), (url) => urlToSource(contract, url)?.side === 'server'),
    sources: new BenchSourceProvider(shared.pool, contract),
    status: { phase: 'au repos', since: new Date() },
    app: { reachable: false, since: new Date() },
    lastDownAt: 0,
    lastBrokenAt: 0,
    downWaiters: [],
    appFailure: null,
    active: new Map(),
    sessions: new Map(),
    accountSessions: new Map(),
    changeChain: Promise.resolve(),
    activitySeq: 0,
    queuedPaths: [],
    queuedAt: undefined,
    queuedOrigin: 'watch',
    changeRunning: false,
    carriedPaths: [],
    carriedChanges: [],
    blobContent: new Map(),
    responseWaiters: [],
  };
}

type LoadedSource = {
  connected: boolean;
  generation: number;
  startup?: Map<string, { source: string; lines: number[]; functions?: V8Function[] }> | null;
  inspectSources(wanted: (url: string) => boolean): Promise<{ generation: number; pid: number; scripts: { url: string; source: string }[] }> };

/**
 * Scripts serveur que le processus observé a chargés, attestés par leur source dans l'inspecteur : chemin → empreinte ;
 * avec les lignes exécutées à leur chargement quand le banc s'est joint avant le premier code du processus.
 */
export async function readServerLoaded(server: LoadedSource, contract: Contract): Promise<ServerLoaded> {
  const wanted = (url: string) => urlToSource(contract, url)?.side === 'server';
  const { generation, pid, scripts } = await server.inspectSources(wanted);
  const out: Record<string, string> = {};
  const unmapped: Record<string, string> = {};
  const serverFiles = listSources(contract).filter((p) => sourceDirOf(contract, p)?.side === 'server');
  for (const s of scripts) {
    const source = urlToSource(contract, s.url);
    if (source?.side !== 'server') continue;
    out[source.path] = hashOf(originalSourceOf(contract, source.path, s.source));
    const file = fileOf(contract, source.path);
    if (fs.existsSync(file) && s.source === fs.readFileSync(file, 'utf8')) continue;
    const reason = unmappedServerReason(contract, source.path, s.source, s.url, serverFiles);
    if (reason) unmapped[source.path] = reason;
  }
  const withUnmapped = Object.keys(unmapped).length ? { unmapped } : {};
  if (!server.startup || server.generation !== generation) return { generation, pid, scripts: out, ...withUnmapped };
  const startup: Record<string, number[]> = {};
  for (const [url, measured] of server.startup) {
    const source = urlToSource(contract, url);
    if (source?.side === 'server' && !unmapped[source.path] && out[source.path] === hashOf(originalSourceOf(contract, source.path, measured.source))) {
      // Module transpilé : les lignes du chargement se lisent par sa carte de sources, sur le fichier d'origine.
      const map = measured.functions ? serverSourceMap(measured.source, url) : null;
      const mapped = map ? executedLinesViaSourceMap(measured.source, measured.functions!, map, contract, 'server', url).get(source.path) : undefined;
      startup[source.path] = map ? (mapped?.lines ?? []) : measured.lines;
    }
  }
  return { generation, pid, scripts: out, startup, ...withUnmapped };
}

/** Banc : les ressources communes et un moteur par projet inscrit. */
export class Bench {
  shared: Shared;
  projects = new Map<string, Project>();
  startedAt = new Date();
  private watching = new Map<string, { close(): void }>();
  private failed = new Map<string, string>();
  /** Scripts serveur chargés, par projet, et l'état de l'inspecteur (génération, scripts analysés) qui les a donnés. */
  serverLoaded = new Map<string, { key: string; value: ServerLoaded | null; failedAt?: number }>();

  constructor(pool: pg.Pool, reader: pg.Pool) {
    this.shared = { pool, reader, browsers: new Browsers(), live: new Live(), projects: this.projects, slots: new Slots(parallelReplays), publish: () => this.publish() };
  }

  /** Accorde les moteurs aux projets inscrits : démarre les nouveaux, arrête les retirés. */
  async reconcile(): Promise<void> {
    const rows = await all<ProjectRow>(this.shared.pool, 'select id, name, dir from project where dir is not null and retired_at is null order by id');
    for (const [name, p] of this.projects) if (!rows.some((r) => r.id === p.id && r.dir === p.contract.dir)) await this.stop(name);
    for (const row of rows) {
      if (this.projects.has(row.name)) continue;
      await this.start(row).then(
        () => this.failed.delete(row.name),
        (error) => {
          const message = (error as Error).message;
          if (this.failed.get(row.name) !== message) console.error(`${row.name} : moteur non démarré : ${message}`);
          this.failed.set(row.name, message);
        },
      );
    }
  }

  private async start(row: ProjectRow) {
    const p = createProject(this.shared, row);
    const { drift, closedRuns } = await state.init(p);
    this.projects.set(p.name, p);
    this.watching.set(p.name, startWatching(p));
    await monitorApp(p).catch(() => {});
    await state.event(p, 'project-started', { detail: { dir: row.dir } });
    await this.publish();
    if (closedRuns.length) console.log(`${p.name} : exécutions closes au démarrage (interrompues) : ${closedRuns.join(', ')}`);
    console.log(`${p.name} : moteur prêt (${row.dir})`);
    if (!drift.length) return;
    console.log(`${p.name} : sources changées pendant l'arrêt du banc : ${drift.join(', ')}`);
    const startedAt = new Date();
    void (async () => {
      const deadline = Date.now() + 20000;
      while (!p.app.reachable && Date.now() < deadline) {
        await monitorApp(p).catch(() => {});
        await new Promise((r) => setTimeout(r, 200));
      }
      onSourcesChanged(p, drift, startedAt, 'startup');
    })();
  }

  private async stop(name: string) {
    const p = this.projects.get(name);
    if (!p) return;
    this.watching.get(name)?.close();
    this.watching.delete(name);
    this.projects.delete(name);
    this.serverLoaded.delete(name);
    await shutdownProject(p);
    await insertEvent(this.shared.pool, p.id, 'project-stopped', {}).catch(() => {});
    await this.publish();
    console.log(`${name} : moteur arrêté`);
  }

  /** Projet d'un appel : nommé, ou le seul inscrit ; sinon refus avec la liste des projets. */
  pick(name?: string): Project {
    if (name !== undefined) {
      const p = this.projects.get(name);
      if (!p) throw new BenchError(`Projet inconnu : ${name}. Projets inscrits : ${this.names()}.`);
      return p;
    }
    if (this.projects.size === 1) return [...this.projects.values()][0];
    throw new BenchError(this.projects.size ? `Plusieurs projets inscrits : donnez project, parmi ${this.names()}.` : 'Aucun projet inscrit : ctb project add <dossier>.');
  }

  names() {
    return [...this.projects.keys()].join(', ') || 'aucun';
  }

  /** Projet qui porte une ligne de la base (exécution, écart, proposition, changement) ; `name`, s'il est donné, doit concorder. */
  async owner(table: 'run' | 'proposal' | 'code_change' | 'deviation', id: number, name?: string): Promise<Project> {
    const sql =
      table === 'deviation'
        ? 'select p.name from deviation d join run r on r.id = d.run_id join project p on p.id = r.project_id where d.id = $1'
        : `select p.name from ${table} t join project p on p.id = t.project_id where t.id = $1`;
    const row = await one<{ name: string }>(this.shared.pool, sql, [id]);
    const labels = { run: 'Exécution', proposal: 'Proposition', code_change: 'Changement', deviation: 'Écart' } as const;
    if (!row) throw new BenchError(`${labels[table]} inconnu${table === 'proposal' ? 'e' : ''} : ${id}.`);
    if (name !== undefined && name !== row.name) throw new BenchError(`${labels[table]} ${id} : projet ${row.name}, pas ${name}.`);
    const p = this.projects.get(row.name);
    if (!p) throw new BenchError(`${labels[table]} ${id} : projet ${row.name}, non inscrit.`);
    return p;
  }

  /** Projet d'une session ouverte ; `name`, s'il est donné, doit concorder. */
  ofSession(id: string, name?: string): Project {
    for (const p of this.projects.values()) {
      if (!p.sessions.has(id)) continue;
      if (name !== undefined && name !== p.name) throw new BenchError(`Session ${id} : projet ${p.name}, pas ${name}.`);
      return p;
    }
    throw new BenchError(`Session inconnue ou fermée : ${id}.`);
  }

  state() {
    const projects = [...this.projects.values()].map((p) => state.state(p));
    const busy = projects.filter((p) => p.phase !== 'au repos');
    return {
      phase: busy.length ? busy.map((p) => (projects.length > 1 ? `${p.project} : ${p.phase}` : p.phase)).join(' ; ') : 'au repos',
      since: busy.length ? busy.map((p) => p.since).sort((x, y) => +x - +y)[0] : (projects.map((p) => p.since).sort((x, y) => +y - +x)[0] ?? this.startedAt),
      activeRuns: projects.flatMap((p) => p.activeRuns),
      sessions: projects.flatMap((p) => p.sessions),
      projects,
    };
  }

  private publishing: Promise<void> = Promise.resolve();
  private queued: Promise<void> | null = null;

  /** Publie l'état ; une écriture à la fois, les demandes reçues pendant une écriture partagent la suivante. */
  publish(): Promise<void> {
    if (!this.queued) {
      this.queued = this.publishing.then(() => {
        this.queued = null;
        return this.writeState();
      });
      this.publishing = this.queued;
    }
    return this.queued;
  }

  private async writeState(): Promise<void> {
    const s = this.state();
    const apps = s.projects.map((p) => p.app);
    await this.shared.pool
      .query(
        `insert into bench_state (id, phase, phase_since, active_runs, app_reachable, app_since, app_pid, sessions, bench_since, projects, updated_at)
         values (1, $1, $2, $3, $4, $5, $6, $7, $8, $9, now())
         on conflict (id) do update set phase = excluded.phase, phase_since = excluded.phase_since, active_runs = excluded.active_runs,
           app_reachable = excluded.app_reachable, app_since = excluded.app_since, app_pid = excluded.app_pid,
           sessions = excluded.sessions, bench_since = excluded.bench_since, projects = excluded.projects, updated_at = now()`,
        [
          s.phase,
          s.since,
          JSON.stringify(s.activeRuns),
          apps.every((a) => a.reachable),
          apps.map((a) => a.since).sort((x, y) => +y - +x)[0] ?? this.startedAt,
          apps.length === 1 ? (apps[0].pid ?? null) : null,
          JSON.stringify(s.sessions),
          this.startedAt,
          JSON.stringify(
            s.projects.map(({ activeRuns, sessions, ...p }) => ({ ...p, activeRuns: activeRuns.length, sessions: sessions.length, serverLoaded: this.serverLoaded.get(p.project)?.value ?? null, unmappedBrowser: unmappedBrowserScripts(p.project) })),
          ),
        ],
      )
      .catch(() => {});
  }

  /** Surveillance d'une seconde : instance de chaque projet, puis inscriptions. */
  async monitor(): Promise<void> {
    await Promise.all([...this.projects.values()].map((p) => monitorApp(p).catch(() => {})));
    if ((await Promise.all([...this.projects.values()].map((p) => this.refreshServerLoaded(p)))).some(Boolean)) await this.publish();
    await this.reconcile();
  }

  /** Relit les scripts serveur chargés quand l'inspecteur a changé de génération ou analysé d'autres scripts ; rend vrai si la valeur publiée change. */
  async refreshServerLoaded(
    p: Pick<Project, 'name' | 'contract'> & { app?: { reachable: boolean }; server: LoadedSource & { parsed: Map<string, number>; startupPending?: boolean; settleStartup?(): Promise<void> } },
  ): Promise<boolean> {
    const known = this.serverLoaded.get(p.name);
    if (!p.server.connected) {
      if (!known?.value) return false;
      this.serverLoaded.set(p.name, { key: '', value: null });
      return true;
    }
    // Le chargement est fini quand l'application répond à sa route de santé : sa couverture se prend alors.
    if (p.server.startupPending && p.app?.reachable) await p.server.settleStartup?.().catch(() => {});
    const key = `${p.server.generation}:${p.server.parsed.size}:${p.server.startup ? 'startup' : ''}`;
    if (known?.key === key || (known?.failedAt && Date.now() - known.failedAt < 5000)) return false;
    try {
      const value = await readServerLoaded(p.server, p.contract);
      this.serverLoaded.set(p.name, { key, value });
      return JSON.stringify(value) !== JSON.stringify(known?.value ?? null);
    } catch {
      this.serverLoaded.set(p.name, { key: '', value: known?.value ?? null, failedAt: Date.now() });
      return false;
    }
  }

  async shutdown(): Promise<void> {
    for (const name of this.projects.keys()) this.watching.get(name)?.close();
    // Tous les projets à la fois : leurs rejeux s'arrêtent ensemble, dans le même délai.
    await Promise.all([...this.projects.values()].map((p) => shutdownProject(p)));
    this.projects.clear();
    await this.shared.browsers.close();
  }
}

/**
 * Attente, à l'arrêt, des rejeux qui s'arrêtent avant leur pas suivant et jouent leur remise en état : le pas en cours,
 * puis la remise en état, bornée comme un rejeu.
 */
export const stopGraceMs = () => Math.max(0, limits.stopTimeoutMs - 3000) + runTimeoutMs();

export async function shutdownProject(p: Project, graceMs = stopGraceMs()): Promise<void> {
  p.stopping = 'banc arrêté pendant le rejeu';
  const deadline = Date.now() + graceMs;
  while (p.active.size && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
  for (const [run] of p.active) {
    await p.pool
      .query(`update run set outcome = 'interrupted', error = 'banc arrêté pendant le rejeu', finished_at = now() where id = $1 and finished_at is null`, [run])
      .catch(() => {});
  }
  for (const id of [...p.sessions.keys()]) await closeSession(p, id, 'arrêt du banc').catch(() => {});
  p.server.close();
}
