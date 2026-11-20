import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { chromium, type Browser } from 'playwright';
import type pg from 'pg';
import { loadInvariants, loadRules, root, runDir, type Contract, type Invariants, type Rules } from './config.ts';
import { checkInvariants, compareStep, mask, type Deviation, type Measures, type Variables } from './compare.ts';
import type { StepCoverage } from './coverage.ts';
import { all, one, readOnlyQuery } from './db.ts';
import { actionTimeoutAfterCauseMs, describeAction, storeBlob, Tab, type Action, type StepResult } from './browser.ts';
import { ServerCoverage } from './inspector.ts';
import { activeReference, ajv, BenchError, generateValues, isScript, servedPath, journeyByName, placeholders, saveStep, sleep, substitute, validateAction, validateJourney, type ChangedFile, type JourneyDefinition } from './common.ts';
import * as feedbacks from './feedback.ts';
import * as proposals from './proposals.ts';
import * as recording from './sessions.ts';
import type { Session } from './sessions.ts';
import * as designation from './designation.ts';
import * as readings from './readings.ts';
import * as replays from './replay.ts';
import * as response from './response.ts';
import { BenchSourceProvider, type SourceProvider } from './source-provider.ts';
import { changedLines, functionIndex, hashOf, innermostFunction, listSources, significantLines, sourceDirOf } from './sources.ts';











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













export class Bench {
  pool: pg.Pool;
  reader: pg.Pool;
  contract: Contract;
  rules: Rules;
  invariants: Invariants;
  rulesHash = '';
  invariantsHash = '';
  server: ServerCoverage;
  headless: Browser | undefined;
  sessions = new Map<string, Session>();
  private chain: Promise<unknown> = Promise.resolve();
  private changeChain: Promise<unknown> = Promise.resolve();
  responseWaiters: (() => void)[] = [];
  status: { phase: string; since: Date } = { phase: 'au repos', since: new Date() };
  app: { reachable: boolean; since: Date } = { reachable: false, since: new Date() };
  lastDownAt = 0;
  downWaiters: (() => void)[] = [];
  appFailure: { message: string; cause: string | null; at: Date } | null = null;
  active = new Map<number, { journey: string; trigger: string; startedAt: Date; step: number; steps: number; by: string | null }>();
  startedAt = new Date();
  private activitySeq = 0;
  private queuedPaths: string[] = [];
  private queuedAt: Date | undefined;
  private queuedOrigin: 'watch' | 'startup' = 'watch';
  changeRunning = false;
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

  headed: Browser | undefined;
  blobContent = new Map<string, string>();

  listJourneys() {
    return readings.listJourneys(this);
  }

  openSession(input: { journey: string; agent: string; title?: string; variables?: JourneyDefinition['variables'] }) {
    return recording.openSession(this, input);
  }

  session(id: string) {
    return recording.session(this, id);
  }

  act(sessionId: string, rawAction: unknown) {
    return recording.act(this, sessionId, rawAction);
  }

  observe(sessionId: string) {
    return recording.observe(this, sessionId);
  }

  closeSession(sessionId: string, reason: 'fermée' | 'proposée' | 'arrêt du banc' = 'fermée') {
    return recording.closeSession(this, sessionId, reason);
  }

  proposeReference(sessionId: string, agent: string, reason: string) {
    return proposals.proposeReference(this, sessionId, agent, reason);
  }

  replay(
    journeyName: string,
    trigger: 'change' | 'agent',
    options: { change?: { id: number; files: ChangedFile[] }; by?: string; shouldAbort?: () => string | null } = {},
  ) {
    return replays.replay(this, journeyName, trigger, options);
  }

  proposeReplacement(input: { run: number; agent: string; reason: string; explanations: { deviation?: number; deviations?: number[]; explanation: string }[] }) {
    return proposals.proposeReplacement(this, input);
  }

  decide(proposalId: number, decision: 'validated' | 'rejected', by: string, reason: string) {
    return proposals.decide(this, proposalId, decision, by, reason);
  }

  proposalDetail(id: number) {
    return proposals.proposalDetail(this, id);
  }

  pendingProposals() {
    return proposals.pendingProposals(this);
  }

  deviationDetail(id: number) {
    return readings.deviationDetail(this, id);
  }

  coverage() {
    return readings.coverage(this);
  }

  coverageMap() {
    return readings.coverageMap(this);
  }

  query(sql: string) {
    return readings.query(this, sql);
  }

  feedback(input: Parameters<typeof feedbacks.feedback>[1]) {
    return feedbacks.feedback(this, input);
  }

  settleFeedback(input: Parameters<typeof feedbacks.settleFeedback>[1]) {
    return feedbacks.settleFeedback(this, input);
  }

  withdrawFeedback(input: Parameters<typeof feedbacks.withdrawFeedback>[1]) {
    return feedbacks.withdrawFeedback(this, input);
  }

  listFeedback(filter: { status?: string } = {}) {
    return feedbacks.listFeedback(this, filter);
  }

  awaitResponse(after: number | undefined, timeoutMs: number, change?: number) {
    return response.awaitResponse(this, after, timeoutMs, change);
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

  setPhase(phase: string): void {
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

  monitorApp() {
    return replays.monitorApp(this);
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
      const functions = isScript(rel) ? [...new Set(change.newChanged.map((l) => designation.functionName(index, l)))] : [];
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
    const logOffset = replays.appLogSize();
    if (files.some((f) => f.side === 'server' && isScript(f.path))) {
      this.setPhase('redémarrage de l\'application');
      await replays.waitForRestart(this, superseded, logOffset);
    }
    await this.pool.query('update code_change set ready_at = now() where id = $1', [changeId]);
    const runs: Awaited<ReturnType<Bench["replay"]>>[] = [];
    let interruption = superseded();
    let appDown: { message: string; cause: string | null; during?: string } | null = null;
    if (!interruption && !(await replays.healthy(this))) {
      const cause = replays.appLogFailure(logOffset) ?? replays.lastFailureFromLog(replays.appLogSince(0)) ?? this.appFailure?.cause ?? null;
      appDown = { message: "l'application ne démarre plus ou ne répond plus après ce changement : aucun parcours n'a pu être vérifié", cause };
      this.appFailure = { ...appDown, at: new Date() };
      await this.event('app-start-failed', { change: changeId, detail: appDown });
      for (const name of journeys) runs.push(await replays.errorRun(this, name, changeId, `application injoignable après le changement ${changeId}${cause ? ` : ${cause.split('\n').pop()}` : ''}`));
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
      appDown = await replays.stoppedDuringReplay(this, logOffset, runs);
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
      await response.recordInterruptedResponse(this, { changeId, detectedAt, origin, carriedChanges, files, journeys, runs, readyAt, delayMs }, interruption);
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
    const uncovered = appDown ? [] : await designation.withoutCauseEffects(this, designation.uncovered(files, runs.flatMap((r) => r.executed), runs.flatMap((r) => r.notExecuted)), runs);
    await response.recordResponse(this, { changeId, detectedAt, origin, carriedChanges, files, journeys, runs, readyAt, delayMs }, appDown, uncovered, unlinked);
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
