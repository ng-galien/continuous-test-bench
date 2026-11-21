import fs from 'node:fs';
import path from 'node:path';
import { loadDisplay, root, runDir } from './config.ts';
import { checkInvariants, compareStep, type Deviation, type Measures, type Variables } from './compare.ts';
import type { StepCoverage } from './coverage.ts';
import { all, one } from './db.ts';
import { actionTimeoutAfterCauseMs } from './browser.ts';
import { describeAction, kindOf, openRunner, type Action } from './driver.ts';
import type { HttpAction } from './http.ts';
import { activeReference, BenchError, capturedNames, generateValues, journeyByName, saveDisplay, saveStep, servedPath, sleep, substitute, type ChangedFile, type RunDefect } from './common.ts';
import type { DisplayConfig } from './display/config.ts';
import { newPlan } from './display/sweep.ts';
import { httpStepView, plumbing, serverFunctions } from './thread.ts';
import * as designation from './designation.ts';
import { groupDefects, groupDeviations, zoneGroups } from './response.ts';
import type { Bench } from './engine.ts';
import { placeOf } from './live.ts';

const appLog = () => path.join(runDir, 'app.log');

export function appLogSize(): number {
  try {
    return fs.statSync(appLog()).size;
  } catch {
    return 0;
  }
}

export function appLogSince(offset: number): string {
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

export function appLogCrashed(offset: number): boolean {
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

export function appLogFailure(offset: number): string | null {
  return failureFromLog(appLogSince(offset));
}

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

const httpOf = (action: Action) => (kindOf(action) === 'http' ? (action as HttpAction) : null);

export async function replay(
  b: Bench,
  journeyName: string,
  trigger: 'change' | 'agent',
  options: { change?: { id: number; files: ChangedFile[] }; files?: ChangedFile[]; by?: string; shouldAbort?: () => string | null; display?: 'full' } = {},
) {
  const changedFiles = options.change?.files ?? options.files;
  const journey = await journeyByName(b.pool, journeyName);
  if (!journey) throw new BenchError(`Parcours inconnu : ${journeyName}.`);
  const reference = await activeReference(b.pool, journey.id);
  if (!reference) throw new BenchError(`Le parcours ${journeyName} n'a pas de référence validée.`);
  const refCapture = await one<{ variables: Variables }>(b.pool, 'select variables from capture where id = $1', [reference.capture_id]);
  const refSteps = await all<{ ordinal: number; action: Action; measures: Measures; trace_id: string }>(
    b.pool,
    'select ordinal, action, measures, trace_id from capture_step where capture_id = $1 and ordinal > 0 order by ordinal',
    [reference.capture_id],
  );
  const values = generateValues(journey.definition.variables);
  const capture = await one<{ id: number }>(
    b.pool,
    `insert into capture (journey_id, journey_name, origin, agent, variables, rules_hash) values ($1, $2, 'run', $3, $4, $5) returning id`,
    [journey.id, journeyName, options.by ?? null, values, b.rulesHash],
  );
  const run = await one<{ id: number }>(
    b.pool,
    `insert into run (journey_id, reference_id, capture_id, change_id, trigger, requested_by) values ($1, $2, $3, $4, $5, $6) returning id`,
    [journey.id, reference.id, capture!.id, options.change?.id ?? null, trigger, options.by ?? null],
  );
  await b.event('replay-started', { run: run!.id, change: options.change?.id, journey: journeyName, actor: options.by });
  if (trigger === 'agent' && !b.changeRunning) b.setPhase(`rejeu de ${journeyName} demandé par ${options.by || 'un agent'}`);
  b.active.set(run!.id, { journey: journeyName, trigger, startedAt: new Date(), step: 0, steps: refSteps.length, by: options.by ?? null });
  await b.publishState();
  const live = b.live.begin({ kind: trigger, journey: journeyName, by: options.by, change: options.change?.id, run: run!.id, total: refSteps.length });
  let startError: string | null = null;
  const kind = kindOf(refSteps[0]?.action);
  const captured = capturedNames(refSteps.map((r) => r.action));
  const common = kind === 'http' ? await plumbing(b.pool) : new Set<string>();
  const opened = await openRunner(kind, b.browsers, false).catch((e: Error) => {
    startError = `navigateur impossible à démarrer : ${String(e.message || e).split('\n')[0]}`;
    return null;
  });
  let display: DisplayConfig | null = null;
  try {
    display = kind === 'browser' ? loadDisplay(b.contract) : null;
  } catch (e) {
    startError ??= (e as Error).message;
  }
  const plan = newPlan(options.display === 'full' || (display !== null && (await lastRunHadDefects(b, journey.id))), (changedFiles ?? []).flatMap((f) => servedPath(b.contract, f.path) ?? []));
  const frames = opened?.frames();
  if (frames) b.live.attach(live, frames);
  const tab = opened!;
  const deadline = Date.now() + runTimeoutMs;
  let error: string | null = null;
  const deviations: (Deviation & { id?: number; step: number; action: string; traceId: string; changedFunctions: unknown[] })[] = [];
  const volatile: { step: number; measure: string; rules: string[]; reference: string; observed: string }[] = [];
  const displayed: RunDefect[] = [];
  const executed: StepCoverage[] = [];
  let outcome: 'clean' | 'deviations' | 'failed' | 'interrupted' | 'error' = 'clean';
  const earlierChanged: { file: string; function: string; lines: number[]; step: number }[] = [];
  const notExecuted: string[] = [];
  const visited: string[] = [];
  try {
    if (startError) {
      outcome = 'error';
      error = startError;
    } else if (!b.app.reachable) {
      outcome = 'error';
      error = `application injoignable (${b.contract.baseUrl}${b.contract.health}) au début du rejeu`;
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
      b.active.get(run!.id)!.step = ref.ordinal;
      void b.publishState();
      const httpAction = httpOf(ref.action);
      b.live.stepStart(live, ref.ordinal, describeAction(ref.action), httpAction ? httpStepView(httpAction, null) : undefined);
      const stepStart = Date.now();
      let down: () => void = () => {};
      const appDown = new Promise<'down'>((resolve) => {
        down = () => resolve('down');
        b.downWaiters.push(down);
      });
      const step = await Promise.race([
        withTimeout(
          tab.step({
            action: substitute(ref.action, values),
            contract: b.contract,
            pool: b.pool,
            server: b.server,
            lock: b.lock,
            visited,
            onTrace: (traceId) => b.live.trace(live, ref.ordinal, traceId),
            ...(earlierChanged.some((e) => designation.causeFacts[e.function]) ? { actionTimeoutMs: actionTimeoutAfterCauseMs } : {}),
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
      b.downWaiters = b.downWaiters.filter((w) => w !== down);
      if (!step) {
        outcome = 'error';
        b.live.stepEnd(live, ref.ordinal, { state: 'non enregistré', error });
        break;
      }
      if (step === 'down' || !b.app.reachable || b.lastDownAt >= stepStart || unreachableIn(step.measures, step.error)) {
        outcome = 'error';
        error = `application injoignable (${b.contract.baseUrl}${b.contract.health}) pendant le pas ${ref.ordinal} (${describeAction(ref.action)})`;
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
      const breaches = checkInvariants(step.measures, b.invariants);
      await saveStep(b.pool, capture!.id, ref.ordinal, step, breaches);
      visited.push(step.measures.url);
      executed.push(step.coverage);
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
      plan.touched ||= inStep.length > 0;
      const measured = display && tab.display ? await b.lock(() => tab.display!(display!, plan)) : undefined;
      plan.touched ||= Boolean(measured?.touched);
      const defects = await saveDisplay(b.pool, capture!.id, ref.ordinal, measured);
      const comparison = compareStep(ref.measures, step.measures, b.rules, refCapture!.variables, values, captured);
      for (const d of [...comparison.deviations, ...breaches]) deviations.push({ ...base, ...d });
      const stepDeviations = comparison.deviations.length + breaches.length;
      for (const d of defects) displayed.push({ step: ref.ordinal, action: base.action, ...d, changedFunctions });
      b.live.stepEnd(live, ref.ordinal, {
        ...stepFacts,
        state: stepDeviations || defects.length ? 'écarts' : 'fait',
        deviations: stepDeviations,
        display: defects,
        ...(httpAction
          ? {
              http: httpStepView(httpAction, step.measures, {
                diffs: [...comparison.deviations, ...breaches],
                ignored: comparison.volatileIgnored,
                functions: serverFunctions(step.coverage, common, stepDeviations ? changedFunctions : [], options.change?.id ?? null),
              }),
            }
          : {}),
      });
      for (const v of comparison.volatileIgnored) volatile.push({ step: ref.ordinal, ...v });
      await b.pool.query('insert into run_step (run_id, ordinal, volatile_ignored) values ($1, $2, $3)', [
        run!.id,
        ref.ordinal,
        JSON.stringify(comparison.volatileIgnored),
      ]);
    }
  } catch (e) {
    outcome = 'error';
    error = (e as Error).message;
    throw e;
  } finally {
    b.live.end(live, { outcome: outcome === 'clean' && (deviations.length || displayed.length) ? 'deviations' : outcome, error });
    b.active.delete(run!.id);
    if (trigger === 'agent' && !b.changeRunning) b.status = { phase: b.active.size ? b.status.phase : 'au repos', since: new Date() };
    if (opened) await withTimeout(opened.close(), 3000).catch(() => {});
    await b.publishState();
  }
  if (outcome === 'interrupted' || outcome === 'error') {
    deviations.length = 0;
    volatile.length = 0;
    displayed.length = 0;
  }
  if (outcome === 'clean' && (deviations.length || displayed.length)) outcome = 'deviations';
  for (const d of deviations) {
    const row = await one<{ id: number }>(
      b.pool,
      `insert into deviation (run_id, ordinal, measure, class, kind, reference, observed, trace_id, changed_functions)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9) returning id`,
      [run!.id, d.step, d.measure, d.class, d.kind, JSON.stringify(d.reference), JSON.stringify(d.observed), d.traceId, JSON.stringify(d.changedFunctions)],
    );
    d.id = row!.id;
  }
  await b.pool.query('update run set outcome = $2, error = $3, finished_at = now() where id = $1', [run!.id, outcome, error]);
  await b.pool.query('update capture set finished_at = now(), variables = $2 where id = $1', [capture!.id, values]);
  if (outcome === 'clean') await b.pool.query('update reference set selection_capture_id = $2 where id = $1', [reference.id, capture!.id]);
  await b.event('replay-finished', { run: run!.id, change: options.change?.id, journey: journeyName, detail: { outcome, deviations: deviations.length, error } });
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
    display: displayed,
    executed,
    notExecuted,
  };
}

/** La dernière exécution close du parcours porte un défaut d'affichage : le rejeu suivant mesure toutes les largeurs. */
async function lastRunHadDefects(b: Bench, journeyId: number): Promise<boolean> {
  const row = await one<{ found: boolean }>(
    b.pool,
    `select exists (select 1 from capture_step s where s.capture_id = (select capture_id from run where journey_id = $1 and finished_at is not null and outcome in ('clean', 'deviations', 'failed') order by id desc limit 1)
       and jsonb_array_length(coalesce(s.display->'defects', '[]')) > 0) as found`,
    [journeyId],
  );
  return Boolean(row?.found);
}

export async function monitorApp(b: Bench): Promise<void> {
  let reachable = false;
  try {
    const res = await fetch(b.contract.baseUrl + b.contract.health, { signal: AbortSignal.timeout(1500) });
    reachable = res.ok;
  } catch {
    reachable = false;
  }
  if (!reachable) b.lastDownAt = Date.now();
  if (reachable !== b.app.reachable) {
    b.app = { reachable, since: new Date() };
    if (!reachable) b.downWaiters.splice(0).forEach((w) => w());
    await b.event(reachable ? 'app-reachable' : 'app-unreachable', { detail: { url: b.contract.baseUrl + b.contract.health } });
    await b.publishState();
  }
  if (reachable && b.server.connected === false && !b.changeRunning) {
    const before = b.server.pid;
    await b.server.ensure().catch(() => {});
    if (before && b.server.pid && b.server.pid !== before) {
      await b.event('app-restarted', { detail: { pidBefore: before, pidAfter: b.server.pid } });
      await b.publishState();
    }
  }
}

const unreachableErrors = /ERR_CONNECTION_(REFUSED|RESET|CLOSED)|ERR_EMPTY_RESPONSE/;

/** Signe, dans les mesures d'un pas, que l'application ne répondait pas : page d'erreur du navigateur ou connexion refusée. */
export function unreachableIn(measures: Pick<Measures, 'url' | 'network'>, error: string | null): string | null {
  const failed = measures.network.find((n) => n.failure && unreachableErrors.test(n.failure));
  if (failed) return `${failed.method} ${failed.path} → ${failed.failure}`;
  if (measures.url.startsWith('chrome-error://')) return `page d'erreur du navigateur (${measures.url})`;
  if (error && unreachableErrors.test(error)) return error;
  return null;
}

/** Attend que l'application réponde de nouveau, inspecteur rejoint ; rend false après le délai. */
export async function waitReachable(b: Bench, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await healthy(b)) {
      await b.server.ensure().catch(() => {});
      return true;
    }
    await sleep(150);
  }
  return false;
}

export async function healthy(b: Bench): Promise<boolean> {
  try {
    const res = await fetch(b.contract.baseUrl + b.contract.health, { signal: AbortSignal.timeout(1000) });
    return res.ok;
  } catch {
    return false;
  }
}

export async function stoppedDuringReplay(b: Bench, logOffset: number, runs: { journey: string; outcome: string; error?: string }[]) {
  const deadline = Date.now() + 2500;
  while (!appLogCrashed(logOffset) && Date.now() < deadline) {
    if (await healthy(b)) break;
    await sleep(100);
  }
  const crashed = appLogCrashed(logOffset);
  if (!crashed && (await healthy(b))) return null;
  const first = runs.find((r) => r.outcome === 'error' && /^application injoignable/.test(r.error || ''))!;
  return {
    message: `l'application s'est arrêtée pendant le rejeu de ${first.journey} : les parcours suivants n'ont pas pu être vérifiés, et le code modifié non exercé n'est pas établi`,
    cause: crashed ? appLogFailure(logOffset) : null,
    during: first.journey,
  };
}

export async function errorRun(b: Bench, journeyName: string, changeId: number, message: string) {
  const journey = await journeyByName(b.pool, journeyName);
  const reference = journey ? await activeReference(b.pool, journey.id) : undefined;
  const capture = await one<{ id: number }>(
    b.pool,
    `insert into capture (journey_id, journey_name, origin, variables, rules_hash, finished_at) values ($1, $2, 'run', '{}', $3, now()) returning id`,
    [journey?.id ?? null, journeyName, b.rulesHash],
  );
  const run = await one<{ id: number }>(
    b.pool,
    `insert into run (journey_id, reference_id, capture_id, change_id, trigger, outcome, error, finished_at)
     values ($1, $2, $3, $4, 'change', 'error', $5, now()) returning id`,
    [journey!.id, reference!.id, capture!.id, changeId, message],
  );
  await b.event('replay-finished', { run: run!.id, change: changeId, journey: journeyName, detail: { outcome: 'error', error: message } });
  b.live.end(b.live.begin({ kind: 'change', journey: journeyName, change: changeId, run: run!.id }), { outcome: 'error', error: message });
  return { run: run!.id, journey: journeyName, outcome: 'error' as const, error: message, deviations: [], volatileIgnored: [], display: [] as RunDefect[], executed: [] as StepCoverage[], notExecuted: [] as string[] };
}

export async function waitForRestart(b: Bench, superseded: () => string | null, logOffset = appLogSize()): Promise<void> {
  const before = b.server.pid;
  b.server.suspend(300);
  const deadline = Date.now() + 15000;
  const restartWindow = Date.now() + 2500;
  while (Date.now() < deadline && !superseded()) {
    if (appLogCrashed(logOffset)) return;
    await b.server.ensure().catch(() => {});
    const restarted = b.server.connected && b.server.pid !== before;
    if (restarted || (Date.now() > restartWindow && b.server.connected)) break;
    if (b.server.connected) b.server.suspend(200);
    await sleep(100);
  }
  while (Date.now() < deadline && !superseded()) {
    if (appLogCrashed(logOffset)) return;
    try {
      const res = await fetch(b.contract.baseUrl + b.contract.health, { signal: AbortSignal.timeout(1000) });
      if (res.ok) {
        if (!b.app.reachable) {
          b.app = { reachable: true, since: new Date() };
          await b.event('app-reachable', { detail: { url: b.contract.baseUrl + b.contract.health } });
        }
        return;
      }
    } catch {}
    await sleep(100);
  }
}

/**
 * Rejeu d'essai d'un enregistrement non validé (session ouverte ou proposition en attente) : ses pas sont rejoués sans
 * navigateur visible, avec des variables neuves, et comparés aux pas de l'enregistrement. Aucune exécution, aucune
 * référence ni aucun écart n'est écrit en base.
 */
export async function rehearse(b: Bench, input: { session?: string; proposal?: number }) {
  if ((input.session === undefined) === (input.proposal === undefined)) throw new BenchError('rehearse : donnez session ou proposal, l\'un des deux.');
  let journey: string;
  let captureId: number;
  let spec: Record<string, { kind: 'unique'; prefix: string }>;
  let by: string | null = null;
  if (input.session !== undefined) {
    const s = b.session(input.session);
    by = s.agent;
    journey = s.journey;
    captureId = s.captureId;
    spec = s.variables;
  } else {
    const p = await one<{ journey_name: string; capture_id: number; status: string; proposed_by: string; definition: { variables: typeof spec } }>(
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
  }
  const recorded = await all<{ ordinal: number; action: Action; measures: Measures }>(
    b.pool,
    'select ordinal, action, measures from capture_step where capture_id = $1 and ordinal > 0 order by ordinal',
    [captureId],
  );
  if (!recorded.length) throw new BenchError('Aucun pas enregistré à rejouer.');
  const recordedVars = (await one<{ variables: Variables }>(b.pool, 'select variables from capture where id = $1', [captureId]))?.variables ?? {};
  const values = generateValues(spec);
  const t0 = Date.now();
  const live = b.live.begin({ kind: 'rehearsal', journey, by, total: recorded.length });
  const captured = capturedNames(recorded.map((r) => r.action));
  const common = kindOf(recorded[0].action) === 'http' ? await plumbing(b.pool) : new Set<string>();
  const tab = await openRunner(kindOf(recorded[0].action), b.browsers, false).catch((e: Error) => {
    b.live.end(live, { outcome: 'error', error: e.message });
    throw e;
  });
  const frames = tab.frames();
  if (frames) b.live.attach(live, frames);
  const display = tab.kind === 'browser' ? loadDisplay(b.contract) : null;
  const plan = newPlan(true);
  const displayed: RunDefect[] = [];
  const deviations: any[] = [];
  const volatile: Record<string, number> = {};
  const visited: string[] = [];
  let outcome: 'clean' | 'deviations' | 'failed' | 'error' = 'clean';
  let error: string | null = null;
  try {
    for (const ref of recorded) {
      const httpAction = httpOf(ref.action);
      b.live.stepStart(live, ref.ordinal, describeAction(ref.action), httpAction ? httpStepView(httpAction, null) : undefined);
      const step = await withTimeout(
        tab.step({
          action: substitute(ref.action, values),
          contract: b.contract,
          pool: b.pool,
          server: b.server,
          lock: b.lock,
          visited,
          onTrace: (traceId) => b.live.trace(live, ref.ordinal, traceId),
        }),
        stepTimeoutMs,
      ).catch((e: Error) => {
        error = `pas ${ref.ordinal} (${describeAction(ref.action)}) : ${e.message}`;
        return null;
      });
      if (!step) {
        outcome = 'error';
        b.live.stepEnd(live, ref.ordinal, { state: 'non enregistré', error });
        break;
      }
      visited.push(step.measures.url);
      const stepFacts = { durationMs: step.durationMs, place: placeOf(step.measures.url) };
      const base = { step: ref.ordinal, action: describeAction(ref.action), traceId: step.traceId, changedFunctions: [] };
      if (step.outcome === 'failed') {
        deviations.push({ ...base, measure: 'action', class: 'strict', kind: 'impossible', reference: describeAction(ref.action), observed: step.error });
        outcome = 'failed';
        b.live.stepEnd(live, ref.ordinal, { ...stepFacts, state: 'impossible', error: step.error, deviations: 1 });
        break;
      }
      if (step.measures.http) Object.assign(values, step.measures.http.captured);
      const comparison = compareStep(ref.measures, step.measures, b.rules, recordedVars, values, captured);
      const found = [...comparison.deviations, ...checkInvariants(step.measures, b.invariants)];
      for (const d of found) deviations.push({ ...base, ...d });
      for (const v of comparison.volatileIgnored) for (const rule of v.rules) volatile[rule] = (volatile[rule] || 0) + 1;
      const measured = display && tab.display ? await b.lock(() => tab.display!(display!, plan)) : undefined;
      const defects = (measured?.findings ?? []).map(({ touch, ...f }) => ({ ...f, input: touch ? ('doigt' as const) : ('souris' as const) }));
      for (const d of defects) displayed.push({ step: ref.ordinal, action: base.action, ...d, changedFunctions: [] });
      b.live.stepEnd(live, ref.ordinal, {
        ...stepFacts,
        state: found.length || defects.length ? 'écarts' : 'fait',
        deviations: found.length,
        display: defects,
        ...(httpAction
          ? { http: httpStepView(httpAction, step.measures, { diffs: found, ignored: comparison.volatileIgnored, functions: serverFunctions(step.coverage, common, [], null) }) }
          : {}),
      });
    }
  } catch (e) {
    outcome = 'error';
    error = (e as Error).message;
    throw e;
  } finally {
    b.live.end(live, { outcome: outcome === 'clean' && (deviations.length || displayed.length) ? 'deviations' : outcome, error });
    await withTimeout(tab.close(), 3000).catch(() => {});
  }
  if (outcome === 'clean' && (deviations.length || displayed.length)) outcome = 'deviations';
  const groups = zoneGroups(groupDeviations(deviations, b.rules)).map(({ ids, traceIds, ...g }: any) => g);
  return {
    rehearsal: input.session !== undefined ? { session: input.session } : { proposal: input.proposal },
    journey,
    steps: recorded.length,
    outcome,
    ...(error ? { error } : {}),
    durationMs: Date.now() - t0,
    deviationCount: deviations.length,
    deviations: groups,
    ...(displayed.length ? { displayCount: displayed.length, display: groupDefects(displayed) } : {}),
    ...(Object.keys(volatile).length ? { volatileIgnored: volatile } : {}),
    note: 'Rejeu d\'essai comparé aux pas enregistrés : aucune exécution, référence ni écart écrits en base. display : défauts d\'affichage à toutes les largeurs, sans image.',
  };
}
