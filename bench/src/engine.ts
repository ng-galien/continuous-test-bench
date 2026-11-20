import type { Browser } from 'playwright';
import type pg from 'pg';
import { loadInvariants, loadRules, type Contract, type Invariants, type Rules } from './config.ts';
import { ServerCoverage } from './inspector.ts';
import { BenchSourceProvider, type SourceProvider } from './source-provider.ts';
import type { ChangedFile, JourneyDefinition } from './common.ts';
import * as feedbacks from './feedback.ts';
import { Live } from './live.ts';
import * as proposals from './proposals.ts';
import * as readings from './readings.ts';
import * as replays from './replay.ts';
import * as response from './response.ts';
import * as selection from './selection.ts';
import * as recording from './sessions.ts';
import type { Session } from './sessions.ts';
import * as state from './state.ts';

/** Banc : état partagé et points d'entrée ; chaque responsabilité vit dans son module. */
export class Bench {
  pool: pg.Pool;
  reader: pg.Pool;
  contract: Contract;
  rules: Rules;
  invariants: Invariants;
  rulesHash = '';
  invariantsHash = '';
  server: ServerCoverage;
  sources: SourceProvider;
  private chain: Promise<unknown> = Promise.resolve();

  // state.ts
  status: { phase: string; since: Date } = { phase: 'au repos', since: new Date() };
  startedAt = new Date();

  // replay.ts
  headless: Browser | undefined;
  app: { reachable: boolean; since: Date } = { reachable: false, since: new Date() };
  lastDownAt = 0;
  downWaiters: (() => void)[] = [];
  appFailure: { message: string; cause: string | null; at: Date } | null = null;
  active = new Map<number, { journey: string; trigger: string; startedAt: Date; step: number; steps: number; by: string | null }>();

  // sessions.ts
  headed: Browser | undefined;
  sessions = new Map<string, Session>();

  // selection.ts
  changeChain: Promise<unknown> = Promise.resolve();
  activitySeq = 0;
  queuedPaths: string[] = [];
  queuedAt: Date | undefined;
  queuedOrigin: 'watch' | 'startup' = 'watch';
  changeRunning = false;
  carriedPaths: string[] = [];
  carriedChanges: number[] = [];
  blobContent = new Map<string, string>();

  // response.ts
  responseWaiters: (() => void)[] = [];

  // live.ts
  live = new Live();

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

  init() {
    return state.init(this);
  }

  event(kind: string, fields: { change?: number; run?: number; proposal?: number; journey?: string; actor?: string; detail?: unknown }) {
    return state.event(this, kind, fields);
  }

  setPhase(phase: string) {
    return state.setPhase(this, phase);
  }

  publishState() {
    return state.publishState(this);
  }

  state() {
    return state.state(this);
  }

  shutdown() {
    return state.shutdown(this);
  }

  noteSourceActivity() {
    return selection.noteSourceActivity(this);
  }

  onSourcesChanged(paths: string[], detectedAt: Date, origin: 'watch' | 'startup' = 'watch') {
    return selection.onSourcesChanged(this, paths, detectedAt, origin);
  }

  replay(
    journeyName: string,
    trigger: 'change' | 'agent',
    options: { change?: { id: number; files: ChangedFile[] }; files?: ChangedFile[]; by?: string; shouldAbort?: () => string | null } = {},
  ) {
    return replays.replay(this, journeyName, trigger, options);
  }

  monitorApp() {
    return replays.monitorApp(this);
  }

  awaitResponse(after: number | undefined, timeoutMs: number, change?: number) {
    return response.awaitResponse(this, after, timeoutMs, change);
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

  actAll(sessionId: string, actions: unknown[]) {
    return recording.actAll(this, sessionId, actions);
  }

  undo(sessionId: string) {
    return recording.undo(this, sessionId);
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

  proposeReplacement(input: { run: number; agent: string; reason: string; explanations: { deviation?: number; deviations?: number[]; explanation: string }[] }) {
    return proposals.proposeReplacement(this, input);
  }

  withdrawProposal(proposalId: number, by: string) {
    return proposals.withdraw(this, proposalId, by);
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

  listJourneys() {
    return readings.listJourneys(this);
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
}
