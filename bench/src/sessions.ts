import crypto from 'node:crypto';
import { checkInvariants, lineChanges, type Deviation, type Variables } from './compare.ts';
import type pg from 'pg';
import { all, one } from './db.ts';
import { describeAction, kindOf, openRunner, type Action, type DriverKind, type Runner, type StepResult } from './driver.ts';
import { httpActionProblem, httpVocabulary, type HttpAction } from './http.ts';
import { BenchError, generateValues, journeyByName, placeholders, saveStep, substitute, validateAction, type JourneyDefinition } from './common.ts';
import { unreachableIn, waitReachable } from './replay.ts';
import type { Project } from './project.ts';
import { event, publishState } from './state.ts';
import { placeOf } from './live.ts';
import { httpStepView, plumbing, plumbingShare, serverFunctions } from './thread.ts';

export { commonFunctions, plumbingShare } from './thread.ts';

const restartWaitMs = Number(process.env.CTB_SESSION_RESTART_WAIT_MS || 15000);

export type Session = {
  id: string;
  agent: string;
  journey: string;
  title: string;
  variables: Record<string, { kind: 'unique'; prefix: string }>;
  /** Valeurs des variables : générées à l'ouverture, puis capturées par les pas HTTP. */
  values: Variables;
  generated: Variables;
  captureId: number;
  /** Pilote ouvert au premier pas, selon sa sorte : un parcours HTTP n'ouvre aucun navigateur. */
  tab: Runner | null;
  kind: DriverKind | null;
  steps: StepResult[];
  startedAt: Date;
  lastActionAt: Date | null;
  /** Exécution suivie en direct. */
  live?: string;
  /** Dernière action refusée ou impossible, non enregistrée : l'action suivante d'une autre sorte est retenue une fois. */
  refused?: { action: string; kind: string } | null;
};

/** Vocabulaire des actions de session_act, un exemple par action. */
export const actionVocabulary =
  'goto {"goto": "/shelves/${shelf}"} ; click {"click": {"role": "button", "name": "Enregistrer"}} ; ' +
  'fill {"fill": {"label": "Titre", "value": "Dune"}} (champ désigné par son étiquette) ; select {"select": {"label": "Étagère", "option": "Romans"}} ; ' +
  'press {"press": {"key": "Enter", "label": "Recherche"}} (label facultatif : touche sur la page sans champ) ; reload {"reload": true} (recharge la page) ; ' +
  'revisit {"revisit": 3} (revient à l\'adresse du pas 3 de l\'exécution, page créée pendant le parcours comprise) ; ' +
  httpVocabulary;

const actionKind = (action: unknown) => (action && typeof action === 'object' ? Object.keys(action as object)[0] ?? '' : '');

const ariaLimit = 60;

function samePage(a: string, b: string): boolean {
  try {
    const x = new URL(a);
    const y = new URL(b);
    return x.origin === y.origin && x.pathname === y.pathname;
  } catch {
    return a === b;
  }
}

/** Arbre du pas : différence avec le pas précédent sur la même page, arbre entier (borné) sur une page nouvelle ou quand il est plus court que sa différence. */
export function ariaOfStep(aria: string[], previous: { url: string; aria: string[] } | undefined, url: string) {
  const changes =
    previous && samePage(previous.url, url)
      ? lineChanges('aria', previous.aria, aria).map((d) =>
          d.kind === 'added' ? `+ ${d.observed}` : d.kind === 'removed' ? `- ${d.reference}` : `~ ${d.reference} → ${String(d.observed).trim()}`,
        )
      : null;
  if (changes && changes.length < aria.length) {
    return {
      ariaChanges: changes.slice(0, ariaLimit),
      ...(changes.length > ariaLimit ? { ariaTruncated: `${changes.length - ariaLimit} changements de plus : session_observe rend l'arbre entier` } : {}),
    };
  }
  return {
    aria: aria.slice(0, ariaLimit),
    ...(aria.length > ariaLimit ? { ariaTruncated: `${aria.length - ariaLimit} lignes de plus : session_observe rend l'arbre entier` } : {}),
  };
}

/** Fonctions exécutées du pas, sans la plomberie commune aux pas des références (commonFunctions). */
export function executedOfStep(coverage: StepResult['coverage'], plumbing: Set<string>) {
  let omitted = 0;
  const executed: Record<string, string[]> = {};
  for (const [file, c] of Object.entries(coverage)) {
    const names = [...new Set(c.functions.map((f) => f.name))];
    const kept = names.filter((name) => !plumbing.has(`${file}#${name}`));
    omitted += names.length - kept.length;
    if (kept.length) executed[file] = kept;
  }
  return { executed, ...(omitted ? { executedOmitted: `${omitted} fonction(s) de plomberie omise(s) : exécutées dans au moins ${plumbingShare * 100} % des pas des références` } : {}) };
}

export function summarizeStep(step: StepResult, breaches: Deviation[], previous?: StepResult, plumbing: Set<string> = new Set()) {
  const http = step.measures.http;
  if (http) {
    return {
      action: describeAction(step.action),
      outcome: step.outcome,
      error: step.error,
      request: `${http.method} ${http.path}`,
      status: http.status,
      headers: http.headers,
      body: http.body,
      ...(Object.keys(http.captured).length ? { captured: http.captured } : {}),
      durationMs: step.durationMs,
      traceId: step.traceId,
      breaches,
      ...(step.warnings.length ? { warnings: step.warnings } : {}),
      ...executedOfStep(step.coverage, plumbing),
    };
  }
  return {
    action: describeAction(step.action),
    outcome: step.outcome,
    error: step.error,
    url: step.measures.url,
    ...ariaOfStep(step.measures.aria, previous?.measures, step.measures.url),
    network: step.measures.network.filter((n) => n.type !== 'stylesheet').map((n) => `${n.method} ${n.path} → ${n.failure || n.status} (${n.durationMs} ms)`),
    console: step.measures.console,
    pageHeight: step.measures.pageHeight,
    durationMs: step.durationMs,
    traceId: step.traceId,
    breaches,
    ...(step.warnings.length ? { warnings: step.warnings } : {}),
    ...executedOfStep(step.coverage, plumbing),
  };
}

export async function openSession(b: Project, input: { journey: string; agent: string; title?: string; variables?: JourneyDefinition['variables'] }) {
  if (!input.agent?.trim()) throw new BenchError('Le nom de l\'agent est obligatoire.');
  if (!/^[a-z0-9][a-z0-9-]*$/.test(input.journey)) throw new BenchError('Nom de parcours invalide : minuscules, chiffres et tirets.');
  const taken = await one<{ project: string }>(
    b.pool,
    `select p.name as project from journey j join project p on p.id = j.project_id where j.name = $1 and j.project_id <> $2
     union all
     select p.name from proposal x join project p on p.id = x.project_id where x.journey_name = $1 and x.project_id <> $2 and x.status = 'pending'
     limit 1`,
    [input.journey, b.id],
  );
  if (taken) throw new BenchError(`Le nom de parcours ${input.journey} est pris par le projet ${taken.project}.`);
  const existing = await journeyByName(b.pool, input.journey, b.id);
  const title = input.title || existing?.title;
  if (!title) throw new BenchError('Nouveau parcours : donnez un titre.');
  const variables = input.variables || existing?.definition.variables || {};
  const values = generateValues(variables);
  const capture = await one<{ id: number }>(
    b.pool,
    `insert into capture (journey_id, journey_name, origin, agent, variables, rules_hash, project_id) values ($1, $2, 'session', $3, $4, $5, $6) returning id`,
    [existing?.id ?? null, input.journey, input.agent, values, b.rulesHash, b.id],
  );
  const id = crypto.randomBytes(6).toString('hex');
  const live = b.live.begin({ project: b.name, kind: 'session', journey: input.journey, by: input.agent });
  b.sessions.set(id, { id, agent: input.agent, journey: input.journey, title, variables, values, generated: { ...values }, captureId: capture!.id, tab: null, kind: null, steps: [], startedAt: new Date(), lastActionAt: null, live });
  await event(b, 'session-opened', { journey: input.journey, actor: input.agent, detail: { session: id, capture: capture!.id } });
  await publishState(b);
  return {
    session: id,
    journey: input.journey,
    existingReference: Boolean(existing),
    variables: values,
    hint: 'Écrivez ${nom} dans les actions pour une variable du parcours ; le banc la remplace à chaque exécution.',
  };
}

export function session(b: Project, id: string): Session {
  const s = b.sessions.get(id);
  if (!s) throw new BenchError(`Session inconnue ou fermée : ${id}.`);
  return s;
}

export async function act(b: Project, sessionId: string, rawAction: unknown) {
  const s = session(b, sessionId);
  const kind = kindOf(rawAction);
  const problem = kind === 'http' ? httpActionProblem(rawAction) : null;
  if (problem) {
    s.refused = { action: JSON.stringify(rawAction), kind: actionKind(rawAction) };
    throw new BenchError(`Pas refusé, non exécuté, aucun pas enregistré : ${problem}`);
  }
  if (s.kind && s.kind !== kind) {
    throw new BenchError(
      `Pas refusé : la session enregistre un parcours ${s.kind === 'http' ? 'HTTP' : 'de navigateur'} ; un parcours ne mêle pas pas de navigateur et pas HTTP.`,
    );
  }
  if (!validateAction(rawAction)) {
    s.refused = { action: JSON.stringify(rawAction), kind: actionKind(rawAction) };
    throw new BenchError(
      `Action refusée, non exécutée, aucun pas enregistré : une action sémantique est attendue, avec une seule clé parmi ${actionVocabulary} ; ` +
        `aucune coordonnée n'est acceptée. Reçu : ${JSON.stringify(rawAction)}`,
    );
  }
  if (s.refused && s.refused.kind !== actionKind(rawAction)) {
    const held = s.refused;
    s.refused = null;
    return {
      step: null,
      recorded: false,
      held: `Action retenue, non exécutée : l'action précédente ${held.action} n'a pas été enregistrée, la page n'a pas changé depuis le pas ${s.steps.length}. ` +
        'Renvoyez-la corrigée ; pour exécuter quand même cette action-ci, renvoyez-la telle quelle.',
    };
  }
  const recorded = placeholders(rawAction as Action, s.generated);
  if (!s.tab) {
    s.tab = await openRunner(kind, b.browsers, true);
    s.kind = kind;
    const frames = s.tab.frames();
    if (frames) b.live.attach(s.live!, frames);
  }
  if (!(await waitReachable(b, restartWaitMs))) {
    throw new BenchError(`Application injoignable (${b.contract.baseUrl}${b.contract.health}) depuis ${restartWaitMs / 1000} s : action non exécutée ; réessayez quand elle répond.`);
  }
  const stepStart = Date.now();
  const ordinal = s.steps.length + 1;
  const httpAction = kind === 'http' ? (recorded as HttpAction) : null;
  b.live.stepStart(s.live, ordinal, describeAction(recorded), httpAction ? httpStepView(httpAction, null) : undefined);
  const step = await s.tab!.step({
    action: substitute(recorded, s.values),
    contract: b.contract,
    pool: b.pool,
    server: b.server,
    visited: s.steps.map((st) => st.measures.url),
    onTrace: (traceId) => b.live.trace(s.live, ordinal, traceId),
  });
  step.action = recorded;
  const unreachable = unreachableIn(step.measures, step.error) || (b.lastDownAt >= stepStart ? 'application signalée injoignable pendant le pas' : null);
  if (unreachable) {
    b.live.stepEnd(s.live, ordinal, { state: 'non enregistré', error: unreachable, durationMs: step.durationMs });
    return refuseDuringRestart(b, s, step, unreachable);
  }
  const breaches = checkInvariants(step.measures, b.invariants);
  b.live.stepEnd(s.live, ordinal, {
    state: step.outcome === 'failed' ? 'impossible' : breaches.length ? 'écarts' : 'fait',
    error: step.error,
    durationMs: step.durationMs,
    place: placeOf(step.measures.url),
    deviations: breaches.length,
    ...(httpAction
      ? { http: httpStepView(httpAction, step.measures, { diffs: breaches, functions: serverFunctions(step.coverage, await plumbing(b.pool, b.id), [], null) }) }
      : {}),
  });
  const previous = s.steps.at(-1);
  if (step.outcome === 'done') {
    s.steps.push(step);
    s.refused = null;
    await saveStep(b.pool, s.captureId, ordinal, step, breaches);
    if (step.measures.http && Object.keys(step.measures.http.captured).length) {
      Object.assign(s.values, step.measures.http.captured);
      await b.pool.query('update capture set variables = $2 where id = $1', [s.captureId, s.values]);
    }
  } else {
    s.refused = { action: describeAction(recorded), kind: actionKind(recorded) };
  }
  const versions = await recordingVersions(b.pool, s.captureId);
  s.lastActionAt = new Date();
  await publishState(b);
  return {
    step: step.outcome === 'done' ? ordinal : null,
    recorded: step.outcome === 'done',
    ...(step.outcome === 'done' ? { codeVersion: versions.steps.at(-1)?.codeVersion ?? null } : {}),
    ...(versions.mixed ? { codeVersions: versions.groups, codeVersionsNote: versions.note } : {}),
    ...summarizeStep(step, breaches, previous, await plumbing(b.pool, b.id)),
    ...(step.outcome === 'failed' ? { note: "Action impossible : le pas n'est pas enregistré ; la page est dans l'état observé." } : {}),
  };
}

/**
 * Plusieurs actions en un appel, dans l'ordre : l'enregistrement s'arrête au premier pas non enregistré (action refusée,
 * impossible, retenue ou application injoignable) et le nomme. Chaque pas enregistré est résumé ; le dernier rendu en entier.
 */
export async function actAll(b: Project, sessionId: string, actions: unknown[]) {
  if (!Array.isArray(actions) || !actions.length) throw new BenchError('session_act : actions est une liste non vide d\'actions.');
  const recorded: Record<string, unknown>[] = [];
  let last: any = null;
  for (let i = 0; i < actions.length; i++) {
    let result: any;
    try {
      result = await act(b, sessionId, actions[i]);
    } catch (error) {
      if (!(error instanceof BenchError)) throw error;
      return { recorded, steps: session(b, sessionId).steps.length, stoppedAt: { index: i + 1, action: actions[i], reason: error.message }, notRun: actions.length - i - 1, ...(last ? { last } : {}) };
    }
    last = result;
    if (!result.recorded) {
      const reason = result.held ?? result.refused ?? result.error ?? result.note ?? 'pas non enregistré';
      return { recorded, steps: session(b, sessionId).steps.length, stoppedAt: { index: i + 1, action: actions[i], reason }, notRun: actions.length - i - 1, last };
    }
    if (result.status !== undefined) {
      const { recorded: _r, codeVersion: _c, outcome: _o, error: _e, ...detail } = result;
      recorded.push(detail);
    } else recorded.push({ step: result.step, action: result.action, url: result.url, durationMs: result.durationMs, ...(result.breaches?.length ? { breaches: result.breaches.length } : {}) });
  }
  const http = session(b, sessionId).kind === 'http';
  return { recorded, steps: session(b, sessionId).steps.length, ...(http ? {} : { last }) };
}

type VersionGroup = { steps: string; codeVersion: number | null };

/** Regroupe les pas consécutifs mesurés sur la même version du code (numéro du dernier changement consigné avant le pas). */
export function versionGroups(steps: { ordinal: number; codeVersion: number | null }[]): VersionGroup[] {
  const groups: { from: number; to: number; codeVersion: number | null }[] = [];
  for (const st of steps) {
    const last = groups.at(-1);
    if (last && last.codeVersion === st.codeVersion) last.to = st.ordinal;
    else groups.push({ from: st.ordinal, to: st.ordinal, codeVersion: st.codeVersion });
  }
  return groups.map((g) => ({ steps: g.from === g.to ? String(g.from) : `${g.from}-${g.to}`, codeVersion: g.codeVersion }));
}

/**
 * Version du code de chaque pas d'un enregistrement : capture_step.code_version, numéro du dernier code_change détecté
 * au plus tard au début du pas (null : aucun changement consigné avant). Recalculée à chaque lecture, un changement
 * pouvant être consigné après le pas qu'il précède.
 */
export async function recordingVersions(pool: pg.Pool, captureId: number) {
  await pool.query(
    `with k as (select project_id from capture where id = $1)
     update capture_step s set code_version = (select max(c.id) from code_change c, k where c.detected_at <= s.started_at and c.project_id = k.project_id)
      where s.capture_id = $1
        and s.code_version is distinct from (select max(c.id) from code_change c, k where c.detected_at <= s.started_at and c.project_id = k.project_id)`,
    [captureId],
  );
  const rows = await all<{ ordinal: number; code_version: number | null }>(
    pool,
    'select ordinal, code_version from capture_step where capture_id = $1 and ordinal > 0 order by ordinal',
    [captureId],
  );
  const steps = rows.map((r) => ({ ordinal: r.ordinal, codeVersion: r.code_version }));
  const groups = versionGroups(steps);
  const mixed = groups.length > 1;
  return {
    steps,
    groups,
    mixed,
    note: mixed ? `Pas mesurés sur ${groups.length} versions du code (codeVersions) : réenregistrez le parcours sur la version courante avant de proposer.` : null,
  };
}

async function refuseDuringRestart(b: Project, s: Session, step: StepResult, signal: string) {
  const back = await waitReachable(b, restartWaitMs);
  const previous = s.steps.at(-1)?.measures.url;
  let restored: string | null = null;
  if (back) {
    const target = previous && !previous.startsWith('chrome-error://') ? previous : null;
    restored = await s.tab!.restore(target);
  }
  s.lastActionAt = new Date();
  await event(b, 'session-step-refused', { journey: s.journey, actor: s.agent, detail: { session: s.id, action: describeAction(step.action), signal } });
  await publishState(b);
  return {
    step: null,
    recorded: false,
    refused: `application injoignable pendant le pas (redémarrage probable) : ${signal}`,
    action: describeAction(step.action),
    note: back
      ? `Pas non enregistré. L'application répond de nouveau ; ${
          restored ? `la page est rechargée sur ${restored}, adresse du pas ${s.steps.length}` : 'la page est vide, aucun pas précédent'
        } : rejouez votre action. Les champs remplis depuis le dernier chargement de cette page sont vides : remplissez-les de nouveau (session_observe montre la page).`
      : `Pas non enregistré. L'application ne répond toujours pas après ${restartWaitMs / 1000} s : réessayez plus tard, la page est dans l'état observé.`,
  };
}

/** Retire le dernier pas enregistré de la session ; la page reste dans l'état observé. */
export async function undo(b: Project, sessionId: string) {
  const s = session(b, sessionId);
  const last = s.steps.pop();
  if (!last) throw new BenchError('Aucun pas enregistré dans cette session.');
  const ordinal = s.steps.length + 1;
  await b.pool.query('delete from capture_step where capture_id = $1 and ordinal = $2', [s.captureId, ordinal]);
  b.live.dropStep(s.live, ordinal);
  s.refused = null;
  s.lastActionAt = new Date();
  await event(b, 'session-step-removed', { journey: s.journey, actor: s.agent, detail: { session: s.id, step: ordinal, action: describeAction(last.action) } });
  await publishState(b);
  const previous = s.steps.at(-1);
  return {
    removed: { step: ordinal, action: describeAction(last.action) },
    steps: s.steps.length,
    previousUrl: previous?.measures.url ?? null,
    note:
      "Pas retiré de l'enregistrement. La page et les données de l'application restent dans l'état après ce pas : " +
      (previous ? `si le pas retiré a changé de page, revenez par goto sur l'adresse du pas ${s.steps.length} ; ` : '') +
      'session_observe montre la page.',
  };
}

export async function observe(b: Project, sessionId: string) {
  const s = session(b, sessionId);
  if (!s.tab) return { steps: 0, note: 'aucun pas : le pilote naît au premier pas' };
  const m = (await s.tab.observe()) as Record<string, unknown>;
  return s.kind === 'http' ? { ...m, steps: s.steps.length } : { url: m.url, aria: m.aria, pageHeight: m.pageHeight, steps: s.steps.length };
}

export async function closeSession(b: Project, sessionId: string, reason: 'fermée' | 'proposée' | 'arrêt du banc' = 'fermée') {
  const s = session(b, sessionId);
  b.sessions.delete(sessionId);
  b.live.end(s.live, { outcome: reason });
  await s.tab?.close();
  await recordingVersions(b.pool, s.captureId);
  await b.pool.query('update capture set finished_at = now() where id = $1', [s.captureId]);
  await event(b, 'session-closed', { journey: s.journey, actor: s.agent, detail: { session: sessionId, capture: s.captureId, steps: s.steps.length, reason } });
  await publishState(b);
  return { closed: sessionId };
}
