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
import * as selection from './selection.ts';
import { BenchSourceProvider, type SourceProvider } from './source-provider.ts';
import { changedLines, functionIndex, hashOf, innermostFunction, listSources, significantLines, sourceDirOf } from './sources.ts';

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
  changeChain: Promise<unknown> = Promise.resolve();
  responseWaiters: (() => void)[] = [];
  status: { phase: string; since: Date } = { phase: 'au repos', since: new Date() };
  app: { reachable: boolean; since: Date } = { reachable: false, since: new Date() };
  lastDownAt = 0;
  downWaiters: (() => void)[] = [];
  appFailure: { message: string; cause: string | null; at: Date } | null = null;
  active = new Map<number, { journey: string; trigger: string; startedAt: Date; step: number; steps: number; by: string | null }>();
  startedAt = new Date();
  activitySeq = 0;
  queuedPaths: string[] = [];
  queuedAt: Date | undefined;
  queuedOrigin: 'watch' | 'startup' = 'watch';
  changeRunning = false;
  carriedPaths: string[] = [];
  carriedChanges: number[] = [];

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

  noteSourceActivity() {
    return selection.noteSourceActivity(this);
  }

  onSourcesChanged(paths: string[], detectedAt: Date, origin: 'watch' | 'startup' = 'watch') {
    return selection.onSourcesChanged(this, paths, detectedAt, origin);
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
