import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { appLogOf, browserScreenWaitMs, stateDir, drawsOnGpu, pageScriptsOf, loadDisplay, restartWaitMs as restartWaitSetting, runTimeoutMs as runTimeoutSetting, stepTimeoutOf } from './config.ts';
import { checkInvariants, compareStep, screenMatches, stepInvariants, type Deviation, type Measures, type NetworkEntry, type Variables } from './compare.ts';
import { undetailedNote, type StepCoverage } from './coverage.ts';
import { all, one } from './db.ts';
import { actionTimeoutAfterCauseMs, handOverToWait } from './browser.ts';
import { asAccountOf, besidePage, describeAction, journeyKind, kindOf, openRunner, shotThenDisplay, type Action, type Runner, type StepResult } from './driver.ts';
import { hiddenValues, hideIn, HttpClient, loadSecrets, sensitiveNames, type HttpAction } from './http.ts';
export { withTimeout } from './common.ts';
import { keepScreens, saveScreen } from './journey-description.ts';
import { activeReference, BenchError, withTimeout, capturedNames, generateValues, journeyByName, placeholders, saveDisplay, saveStep, sleep, substitute, type ChangedFile, type RunDefect } from './common.ts';
import { observe } from './perf-metrics.ts';
import { resolveRules, type DisplayConfig } from './display/config.ts';
import { evaluateComponentSizeConsistency, evaluateComponentUnity, type SnapshotView, type UnityMeasure } from './display/unity.ts';
import { httpStepView, plumbing, serverFunctions } from './thread.ts';
import * as designation from './designation.ts';
import { groupDefects, groupDeviations, zoneGroups } from './response.ts';
import type { Project } from './project.ts';
import { event, publishState, publishStateThrottled, setPhase } from './state.ts';
import { session } from './sessions.ts';
import { placeOf } from './live.ts';
import { accountSession, accountVariables, type AccountSession } from './accounts.ts';
import { splitCouple } from './couple.ts';
import { notePresence, presenceDue } from './site/presence.ts';
import { hex } from './step-trace.ts';
import { concurrencyOf, locksOf, parallel, placeIn, placeText, type Place } from './concurrency.ts';
import * as states from './states.ts';
import { replaceSelection } from './selection-capture.ts';
import { recordDeclaredSources } from './declared-sources.ts';
import { activeRestore, ownTail, restoreFrom, restorePlan, stepsToRestore, writesOf, type Restored } from './restore.ts';
import { appDrainFile, draining, waitWhileDraining } from './drain.ts';

import type { DisplayResult } from './display/sweep.ts';

/**
 * Pas de navigateur suivi d'un `wait` de navigateur : les requêtes que ce `wait` attend et que la référence du pas n'a pas
 * sortent des mesures du pas et lui sont remises (handOverToWait). Rend les requêtes remises.
 */
export function handOverToNextWait(
  refSteps: readonly { ordinal: number; action: Action; measures: Measures }[],
  ref: { ordinal: number; action: Action; measures: Measures },
  step: StepResult,
  rules: Project['rules'],
  refVars: Variables,
  values: Variables,
): NetworkEntry[] {
  const next = refSteps.find((r) => r.ordinal === ref.ordinal + 1);
  if (!next || kindOf(ref.action) !== 'browser' || kindOf(next.action) !== 'browser') return [];
  const { kept, handed } = handOverToWait(ref.measures.network, step.measures.network, substitute(next.action, values), rules, refVars, values);
  step.measures.network = kept;
  return handed;
}

/** Cache LRU en mémoire des balayages display-check par état exact (sourceState, rulesHash, displayConfig, pathname, ARIA, hauteur). */
const DISPLAY_CACHE_MAX = 250;
const displayCache = new Map<string, DisplayResult>();

function displayCacheKey(sourceState: string | null, rulesHash: string, displayKey: string, url: string, aria: string[], pageHeight: number): string {
  let pathname = url;
  try {
    pathname = new URL(url).pathname;
  } catch {}
  return crypto.createHash('sha256').update(JSON.stringify([sourceState ?? '', rulesHash, displayKey, pathname, aria, pageHeight])).digest('hex');
}

function getCachedDisplay(key: string): DisplayResult | undefined {
  const hit = displayCache.get(key);
  if (!hit) return undefined;
  displayCache.delete(key);
  displayCache.set(key, hit);
  return hit;
}

function putCachedDisplay(key: string, value: DisplayResult): void {
  if (displayCache.has(key)) displayCache.delete(key);
  else if (displayCache.size >= DISPLAY_CACHE_MAX) {
    const oldest = displayCache.keys().next().value;
    if (oldest !== undefined) displayCache.delete(oldest);
  }
  displayCache.set(key, value);
}

const appLog = (b: Pick<Project, 'name'>) => appLogOf(b.name);

export function appLogSize(b: Pick<Project, 'name'>): number {
  try {
    return fs.statSync(appLog(b)).size;
  } catch {
    return 0;
  }
}

export function appLogSince(b: Pick<Project, 'name'>, offset: number): string {
  try {
    const fd = fs.openSync(appLog(b), 'r');
    const size = fs.fstatSync(fd).size;
    const buffer = Buffer.alloc(Math.max(0, Math.min(size - offset, 65536)));
    fs.readSync(fd, buffer, 0, buffer.length, Math.max(offset, size - 65536));
    fs.closeSync(fd);
    return buffer.toString('utf8');
  } catch {
    return '';
  }
}

export function appLogCrashed(b: Pick<Project, 'name'>, offset: number): boolean {
  return /Failed running/.test(appLogSince(b, offset));
}

/** Erreur lue dans le journal ; son emplacement est rendu en chemin enregistré (dossier `dir` remplacé par `name`). */
export function failureFromLog(text: string, dir: string, name?: string): string | null {
  const lines = text.split('\n');
  const i = lines.findIndex((l) => /^\w*(Error|Exception)\b.*:/.test(l) || /^\w+Error: /.test(l));
  if (i < 0) {
    const stop = lines.find((l) => /Failed running/.test(l));
    return stop ? `processus arrêté sans erreur dans le journal (arrêt demandé par le code, process.exit par exemple) : ${stop.trim()}` : null;
  }
  const location = [...lines.slice(0, i)].reverse().find((l) => /:\d+$/.test(l.trim()));
  const where = location ? location.trim().replace(dir + '/', name ? name + '/' : '') : null;
  return [where, lines[i].trim()].filter(Boolean).join('\n');
}

export function lastFailureFromLog(text: string, dir: string, name?: string): string | null {
  const start = text.lastIndexOf("Restarting '");
  const segment = start < 0 ? text : text.slice(start);
  return /Failed running/.test(segment) ? failureFromLog(segment, dir, name) : null;
}

export function appLogFailure(b: Pick<Project, 'name' | 'contract'>, offset: number): string | null {
  return failureFromLog(appLogSince(b, offset), b.contract.dir, b.name);
}

const runTimeoutMs = runTimeoutSetting();
/** Attente d'une application qui redémarre après un changement serveur : nouveau processus et route de santé. */
export const restartWaitMs = restartWaitSetting();
/** Début de l'avertissement d'un pas dont la couverture serveur n'a pas été prise. */
const coverageMissingWarning = 'couverture serveur absente';

/**
 * Pilote et variables de compte d'un pas : la page du parcours, ou, pour un pas joué sous un autre compte (`as`), un
 * client HTTP sous la session de ce compte, obtenue une fois par rejeu.
 */
export function stepDrivers(b: Project, tab: Runner, journeyVars: Record<string, string>) {
  let client: Runner | null = null;
  const sessions = new Map<string, Record<string, string>>();
  return {
    async of(action: Action): Promise<{ runner: Runner; vars: Record<string, string> }> {
      const as = asAccountOf(action);
      if (!as) return { runner: tab, vars: journeyVars };
      const runner = (client ??= tab.kind === 'browser' ? besidePage(new HttpClient(), tab) : new HttpClient());
      if (!sessions.has(as)) sessions.set(as, accountVariables(await accountSession(b, as, 'http'), b.contract.baseUrl));
      return { runner, vars: sessions.get(as)! };
    },
    /** Valeurs des sessions des autres comptes, masquées comme celles du compte du parcours. */
    hidden: (): Record<string, string> => Object.assign({}, ...sessions.values()),
    close: async () => {
      await client?.close();
    },
  };
}

/**
 * Joue des gestes de remise en état hors d'un rejeu (session fermée, rejeu d'essai, second passage), dans l'ordre, chacun
 * borné au délai d'un pas ; un geste en échec n'arrête pas les suivants. Les captures d'un geste servent aux suivants.
 */
export async function playRestore(
  b: Project,
  drivers: ReturnType<typeof stepDrivers>,
  steps: { step: number; action: Action }[],
  values: Variables,
  hidden: Record<string, string>,
  visited: string[] = [],
): Promise<Restored[]> {
  const stepTimeoutMs = stepTimeoutOf(b.contract);
  const restored: Restored[] = [];
  for (const ref of steps) {
    const step = await drivers
      .of(ref.action)
      .then((driver) =>
        withTimeout(
          driver.runner.step({ action: substitute(ref.action, values), contract: b.contract, pool: b.pool, server: b.server, rules: b.rules, visited, variables: { ...values, ...driver.vars }, hidden: { ...hidden, ...drivers.hidden() } }),
          stepTimeoutMs,
        ),
      )
      .catch((e: Error) => e);
    if (step instanceof Error) {
      restored.push({ step: ref.step, outcome: 'failed', error: step.message });
      continue;
    }
    if (step.measures.http) Object.assign(values, step.measures.http.captured);
    restored.push({ step: ref.step, outcome: step.outcome === 'failed' ? 'failed' : 'done', ...(step.error ? { error: hideIn(step.error, hidden) } : {}) });
  }
  return restored;
}

const httpOf = (action: Action) => (kindOf(action) === 'http' ? (action as HttpAction) : null);

export type ReplayVerification = {
  shouldAbort?: () => string | null;
  verify?: () => Promise<void>;
  sourceState?: { project: string; fingerprint: string; pid: number | null; generation: number | null; state?: string; algorithm?: string; untracked?: string[] }[];
};

type ReplayOptions = ReplayVerification & {
  change?: { id: number; files: ChangedFile[] };
  files?: ChangedFile[];
  by?: string;
  /** Rejeu repris après un rejeu surpris par une construction cassée : il n'est pas repris une seconde fois. */
  retryOf?: number;
};

/** Reprise d'un rejeu d'agent surpris par une construction cassée : le rejeu interrompu, sa cause, sa remise en état. */
export type BrokenRetry = { run: number; error: string | null; restored?: { step: number; outcome: 'done' | 'failed'; error?: string }[] };

/**
 * Rejeu d'un parcours, une fois sa déclaration de concurrence respectée : un parcours exclusif attend que le projet n'ait
 * aucun autre rejeu en cours, un parcours d'un groupe d'état que les autres parcours de son groupe aient fini.
 */
export type ReplayResult = Awaited<ReturnType<typeof replayHeld>> & { retriedAfter?: BrokenRetry };

export async function replay(b: Project, journeyName: string, trigger: 'change' | 'agent', options: ReplayOptions = {}): Promise<ReplayResult> {
  // Relance du banc annoncée : aucun nouveau rejeu ne démarre, il attend le banc relancé ou s'arrête avec celui-ci.
  await waitWhileDraining(() => b.stopping);
  await waitWhileDraining(() => b.stopping, appDrainFile(b.name));
  if (b.stopping) throw new BenchError(`${b.stopping} : rejeu de ${journeyName} non lancé`);
  const asked = options.shouldAbort;
  options = { ...options, shouldAbort: () => b.stopping ?? asked?.() ?? null };
  const row = await journeyByName(b.pool, journeyName, b.id);
  // Les rejeux d'un même compte ne se chevauchent pas, d'où qu'ils viennent (boucle de changement, ligne de commande, API).
  const want: Place = placeIn(b.contract, { ...(row ? concurrencyOf(row as { exclusive?: boolean; state_group?: string | null }) : parallel), account: splitCouple(journeyName).account });
  const locks = locksOf(b);
  if (locks.blocked(want)) await event(b, 'replay-waiting', { journey: journeyName, actor: options.by, detail: { concurrency: placeText(want), ...locks.state } }).catch(() => {});
  const release = await locks.take(want, `rejeu de ${journeyName}`);
  let first: Awaited<ReturnType<typeof replayHeld>>;
  try {
    first = await replayHeld(b, journeyName, trigger, options);
  } finally {
    release();
  }
  // Rejeu d'agent surpris par une construction cassée, remise en état jouée : repris une fois, l'application répondant.
  const restoredOk = (first.restored ?? []).every((r) => r.outcome === 'done');
  if (!first.brokenBuild || trigger !== 'agent' || options.retryOf !== undefined || b.stopping || !restoredOk || !b.app.reachable) return first;
  await event(b, 'replay-retried', { run: first.run, journey: journeyName, actor: options.by, detail: { error: first.error } }).catch(() => {});
  const retried = await replay(b, journeyName, trigger, { ...options, shouldAbort: asked, retryOf: first.run });
  const retriedAfter: BrokenRetry = { run: first.run, error: first.error ?? null, ...(first.restored?.length ? { restored: first.restored } : {}) };
  return { ...retried, retriedAfter };
}

/** Attente d'une application tombée avant de jouer la remise en état d'un rejeu coupé (CTB_RESTORE_WAIT_MS, 10 min par défaut). */
export const restoreWaitMs = () => Number(process.env.CTB_RESTORE_WAIT_MS) || 600000;

async function replayHeld(b: Project, journeyName: string, trigger: 'change' | 'agent', options: ReplayOptions) {
  const changedFiles = options.change?.files ?? options.files;
  const journey = await journeyByName(b.pool, journeyName, b.id);
  if (!journey) throw new BenchError(`Parcours inconnu dans ${b.name} : ${journeyName}.`);
  const reference = await activeReference(b.pool, journey.id);
  if (!reference) throw new BenchError(`Le parcours ${journeyName} n'a pas de référence validée.`);
  const refCapture = await one<{ variables: Variables }>(b.pool, 'select variables from capture where id = $1', [reference.capture_id]);
  const refSteps = await all<{ ordinal: number; action: Action; measures: Measures; trace_id: string }>(
    b.pool,
    'select ordinal, action, measures, trace_id from capture_step where capture_id = $1 and ordinal > 0 order by ordinal',
    [reference.capture_id],
  );
  const values = generateValues(journey.definition.variables);
  let sourceState: string | null = null;
  let capture: { id: number } | undefined;
  let run: { id: number } | undefined;
  // Le rejeu est inscrit, puis l'annonce d'une relance relue : une relance annoncée entre les deux le retire avant tout
  // pas et l'attend ; sinon la relance, qui attend les rejeux inscrits, le voit. Aucun rejeu ne démarre sous une relance.
  for (;;) {
    sourceState = await states.nameState(b);
    capture = await one<{ id: number }>(
      b.pool,
      `insert into capture (journey_id, journey_name, origin, agent, variables, rules_hash, project_id, state) values ($1, $2, 'run', $3, $4, $5, $6, $7) returning id`,
      [journey.id, journeyName, options.by ?? null, values, b.rulesHash, b.id, sourceState],
    );
    run = await one<{ id: number }>(
      b.pool,
      `insert into run (journey_id, reference_id, capture_id, change_id, trigger, requested_by, project_id, state) values ($1, $2, $3, $4, $5, $6, $7, $8) returning id`,
      [journey.id, reference.id, capture!.id, options.change?.id ?? null, trigger, options.by ?? null, b.id, sourceState],
    );
    if (!draining() && !draining(appDrainFile(b.name))) break;
    await b.pool.query('delete from run where id = $1', [run!.id]);
    await b.pool.query('delete from capture where id = $1', [capture!.id]);
    await waitWhileDraining(() => b.stopping);
    await waitWhileDraining(() => b.stopping, appDrainFile(b.name));
    if (b.stopping) throw new BenchError(`${b.stopping} : rejeu de ${journeyName} non lancé`);
  }
  try {
    await event(b, 'replay-started', { run: run!.id, change: options.change?.id, journey: journeyName, actor: options.by });
    if (trigger === 'agent' && !b.changeRunning) setPhase(b, `rejeu de ${journeyName} demandé par ${options.by || 'un agent'}`);
    b.active.set(run!.id, { journey: journeyName, trigger, startedAt: new Date(), step: 0, steps: refSteps.length, by: options.by ?? null });
    await publishState(b);
    const live = b.live.begin({ project: b.name, kind: trigger, journey: journeyName, by: options.by, change: options.change?.id, run: run!.id, total: refSteps.length });
    const stepTimeoutMs = stepTimeoutOf(b.contract);
    const initialAbort = options.shouldAbort?.();
    let startError: string | null = null;
    const kind = journeyKind(refSteps.map((r) => r.action));
    const nominal = (journey as { nature?: string }).nature === 'nominal' && kind === 'browser';
    const account = journey.definition.account ?? null;
    let accountState: AccountSession | null = null;
    // Application qui redémarre ou se reconstruit : attente bornée qu'elle réponde avant le premier geste, connexion comprise.
    let startDown = false;
    if (!initialAbort && !b.app.reachable && !(await waitRepaired(b, brokenWaitMs()))) startDown = true;
    if (account && !initialAbort && !startDown) {
      const login = () =>
        accountSession(b, account, kind).catch((e: Error) => {
          startError = e.message;
          return null;
        });
      accountState = await login();
      // Connexion refusée par une application qui ne répond plus : elle redémarre ; même attente, puis une seconde connexion.
      if (!accountState && connectionRefused(startError)) {
        await monitorApp(b).catch(() => {});
        if (!b.app.reachable && !(await waitRepaired(b, brokenWaitMs()))) startDown = true;
        else {
          startError = null;
          accountState = await login();
        }
      }
    }
    const accountVars = accountVariables(accountState, b.contract.baseUrl);
    const captured = capturedNames(refSteps.map((r) => r.action));
    const sensitive = sensitiveNames(refSteps.map((r) => r.action), loadSecrets(b.contract));
    const hiddenNow = (extra: Variables = {}) => ({ ...hiddenValues(sensitive, { ...values, ...extra }), ...accountVars });
    const common = refSteps.some((r) => kindOf(r.action) === 'http') ? await plumbing(b.pool, b.id) : new Set<string>();
    const opened = startError || initialAbort
      ? null
      : await openRunner(kind, b.browsers, false, accountState?.cookies, kind === 'browser' ? pageScriptsOf(b.contract) : [], drawsOnGpu(b.contract)).catch((e: Error) => {
          startError = `navigateur impossible à démarrer : ${String(e.message || e).split('\n')[0]}`;
          return null;
        });
    let display: DisplayConfig | null = null;
    try {
      display = kind === 'browser' ? loadDisplay(b.contract) : null;
    } catch (e) {
      startError ??= (e as Error).message;
    }
    const frames = opened?.frames();
    if (frames) b.live.attach(live, frames);
    const tab = opened!;
    const drivers = stepDrivers(b, tab, accountVars);
    // Plafond compté depuis la fin du dernier pas : un parcours qui avance n'est pas coupé ; un pas bloqué l'est à stepTimeoutMs.
    let deadline = Date.now() + runTimeoutMs;
    let error: string | null = null;
    const deviations: (Deviation & { id?: number; step: number; action: string; traceId: string; changedFunctions: unknown[] })[] = [];
    const volatile: { step: number; measure: string; rules: string[]; reference: string; observed: string }[] = [];
    const displayed: RunDefect[] = [];
    const unityMeasures: UnityMeasure[] = [];
    const snapshotViews: SnapshotView[] = [];
    const executed: StepCoverage[] = [];
    let outcome: 'clean' | 'deviations' | 'failed' | 'interrupted' | 'error' = 'clean';
    const earlierChanged: { file: string; function: string; lines: number[]; step: number }[] = [];
    const notExecuted: string[] = [];
    const coverageMissing: { step: number; action: string; reason: string }[] = [];
    const visited: string[] = [];
    const screenWait = screenWaitBudget();
    const pendingScreens: Promise<unknown>[] = [];
    const displayConfigKey = display ? JSON.stringify(display) : '';
    let compared = 0;
    let unreachable = false;
    /** Rejeu surpris en cours de route par une construction cassée : interrompu, remise en état attendue, repris. */
    let brokenBuild = false;
    let reached = 0;
    const restored: { step: number; outcome: 'done' | 'failed'; error?: string }[] = [];
    let handedOver: NetworkEntry[] = [];
    try {
      if (initialAbort) {
        outcome = 'interrupted';
        error = initialAbort;
      } else if (startDown || !b.app.reachable) {
        // Construction cassée ou redémarrage au-delà de l'attente bornée : refus nommé, pas un écart du parcours ; une
        // construction cassée ne compte pas non plus comme une erreur du parcours.
        outcome = b.app.broken ? 'interrupted' : 'error';
        error = appDownError(b, 'au début du rejeu');
        unreachable = true;
      } else if (startError) {
        outcome = 'error';
        error = startError;
      }
      for (const ref of outcome === 'clean' ? refSteps : []) {
        const abort = options.shouldAbort?.();
        if (abort) {
          outcome = 'interrupted';
          error = abort;
          break;
        }
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          outcome = 'error';
          error = `délai limite du rejeu dépassé : ${runTimeoutMs} ms sans pas terminé, avant le pas ${ref.ordinal}`;
          break;
        }
        reached = ref.ordinal;
        b.active.get(run!.id)!.step = ref.ordinal;
        void publishStateThrottled(b, 400);
        const httpAction = httpOf(ref.action);
        b.live.stepStart(live, ref.ordinal, describeAction(ref.action), httpAction ? httpStepView(httpAction, null) : undefined);
        const stepStart = Date.now();
        let down: () => void = () => {};
        const appDown = new Promise<'down'>((resolve) => {
          down = () => resolve('down');
          b.downWaiters.push(down);
        });
        const driver = await drivers.of(ref.action);
        const step = await Promise.race([
          withTimeout(
            driver.runner.step({
              action: substitute(ref.action, values),
              contract: b.contract,
              pool: b.pool,
              server: b.server,
              rules: b.rules,
              visited,
              variables: { ...values, ...driver.vars },
              hidden: { ...hiddenNow(), ...drivers.hidden() },
              handedOver,
              onTrace: (traceId) => b.live.trace(live, ref.ordinal, traceId),
              ...(kindOf(ref.action) === 'browser' ? { expectScreen: (screen) => screenMatches(ref.measures, screen, b.rules, refCapture!.variables, values), screenWaitMs: screenWait.left(), playedMs: ref.measures.playedMs } : {}),
              ...(earlierChanged.some((e) => e.function === designation.notExecutedLabel || e.function === designation.deletedRequestedLabel)
                ? { actionTimeoutMs: actionTimeoutAfterCauseMs }
                : {}),
            }),
            Math.min(remaining, stepTimeoutMs),
          ),
          appDown,
        ]).catch((e: Error) => {
          const waited = driver.runner.waitingOn?.() ?? 'la réponse du serveur';
          error = /^sans réponse après/.test(e.message)
            ? remaining < stepTimeoutMs
              ? `délai limite du rejeu dépassé (${runTimeoutMs} ms sans pas terminé) pendant le pas ${ref.ordinal} (${describeAction(ref.action)}), qui attendait ${waited}`
              : `délai limite du pas dépassé (${stepTimeoutMs} ms) au pas ${ref.ordinal} (${describeAction(ref.action)}), qui attendait ${waited}`
            : `pas ${ref.ordinal} (${describeAction(ref.action)}) : ${e.message}`;
          return null;
        });
        b.downWaiters = b.downWaiters.filter((w) => w !== down);
        if (step && step !== 'down') deadline = Date.now() + runTimeoutMs;
        if (step && step !== 'down') screenWait.spend(step.screen);
        if (!step) {
          outcome = 'error';
          b.live.stepEnd(live, ref.ordinal, { state: 'non enregistré', error });
          break;
        }
        // Une réponse 5xx ou un pas impossible relit la santé : une construction cassée n'est ni un écart ni un échec du parcours.
        if (step !== 'down' && b.app.reachable && (step.outcome === 'failed' || step.measures.network.some((n) => n.status >= 500 && !n.doubled))) await monitorApp(b).catch(() => {});
        if (step === 'down' || !b.app.reachable || b.lastDownAt >= stepStart || unreachableIn(step.measures, step.error)) {
          brokenBuild = Boolean(b.app.broken) || b.lastBrokenAt >= stepStart;
          outcome = brokenBuild ? 'interrupted' : 'error';
          error = brokenBuild && !b.app.broken
            ? `application en construction cassée pendant le pas ${ref.ordinal} (${describeAction(ref.action)}) : ${b.lastBroken ?? 'santé en erreur'}`
            : appDownError(b, `pendant le pas ${ref.ordinal} (${describeAction(ref.action)})`);
          unreachable = true;
          b.live.stepEnd(live, ref.ordinal, { state: 'non enregistré', error });
          break;
        }
        const late = options.shouldAbort?.();
        if (late) {
          outcome = 'interrupted';
          error = late;
          b.live.stepEnd(live, ref.ordinal, { state: 'non enregistré', error, durationMs: step.durationMs });
          break;
        }
        const stepFacts = { durationMs: step.durationMs, place: placeOf(step.measures.url) };
        step.action = ref.action;
        handedOver = handOverToNextWait(refSteps, ref, step, b.rules, refCapture!.variables, values);
        const breaches = checkInvariants(step.measures, stepInvariants(b.invariants, b.contract, ref.action), ref.action);
        const hidden = hiddenNow(step.measures.http?.captured);
        await saveStep(b.pool, capture!.id, ref.ordinal, step, breaches, hidden);
        visited.push(step.measures.url);
        executed.push(step.coverage);
        const missing = step.warnings.find((w) => w.startsWith(coverageMissingWarning));
        if (missing) coverageMissing.push({ step: ref.ordinal, action: describeAction(ref.action), reason: missing.slice(coverageMissingWarning.length).replace(/^\s*:\s*/, '') });
        const inStep = changedFiles ? designation.changedFunctionsIn(b, step.coverage, changedFiles, step.measures.network, step.measures.console) : [];
        for (const f of inStep) if (f.function === designation.notExecutedLabel && !notExecuted.includes(f.file)) notExecuted.push(f.file);
        const earlier = earlierChanged.filter((e) => !inStep.some((f) => f.file === e.file && f.function === e.function));
        const changedFunctions = [...inStep, ...earlier.map((e) => ({ ...e, inEarlierStep: e.step }))];
        for (const f of inStep) if (!earlierChanged.some((e) => e.file === f.file && e.function === f.function)) earlierChanged.push({ ...f, step: ref.ordinal });
        const base = { step: ref.ordinal, action: describeAction(ref.action), traceId: step.traceId, changedFunctions };
        if (step.outcome === 'failed') {
          deviations.push({ ...base, measure: 'action', class: 'strict', kind: 'impossible', reference: describeAction(ref.action), observed: step.error });
          outcome = 'failed';
          b.live.stepEnd(live, ref.ordinal, { ...stepFacts, state: 'impossible', error: step.error, deviations: 1 });
          break;
        }
        if (step.measures.http) Object.assign(values, step.measures.http.captured);
        // Une copie ou une écriture d'écran manquée laisse le rejeu aller à son résultat ; l'INSERT Postgres tourne en pipeline.
        const missed = (e: Error) => console.error(`${b.name} : écran du pas ${ref.ordinal} non gardé (rejeu ${run!.id}) : ${e.message}`);
        const { shot, display: measured } = await shotThenDisplay(
          async () => (kind === 'browser' && tab.shot ? withTimeout(tab.shot(), 8000).catch((e: Error) => (missed(e), null)) : null),
          async (): Promise<DisplayResult | undefined> => {
            if (!display || !tab.display || kindOf(ref.action) !== 'browser') return undefined;
            const dKey = displayCacheKey(sourceState, b.rulesHash, displayConfigKey, step.measures.url, step.measures.aria, step.measures.pageHeight);
            const cached = getCachedDisplay(dKey);
            if (cached) return cached;
            const fresh = await tab.display(display, b.rules);
            if (!fresh.error) putCachedDisplay(dKey, fresh);
            return fresh;
          },
        );
        if (shot) pendingScreens.push(saveScreen(b.pool, capture!.id, ref.ordinal, shot).catch(missed));
        const defects = await saveDisplay(b.pool, capture!.id, ref.ordinal, measured);
        if (measured?.unityMeasures?.length) {
          for (const m of measured.unityMeasures) unityMeasures.push({ ...m, view: `pas ${ref.ordinal}` });
        }
        if (measured?.snapshots?.length) {
          for (const sv of measured.snapshots) snapshotViews.push({ view: `pas ${ref.ordinal}`, ...sv });
        }
        const comparison = compareStep(ref.measures, step.measures, b.rules, refCapture!.variables, values, captured, ref.action as HttpAction);
        compared++;
        for (const d of hideIn([...comparison.deviations, ...breaches], hidden)) deviations.push({ ...base, ...d });
        const stepDeviations = comparison.deviations.length + breaches.length;
        const stepErrors = defects.filter((d) => d.severity !== 'indicator').length;
        for (const d of defects) displayed.push({ step: ref.ordinal, action: base.action, ...d, changedFunctions });
        b.live.stepEnd(live, ref.ordinal, {
          ...stepFacts,
          state: stepDeviations || stepErrors ? 'écarts' : 'fait',
          deviations: stepDeviations,
          display: defects,
          ...(httpAction
            ? {
                http: hideIn(
                  httpStepView(httpAction, step.measures, {
                    diffs: [...comparison.deviations, ...breaches],
                    ignored: comparison.volatileIgnored,
                    functions: serverFunctions(step.coverage, common, stepDeviations ? changedFunctions : [], options.change?.id ?? null),
                    variables: values,
                  }),
                  hidden,
                ),
              }
            : {}),
        });
        for (const v of hideIn(comparison.volatileIgnored, hidden)) volatile.push({ step: ref.ordinal, ...v });
        await b.pool.query('insert into run_step (run_id, ordinal, volatile_ignored) values ($1, $2, $3)', [
          run!.id,
          ref.ordinal,
          JSON.stringify(hideIn(comparison.volatileIgnored, hidden)),
        ]);
      }
      // Un rejeu coupé (arrêt du banc, changement arrivé, application tombée) remet aussi l'état qu'il a changé ;
      // application tombée ou en construction cassée : dès qu'elle répond de nouveau, dans l'attente CTB_RESTORE_WAIT_MS.
      const toRestore = outcome === 'clean' ? [] : stepsToRestore(refSteps, restoreFrom({ actions: refSteps.map((r) => r.action), restore: journey.definition.restore }), reached);
      if (toRestore.length && (unreachable || !b.app.reachable) && !(await waitRepaired(b, restoreWaitMs(), () => Boolean(b.stopping)))) {
        for (const ref of toRestore) restored.push({ step: ref.ordinal, outcome: 'failed', error: `remise en état non jouée : ${appDownError(b, b.stopping ? `à l'arrêt du banc` : `après ${restoreWaitMs()} ms d'attente`)}` });
      } else if (outcome === 'failed' || outcome === 'interrupted' || outcome === 'error') {
        // Rejeu coupé avant la page de sa remise en état : la page y est ramenée (adresse de la référence après le pas qui
        // précède la remise en état, variables du rejeu), pour que la remise en état y trouve ce que le rejeu a créé.
        const from = toRestore[0]?.ordinal ?? 0;
        const before = refSteps.find((r) => r.ordinal === from - 1);
        if (from > 1 && reached < from - 1 && kindOf(toRestore[0]!.action) === 'browser' && before?.measures.url) {
          const url = new URL(substitute(placeholders(before.measures.url, refCapture!.variables), values));
          const base = new URL(b.contract.baseUrl);
          if (url.origin === base.origin) {
            const prefix = base.pathname.replace(/\/$/, '');
            const goto = { goto: (url.pathname.startsWith(prefix) ? url.pathname.slice(prefix.length) || '/' : url.pathname) + url.search } as Action;
            await drivers.of(goto).then((driver) => withTimeout(driver.runner.step({ action: goto, contract: b.contract, pool: b.pool, server: b.server, rules: b.rules, visited, variables: { ...values, ...driver.vars } }), stepTimeoutMs)).catch(() => null);
          }
        }
        for (const ref of toRestore) {
          b.live.stepStart(live, ref.ordinal, describeAction(ref.action));
          const step = await drivers
            .of(ref.action)
            .then((driver) =>
              withTimeout(
                driver.runner.step({ action: substitute(ref.action, values), contract: b.contract, pool: b.pool, server: b.server, rules: b.rules, visited, variables: { ...values, ...driver.vars }, hidden: { ...hiddenNow(), ...drivers.hidden() } }),
                stepTimeoutMs,
              ),
            )
            .catch((e: Error) => e);
          if (step instanceof Error) {
            restored.push({ step: ref.ordinal, outcome: 'failed', error: step.message });
            b.live.stepEnd(live, ref.ordinal, { state: 'non enregistré', error: step.message });
            continue;
          }
          step.action = ref.action;
          await saveStep(b.pool, capture!.id, ref.ordinal, step, [], hiddenNow(step.measures.http?.captured));
          if (step.measures.http) Object.assign(values, step.measures.http.captured);
          restored.push({ step: ref.ordinal, outcome: step.outcome === 'failed' ? 'failed' : 'done', ...(step.error ? { error: step.error } : {}) });
          b.live.stepEnd(live, ref.ordinal, { durationMs: step.durationMs, state: step.outcome === 'failed' ? 'impossible' : 'fait', ...(step.error ? { error: step.error } : {}) });
        }
      }
    } catch (e) {
      outcome = 'error';
      error = (e as Error).message || String(e);
    } finally {
      if (opened) await withTimeout(opened.close(), 3000).catch(() => {});
      if (opened) await drivers.close().catch(() => {});
      let interruption = options.shouldAbort?.();
      if (!interruption && outcome === 'clean' && options.verify) {
        try {
          await options.verify();
        } catch (error) {
          interruption = (error as Error).message;
        }
        interruption ||= options.shouldAbort?.();
      }
      // Projet qui déclare une couverture serveur : un pas sans elle n'atteste pas l'état des sources demandé.
      const unattested = !interruption && outcome === 'clean' && options.sourceState && b.contract.coverage?.server ? coverageMissing[0] : undefined;
      if (unattested) interruption = `couverture serveur absente au pas ${unattested.step} (${unattested.action}) : état des sources non attesté`;
      if (interruption && outcome !== 'interrupted') {
        outcome = 'interrupted';
        error = interruption;
      }
      if (display && outcome !== 'interrupted' && !(outcome === 'error' && (!compared || unreachable))) {
        const resolvedDisplay = resolveRules(display);
        const unityRule = resolvedDisplay.find((r) => r.rule.id === 'component-unity' && r.enabled);
        if (unityRule && unityMeasures.length) {
          for (let i = displayed.length - 1; i >= 0; i--) {
            if (displayed[i].rule === 'component-unity') displayed.splice(i, 1);
          }
          for (const uf of evaluateComponentUnity(unityMeasures, display.exceptions, unityRule.severity)) {
            displayed.push({
              step: 0,
              action: 'vues comparées',
              rule: uf.rule,
              title: uf.title,
              width: uf.width,
              input: uf.touch ? 'doigt' : 'souris',
              element: uf.element,
              label: uf.label,
              value: uf.value,
              expected: uf.expected,
              ...(uf.detail ? { detail: uf.detail } : {}),
              ...(uf.severity === 'indicator' ? { severity: uf.severity } : {}),
              changedFunctions: [],
            });
          }
        }
        const sizeRule = resolvedDisplay.find((r) => r.rule.id === 'component-size-consistency' && r.enabled);
        if (sizeRule && snapshotViews.length) {
          const sp = sizeRule.params(false);
          for (const sf of evaluateComponentSizeConsistency(
            snapshotViews,
            {
              ...(typeof sp.tolerance === 'number' ? { tolerance: sp.tolerance } : {}),
              ...(typeof sp.minimumViews === 'number' ? { minimumViews: sp.minimumViews } : {}),
              ...(typeof sp.maximumControlHeight === 'number' ? { maximumControlHeight: sp.maximumControlHeight } : {}),
            },
            sizeRule.severity,
          )) {
            displayed.push({
              step: 0,
              action: 'vues comparées',
              rule: sf.rule,
              title: sf.title,
              width: sf.width,
              input: sf.touch ? 'doigt' : 'souris',
              element: sf.element,
              label: sf.label,
              value: sf.value,
              expected: sf.expected,
              ...(sf.detail ? { detail: sf.detail } : {}),
              ...(sf.severity === 'indicator' ? { severity: sf.severity } : {}),
              changedFunctions: [],
            });
          }
        }
      }
      const hasDisplayErrors = displayed.some((d) => d.severity !== 'indicator');
      b.live.end(live, { outcome: outcome === 'clean' && (deviations.length || hasDisplayErrors) ? 'deviations' : outcome, error });
      b.active.delete(run!.id);
      if (trigger === 'agent' && !b.changeRunning) b.status = { phase: b.active.size ? b.status.phase : 'au repos', since: new Date() };
      await publishState(b);
    }
    // Un rejeu interrompu (changement suivant, banc arrêté) ou dont l'application est tombée ne dit rien de ses écarts ;
    // un rejeu en erreur après des pas comparés (délai limite dépassé) garde les écarts constatés.
    if (outcome === 'interrupted' || (outcome === 'error' && (!compared || unreachable))) {
      deviations.length = 0;
      volatile.length = 0;
      displayed.length = 0;
    }
    if (outcome === 'clean' && (deviations.length || displayed.some((d) => d.severity !== 'indicator'))) outcome = 'deviations';
    if (deviations.length) {
      // Un seul insert, lignes dans l'ordre des écarts : les numéros attribués croissent dans cet ordre.
      const ids = await all<{ id: number }>(
        b.pool,
        `insert into deviation (run_id, ordinal, measure, class, kind, reference, observed, trace_id, changed_functions)
         select $1, (e.v->>'ordinal')::int, e.v->>'measure', e.v->>'class', e.v->>'kind', e.v->'reference', e.v->'observed', e.v->>'trace_id', e.v->'changed_functions'
           from jsonb_array_elements($2::jsonb) with ordinality as e(v, i) order by e.i returning id`,
        [
          run!.id,
          JSON.stringify(
            deviations.map((d) => ({
              ordinal: d.step,
              measure: d.measure,
              class: d.class,
              kind: d.kind,
              reference: d.reference,
              observed: d.observed,
              trace_id: d.traceId,
              changed_functions: d.changedFunctions,
            })),
          ),
        ],
      );
      const sorted = ids.map((r) => r.id).sort((a, b) => a - b);
      deviations.forEach((d, i) => (d.id = sorted[i]));
    }
    // Fichiers nommés par les spans du rejeu hors de ses fichiers exécutés : leur version du rejeu, pour la trace.
    await recordDeclaredSources(b.pool, b.contract, capture!.id).catch((e: Error) => console.error(`${b.name} : fichiers déclarés par les spans non relevés (rejeu ${run!.id}) : ${e.message}`));
    const ended = await b.pool.query<{ s: number }>('update run set outcome = $2, error = $3, finished_at = now() where id = $1 returning extract(epoch from finished_at - started_at)::float8 as s', [run!.id, outcome, error]);
    observe('ctb_run_seconds', "Durée d'un rejeu fini.", ended.rows[0]?.s ?? NaN);
    await b.pool.query('update capture set finished_at = now(), variables = $2 where id = $1', [capture!.id, hideIn(values, hiddenNow())]);
    if (pendingScreens.length) await Promise.allSettled(pendingScreens);
    if (kind === 'browser') await keepScreens(b.pool, journey.id, capture!.id, outcome === 'clean').catch((e: Error) => console.error(`${b.name} : écrans du rejeu ${run!.id} non triés : ${e.message}`));
    // Un rejeu propre devient la mesure de sélection : le lien parcours → sources suit les sources en service. Mesuré en
    // partie (couverture serveur absente à un pas, script sans détail de blocs), il reprend de la mesure précédente les
    // entrées des seuls fichiers inchangés depuis, et le dit.
    const undetailed = undetailedNote(executed);
    const selectionKept =
      outcome !== 'clean' ? null
      : coverageMissing.length || undetailed
        ? (await replaceSelection(b.pool, reference.id, reference.selection_capture_id ?? null, capture!.id, new Set(coverageMissing.map((m) => m.step))).catch((e: Error) => `mesure de sélection non remplacée : ${e.message}`)) ??
          `mesure de sélection remplacée ; ${coverageMissing.length ? `couverture serveur absente au pas ${coverageMissing[0].step} (${coverageMissing[0].reason})` : undetailed}`
        : null;
    if (outcome === 'clean' && !coverageMissing.length && !undetailed) await b.pool.query('update reference set selection_capture_id = $2 where id = $1', [reference.id, capture!.id]);
    await event(b, 'replay-finished', {
      run: run!.id, change: options.change?.id, journey: journeyName,
      detail: { outcome, deviations: deviations.length, error, ...(restored.length ? { restored } : {}), ...(outcome === 'interrupted' && b.server.pid ? { appPid: b.server.pid } : {}), ...(selectionKept ? { selectionKept } : {}), ...(outcome === 'clean' && options.sourceState && !(coverageMissing.length && b.contract.coverage?.server) ? { sourceState: options.sourceState } : {}) },
    });
    return {
      run: run!.id,
      reference: reference.id,
      journey: journeyName,
      project: b.name,
      state: sourceState,
      ...(account ? { account } : {}),
      outcome,
      ...(restored.length ? { restored } : {}),
      ...(brokenBuild ? { brokenBuild: true as const } : {}),
      ...(selectionKept ? { selectionKept } : {}),
      ...(undetailed ? { coverageNote: undetailed } : {}),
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
      display: displayed,
      executed,
      notExecuted,
      coverageMissing,
    };
  } catch (e) {
    const message = (e as Error).message || String(e);
    b.active.delete(run!.id);
    await b.pool.query('update run set outcome = $2, error = $3, finished_at = now() where id = $1 and finished_at is null', [run!.id, 'error', message]).catch(() => {});
    await b.pool.query('update capture set finished_at = now() where id = $1 and finished_at is null', [capture!.id]).catch(() => {});
    throw e;
  }
}

/** Texte d'une santé qui répond en erreur : ses premières lignes, ou son statut. */
export function brokenText(status: number, body: string): string {
  const text = body
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .join(' · ')
    .slice(0, 300);
  return text ? `HTTP ${status} · ${text}` : `HTTP ${status}`;
}

/**
 * Texte d'une construction cassée : statut, puis fichier et message de l'erreur quand le corps de la santé porte une pile
 * (chemin rendu relatif au projet), sinon ses premières lignes.
 */
export function brokenCause(status: number, body: string, dir: string, name: string): string {
  const found = failureFromLog(body.replace(/file:\/\//g, ''), dir, name);
  if (!found || found.startsWith('processus arrêté')) return brokenText(status, body);
  return `HTTP ${status} · ${found.split('\n').join(' · ').slice(0, 300)}`;
}

/** Erreur d'un rejeu contre une application qui ne répond pas, ou dont la construction est cassée. */
export function appDownError(b: Pick<Project, 'app' | 'contract'>, when: string): string {
  return b.app.broken
    ? `application en construction cassée ${when} : ${b.app.broken}`
    : `application injoignable (${b.contract.baseUrl}${b.contract.health}) ${when}`;
}

/** Attente bornée d'une application en construction cassée avant de refuser un rejeu (CTB_BROKEN_WAIT_MS, 60 s par défaut). */
export const brokenWaitMs = () => Number(process.env.CTB_BROKEN_WAIT_MS) || 60000;

export async function monitorApp(b: Project): Promise<void> {
  if (b.contract.site && !presenceDue(b.name)) return;
  let reachable = false;
  let broken: string | undefined;
  try {
    const res = await fetch(b.contract.baseUrl + b.contract.health, {
      headers: b.contract.site ? {} : { traceparent: `00-${hex(16)}-${hex(8)}-00` },
      signal: AbortSignal.timeout(b.contract.site ? 10_000 : 1500),
    });
    reachable = res.ok;
    if (!res.ok) broken = brokenCause(res.status, await res.text().catch(() => ''), b.contract.dir, b.name);
  } catch {
    reachable = false;
  }
  if (b.contract.site) notePresence(b.name, reachable);
  if (!reachable) b.lastDownAt = Date.now();
  if (broken) {
    b.lastBrokenAt = Date.now();
    b.lastBroken = broken;
  }
  if (reachable !== b.app.reachable || broken !== b.app.broken) {
    const was = b.app;
    b.app = { reachable, since: reachable === was.reachable ? was.since : new Date(), ...(broken ? { broken } : {}) };
    if (!reachable && was.reachable) b.downWaiters.splice(0).forEach((w) => w());
    await event(b, reachable ? 'app-reachable' : broken ? 'app-broken' : 'app-unreachable', { detail: { url: b.contract.baseUrl + b.contract.health, ...(broken ? { error: broken } : {}) } });
    await publishState(b);
  }
  // Une application lancée avec --inspect-wait ne répond qu'une fois l'inspecteur joint : se joindre à toute cible nouvelle,
  // changement en cours compris (relance par `ctb app restart`, par le banc ou par un superviseur au milieu d'un lot de
  // rejeux). Pendant l'attente d'un redémarrage, l'inspecteur est suspendu et waitForRestart fait seul la jonction.
  if (b.server.connected === false && ((reachable && !b.changeRunning) || (await newTarget(b)))) {
    const before = b.server.pid;
    await b.server.ensure().catch(() => {});
    if (before && b.server.pid && b.server.pid !== before) {
      await event(b, 'app-restarted', { detail: { pidBefore: before, pidAfter: b.server.pid } });
      await publishState(b);
    }
  }
}

/** Vrai quand l'inspecteur sert une cible à laquelle le banc ne s'est pas encore joint. */
async function newTarget(b: Project): Promise<boolean> {
  const id = await b.server.targetId();
  return id !== null && id !== (b.server.target ?? null);
}

const unreachableErrors = /ERR_CONNECTION_(REFUSED|RESET|CLOSED)|ERR_EMPTY_RESPONSE/;

/** Erreur d'une connexion que l'application n'a pas reçue : elle ne répond pas (redémarrage, arrêt). */
export const connectionRefused = (error: string | null): boolean => Boolean(error && /ECONNREFUSED|ECONNRESET|ERR_CONNECTION_(REFUSED|RESET)|fournisseur injoignable/.test(error));

/** Signe, dans les mesures d'un pas, que l'application ne répondait pas : page d'erreur du navigateur ou connexion refusée. */
/**
 * Attente de l'écran attendu sur une exécution : jusqu'à `browser.screenWaitMs` par pas ; dès qu'un pas reste en écart à
 * la fin de son délai, les pas suivants se comparent sans attendre (un rejeu en écart paie un seul délai).
 */
export function screenWaitBudget(perStep = browserScreenWaitMs()) {
  let missed = false;
  return {
    left: () => (missed ? 0 : perStep),
    spend(screen: { matched: boolean; waitedMs: number } | undefined) {
      if (screen && !screen.matched) missed = true;
    },
  };
}

export function unreachableIn(measures: Pick<Measures, 'url' | 'network'>, error: string | null): string | null {
  const failed = measures.network.find((n) => n.failure && !n.doubled && unreachableErrors.test(n.failure));
  if (failed) return `${failed.method} ${failed.path} → ${failed.failure}`;
  // Panne simulée par un double du parcours : ni l'erreur du geste ni la page d'erreur ne disent l'application tombée.
  if (measures.network.some((n) => n.doubled && n.failure)) return null;
  if (measures.url.startsWith('chrome-error://')) return `page d'erreur du navigateur (${measures.url})`;
  if (error && unreachableErrors.test(error)) return error;
  return null;
}

/** Attend que la santé réponde de nouveau sans erreur (état publié tenu à jour) ; rend false après le délai ou à l'abandon. */
export async function waitRepaired(b: Project, ms: number, abandon: () => boolean = () => false): Promise<boolean> {
  const deadline = Date.now() + ms;
  for (;;) {
    await monitorApp(b).catch(() => {});
    if (b.app.reachable) return true;
    if (Date.now() >= deadline || abandon()) return false;
    await sleep(500);
  }
}

/** Attend que l'application réponde de nouveau, inspecteur rejoint ; rend false après le délai. */
export async function waitReachable(b: Project, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    await b.server.ensure().catch(() => {});
    if (await healthy(b)) {
      await b.server.ensure().catch(() => {});
      return true;
    }
    await sleep(150);
  }
  return false;
}

export async function healthy(b: Project): Promise<boolean> {
  if (b.contract.site) {
    await monitorApp(b);
    return b.app.reachable;
  }
  try {
    const res = await fetch(b.contract.baseUrl + b.contract.health, { signal: AbortSignal.timeout(1000) });
    return res.ok;
  } catch {
    return false;
  }
}

export async function stoppedDuringReplay(b: Project, logOffset: number, runs: { journey: string; outcome: string; error?: string }[]) {
  const deadline = Date.now() + 2500;
  while (!appLogCrashed(b, logOffset) && Date.now() < deadline) {
    if (await healthy(b)) break;
    await sleep(100);
  }
  const crashed = appLogCrashed(b, logOffset);
  if (!crashed && (await healthy(b))) return null;
  const first = runs.find((r) => r.outcome === 'error' && /^application injoignable/.test(r.error || ''))!;
  return {
    message: `l'application s'est arrêtée pendant le rejeu de ${first.journey} : les parcours suivants n'ont pas pu être vérifiés, et le code modifié non exercé n'est pas établi`,
    cause: crashed ? appLogFailure(b, logOffset) : null,
    during: first.journey,
  };
}

export async function errorRun(b: Project, journeyName: string, changeId: number, message: string) {
  const journey = await journeyByName(b.pool, journeyName, b.id);
  const reference = journey ? await activeReference(b.pool, journey.id) : undefined;
  const sourceState = states.lastObserved(b.id);
  const capture = await one<{ id: number }>(
    b.pool,
    `insert into capture (journey_id, journey_name, origin, variables, rules_hash, finished_at, project_id, state) values ($1, $2, 'run', '{}', $3, now(), $4, $5) returning id`,
    [journey?.id ?? null, journeyName, b.rulesHash, b.id, sourceState],
  );
  const run = await one<{ id: number }>(
    b.pool,
    `insert into run (journey_id, reference_id, capture_id, change_id, trigger, outcome, error, finished_at, project_id, state)
     values ($1, $2, $3, $4, 'change', 'error', $5, now(), $6, $7) returning id`,
    [journey!.id, reference!.id, capture!.id, changeId, message, b.id, sourceState],
  );
  await event(b, 'replay-finished', { run: run!.id, change: changeId, journey: journeyName, detail: { outcome: 'error', error: message } });
  b.live.end(b.live.begin({ project: b.name, kind: 'change', journey: journeyName, change: changeId, run: run!.id }), { outcome: 'error', error: message });
  return { run: run!.id, reference: reference!.id, journey: journeyName, project: b.name, state: sourceState, outcome: 'error' as const, error: message, deviations: [], volatileIgnored: [], display: [] as RunDefect[], executed: [] as StepCoverage[], notExecuted: [] as string[], coverageMissing: [] as { step: number; action: string; reason: string }[] };
}

export type RestartOutcome = 'ready' | 'crashed' | 'timeout' | 'superseded';

/**
 * Attend l'application après un changement serveur, jusqu'à `waitMs` : ready dès que la route de santé répond après le
 * redémarrage, crashed dès que le journal montre un démarrage en échec. Le banc ne se joint pas à l'ancien processus
 * pendant l'attente, ce qui le laisse sortir ; il se joint au nouveau dès que sa cible apparaît, ce qui libère un
 * processus lancé avec --inspect-wait.
 */
export async function waitForRestart(b: Project, superseded: () => string | null, logOffset = appLogSize(b), waitMs = restartWaitMs): Promise<RestartOutcome> {
  const before = b.server.target ?? null;
  b.server.suspend(waitMs);
  const deadline = Date.now() + waitMs;
  const restartWindow = Date.now() + 2500;
  let renewed = false;
  try {
    while (Date.now() < deadline) {
      if (superseded()) return 'superseded';
      if (appLogCrashed(b, logOffset)) return 'crashed';
      if (!renewed) {
        const id = await b.server.targetId();
        renewed = id !== null && (before === null ? Date.now() > restartWindow : id !== before);
        if (renewed) {
          b.server.resume();
          await b.server.ensure().catch(() => {});
        }
      }
      if ((renewed || Date.now() > restartWindow) && (await healthy(b))) {
        b.server.resume();
        await b.server.ensure().catch(() => {});
        if (!b.app.reachable) {
          b.app = { reachable: true, since: new Date() };
          await event(b, 'app-reachable', { detail: { url: b.contract.baseUrl + b.contract.health } });
        }
        return 'ready';
      }
      await sleep(150);
    }
    return superseded() ? 'superseded' : appLogCrashed(b, logOffset) ? 'crashed' : 'timeout';
  } finally {
    b.server.resume();
  }
}

/** Dossier des images du dernier rejeu d'essai d'un parcours, vidé à chaque rejeu d'essai. */
export const rehearsalDir = (project: string, journey: string) => path.join(stateDir, 'rehearsals', project.replace(/[^\w@.-]/g, '_'), journey.replace(/[^\w@.-]/g, '_'));

/** Écrit les images des largeurs en défaut d'un pas d'un rejeu d'essai ; rend le chemin de chacune par largeur. */
function rehearsalImages(project: string, journey: string, ordinal: number, images: { width: number; jpeg: Uint8Array }[]): Map<number, string> {
  const dir = rehearsalDir(project, journey);
  fs.mkdirSync(dir, { recursive: true });
  const files = new Map<number, string>();
  for (const image of images) {
    const file = path.join(dir, `pas-${ordinal}-${image.width}.jpg`);
    fs.writeFileSync(file, image.jpeg);
    files.set(image.width, file);
  }
  return files;
}

/**
 * Rejeu d'essai d'un enregistrement non validé (session ouverte ou proposition en attente) : ses pas sont rejoués sans
 * navigateur visible, avec des variables neuves, et comparés aux pas de l'enregistrement. Aucune exécution, aucune
 * référence ni aucun écart n'est écrit en base.
 */
/** Défaut d'affichage qui retient une proposition : relevé sur un pas, hors indicateur (comme captureDefects). */
const holding = (d: { step: number; severity?: string }) => d.step > 0 && (d.severity ?? 'error') !== 'indicator';

export async function rehearse(b: Project, input: { session?: string; proposal?: number }) {
  if ((input.session === undefined) === (input.proposal === undefined)) throw new BenchError('rehearse : donnez session ou proposal, l\'un des deux.');
  let journey: string;
  let captureId: number;
  let spec: Record<string, { kind: 'unique'; prefix: string }>;
  let by: string | null = null;
  let account: string | null = null;
  let ownRestore: number | undefined;
  if (input.session !== undefined) {
    const s = session(b, input.session);
    by = s.agent;
    journey = s.journey;
    captureId = s.captureId;
    spec = s.variables;
    account = s.account;
  } else {
    const p = await one<{ journey_name: string; capture_id: number; status: string; proposed_by: string; definition: { variables: typeof spec; account?: string; restore?: number } }>(
      b.pool,
      'select journey_name, capture_id, status, proposed_by, definition from proposal where id = $1',
      [input.proposal],
    );
    if (!p) throw new BenchError(`Proposition inconnue : ${input.proposal}.`);
    if (p.status !== 'pending') throw new BenchError(`La proposition ${input.proposal} n'est plus en attente : replay rejoue la référence du parcours.`);
    journey = p.journey_name;
    by = p.proposed_by;
    captureId = p.capture_id;
    spec = p.definition?.variables ?? {};
    account = p.definition?.account ?? null;
    ownRestore = p.definition?.restore;
  }
  const recorded = await all<{ ordinal: number; action: Action; measures: Measures }>(
    b.pool,
    'select ordinal, action, measures from capture_step where capture_id = $1 and ordinal > 0 order by ordinal',
    [captureId],
  );
  if (!recorded.length) throw new BenchError('Aucun pas enregistré à rejouer.');
  const recordedVars = (await one<{ variables: Variables }>(b.pool, 'select variables from capture where id = $1', [captureId]))?.variables ?? {};
  const ownKind = journeyKind(recorded.map((r) => r.action));
  const accountState = account ? await accountSession(b, account, ownKind) : null;
  const stepTimeoutMs = stepTimeoutOf(b.contract);
  const accountVars = accountVariables(accountState, b.contract.baseUrl);
  const values = generateValues(spec);
  const t0 = Date.now();
  fs.rmSync(rehearsalDir(b.name, journey), { recursive: true, force: true });
  const live = b.live.begin({ project: b.name, kind: 'rehearsal', journey, by, total: recorded.length });
  const captured = capturedNames(recorded.map((r) => r.action));
  const sensitive = sensitiveNames(recorded.map((r) => r.action), loadSecrets(b.contract));
  const common = recorded.some((r) => kindOf(r.action) === 'http') ? await plumbing(b.pool, b.id) : new Set<string>();
  const tab = await openRunner(ownKind, b.browsers, false, accountState?.cookies, ownKind === 'browser' ? pageScriptsOf(b.contract) : [], drawsOnGpu(b.contract)).catch((e: Error) => {
    b.live.end(live, { outcome: 'error', error: e.message });
    throw e;
  });
  const frames = tab.frames();
  if (frames) b.live.attach(live, frames);
  const drivers = stepDrivers(b, tab, accountVars);
  const display = tab.kind === 'browser' ? loadDisplay(b.contract) : null;
  const displayed: RunDefect[] = [];
  const unityMeasures: UnityMeasure[] = [];
  const snapshotViews: SnapshotView[] = [];
  const deviations: any[] = [];
  const volatile: Record<string, number> = {};
  const changedFiles = await designation.sinceCapture(b, captureId);
  const earlierChanged: { file: string; function: string; lines: number[]; step: number }[] = [];
  const visited: string[] = [];
  const screenWait = screenWaitBudget();
  let outcome: 'clean' | 'deviations' | 'failed' | 'error' = 'clean';
  let error: string | null = null;
  let reached = 0;
  let restored: Restored[] = [];
  // Remise en état : celle de la référence active du parcours ; une proposition qui en déclare une garde la sienne.
  const active = ownRestore !== undefined ? ownTail(recorded.map((r) => r.action), ownRestore) : await activeRestore(b.pool, b.id, journey);
  const writes: string[] = [];
  let handedOver: NetworkEntry[] = [];
  try {
    for (const ref of recorded) {
      reached = ref.ordinal;
      const httpAction = httpOf(ref.action);
      b.live.stepStart(live, ref.ordinal, describeAction(ref.action), httpAction ? httpStepView(httpAction, null) : undefined);
      const driver = await drivers.of(ref.action);
      const step = await withTimeout(
        driver.runner.step({
          action: substitute(ref.action, values),
          contract: b.contract,
          pool: b.pool,
          server: b.server,
          rules: b.rules,
          visited,
          variables: { ...values, ...driver.vars },
          hidden: { ...hiddenValues(sensitive, values), ...accountVars, ...drivers.hidden() },
          handedOver,
          onTrace: (traceId) => b.live.trace(live, ref.ordinal, traceId),
          ...(kindOf(ref.action) === 'browser' ? { expectScreen: (screen) => screenMatches(ref.measures, screen, b.rules, recordedVars, values), screenWaitMs: screenWait.left(), playedMs: ref.measures.playedMs } : {}),
        }),
        stepTimeoutMs,
      ).catch((e: Error) => {
        error = `pas ${ref.ordinal} (${describeAction(ref.action)}) : ${e.message}`;
        return null;
      });
      if (step) screenWait.spend(step.screen);
      if (step) writes.push(...writesOf({ action: ref.action, measures: step.measures }));
      if (!step) {
        outcome = 'error';
        b.live.stepEnd(live, ref.ordinal, { state: 'non enregistré', error });
        break;
      }
      visited.push(step.measures.url);
      handedOver = handOverToNextWait(recorded, ref, step, b.rules, recordedVars, values);
      const stepFacts = { durationMs: step.durationMs, place: placeOf(step.measures.url) };
      const inStep = changedFiles.length ? designation.changedFunctionsIn(b, step.coverage, changedFiles, step.measures.network, step.measures.console) : [];
      const earlier = earlierChanged.filter((e) => !inStep.some((f) => f.file === e.file && f.function === e.function));
      const changedFunctions = [...inStep, ...earlier.map((e) => ({ ...e, inEarlierStep: e.step }))];
      for (const f of inStep) if (!earlierChanged.some((e) => e.file === f.file && e.function === f.function)) earlierChanged.push({ ...f, step: ref.ordinal });
      const base = { step: ref.ordinal, action: describeAction(ref.action), traceId: step.traceId, changedFunctions };
      if (step.outcome === 'failed') {
        deviations.push({ ...base, measure: 'action', class: 'strict', kind: 'impossible', reference: describeAction(ref.action), observed: step.error });
        outcome = 'failed';
        b.live.stepEnd(live, ref.ordinal, { ...stepFacts, state: 'impossible', error: step.error, deviations: 1 });
        break;
      }
      if (step.measures.http) Object.assign(values, step.measures.http.captured);
      const comparison = compareStep(ref.measures, step.measures, b.rules, recordedVars, values, captured, ref.action as HttpAction);
      const found = [...comparison.deviations, ...checkInvariants(step.measures, stepInvariants(b.invariants, b.contract, ref.action), ref.action)];
      const hidden = { ...hiddenValues(sensitive, { ...values }), ...accountVars };
      for (const d of hideIn(found, hidden)) deviations.push({ ...base, ...d });
      for (const v of comparison.volatileIgnored) for (const rule of v.rules) volatile[rule] = (volatile[rule] || 0) + 1;
      const measured = display && tab.display && kindOf(ref.action) === 'browser' ? await tab.display(display, b.rules) : undefined;
      const defects = (measured?.findings ?? []).map(({ touch, ...f }) => ({ ...f, input: touch ? ('doigt' as const) : ('souris' as const) }));
      if (measured?.unityMeasures?.length) {
        for (const m of measured.unityMeasures) unityMeasures.push({ ...m, view: `pas ${ref.ordinal}` });
      }
      if (measured?.snapshots?.length) {
        for (const sv of measured.snapshots) snapshotViews.push({ view: `pas ${ref.ordinal}`, ...sv });
      }
      // Image de chaque largeur en défaut, écrite à part : le rejeu d'essai n'écrit rien en base.
      const files = measured?.images.length ? rehearsalImages(b.name, journey, ref.ordinal, measured.images) : new Map<number, string>();
      for (const d of defects) displayed.push({ step: ref.ordinal, action: base.action, ...d, ...(files.has(d.width) ? { imageFile: files.get(d.width) } : {}), changedFunctions: base.changedFunctions });
      const stepErrors = defects.filter((d) => d.severity !== 'indicator').length;
      b.live.stepEnd(live, ref.ordinal, {
        ...stepFacts,
        state: found.length || stepErrors ? 'écarts' : 'fait',
        deviations: found.length,
        display: defects,
        ...(httpAction
          ? { http: hideIn(httpStepView(httpAction, step.measures, { diffs: found, ignored: comparison.volatileIgnored, functions: serverFunctions(step.coverage, common, found.length ? base.changedFunctions : [], null), variables: values }), hidden) }
          : {}),
      });
    }
    // Un rejeu d'essai remet l'état comme un rejeu : ses propres derniers pas de remise en état quand il s'arrête avant eux,
    // sinon, s'il a écrit, les gestes de remise en état de la référence active.
    const plan = restorePlan(recorded.map((r) => r.action), outcome === 'clean' ? recorded.length : reached, active);
    if (plan.own || writes.length) restored = await playRestore(b, drivers, plan.steps, values, { ...hiddenValues(sensitive, values), ...accountVars }, visited);
  } catch (e) {
    outcome = 'error';
    error = (e as Error).message;
    throw e;
  } finally {
    if (display) {
      const resolvedDisplay = resolveRules(display);
      const unityRule = resolvedDisplay.find((r) => r.rule.id === 'component-unity' && r.enabled);
      if (unityRule && unityMeasures.length) {
        for (let i = displayed.length - 1; i >= 0; i--) {
          if (displayed[i].rule === 'component-unity') displayed.splice(i, 1);
        }
        for (const uf of evaluateComponentUnity(unityMeasures, display.exceptions, unityRule.severity)) {
          displayed.push({
            step: 0,
            action: 'vues comparées',
            rule: uf.rule,
            title: uf.title,
            width: uf.width,
            input: uf.touch ? 'doigt' : 'souris',
            element: uf.element,
            label: uf.label,
            value: uf.value,
            expected: uf.expected,
            ...(uf.detail ? { detail: uf.detail } : {}),
            ...(uf.severity === 'indicator' ? { severity: uf.severity } : {}),
            changedFunctions: [],
          });
        }
      }
      const sizeRule = resolvedDisplay.find((r) => r.rule.id === 'component-size-consistency' && r.enabled);
      if (sizeRule && snapshotViews.length) {
        const sp = sizeRule.params(false);
        for (const sf of evaluateComponentSizeConsistency(
          snapshotViews,
          {
            ...(typeof sp.tolerance === 'number' ? { tolerance: sp.tolerance } : {}),
            ...(typeof sp.minimumViews === 'number' ? { minimumViews: sp.minimumViews } : {}),
            ...(typeof sp.maximumControlHeight === 'number' ? { maximumControlHeight: sp.maximumControlHeight } : {}),
          },
          sizeRule.severity,
        )) {
          displayed.push({
            step: 0,
            action: 'vues comparées',
            rule: sf.rule,
            title: sf.title,
            width: sf.width,
            input: sf.touch ? 'doigt' : 'souris',
            element: sf.element,
            label: sf.label,
            value: sf.value,
            expected: sf.expected,
            ...(sf.detail ? { detail: sf.detail } : {}),
            ...(sf.severity === 'indicator' ? { severity: sf.severity } : {}),
            changedFunctions: [],
          });
        }
      }
    }
    b.live.end(live, { outcome: outcome === 'clean' && (deviations.length || displayed.some(holding)) ? 'deviations' : outcome, error });
    await withTimeout(tab.close(), 3000).catch(() => {});
    await drivers.close().catch(() => {});
  }
  if (outcome === 'clean' && (deviations.length || displayed.some(holding))) outcome = 'deviations';
  // Mêmes défauts que la proposition (captureDefects) : ceux d'un pas, hors indicateurs ; les autres sont rendus à part.
  const blocking = displayed.filter(holding);
  const other = displayed.filter((d) => !holding(d));
  designation.settleDesignations(b.contract, deviations, changedFiles);
  const groups = zoneGroups(groupDeviations(deviations, b.rules)).map(({ ids, traceIds, ...g }: any) => g);
  const written = [...new Set(writes)];
  const notUndone = written.length && !active.actions.length ? written : [];
  // Exécution d'essai inscrite, reliée à sa session ou sa proposition et à leur capture : ses valeurs retrouvent l'origine d'une donnée.
  await event(b, 'rehearsal-finished', {
    journey,
    actor: by ?? undefined,
    ...(input.proposal !== undefined ? { proposal: input.proposal } : {}),
    detail: { ...(input.session !== undefined ? { session: input.session } : {}), capture: captureId, outcome, variables: hideIn(values, { ...hiddenValues(sensitive, values), ...accountVars }), ...(written.length ? { writes: written } : {}), ...(restored.length ? { restored } : {}), ...(notUndone.length ? { notUndone } : {}) },
  }).catch(() => {});
  return {
    rehearsal: input.session !== undefined ? { session: input.session } : { proposal: input.proposal },
    variables: hideIn(values, { ...hiddenValues(sensitive, values), ...accountVars }),
    journey,
    ...(account ? { account } : {}),
    steps: recorded.length,
    outcome,
    ...(error ? { error } : {}),
    ...(restored.length ? { restored } : {}),
    ...(notUndone.length ? { notUndone, notUndoneNote: `Parcours sans remise en état : les écritures de ce rejeu d'essai restent dans l'application (${notUndone.join(', ')}).` } : {}),
    durationMs: Date.now() - t0,
    deviationCount: deviations.length,
    deviations: groups,
    displayCount: blocking.length,
    ...(blocking.length ? { display: groupDefects(blocking) } : {}),
    ...(other.length ? { displayNotHolding: { count: other.length, groups: groupDefects(other), note: "indicateurs et règles entre vues (pas 0) : ils ne retiennent pas la proposition, qui ne les compte pas" } } : {}),
    ...(Object.keys(volatile).length ? { volatileIgnored: volatile } : {}),
    note: 'Rejeu d\'essai comparé aux pas enregistrés : aucune exécution, référence ni écart écrits en base ; fonctions désignées sur les fichiers changés depuis l\'enregistrement.' +
      (display ? ` display : défauts d'affichage à toutes les largeurs ; images des largeurs en défaut dans ${rehearsalDir(b.name, journey)} (images des éléments), remplacées au rejeu d'essai suivant.` : ''),
  };
}
