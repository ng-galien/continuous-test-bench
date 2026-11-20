import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { Ajv } from 'ajv';
import { chromium, type Browser } from 'playwright';
import type pg from 'pg';
import { loadInvariants, loadRules, root, runDir, type Contract, type Invariants, type Rules } from './config.ts';
import { checkInvariants, compareStep, mask, type Deviation, type Measures, type Variables } from './compare.ts';
import type { StepCoverage } from './coverage.ts';
import { all, one, readOnlyQuery } from './db.ts';
import { actionSchema, actionTimeoutAfterCauseMs, describeAction, storeBlob, Tab, type Action, type StepResult } from './browser.ts';
import { ServerCoverage } from './inspector.ts';
import { BenchSourceProvider, type SourceProvider } from './source-provider.ts';
import { changedLines, functionIndex, hashOf, innermostFunction, listSources, significantLines, sourceDirOf } from './sources.ts';

export type JourneyDefinition = {
  name: string;
  title: string;
  variables: Record<string, { kind: 'unique'; prefix: string }>;
  actions: Action[];
};

const journeySchema = {
  type: 'object',
  required: ['name', 'title', 'variables', 'actions'],
  additionalProperties: false,
  properties: {
    name: { type: 'string', pattern: '^[a-z0-9][a-z0-9-]*$' },
    title: { type: 'string', minLength: 1 },
    variables: {
      type: 'object',
      additionalProperties: {
        type: 'object',
        required: ['kind', 'prefix'],
        additionalProperties: false,
        properties: { kind: { const: 'unique' }, prefix: { type: 'string', pattern: '^[a-z0-9-]+$' } },
      },
    },
    actions: { type: 'array', minItems: 1, items: actionSchema },
  },
};

const ajv = new Ajv({ allErrors: true });
export const validateAction = ajv.compile(actionSchema);
export const validateJourney = ajv.compile(journeySchema);

const appLog = () => path.join(runDir, 'app.log');

export function appLogSize(): number {
  try {
    return fs.statSync(appLog()).size;
  } catch {
    return 0;
  }
}

function appLogSince(offset: number): string {
  try {
    const fd = fs.openSync(appLog(), 'r');
    const size = fs.fstatSync(fd).size;
    const buffer = Buffer.alloc(Math.max(0, Math.min(size - offset, 65536)));
    fs.readSync(fd, buffer, 0, buffer.length, Math.max(offset, size - 65536));
    fs.closeSync(fd);
    return buffer.toString('utf8');
  } catch {
    return '';
  }
}

function appLogCrashed(offset: number): boolean {
  return /Failed running/.test(appLogSince(offset));
}

export function failureFromLog(text: string, rootDir = root): string | null {
  const lines = text.split('\n');
  const i = lines.findIndex((l) => /^\w*(Error|Exception)\b.*:/.test(l) || /^\w+Error: /.test(l));
  if (i < 0) {
    const stop = lines.find((l) => /Failed running/.test(l));
    return stop ? `processus arrêté sans erreur dans le journal (arrêt demandé par le code, process.exit par exemple) : ${stop.trim()}` : null;
  }
  const location = [...lines.slice(0, i)].reverse().find((l) => /:\d+$/.test(l.trim()));
  const where = location ? location.trim().replace(rootDir + '/', '') : null;
  return [where, lines[i].trim()].filter(Boolean).join('\n');
}

export function lastFailureFromLog(text: string, rootDir = root): string | null {
  const start = text.lastIndexOf("Restarting '");
  const segment = start < 0 ? text : text.slice(start);
  return /Failed running/.test(segment) ? failureFromLog(segment, rootDir) : null;
}

function appLogFailure(offset: number): string | null {
  return failureFromLog(appLogSince(offset));
}

const scriptExtensions = ['.js', '.mjs', '.cjs', '.ts', '.mts', '.cts'];
export const isScript = (rel: string) => scriptExtensions.some((e) => rel.endsWith(e));

export function functionName(index: ReturnType<typeof functionIndex>, line: number): string {
  return innermostFunction(index, line)?.name || '(niveau module)';
}

export function servedPath(contract: Contract, rel: string): string | null {
  for (const s of contract.sources) {
    if (s.side === 'browser' && s.urlPrefix && rel.startsWith(s.dir + '/')) return s.urlPrefix + rel.slice(s.dir.length + 1);
  }
  return null;
}

export function journeyTouched(
  c: { hash: string; lines: number[]; functions: { start: number; end: number }[] },
  f: { toHash: string | null; newChanged: number[] },
  delta: { oldChanged: number[]; oldInsertions: number[] } | null,
): boolean {
  const lines = new Set(c.lines);
  if (!delta) return f.newChanged.some((l) => lines.has(l));
  if (delta.oldChanged.some((l) => lines.has(l))) return true;
  return delta.oldInsertions.some((k) => c.functions.some((fn) => fn.start <= k && k + 1 <= fn.end));
}

export type Designation = { file: string; function: string; lines: number[]; pageErrors?: string[] };

export const notExecutedLabel = '(fichier chargé dans ce pas, non exécuté)';
export const deletedRequestedLabel = '(fichier supprimé, demandé dans ce pas)';
export const deletedLabel = '(fichier supprimé)';

const causeFacts: Record<string, string> = {
  [notExecutedLabel]: 'script chargé par la page sans s\'exécuter',
  [deletedRequestedLabel]: 'fichier supprimé, demandé par la page',
  [deletedLabel]: 'fichier supprimé',
};

export function summarizeFromCauses<G extends { ids: number[]; steps: number[]; firstAction: string; measure: string; kind: string; reference: unknown; observed: unknown; changedFunctions: any[] }>(
  runs: { journey: string; groups: G[] }[],
) {
  const causes = new Map<string, { file: string; fact: string; lines: number[]; pageErrors?: string[]; journeys: string[] }>();
  const perRun = runs.map(({ journey, groups }) => {
    const derived: G[] = [];
    const rest: G[] = [];
    for (const g of groups) {
      const found = g.changedFunctions.filter((f) => causeFacts[f.function]);
      if (!found.length) {
        rest.push(g);
        continue;
      }
      derived.push(g);
      for (const f of found) {
        const c = causes.get(f.file) || { file: f.file, fact: causeFacts[f.function], lines: f.lines, ...(f.pageErrors ? { pageErrors: f.pageErrors } : {}), journeys: [] as string[] };
        if (!c.journeys.includes(journey)) c.journeys.push(journey);
        causes.set(f.file, c);
      }
    }
    if (!derived.length) return { groups: rest };
    const ids = derived.flatMap((g) => g.ids).sort((a, b) => a - b);
    const byMeasure: Record<string, number> = {};
    for (const g of derived) byMeasure[g.measure] = (byMeasure[g.measure] || 0) + g.ids.length;
    const first = [...derived].sort((a, b) => Math.min(...a.steps) - Math.min(...b.steps) || a.ids[0] - b.ids[0])[0];
    const files = [...new Set(derived.flatMap((g) => g.changedFunctions.filter((f) => causeFacts[f.function]).map((f) => f.file)))];
    return {
      groups: rest,
      fromCause: {
        files,
        deviationCount: ids.length,
        steps: [...new Set(derived.flatMap((g) => g.steps))].sort((a, b) => a - b),
        byMeasure,
        first: { step: Math.min(...first.steps), action: first.firstAction, measure: first.measure, kind: first.kind, reference: first.reference, observed: first.observed },
        ids,
      },
    };
  });
  const causeFiles = new Set(causes.keys());
  return {
    causes: [...causes.values()],
    perRun: perRun.map((r) => ({ ...r, groups: r.groups.map((g) => ({ ...g, changedFunctions: g.changedFunctions.filter((f) => !(causeFacts[f.function] && causeFiles.has(f.file))) })) })),
  };
}

export function changedFunctionsInStep(
  contract: Contract,
  coverage: StepCoverage,
  files: ChangedFile[],
  network: { path: string }[],
  consoleErrors: string[],
  contentOf: (f: ChangedFile) => string,
): Designation[] {
  const out: Designation[] = [];
  const requested = (url: string | null) => url !== null && network.some((n) => n.path.split('?')[0] === url);
  const pageErrors = consoleErrors.filter((m) => m.startsWith('pageerror:'));
  for (const f of files) {
    const url = servedPath(contract, f.path);
    if (f.standing && f.toHash && (!isScript(f.path) || f.side !== 'browser')) continue;
    if (!f.toHash) {
      if (requested(url)) out.push({ file: f.path, function: deletedRequestedLabel, lines: [] });
      else if (coverage[f.path] === undefined && url === null) out.push({ file: f.path, function: deletedLabel, lines: [] });
      continue;
    }
    if (!isScript(f.path)) {
      if (requested(url)) out.push({ file: f.path, function: '(fichier chargé dans ce pas)', lines: f.newChanged });
      continue;
    }
    const c = coverage[f.path];
    if (!c && f.side === 'browser' && requested(url) && pageErrors.length) {
      out.push({ file: f.path, function: notExecutedLabel, lines: f.newChanged, pageErrors });
      continue;
    }
    if (!c || c.hash !== f.toHash || f.standing) continue;
    const hit = f.newChanged.filter((l) => c.lines.includes(l));
    if (!hit.length) continue;
    const index = functionIndex(contentOf(f));
    const byFn = new Map<string, number[]>();
    for (const l of hit) {
      const name = functionName(index, l);
      byFn.set(name, [...(byFn.get(name) || []), l]);
    }
    for (const [fn, lines] of byFn) out.push({ file: f.path, function: fn, lines });
  }
  return out;
}

export function hoistCommonDesignations<G extends { changedFunctions: any[] }>(groupsByRun: G[][]) {
  const groups = groupsByRun.flat();
  if (groups.length < 2) return { inEveryGroup: [] as Designation[], groupsByRun };
  const key = (f: any) => `${f.file}\u0000${f.function}`;
  const common = groups[0].changedFunctions.filter((f) => groups.every((g) => g.changedFunctions.some((x) => key(x) === key(f))));
  if (!common.length) return { inEveryGroup: [] as Designation[], groupsByRun };
  const keys = new Set(common.map(key));
  const inEveryGroup = common.map(({ inEarlierStep, step, ...f }: any) => f as Designation);
  return { inEveryGroup, groupsByRun: groupsByRun.map((gs) => gs.map((g) => ({ ...g, changedFunctions: g.changedFunctions.filter((f) => !keys.has(key(f))) }))) };
}

export function resolveCommit(ref: string, cwd = root): string | undefined {
  if (!/^[0-9a-f]{4,40}$/i.test(ref)) return undefined;
  try {
    return execFileSync('git', ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() || undefined;
  } catch {
    return undefined;
  }
}

export class BenchError extends Error {
  name = 'BenchError';
}

type ChangedFile = {
  path: string;
  side: 'server' | 'browser';
  fromHash: string | null;
  toHash: string | null;
  newChanged: number[];
  functions: string[];
  /** Fichier hors du changement courant qui diffère encore de la version vue par la référence : seule sa cause est désignée. */
  standing?: true;
};

type Session = {
  id: string;
  agent: string;
  journey: string;
  title: string;
  variables: Record<string, { kind: 'unique'; prefix: string }>;
  values: Variables;
  captureId: number;
  tab: Tab;
  browser: Browser;
  steps: StepResult[];
  startedAt: Date;
  lastActionAt: Date | null;
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const runTimeoutMs = Number(process.env.CTB_RUN_TIMEOUT_MS || 60000);
const stepTimeoutMs = Number(process.env.CTB_STEP_TIMEOUT_MS || 20000);

export function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`sans réponse après ${ms} ms`)), ms);
    promise.then(
      (v) => (clearTimeout(t), resolve(v)),
      (e) => (clearTimeout(t), reject(e)),
    );
  });
}

function substitute<T>(value: T, vars: Variables): T {
  return JSON.parse(JSON.stringify(value).replace(/\$\{([a-zA-Z0-9_]+)\}/g, (m, name) => (name in vars ? vars[name] : m)));
}

function placeholders<T>(value: T, vars: Variables): T {
  let text = JSON.stringify(value);
  for (const [name, v] of Object.entries(vars)) if (v) text = text.split(v).join('${' + name + '}');
  return JSON.parse(text);
}

function generateValues(variables: JourneyDefinition['variables']): Variables {
  const out: Variables = {};
  for (const [name, spec] of Object.entries(variables)) out[name] = `${spec.prefix}-${crypto.randomBytes(4).toString('hex')}`;
  return out;
}

type RunDeviation = { id?: number; step: number; action: string; measure: string; class: string; kind: string; reference: unknown; observed: unknown; traceId: string; changedFunctions: unknown[] };

export function groupDeviations(deviations: RunDeviation[]) {
  const groups: any[] = [];
  for (const d of deviations) {
    const key = JSON.stringify([d.measure, d.class, d.kind, d.reference, d.observed]);
    const g = groups.find((x) => x.key === key);
    if (g) {
      g.ids.push(d.id);
      g.steps.push(d.step);
      g.traceIds.push(d.traceId);
      for (const f of d.changedFunctions as any[]) if (!g.changedFunctions.some((x: any) => x.file === f.file && x.function === f.function)) g.changedFunctions.push(f);
    } else {
      groups.push({ key, ids: [d.id], steps: [d.step], firstAction: d.action, measure: d.measure, class: d.class, kind: d.kind, reference: d.reference, observed: d.observed, traceIds: [d.traceId], changedFunctions: [...(d.changedFunctions as any[])] });
    }
  }
  return groups.map(({ key, ...g }) => g);
}

export function summarizeStep(step: StepResult, breaches: Deviation[]) {
  return {
    action: describeAction(step.action),
    outcome: step.outcome,
    error: step.error,
    url: step.measures.url,
    aria: step.measures.aria,
    network: step.measures.network.filter((n) => n.type !== 'stylesheet').map((n) => `${n.method} ${n.path} → ${n.failure || n.status} (${n.durationMs} ms)`),
    console: step.measures.console,
    pageHeight: step.measures.pageHeight,
    durationMs: step.durationMs,
    traceId: step.traceId,
    breaches,
    ...(step.warnings.length ? { warnings: step.warnings } : {}),
    executed: Object.fromEntries(Object.entries(step.coverage).map(([file, c]) => [file, c.functions.map((f) => f.name)])),
  };
}

export class Bench {
  pool: pg.Pool;
  reader: pg.Pool;
  contract: Contract;
  rules: Rules;
  invariants: Invariants;
  rulesHash = '';
  invariantsHash = '';
  server: ServerCoverage;
  private headless: Browser | undefined;
  private sessions = new Map<string, Session>();
  private chain: Promise<unknown> = Promise.resolve();
  private changeChain: Promise<unknown> = Promise.resolve();
  private responseWaiters: (() => void)[] = [];
  status: { phase: string; since: Date } = { phase: 'au repos', since: new Date() };
  app: { reachable: boolean; since: Date } = { reachable: false, since: new Date() };
  private lastDownAt = 0;
  private downWaiters: (() => void)[] = [];
  appFailure: { message: string; cause: string | null; at: Date } | null = null;
  active = new Map<number, { journey: string; trigger: string; startedAt: Date; step: number; steps: number; by: string | null }>();
  startedAt = new Date();
  private activitySeq = 0;
  private queuedPaths: string[] = [];
  private queuedAt: Date | undefined;
  private queuedOrigin: 'watch' | 'startup' = 'watch';
  private changeRunning = false;
  private carriedPaths: string[] = [];
  private carriedChanges: number[] = [];

  sources: SourceProvider;

  constructor(pool: pg.Pool, reader: pg.Pool, contract: Contract, sources?: SourceProvider) {
    this.pool = pool;
    this.reader = reader;
    this.contract = contract;
    this.sources = sources ?? new BenchSourceProvider(pool, contract);
    this.rules = loadRules(contract);
    this.invariants = loadInvariants(contract);
    this.server = new ServerCoverage(contract.coverage.server?.address || '127.0.0.1:9229');
  }

  lock = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = this.chain.then(fn, fn);
    this.chain = next.catch(() => {});
    return next;
  };

  async init(): Promise<{ drift: string[]; closedRuns: number[] }> {
    this.rulesHash = await this.storeRuleset('rules', this.rules);
    this.invariantsHash = await this.storeRuleset('invariants', this.invariants);
    const closed = await all<{ id: number; journey_id: number }>(
      this.pool,
      `update run set outcome = 'interrupted', error = 'banc arrêté pendant le rejeu', finished_at = now() where finished_at is null returning id, journey_id`,
    );
    for (const r of closed) await this.event('replay-finished', { run: r.id, detail: { outcome: 'interrupted', error: 'banc arrêté pendant le rejeu' } });
    const heads = new Map((await all<{ path: string; hash: string }>(this.pool, 'select path, hash from source_head')).map((h) => [h.path, h.hash]));
    const onDisk = listSources(this.contract);
    const drift: string[] = [];
    for (const rel of onDisk) {
      const content = fs.readFileSync(path.join(root, rel), 'utf8');
      const hash = await storeBlob(this.pool, rel, content);
      if (!heads.size) {
        await this.pool.query('insert into source_head (path, hash) values ($1, $2) on conflict (path) do nothing', [rel, hash]);
      } else if (heads.get(rel) !== hash) {
        drift.push(rel);
      }
    }
    for (const rel of heads.keys()) {
      if (onDisk.includes(rel)) continue;
      if (fs.existsSync(path.join(root, rel)) || !sourceDirOf(this.contract, rel)) await this.pool.query('delete from source_head where path = $1', [rel]);
      else drift.push(rel);
    }
    const last = await one<{ change_id: number; body: any }>(this.pool, 'select change_id, body from response order by change_id desc limit 1');
    if (last?.body?.interrupted) {
      const carried = await all<{ id: number; files: { path: string }[] }>(
        this.pool,
        `select id, files from code_change where id = $1 or id in (select (jsonb_array_elements_text(includes))::int from code_change where id = $1)`,
        [last.change_id],
      );
      this.carriedChanges = carried.map((c) => c.id).sort((a, b) => a - b);
      this.carriedPaths = [...new Set(carried.flatMap((c) => c.files.map((f) => f.path)))];
      for (const p of this.carriedPaths) if (!drift.includes(p)) drift.push(p);
    }
    return { drift, closedRuns: closed.map((r) => r.id) };
  }

  private async storeRuleset(kind: string, content: unknown): Promise<string> {
    const hash = hashOf(JSON.stringify(content));
    await this.pool.query('insert into ruleset (hash, kind, content) values ($1, $2, $3) on conflict do nothing', [hash, kind, content]);
    return hash;
  }

  async event(kind: string, fields: { change?: number; run?: number; proposal?: number; journey?: string; actor?: string; detail?: unknown }) {
    await this.pool.query(
      'insert into loop_event (kind, change_id, run_id, proposal_id, journey_name, actor, detail) values ($1, $2, $3, $4, $5, $6, $7)',
      [kind, fields.change ?? null, fields.run ?? null, fields.proposal ?? null, fields.journey ?? null, fields.actor ?? null, fields.detail ?? {}],
    );
  }

  private headed: Browser | undefined;
  private blobContent = new Map<string, string>();

  private async headedBrowser(): Promise<Browser> {
    if (!this.headed || !this.headed.isConnected()) this.headed = await chromium.launch({ headless: process.env.CTB_HEADLESS_SESSIONS === '1' });
    return this.headed;
  }

  private async headlessBrowser(): Promise<Browser> {
    if (!this.headless || !this.headless.isConnected()) this.headless = await chromium.launch({ headless: true });
    return this.headless;
  }

  private async journey(name: string) {
    return one<{ id: number; name: string; title: string; definition: JourneyDefinition }>(this.pool, 'select * from journey where name = $1', [name]);
  }

  private async activeReference(journeyId: number) {
    return one<{ id: number; capture_id: number; selection_capture_id: number }>(
      this.pool,
      'select id, capture_id, selection_capture_id from reference where journey_id = $1 and replaced_at is null',
      [journeyId],
    );
  }

  async listJourneys() {
    return all(
      this.pool,
      `select j.name, j.title, jsonb_array_length(j.definition->'actions') as steps, r.id as reference, r.created_at as reference_since,
              v.validated_by, (select count(*) from proposal p where p.journey_name = j.name and p.status = 'pending')::int as pending_proposals,
              case when r.id is null then null else jsonb_build_object('capture', c.id, 'run', run.id, 'at', c.finished_at) end as seen_by_reference
         from journey j left join reference r on r.journey_id = j.id and r.replaced_at is null
         left join validation v on v.id = r.validation_id
         left join capture c on c.id = r.selection_capture_id
         left join run on run.capture_id = c.id order by j.name`,
    );
  }

  async openSession(input: { journey: string; agent: string; title?: string; variables?: JourneyDefinition['variables'] }) {
    if (!input.agent?.trim()) throw new BenchError('Le nom de l\'agent est obligatoire.');
    if (!/^[a-z0-9][a-z0-9-]*$/.test(input.journey)) throw new BenchError('Nom de parcours invalide : minuscules, chiffres et tirets.');
    const existing = await this.journey(input.journey);
    const title = input.title || existing?.title;
    if (!title) throw new BenchError('Nouveau parcours : donnez un titre.');
    const variables = input.variables || existing?.definition.variables || {};
    const values = generateValues(variables);
    const browser = await this.headedBrowser();
    const tab = await Tab.open(browser);
    const capture = await one<{ id: number }>(
      this.pool,
      `insert into capture (journey_id, journey_name, origin, agent, variables, rules_hash) values ($1, $2, 'session', $3, $4, $5) returning id`,
      [existing?.id ?? null, input.journey, input.agent, values, this.rulesHash],
    );
    const id = crypto.randomBytes(6).toString('hex');
    this.sessions.set(id, { id, agent: input.agent, journey: input.journey, title, variables, values, captureId: capture!.id, tab, browser, steps: [], startedAt: new Date(), lastActionAt: null });
    await this.event('session-opened', { journey: input.journey, actor: input.agent, detail: { session: id, capture: capture!.id } });
    await this.publishState();
    return {
      session: id,
      journey: input.journey,
      existingReference: Boolean(existing),
      variables: values,
      hint: 'Écrivez ${nom} dans les actions pour une variable du parcours ; le banc la remplace à chaque exécution.',
    };
  }

  private session(id: string): Session {
    const s = this.sessions.get(id);
    if (!s) throw new BenchError(`Session inconnue ou fermée : ${id}.`);
    return s;
  }

  async act(sessionId: string, rawAction: unknown) {
    const s = this.session(sessionId);
    if (!validateAction(rawAction)) {
      throw new BenchError(
        'Action refusée : une action sémantique est attendue, avec une seule clé parmi goto, click {role, name}, fill {label, value}, ' +
          `select {label, option}, press {key, label?} ; aucune coordonnée n'est acceptée. Reçu : ${JSON.stringify(rawAction)}`,
      );
    }
    const recorded = placeholders(rawAction as Action, s.values);
    const step = await s.tab.step({ action: substitute(recorded, s.values), contract: this.contract, pool: this.pool, server: this.server, lock: this.lock });
    step.action = recorded;
    const breaches = checkInvariants(step.measures, this.invariants);
    const ordinal = s.steps.length + 1;
    if (step.outcome === 'done') {
      s.steps.push(step);
      await this.saveStep(s.captureId, ordinal, step, breaches);
    }
    s.lastActionAt = new Date();
    await this.publishState();
    return {
      step: step.outcome === 'done' ? ordinal : null,
      recorded: step.outcome === 'done',
      ...summarizeStep(step, breaches),
      ...(step.outcome === 'failed' ? { note: "Action impossible : le pas n'est pas enregistré ; la page est dans l'état observé." } : {}),
    };
  }

  async observe(sessionId: string) {
    const s = this.session(sessionId);
    const m = await s.tab.measure();
    return { url: m.url, aria: m.aria, pageHeight: m.pageHeight, steps: s.steps.length };
  }

  async closeSession(sessionId: string, reason: 'fermée' | 'proposée' | 'arrêt du banc' = 'fermée') {
    const s = this.session(sessionId);
    this.sessions.delete(sessionId);
    await s.tab.close();
    await this.pool.query('update capture set finished_at = now() where id = $1', [s.captureId]);
    await this.event('session-closed', { journey: s.journey, actor: s.agent, detail: { session: sessionId, capture: s.captureId, steps: s.steps.length, reason } });
    await this.publishState();
    return { closed: sessionId };
  }

  private async saveStep(captureId: number, ordinal: number, step: StepResult, breaches: Deviation[]) {
    await this.pool.query(
      `insert into capture_step (capture_id, ordinal, action, outcome, error, measures, breaches, coverage, trace_id, started_at, duration_ms)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
      [captureId, ordinal, step.action, step.outcome, step.error, step.measures, JSON.stringify(breaches), step.coverage, step.traceId, step.startedAt, step.durationMs],
    );
  }

  async proposeReference(sessionId: string, agent: string, reason: string) {
    const s = this.session(sessionId);
    if (!reason?.trim()) throw new BenchError('Une raison est obligatoire.');
    if (!s.steps.length) throw new BenchError('La session ne contient aucun pas réussi.');
    const definition: JourneyDefinition = { name: s.journey, title: s.title, variables: s.variables, actions: s.steps.map((st) => st.action) };
    if (!validateJourney(definition)) throw new BenchError(`Parcours invalide : ${ajv.errorsText(validateJourney.errors)}`);
    const proposal = await one<{ id: number }>(
      this.pool,
      `insert into proposal (journey_name, kind, capture_id, proposed_by, reason, definition) values ($1, 'reference', $2, $3, $4, $5) returning id`,
      [s.journey, s.captureId, agent || s.agent, reason, definition],
    );
    await this.event('proposal', { proposal: proposal!.id, journey: s.journey, actor: agent || s.agent, detail: { kind: 'reference', steps: s.steps.length } });
    await this.closeSession(sessionId, 'proposée');
    return {
      proposal: proposal!.id,
      status: 'pending',
      steps: definition.actions.map(describeAction),
      validation: `En attente de l'autorité : ctb validate ${proposal!.id} --by "<nom>" --reason "<raison>" (geste hors des outils des agents).`,
    };
  }

  async replay(
    journeyName: string,
    trigger: 'change' | 'agent',
    options: { change?: { id: number; files: ChangedFile[] }; by?: string; shouldAbort?: () => string | null } = {},
  ) {
    const journey = await this.journey(journeyName);
    if (!journey) throw new BenchError(`Parcours inconnu : ${journeyName}.`);
    const reference = await this.activeReference(journey.id);
    if (!reference) throw new BenchError(`Le parcours ${journeyName} n'a pas de référence validée.`);
    const refCapture = await one<{ variables: Variables }>(this.pool, 'select variables from capture where id = $1', [reference.capture_id]);
    const refSteps = await all<{ ordinal: number; action: Action; measures: Measures; trace_id: string }>(
      this.pool,
      'select ordinal, action, measures, trace_id from capture_step where capture_id = $1 and ordinal > 0 order by ordinal',
      [reference.capture_id],
    );
    const values = generateValues(journey.definition.variables);
    const capture = await one<{ id: number }>(
      this.pool,
      `insert into capture (journey_id, journey_name, origin, agent, variables, rules_hash) values ($1, $2, 'run', $3, $4, $5) returning id`,
      [journey.id, journeyName, options.by ?? null, values, this.rulesHash],
    );
    const run = await one<{ id: number }>(
      this.pool,
      `insert into run (journey_id, reference_id, capture_id, change_id, trigger, requested_by) values ($1, $2, $3, $4, $5, $6) returning id`,
      [journey.id, reference.id, capture!.id, options.change?.id ?? null, trigger, options.by ?? null],
    );
    await this.event('replay-started', { run: run!.id, change: options.change?.id, journey: journeyName, actor: options.by });
    if (trigger === 'agent' && !this.changeRunning) this.setPhase(`rejeu de ${journeyName} demandé par ${options.by || 'un agent'}`);
    this.active.set(run!.id, { journey: journeyName, trigger, startedAt: new Date(), step: 0, steps: refSteps.length, by: options.by ?? null });
    await this.publishState();
    const browser = await this.headlessBrowser();
    const tab = await Tab.open(browser);
    const deadline = Date.now() + runTimeoutMs;
    let error: string | null = null;
    const deviations: (Deviation & { id?: number; step: number; action: string; traceId: string; changedFunctions: unknown[] })[] = [];
    const volatile: { step: number; measure: string; rules: string[]; reference: string; observed: string }[] = [];
    const executed: StepCoverage[] = [];
    let outcome: 'clean' | 'deviations' | 'failed' | 'interrupted' | 'error' = 'clean';
    const earlierChanged: { file: string; function: string; lines: number[]; step: number }[] = [];
    const notExecuted: string[] = [];
    try {
      if (!this.app.reachable) {
        outcome = 'error';
        error = `application injoignable (${this.contract.baseUrl}${this.contract.health}) au début du rejeu`;
      }
      for (const ref of outcome === 'error' ? [] : refSteps) {
        const abort = options.shouldAbort?.();
        if (abort) {
          outcome = 'interrupted';
          error = abort;
          break;
        }
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          outcome = 'error';
          error = `délai limite du rejeu dépassé (${runTimeoutMs} ms) avant le pas ${ref.ordinal}`;
          break;
        }
        this.active.get(run!.id)!.step = ref.ordinal;
        void this.publishState();
        const stepStart = Date.now();
        let down: () => void = () => {};
        const appDown = new Promise<'down'>((resolve) => {
          down = () => resolve('down');
          this.downWaiters.push(down);
        });
        const step = await Promise.race([
          withTimeout(
            tab.step({
              action: substitute(ref.action, values),
              contract: this.contract,
              pool: this.pool,
              server: this.server,
              lock: this.lock,
              ...(earlierChanged.some((e) => causeFacts[e.function]) ? { actionTimeoutMs: actionTimeoutAfterCauseMs } : {}),
            }),
            Math.min(remaining, stepTimeoutMs),
          ),
          appDown,
        ]).catch((e: Error) => {
          error = /^sans réponse après/.test(e.message)
            ? remaining < stepTimeoutMs
              ? `délai limite du rejeu dépassé (${runTimeoutMs} ms) pendant le pas ${ref.ordinal} (${describeAction(ref.action)})`
              : `délai limite du pas dépassé (${stepTimeoutMs} ms) au pas ${ref.ordinal} (${describeAction(ref.action)})`
            : `pas ${ref.ordinal} (${describeAction(ref.action)}) : ${e.message}`;
          return null;
        });
        this.downWaiters = this.downWaiters.filter((w) => w !== down);
        if (!step) {
          outcome = 'error';
          break;
        }
        if (step === 'down' || !this.app.reachable || this.lastDownAt >= stepStart) {
          outcome = 'error';
          error = `application injoignable (${this.contract.baseUrl}${this.contract.health}) pendant le pas ${ref.ordinal} (${describeAction(ref.action)})`;
          break;
        }
        const late = options.shouldAbort?.();
        if (late) {
          outcome = 'interrupted';
          error = late;
          break;
        }
        step.action = ref.action;
        const breaches = checkInvariants(step.measures, this.invariants);
        await this.saveStep(capture!.id, ref.ordinal, step, breaches);
        executed.push(step.coverage);
        const inStep = options.change ? this.changedFunctionsIn(step.coverage, options.change.files, step.measures.network, step.measures.console) : [];
        for (const f of inStep) if (f.function === notExecutedLabel && !notExecuted.includes(f.file)) notExecuted.push(f.file);
        const earlier = earlierChanged.filter((e) => !inStep.some((f) => f.file === e.file && f.function === e.function));
        const changedFunctions = [...inStep, ...earlier.map((e) => ({ ...e, inEarlierStep: e.step }))];
        for (const f of inStep) if (!earlierChanged.some((e) => e.file === f.file && e.function === f.function)) earlierChanged.push({ ...f, step: ref.ordinal });
        const base = { step: ref.ordinal, action: describeAction(ref.action), traceId: step.traceId, changedFunctions };
        if (step.outcome === 'failed') {
          deviations.push({ ...base, measure: 'action', class: 'strict', kind: 'impossible', reference: describeAction(ref.action), observed: step.error });
          outcome = 'failed';
          break;
        }
        const comparison = compareStep(ref.measures, step.measures, this.rules, refCapture!.variables, values);
        for (const d of [...comparison.deviations, ...breaches]) deviations.push({ ...base, ...d });
        for (const v of comparison.volatileIgnored) volatile.push({ step: ref.ordinal, ...v });
        await this.pool.query('insert into run_step (run_id, ordinal, volatile_ignored) values ($1, $2, $3)', [
          run!.id,
          ref.ordinal,
          JSON.stringify(comparison.volatileIgnored),
        ]);
      }
    } finally {
      this.active.delete(run!.id);
      if (trigger === 'agent' && !this.changeRunning) this.status = { phase: this.active.size ? this.status.phase : 'au repos', since: new Date() };
      await withTimeout(tab.close(), 3000).catch(() => {});
      await this.publishState();
    }
    if (outcome === 'interrupted' || outcome === 'error') {
      deviations.length = 0;
      volatile.length = 0;
    }
    if (outcome === 'clean' && deviations.length) outcome = 'deviations';
    for (const d of deviations) {
      const row = await one<{ id: number }>(
        this.pool,
        `insert into deviation (run_id, ordinal, measure, class, kind, reference, observed, trace_id, changed_functions)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9) returning id`,
        [run!.id, d.step, d.measure, d.class, d.kind, JSON.stringify(d.reference), JSON.stringify(d.observed), d.traceId, JSON.stringify(d.changedFunctions)],
      );
      d.id = row!.id;
    }
    await this.pool.query('update run set outcome = $2, error = $3, finished_at = now() where id = $1', [run!.id, outcome, error]);
    await this.pool.query('update capture set finished_at = now() where id = $1', [capture!.id]);
    if (outcome === 'clean') await this.pool.query('update reference set selection_capture_id = $2 where id = $1', [reference.id, capture!.id]);
    await this.event('replay-finished', { run: run!.id, change: options.change?.id, journey: journeyName, detail: { outcome, deviations: deviations.length, error } });
    return {
      run: run!.id,
      journey: journeyName,
      outcome,
      ...(error ? { error } : {}),
      deviations: deviations.map((d) => ({
        id: d.id,
        step: d.step,
        action: d.action,
        measure: d.measure,
        class: d.class,
        kind: d.kind,
        reference: d.reference,
        observed: d.observed,
        traceId: d.traceId,
        changedFunctions: d.changedFunctions,
      })),
      volatileIgnored: volatile,
      executed,
      notExecuted,
    };
  }

  private changedFunctionsIn(coverage: StepCoverage, files: ChangedFile[], network: { path: string }[] = [], consoleErrors: string[] = []) {
    return changedFunctionsInStep(this.contract, coverage, files, network, consoleErrors, (f) => this.blobContent.get(f.toHash!) ?? fs.readFileSync(path.join(root, f.path), 'utf8'));
  }

  async proposeReplacement(input: { run: number; agent: string; reason: string; explanations: { deviation?: number; deviations?: number[]; explanation: string }[] }) {
    if (!input.agent?.trim()) throw new BenchError('Le nom de l\'agent est obligatoire.');
    if (!input.reason?.trim()) throw new BenchError('Une raison est obligatoire.');
    const run = await one<{ id: number; journey_id: number; capture_id: number; outcome: string }>(this.pool, 'select * from run where id = $1', [input.run]);
    if (!run) throw new BenchError(`Exécution inconnue : ${input.run}.`);
    if (run.outcome === 'failed') throw new BenchError('Un pas de cette exécution n\'a pas pu être rejoué : réenregistrez le parcours en session.');
    if (run.outcome !== 'deviations') throw new BenchError('Cette exécution ne présente aucun écart : rien à remplacer.');
    const active = await this.activeReference(run.journey_id);
    const ofRun = await all<{ id: number }>(this.pool, 'select id from deviation where run_id = $1 order by id', [run.id]);
    const explained = new Map<number, string>();
    for (const e of input.explanations || []) {
      if (!e.explanation?.trim()) continue;
      for (const id of [e.deviation, ...((e as any).deviations || [])].filter((x) => x !== undefined)) explained.set(Number(id), e.explanation);
    }
    const missing = ofRun.filter((d) => !explained.has(d.id)).map((d) => d.id);
    if (missing.length) throw new BenchError(`Écarts sans explication : ${missing.join(', ')}. Une référence ne change jamais sur un écart inexpliqué.`);
    const journey = await one<{ name: string; definition: JourneyDefinition }>(this.pool, 'select name, definition from journey where id = $1', [run.journey_id]);
    const proposal = await one<{ id: number }>(
      this.pool,
      `insert into proposal (journey_name, kind, capture_id, run_id, proposed_by, reason, explanations, definition)
       values ($1, 'replacement', $2, $3, $4, $5, $6, $7) returning id`,
      [journey!.name, run.capture_id, run.id, input.agent, input.reason, JSON.stringify([...explained].map(([deviation, explanation]) => ({ deviation, explanation }))), journey!.definition],
    );
    await this.event('proposal', { proposal: proposal!.id, run: run.id, journey: journey!.name, actor: input.agent, detail: { kind: 'replacement', replaces: active?.id } });
    return {
      proposal: proposal!.id,
      status: 'pending',
      validation: `En attente de l'autorité : ctb validate ${proposal!.id} --by "<nom>" --reason "<raison>" (geste hors des outils des agents).`,
    };
  }

  async decide(proposalId: number, decision: 'validated' | 'rejected', by: string, reason: string) {
    if (!by?.trim()) throw new BenchError('Le nom de celui qui valide est obligatoire (--by).');
    if (!reason?.trim()) throw new BenchError('Une raison est obligatoire (--reason).');
    const proposal = await one<any>(this.pool, 'select * from proposal where id = $1', [proposalId]);
    if (!proposal) throw new BenchError(`Proposition inconnue : ${proposalId}.`);
    if (proposal.status !== 'pending') throw new BenchError(`La proposition ${proposalId} est déjà ${proposal.status === 'validated' ? 'validée' : 'refusée'}.`);
    if (by.trim() === proposal.proposed_by.trim()) throw new BenchError('Aucun agent ne valide sa propre proposition : le nom de celui qui valide est celui du proposant.');
    const client = await this.pool.connect();
    try {
      await client.query('begin');
      const validation = (
        await client.query('insert into validation (proposal_id, decision, validated_by, reason) values ($1, $2, $3, $4) returning id', [proposalId, decision, by, reason])
      ).rows[0];
      await client.query('update proposal set status = $2 where id = $1', [proposalId, decision]);
      let referenceId: number | null = null;
      if (decision === 'validated' && proposal.kind === 'replacement') {
        const base = (
          await client.query(
            'select r.reference_id, (select id from reference a where a.journey_id = r.journey_id and a.replaced_at is null) as active from run r where r.id = $1',
            [proposal.run_id],
          )
        ).rows[0];
        if (base.reference_id !== base.active) {
          throw new BenchError(
            `L'exécution ${proposal.run_id} a été comparée à la référence ${base.reference_id}, qui n'est plus la référence active (${base.active}) : rejouez et proposez de nouveau.`,
          );
        }
      }
      if (decision === 'validated') {
        const def = proposal.definition as JourneyDefinition;
        const journey = (
          await client.query(
            `insert into journey (name, title, definition) values ($1, $2, $3)
             on conflict (name) do update set title = excluded.title, definition = excluded.definition returning id`,
            [def.name, def.title, def],
          )
        ).rows[0];
        await client.query('update capture set journey_id = $2 where id = $1', [proposal.capture_id, journey.id]);
        const previous = (await client.query('select id from reference where journey_id = $1 and replaced_at is null', [journey.id])).rows[0];
        if (previous) await client.query('update reference set replaced_at = now() where id = $1', [previous.id]);
        referenceId = (
          await client.query(
            `insert into reference (journey_id, capture_id, proposal_id, validation_id, selection_capture_id) values ($1, $2, $3, $4, $2) returning id`,
            [journey.id, proposal.capture_id, proposalId, validation.id],
          )
        ).rows[0].id;
        if (previous) await client.query('update reference set replaced_by = $2 where id = $1', [previous.id, referenceId]);
      }
      await client.query(
        'insert into loop_event (kind, proposal_id, run_id, journey_name, actor, detail) values ($1, $2, $3, $4, $5, $6)',
        [decision === 'validated' ? 'validation' : 'rejection', proposalId, proposal.run_id, proposal.journey_name, by, { reason, reference: referenceId }],
      );
      await client.query('commit');
      return { proposal: proposalId, decision, by, reason, reference: referenceId };
    } catch (error) {
      await client.query('rollback');
      throw error;
    } finally {
      client.release();
    }
  }

  async proposalDetail(id: number) {
    const proposal = await one<any>(this.pool, 'select * from proposal where id = $1', [id]);
    if (!proposal) throw new BenchError(`Proposition inconnue : ${id}.`);
    const capture = await one<{ variables: Variables }>(this.pool, 'select variables from capture where id = $1', [proposal.capture_id]);
    const variables = capture?.variables || {};
    const rows = await all<any>(
      this.pool,
      'select ordinal, action, measures, breaches, duration_ms, trace_id from capture_step where capture_id = $1 and ordinal > 0 order by ordinal',
      [proposal.capture_id],
    );
    const steps = rows.map((r) => {
      const m = r.measures as Measures;
      const ignored: { measure: string; value: string; asCompared: string; rules: string[] }[] = [];
      const note = (measure: string, value: string) => {
        const masked = mask(value, measure, this.rules, variables);
        const vars = Object.entries(variables).filter(([, v]) => v && value.includes(v)).map(([k]) => '${' + k + '}');
        if (masked.rules.length || vars.length) ignored.push({ measure, value, asCompared: masked.masked, rules: [...vars, ...masked.rules] });
      };
      note('url', m.url);
      m.aria.forEach((l) => note('aria', l));
      m.text.forEach((l) => note('text', l));
      m.network.forEach((n) => note('network', n.path));
      return {
        step: r.ordinal,
        action: describeAction(r.action),
        url: m.url,
        aria: m.aria,
        network: m.network.filter((n) => n.type !== 'stylesheet').map((n) => `${n.method} ${n.path} → ${n.failure || n.status} (${n.durationMs} ms)`),
        console: m.console,
        invariants: r.breaches.length ? r.breaches : 'respectés',
        pageHeight: m.pageHeight,
        durationMs: r.duration_ms,
        traceId: r.trace_id,
        ignoredAtReplay: ignored,
      };
    });
    const explanations = new Map((proposal.explanations || []).map((e: any) => [Number(e.deviation), e.explanation]));
    const deviations = proposal.run_id
      ? (
          await all<any>(this.pool, 'select id, ordinal as step, measure, class, kind, reference, observed, changed_functions from deviation where run_id = $1 order by id', [
            proposal.run_id,
          ])
        ).map((d) => ({ ...d, before: d.reference, after: d.observed, explanation: explanations.get(d.id) ?? null }))
      : [];
    const validation = await one(this.pool, 'select decision, validated_by, reason, at from validation where proposal_id = $1', [id]);
    return {
      proposal: {
        id: proposal.id,
        journey: proposal.journey_name,
        kind: proposal.kind,
        status: proposal.status,
        run: proposal.run_id,
        proposedBy: proposal.proposed_by,
        reason: proposal.reason,
        createdAt: proposal.created_at,
      },
      variables,
      deviations,
      steps,
      validation,
    };
  }

  async pendingProposals() {
    return all(this.pool, `select id, journey_name, kind, run_id, proposed_by, reason, created_at from proposal where status = 'pending' order by id`);
  }

  async deviationDetail(id: number) {
    const d = await one<any>(this.pool, 'select d.*, r.capture_id, r.reference_id from deviation d join run r on r.id = d.run_id where d.id = $1', [id]);
    if (!d) throw new BenchError(`Écart inconnu : ${id}.`);
    const ref = await one<any>(
      this.pool,
      'select s.action, s.measures, s.trace_id from capture_step s join reference r on r.capture_id = s.capture_id where r.id = $1 and s.ordinal = $2',
      [d.reference_id, d.ordinal],
    );
    const obs = await one<any>(this.pool, 'select measures, coverage, trace_id from capture_step where capture_id = $1 and ordinal = $2', [d.capture_id, d.ordinal]);
    const spans = await all(
      this.pool,
      `select source, service, name, kind, round((end_ns - start_ns) / 1e6, 1) as duration_ms, status_code, attributes, span_id, parent_span_id
         from span where trace_id = $1 order by start_ns`,
      [d.trace_id],
    );
    return { deviation: d, referenceStep: ref, observedStep: obs, trace: spans };
  }

  async coverage() {
    const map = await this.coverageMap();
    return {
      exercisedShare: map.exercisedShare,
      files: map.files.map(({ file, lines, exercised }) => ({ file, lines, exercised })),
      otherFiles: map.otherFiles,
      journeys: map.journeys,
      lastUncovered: map.lastUncovered,
      note: 'Version vue par une référence : celle de son dernier passage propre, l\'enregistrement validé puis chaque rejeu sans écart (vue reference_seen_source). Part exercée : lignes significatives des scripts exécutées par ces passages, rapportées à la version courante des fichiers ; les lignes de niveau module du serveur, exécutées au démarrage de l\'application, comptent comme exercées. Les autres fichiers (feuilles de style, schéma SQL) sont dans otherFiles.',
    };
  }

  async coverageMap() {
    const refs = await all<{ name: string; coverage: StepCoverage }>(
      this.pool,
      `select j.name, s.coverage from journey j join reference r on r.journey_id = j.id and r.replaced_at is null
         join capture_step s on s.capture_id = r.selection_capture_id and s.ordinal > 0`,
    );
    const perJourney: Record<string, Record<string, string[]>> = {};
    const linesByFile = new Map<string, Set<number>>();
    const list = await this.sources.list();
    const heads = new Map(list.map((f) => [f.path, f.version]));
    for (const r of refs) {
      perJourney[r.name] ||= {};
      for (const [file, c] of Object.entries(r.coverage)) {
        perJourney[r.name][file] = [...new Set([...(perJourney[r.name][file] || []), ...c.functions.map((f) => f.name)])];
        if (heads.get(file) === c.hash) {
          const set = linesByFile.get(file) || new Set<number>();
          c.lines.forEach((l) => set.add(l));
          linesByFile.set(file, set);
        }
      }
    }
    const files = [];
    let total = 0;
    let covered = 0;
    const otherFiles: { file: string; side: string; kind: string; journeys: string[] }[] = [];
    const loadedBy = await all<{ name: string; path: string }>(
      this.pool,
      `select distinct j.name, n->>'path' as path from journey j join reference r on r.journey_id = j.id and r.replaced_at is null
         join capture_step s on s.capture_id = r.selection_capture_id, jsonb_array_elements(s.measures->'network') n`,
    );
    for (const { path: rel } of list) {
      if (!isScript(rel)) {
        const url = servedPath(this.contract, rel);
        const journeys = url ? [...new Set(loadedBy.filter((l) => l.path.split('?')[0] === url).map((l) => l.name))] : [];
        otherFiles.push({
          file: rel,
          side: sourceDirOf(this.contract, rel)?.side ?? 'server',
          kind: journeys.length ? 'chargé par les parcours' : url ? 'servi, chargé par aucun parcours' : 'non relié à un parcours',
          journeys,
        });
        continue;
      }
      const content = (await this.sources.read(rel))?.content;
      if (content === undefined) continue;
      const significant = significantLines(content, content.split('\n').map((_, i) => i + 1));
      const index = functionIndex(content);
      const server = sourceDirOf(this.contract, rel)?.side === 'server';
      const hitSet = new Set(significant.filter((l) => linesByFile.get(rel)?.has(l) || (server && !innermostFunction(index, l))));
      total += significant.length;
      covered += hitSet.size;
      const owner = new Map(significant.map((l) => [l, innermostFunction(index, l)]));
      const functions = index.map((fn) => {
        const own = significant.filter((l) => owner.get(l) === fn);
        return {
          name: fn.name,
          start: fn.start,
          end: fn.end,
          lines: own.length,
          exercised: own.filter((l) => hitSet.has(l)).length,
          journeys: Object.keys(perJourney).filter((j) => perJourney[j][rel]?.includes(fn.name)),
        };
      });
      files.push({ file: rel, side: server ? 'server' : 'browser', lines: significant.length, exercised: hitSet.size, functions });
    }
    const last = await one<{ body: any }>(this.pool, 'select body from response order by id desc limit 1');
    return {
      exercisedShare: total ? Math.round((covered / total) * 1000) / 10 : 0,
      files,
      otherFiles,
      journeys: perJourney,
      lastUncovered: (last?.body?.uncovered || []) as { file: string; function: string; lines: number[] }[],
    };
  }

  async query(sql: string) {
    return readOnlyQuery(this.reader, sql);
  }

  async feedback(input: { agent: string; nature: string; text: string; about?: string; delayMs?: number; source?: 'agent' | 'humain' }) {
    const natures = ['lent', 'pénible', 'ambigu', 'manquant', 'utile'];
    if (!input.agent?.trim()) throw new BenchError('Le nom de l\'agent est obligatoire.');
    if (!natures.includes(input.nature)) throw new BenchError(`Nature attendue : ${natures.join(', ')}.`);
    if (!input.text?.trim()) throw new BenchError('Le texte du retour est obligatoire.');
    const row = await one<{ id: number; at: Date }>(
      this.pool,
      'insert into feedback (agent, nature, text, about, delay_ms, status, source) values ($1, $2, $3, $4, $5, $6, $7) returning id, at',
      [input.agent.trim(), input.nature, input.text.trim(), input.about ?? null, input.delayMs ?? null, input.nature === 'utile' ? null : 'ouvert', input.source ?? 'agent'],
    );
    await this.event('feedback', { actor: input.agent, detail: { feedback: row!.id, nature: input.nature } });
    return { feedback: row!.id, at: row!.at };
  }

  async settleFeedback(input: { feedback: number; status: string; commit?: string; reason?: string; by: string }) {
    const statuses = ['ouvert', 'corrigé', 'non retenu'];
    if (!statuses.includes(input.status)) throw new BenchError(`État attendu : ${statuses.join(', ')}.`);
    if (!input.by?.trim()) throw new BenchError('Le nom de qui consigne la suite est obligatoire (by).');
    const current = await one<{ nature: string }>(this.pool, 'select nature from feedback where id = $1', [input.feedback]);
    if (!current) throw new BenchError(`Aucun retour ${input.feedback}.`);
    if (current.nature === 'utile') throw new BenchError(`Le retour ${input.feedback} est un retour utile : il n'attend pas de suite.`);
    let commit: string | null = null;
    if (input.status === 'corrigé') {
      if (!input.commit?.trim()) throw new BenchError('Un retour corrigé porte le commit qui le corrige (commit).');
      commit = resolveCommit(input.commit.trim()) ?? null;
      if (!commit) throw new BenchError(`Le commit ${input.commit} est inconnu du dépôt.`);
    } else if (input.commit) throw new BenchError('Seul un retour corrigé porte un commit.');
    if (input.status === 'non retenu' && !input.reason?.trim()) throw new BenchError('Un retour non retenu porte sa raison (reason).');
    const row = await one(
      this.pool,
      `update feedback set status = $2, fix_commit = $3, reason = $4, settled_by = $5, settled_at = now() where id = $1
       returning id, nature, status, fix_commit as commit, reason, settled_by as by, settled_at as at`,
      [input.feedback, input.status, commit, input.reason?.trim() || null, input.by.trim()],
    );
    await this.event('feedback-follow-up', {
      actor: input.by.trim(),
      detail: { feedback: input.feedback, status: input.status, ...(commit ? { commit } : {}), ...(input.reason?.trim() ? { reason: input.reason.trim() } : {}) },
    });
    return row;
  }

  /** Retire un retour déposé pour un essai, avec ses événements ; seul son auteur le retire. */
  async withdrawFeedback(input: { feedback: number; by: string }) {
    if (!input.by?.trim()) throw new BenchError('Le nom de qui retire le retour est obligatoire (by).');
    const current = await one<{ agent: string }>(this.pool, 'select agent from feedback where id = $1', [input.feedback]);
    if (!current) throw new BenchError(`Aucun retour ${input.feedback}.`);
    if (current.agent !== input.by.trim()) throw new BenchError(`Le retour ${input.feedback} est de ${current.agent} : seul son auteur le retire.`);
    const events = await this.pool.query(
      "delete from loop_event where kind in ('feedback', 'feedback-follow-up') and (detail->>'feedback')::int = $1",
      [input.feedback],
    );
    await this.pool.query('delete from feedback where id = $1', [input.feedback]);
    return { feedback: input.feedback, withdrawn: true, events: events.rowCount };
  }

  async listFeedback(filter: { status?: string } = {}) {
    return all(
      this.reader,
      `select id, at, agent, source, nature, text, about, delay_ms, status, fix_commit as commit, reason, settled_by, settled_at from feedback
        where $1::text is null or status = $1 order by id`,
      [filter.status ?? null],
    );
  }

  async awaitResponse(after: number | undefined, timeoutMs: number, change?: number) {
    if (change !== undefined && after !== undefined) throw new BenchError('change_response : after et change s\'excluent ; change lit la réponse d\'un changement donné, after attend le premier changement suivant.');
    if (change !== undefined && !(await one(this.pool, 'select 1 from code_change where id = $1', [change]))) {
      const last = await one<{ id: number }>(this.pool, 'select max(id) as id from code_change');
      throw new BenchError(`Aucun changement ${change} : le dernier changement enregistré est le ${last?.id ?? 'aucun'}.`);
    }
    const deadline = Date.now() + Math.min(Math.max(timeoutMs, 0), 120000);
    for (;;) {
      const row = await one<any>(
        this.pool,
        change !== undefined
          ? `select * from response where change_id = $1 order by id desc limit 1`
          : after === undefined
            ? `select * from response where not (body ? 'interrupted') order by id desc limit 1`
            : `select * from response where change_id > $1 and not (body ? 'interrupted') order by change_id asc limit 1`,
        change !== undefined ? [change] : after === undefined ? [] : [after],
      );
      if (row) {
        const body = row.body;
        const { causes, perRun } = summarizeFromCauses(body.runs.map((r: any) => ({ journey: r.journey, groups: groupDeviations(r.deviations ?? []) })));
        const { inEveryGroup, groupsByRun } = hoistCommonDesignations(perRun.map((r) => r.groups));
        return {
          changeId: row.change_id,
          readyAt: row.ready_at,
          delayMs: row.delay_ms,
          ...body,
          ...(causes.length ? { causes } : {}),
          ...(inEveryGroup.length ? { changedFunctionsInEveryGroup: inEveryGroup } : {}),
          runs: body.runs.map((r: any, i: number) => ({
            journey: r.journey,
            run: r.run,
            outcome: r.outcome,
            ...(r.error ? { error: r.error } : {}),
            deviationCount: (r.deviations ?? []).length,
            ...(perRun[i].fromCause ? { fromCause: perRun[i].fromCause } : {}),
            deviations: groupsByRun[i],
            volatileIgnored: r.volatileIgnored,
          })),
          note:
            (body.interrupted && body.note ? `${body.note} ` : '') +
            'Écarts identiques regroupés : ids et steps listent chaque écart du groupe ; deviation_read donne le détail d\'un id.' +
            (causes.length ? ' causes : fichier supprimé ou script qui ne s\'exécute plus, dit une fois ; fromCause résume par exécution les écarts qui en découlent (ids pour deviation_read) au lieu de les lister.' : '') +
            (inEveryGroup.length ? ' changedFunctionsInEveryGroup : désignations communes à tous les groupes, retirées de chaque groupe.' : ''),
        };
      }
      if (Date.now() >= deadline) return { pending: true, state: this.state() };
      await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, Math.max(0, deadline - Date.now()));
        this.responseWaiters.push(() => {
          clearTimeout(t);
          resolve();
        });
      });
    }
  }

  noteSourceActivity(): void {
    this.activitySeq++;
  }

  onSourcesChanged(paths: string[], detectedAt: Date, origin: 'watch' | 'startup' = 'watch'): void {
    this.queuedPaths.push(...paths);
    this.queuedAt ||= detectedAt;
    this.queuedOrigin = origin === 'startup' || this.queuedOrigin === 'startup' ? 'startup' : 'watch';
    if (this.changeRunning) return;
    this.changeChain = this.changeChain.then(() => this.drainChanges());
  }

  private async drainChanges(): Promise<void> {
    this.changeRunning = true;
    try {
      while (this.queuedPaths.length) {
        const carriedSet = new Set(this.carriedPaths);
        const paths = [...new Set([...this.carriedPaths, ...this.queuedPaths])];
        const detectedAt = this.queuedAt!;
        const origin = this.queuedOrigin;
        const carriedChanges = [...this.carriedChanges];
        this.queuedPaths = [];
        this.queuedAt = undefined;
        this.queuedOrigin = 'watch';
        this.carriedPaths = [];
        this.carriedChanges = [];
        try {
          await this.handleChange(paths, detectedAt, origin, carriedChanges, carriedSet);
        } catch (error) {
          console.error('changement non traité', error);
          await this.event('change-error', { detail: { paths, error: String((error as Error).message || error) } }).catch(() => {});
        }
      }
    } finally {
      this.changeRunning = false;
      this.setPhase('au repos');
    }
  }

  private setPhase(phase: string): void {
    this.status = { phase, since: new Date() };
    void this.publishState();
  }

  async publishState(): Promise<void> {
    const state = this.state();
    await this.pool
      .query(
        `insert into bench_state (id, phase, phase_since, active_runs, app_reachable, app_since, app_pid, sessions, bench_since, updated_at)
         values (1, $1, $2, $3, $4, $5, $6, $7, $8, now())
         on conflict (id) do update set phase = excluded.phase, phase_since = excluded.phase_since, active_runs = excluded.active_runs,
           app_reachable = excluded.app_reachable, app_since = excluded.app_since, app_pid = excluded.app_pid,
           sessions = excluded.sessions, bench_since = excluded.bench_since, updated_at = now()`,
        [state.phase, state.since, JSON.stringify(state.activeRuns), state.app.reachable, state.app.since, state.app.pid ?? null, JSON.stringify(state.sessions), this.startedAt],
      )
      .catch(() => {});
  }

  state() {
    return {
      phase: this.status.phase,
      since: this.status.since,
      activeRuns: [...this.active].map(([run, a]) => ({ run, ...a, runningMs: Date.now() - a.startedAt.getTime() })),
      sessions: [...this.sessions.values()].map((s) => ({ session: s.id, agent: s.agent, journey: s.journey, steps: s.steps.length, startedAt: s.startedAt, lastActionAt: s.lastActionAt })),
      app: { ...this.app, pid: this.server.pid, failure: this.appFailure },
    };
  }

  async monitorApp(): Promise<void> {
    let reachable = false;
    try {
      const res = await fetch(this.contract.baseUrl + this.contract.health, { signal: AbortSignal.timeout(1500) });
      reachable = res.ok;
    } catch {
      reachable = false;
    }
    if (!reachable) this.lastDownAt = Date.now();
    if (reachable !== this.app.reachable) {
      this.app = { reachable, since: new Date() };
      if (!reachable) this.downWaiters.splice(0).forEach((w) => w());
      await this.event(reachable ? 'app-reachable' : 'app-unreachable', { detail: { url: this.contract.baseUrl + this.contract.health } });
      await this.publishState();
    }
    if (reachable && this.server.connected === false && !this.changeRunning) {
      const before = this.server.pid;
      await this.server.ensure().catch(() => {});
      if (before && this.server.pid && this.server.pid !== before) {
        await this.event('app-restarted', { detail: { pidBefore: before, pidAfter: this.server.pid } });
        await this.publishState();
      }
    }
  }

  private async handleChange(
    paths: string[],
    detectedAt: Date,
    origin: 'watch' | 'startup',
    carriedChanges: number[],
    carriedSet: Set<string> = new Set(),
  ): Promise<void> {
    const startSeq = this.activitySeq;
    const files: ChangedFile[] = [];
    const newHeads: { path: string; hash: string | null }[] = [];
    for (const rel of [...new Set(paths)].sort()) {
      const dir = sourceDirOf(this.contract, rel);
      if (!dir) continue;
      const head = await one<{ hash: string }>(this.pool, 'select hash from source_head where path = $1', [rel]);
      const abs = path.join(root, rel);
      const exists = fs.existsSync(abs);
      const content = exists ? fs.readFileSync(abs, 'utf8') : '';
      const toHash = exists ? await storeBlob(this.pool, rel, content) : null;
      if (toHash) this.blobContent.set(toHash, content);
      if ((head?.hash ?? null) === toHash && !carriedSet.has(rel)) continue;
      const before = head ? (await one<{ content: string }>(this.pool, 'select content from source_blob where hash = $1', [head.hash]))!.content : '';
      const change = changedLines(before, content);
      const index = isScript(rel) ? functionIndex(content) : [];
      const functions = isScript(rel) ? [...new Set(change.newChanged.map((l) => functionName(index, l)))] : [];
      files.push({ path: rel, side: dir.side, fromHash: head?.hash ?? null, toHash, newChanged: change.newChanged, functions });
      newHeads.push({ path: rel, hash: toHash });
    }
    if (!files.length) {
      if (carriedChanges.length) this.carriedChanges.push(...carriedChanges);
      return;
    }
    this.setPhase('changement détecté');
    const change = await one<{ id: number }>(this.pool, 'insert into code_change (detected_at, files, origin, includes) values ($1, $2, $3, $4) returning id', [
      detectedAt,
      JSON.stringify(files),
      origin,
      JSON.stringify(carriedChanges),
    ]);
    const changeId = change!.id;
    await this.event('code-change', { change: changeId, detail: { origin, includes: carriedChanges, files: files.map((f) => ({ path: f.path, functions: f.functions })) } });
    const superseded = () => (this.activitySeq !== startSeq ? 'un nouvel enregistrement de fichier est arrivé pendant le traitement' : null);

    const { selected, unlinked } = await this.select(files);
    const journeys = (await all<{ name: string }>(this.pool, 'select j.name from journey j join reference r on r.journey_id = j.id and r.replaced_at is null order by j.name')).map(
      (j) => j.name,
    );
    const logOffset = appLogSize();
    if (files.some((f) => f.side === 'server' && isScript(f.path))) {
      this.setPhase('redémarrage de l\'application');
      await this.waitForRestart(superseded, logOffset);
    }
    await this.pool.query('update code_change set ready_at = now() where id = $1', [changeId]);
    const runs: Awaited<ReturnType<Bench["replay"]>>[] = [];
    let interruption = superseded();
    let appDown: { message: string; cause: string | null; during?: string } | null = null;
    if (!interruption && !(await this.healthy())) {
      const cause = appLogFailure(logOffset) ?? lastFailureFromLog(appLogSince(0)) ?? this.appFailure?.cause ?? null;
      appDown = { message: "l'application ne démarre plus ou ne répond plus après ce changement : aucun parcours n'a pu être vérifié", cause };
      this.appFailure = { ...appDown, at: new Date() };
      await this.event('app-start-failed', { change: changeId, detail: appDown });
      for (const name of journeys) runs.push(await this.errorRun(name, changeId, `application injoignable après le changement ${changeId}${cause ? ` : ${cause.split('\n').pop()}` : ''}`));
    } else {
      this.appFailure = null;
    }
    const standing = await this.standingFiles(files);
    for (const name of interruption || appDown ? [] : selected) {
      this.setPhase(`rejeu de ${name}`);
      const run = await this.replay(name, 'change', { change: { id: changeId, files: [...files, ...standing] }, shouldAbort: superseded });
      runs.push(run);
      if (run.outcome === 'interrupted') {
        interruption = run.error ?? 'interrompu';
        break;
      }
    }
    interruption ||= superseded();
    if (!interruption && !appDown && runs.some((r) => r.outcome === 'error' && /^application injoignable/.test((r as any).error || ''))) {
      appDown = await this.stoppedDuringReplay(logOffset, runs);
      if (appDown) {
        this.appFailure = { ...appDown, at: new Date() };
        await this.event('app-stopped', { change: changeId, detail: appDown });
      }
    }
    const readyAt = new Date();
    const delayMs = readyAt.getTime() - detectedAt.getTime();
    if (interruption) {
      this.carriedPaths.push(...files.map((f) => f.path));
      this.carriedChanges.push(...carriedChanges, changeId);
      const body = {
        change: { id: changeId, detectedAt, origin, includes: carriedChanges, files: files.map((f) => ({ path: f.path, functions: f.functions, lines: f.newChanged })) },
        interrupted: interruption,
        replayed: [],
        notReplayed: journeys,
        runs: runs.map((r) => ({ journey: r.journey, run: r.run, outcome: r.outcome, error: (r as any).error, deviations: [], volatileIgnored: [] })),
        uncovered: [],
        unlinked: [],
        note: 'Changement repris avec le suivant : la réponse au changement suivant porte aussi ces fichiers.',
      };
      await this.pool.query('insert into response (change_id, ready_at, delay_ms, body) values ($1, $2, $3, $4)', [changeId, readyAt, delayMs, body]);
      await this.event('response', { change: changeId, detail: { delayMs, interrupted: interruption } });
      console.log(`changement ${changeId} : interrompu (${interruption}), repris au suivant`);
      return;
    }
    for (const h of newHeads) {
      if (h.hash) {
        await this.pool.query(
          'insert into source_head (path, hash) values ($1, $2) on conflict (path) do update set hash = excluded.hash, observed_at = now()',
          [h.path, h.hash],
        );
      } else {
        await this.pool.query('delete from source_head where path = $1', [h.path]);
      }
    }
    const uncovered = appDown ? [] : await this.withoutCauseEffects(this.uncovered(files, runs.flatMap((r) => r.executed), runs.flatMap((r) => r.notExecuted)), runs);
    const body = {
      change: { id: changeId, detectedAt, origin, includes: carriedChanges, files: files.map((f) => ({ path: f.path, functions: f.functions, lines: f.newChanged })) },
      ...(appDown ? { appDown } : {}),
      replayed: appDown && !appDown.during ? [] : runs.map((r) => r.journey),
      notReplayed: appDown && !appDown.during ? [] : journeys.filter((j) => !runs.some((r) => r.journey === j)),
      runs: runs.map((r) => ({
        journey: r.journey,
        run: r.run,
        outcome: r.outcome,
        ...((r as any).error ? { error: (r as any).error } : {}),
        deviations: r.deviations,
        volatileIgnored: r.volatileIgnored.map((v) => ({ step: v.step, measure: v.measure, rules: v.rules, reference: v.reference, observed: v.observed })),
      })),
      uncovered,
      unlinked,
    };
    await this.pool.query('insert into response (change_id, ready_at, delay_ms, body) values ($1, $2, $3, $4)', [changeId, readyAt, delayMs, body]);
    await this.event('response', {
      change: changeId,
      detail: { delayMs, replayed: body.replayed, deviations: runs.reduce((n, r) => n + r.deviations.length, 0), uncovered: uncovered.length, unlinked: unlinked.length },
    });
    const waiters = this.responseWaiters.splice(0);
    waiters.forEach((w) => w());
    console.log(`changement ${changeId} : ${body.replayed.length ? 'rejoué ' + body.replayed.join(', ') : 'aucun parcours rejoué'}, réponse en ${delayMs} ms`);
  }

  private async select(files: ChangedFile[]): Promise<{ selected: string[]; unlinked: { file: string; reason: string }[] }> {
    const refs = await all<{ name: string; coverage: StepCoverage; network: { path: string }[] }>(
      this.pool,
      `select j.name, s.coverage, s.measures->'network' as network from journey j join reference r on r.journey_id = j.id and r.replaced_at is null
         join capture_step s on s.capture_id = r.selection_capture_id and s.ordinal > 0 order by j.name, s.ordinal`,
    );
    const inDeviation = new Set(
      (
        await all<{ name: string }>(
          this.pool,
          `select j.name from journey j join lateral (select outcome from run where journey_id = j.id order by id desc limit 1) last on true
            where last.outcome <> 'clean'`,
        )
      ).map((r) => r.name),
    );
    const blobs = new Map<string, string>();
    const blob = async (hash: string) => {
      if (!blobs.has(hash)) blobs.set(hash, (await one<{ content: string }>(this.pool, 'select content from source_blob where hash = $1', [hash]))?.content ?? '');
      return blobs.get(hash)!;
    };
    const selected = new Set<string>();
    const unlinked: { file: string; reason: string }[] = [];
    for (const f of files) {
      const current = f.toHash ? await blob(f.toHash) : '';
      const url = servedPath(this.contract, f.path);
      let linked = false;
      for (const r of refs) {
        const c = r.coverage[f.path];
        const loads = url !== null && (r.network || []).some((n) => n.path.split('?')[0] === url);
        if (!c && !loads) continue;
        linked = true;
        if (selected.has(r.name)) continue;
        if (inDeviation.has(r.name) || (!c && loads)) {
          selected.add(r.name);
          continue;
        }
        if (!c) continue;
        if (journeyTouched(c, f, c.hash === f.toHash ? null : changedLines(await blob(c.hash), current))) selected.add(r.name);
      }
      if (!linked && !isScript(f.path)) {
        unlinked.push({
          file: f.path,
          reason:
            f.side === 'browser'
              ? 'fichier servi au navigateur, chargé par aucun parcours de référence'
              : 'fichier serveur hors code exécuté : le banc ne le relie à aucun parcours',
        });
      }
    }
    return { selected: [...selected].sort(), unlinked };
  }

  /**
   * Fichiers servis hors du changement courant qui diffèrent encore de la version vue par une référence active :
   * supprimés, ou scripts du navigateur changés. Une cause établie sur l'un d'eux reste dite tant qu'il n'est pas réparé.
   */
  private async standingFiles(files: ChangedFile[]): Promise<ChangedFile[]> {
    const inChange = new Set(files.map((f) => f.path));
    const rows = await all<{ path: string; seen: string; head: string | null }>(
      this.pool,
      `select distinct v.path, v.hash as seen, h.hash as head from reference_seen_source v left join source_head h on h.path = v.path
        where v.hash is distinct from h.hash`,
    );
    const out: ChangedFile[] = [];
    for (const r of rows) {
      const dir = sourceDirOf(this.contract, r.path);
      if (!dir || inChange.has(r.path) || out.some((f) => f.path === r.path)) continue;
      if (r.head && !(dir.side === 'browser' && isScript(r.path))) continue;
      out.push({ path: r.path, side: dir.side, fromHash: r.seen, toHash: r.head, newChanged: [], functions: [], standing: true });
    }
    return out;
  }

  /** Code modifié non exercé : une fonction que la référence exerçait n'est pas signalée quand une cause établie dans la même exécution l'explique. */
  private async withoutCauseEffects(uncovered: { file: string; function: string; lines: number[] }[], runs: { journey: string; notExecuted: string[]; deviations: any[] }[]) {
    const affected = runs.filter((r) => r.notExecuted.length || r.deviations.some((d) => (d.changedFunctions || []).some((f: any) => causeFacts[f.function]))).map((r) => r.journey);
    if (!uncovered.length || !affected.length) return uncovered;
    const rows = await all<{ path: string; fn: string }>(
      this.pool,
      `select distinct f.key as path, fn->>'name' as fn from journey j join reference r on r.journey_id = j.id and r.replaced_at is null
         join capture_step s on s.capture_id = r.selection_capture_id and s.ordinal > 0, jsonb_each(s.coverage) f, jsonb_array_elements(f.value->'functions') fn
        where j.name = any($1)`,
      [affected],
    );
    const exercised = new Set(rows.map((r) => `${r.path}\u0000${r.fn}`));
    return uncovered.filter((u) => !exercised.has(`${u.file}\u0000${u.function}`));
  }

  private uncovered(files: ChangedFile[], executed: StepCoverage[], notExecuted: string[] = []) {
    const out: { file: string; function: string; lines: number[] }[] = [];
    for (const f of files) {
      if (!f.toHash || !isScript(f.path) || notExecuted.includes(f.path)) continue;
      const content = fs.readFileSync(path.join(root, f.path), 'utf8');
      if (hashOf(content) !== f.toHash) continue;
      const hit = new Set<number>();
      for (const cov of executed) if (cov[f.path]?.hash === f.toHash) cov[f.path].lines.forEach((l) => hit.add(l));
      const index = functionIndex(content);
      const loaded = executed.some((cov) => cov[f.path]?.hash === f.toHash);
      const missing = significantLines(content, f.newChanged).filter((l) => !hit.has(l) && !(f.side === 'server' && loaded && !innermostFunction(index, l)));
      const byFn = new Map<string, number[]>();
      for (const l of missing) {
        const name = functionName(index, l);
        byFn.set(name, [...(byFn.get(name) || []), l]);
      }
      for (const [fn, lines] of byFn) out.push({ file: f.path, function: fn, lines });
    }
    return out;
  }

  private async healthy(): Promise<boolean> {
    try {
      const res = await fetch(this.contract.baseUrl + this.contract.health, { signal: AbortSignal.timeout(1000) });
      return res.ok;
    } catch {
      return false;
    }
  }

  private async stoppedDuringReplay(logOffset: number, runs: { journey: string; outcome: string; error?: string }[]) {
    const deadline = Date.now() + 2500;
    while (!appLogCrashed(logOffset) && Date.now() < deadline) {
      if (await this.healthy()) break;
      await sleep(100);
    }
    const crashed = appLogCrashed(logOffset);
    if (!crashed && (await this.healthy())) return null;
    const first = runs.find((r) => r.outcome === 'error' && /^application injoignable/.test(r.error || ''))!;
    return {
      message: `l'application s'est arrêtée pendant le rejeu de ${first.journey} : les parcours suivants n'ont pas pu être vérifiés, et le code modifié non exercé n'est pas établi`,
      cause: crashed ? appLogFailure(logOffset) : null,
      during: first.journey,
    };
  }

  private async errorRun(journeyName: string, changeId: number, message: string) {
    const journey = await this.journey(journeyName);
    const reference = journey ? await this.activeReference(journey.id) : undefined;
    const capture = await one<{ id: number }>(
      this.pool,
      `insert into capture (journey_id, journey_name, origin, variables, rules_hash, finished_at) values ($1, $2, 'run', '{}', $3, now()) returning id`,
      [journey?.id ?? null, journeyName, this.rulesHash],
    );
    const run = await one<{ id: number }>(
      this.pool,
      `insert into run (journey_id, reference_id, capture_id, change_id, trigger, outcome, error, finished_at)
       values ($1, $2, $3, $4, 'change', 'error', $5, now()) returning id`,
      [journey!.id, reference!.id, capture!.id, changeId, message],
    );
    await this.event('replay-finished', { run: run!.id, change: changeId, journey: journeyName, detail: { outcome: 'error', error: message } });
    return { run: run!.id, journey: journeyName, outcome: 'error' as const, error: message, deviations: [], volatileIgnored: [], executed: [] as StepCoverage[], notExecuted: [] as string[] };
  }

  private async waitForRestart(superseded: () => string | null, logOffset = appLogSize()): Promise<void> {
    const before = this.server.pid;
    this.server.suspend(300);
    const deadline = Date.now() + 15000;
    const restartWindow = Date.now() + 2500;
    while (Date.now() < deadline && !superseded()) {
      if (appLogCrashed(logOffset)) return;
      await this.server.ensure().catch(() => {});
      const restarted = this.server.connected && this.server.pid !== before;
      if (restarted || (Date.now() > restartWindow && this.server.connected)) break;
      if (this.server.connected) this.server.suspend(200);
      await sleep(100);
    }
    while (Date.now() < deadline && !superseded()) {
      if (appLogCrashed(logOffset)) return;
      try {
        const res = await fetch(this.contract.baseUrl + this.contract.health, { signal: AbortSignal.timeout(1000) });
        if (res.ok) {
          if (!this.app.reachable) {
            this.app = { reachable: true, since: new Date() };
            await this.event('app-reachable', { detail: { url: this.contract.baseUrl + this.contract.health } });
          }
          return;
        }
      } catch {}
      await sleep(100);
    }
  }

  async shutdown(): Promise<void> {
    for (const [run] of this.active) {
      await this.pool
        .query(`update run set outcome = 'interrupted', error = 'banc arrêté pendant le rejeu', finished_at = now() where id = $1 and finished_at is null`, [run])
        .catch(() => {});
    }
    for (const id of [...this.sessions.keys()]) await this.closeSession(id, 'arrêt du banc').catch(() => {});
    await this.headless?.close().catch(() => {});
    await this.headed?.close().catch(() => {});
    this.server.close();
  }
}
