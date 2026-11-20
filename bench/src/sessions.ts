import crypto from 'node:crypto';
import { chromium, type Browser } from 'playwright';
import { checkInvariants, type Deviation, type Variables } from './compare.ts';
import { one } from './db.ts';
import { describeAction, Tab, type Action, type StepResult } from './browser.ts';
import { BenchError, generateValues, journeyByName, placeholders, saveStep, substitute, validateAction, type JourneyDefinition } from './common.ts';
import { unreachableIn, waitReachable } from './replay.ts';
import type { Bench } from './engine.ts';

const restartWaitMs = Number(process.env.CTB_SESSION_RESTART_WAIT_MS || 15000);

export type Session = {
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

async function headedBrowser(b: Bench): Promise<Browser> {
  if (!b.headed || !b.headed.isConnected()) b.headed = await chromium.launch({ headless: process.env.CTB_HEADLESS_SESSIONS === '1' });
  return b.headed;
}

export async function openSession(b: Bench, input: { journey: string; agent: string; title?: string; variables?: JourneyDefinition['variables'] }) {
  if (!input.agent?.trim()) throw new BenchError('Le nom de l\'agent est obligatoire.');
  if (!/^[a-z0-9][a-z0-9-]*$/.test(input.journey)) throw new BenchError('Nom de parcours invalide : minuscules, chiffres et tirets.');
  const existing = await journeyByName(b.pool, input.journey);
  const title = input.title || existing?.title;
  if (!title) throw new BenchError('Nouveau parcours : donnez un titre.');
  const variables = input.variables || existing?.definition.variables || {};
  const values = generateValues(variables);
  const browser = await headedBrowser(b);
  const tab = await Tab.open(browser);
  const capture = await one<{ id: number }>(
    b.pool,
    `insert into capture (journey_id, journey_name, origin, agent, variables, rules_hash) values ($1, $2, 'session', $3, $4, $5) returning id`,
    [existing?.id ?? null, input.journey, input.agent, values, b.rulesHash],
  );
  const id = crypto.randomBytes(6).toString('hex');
  b.sessions.set(id, { id, agent: input.agent, journey: input.journey, title, variables, values, captureId: capture!.id, tab, browser, steps: [], startedAt: new Date(), lastActionAt: null });
  await b.event('session-opened', { journey: input.journey, actor: input.agent, detail: { session: id, capture: capture!.id } });
  await b.publishState();
  return {
    session: id,
    journey: input.journey,
    existingReference: Boolean(existing),
    variables: values,
    hint: 'Écrivez ${nom} dans les actions pour une variable du parcours ; le banc la remplace à chaque exécution.',
  };
}

export function session(b: Bench, id: string): Session {
  const s = b.sessions.get(id);
  if (!s) throw new BenchError(`Session inconnue ou fermée : ${id}.`);
  return s;
}

export async function act(b: Bench, sessionId: string, rawAction: unknown) {
  const s = b.session(sessionId);
  if (!validateAction(rawAction)) {
    throw new BenchError(
      'Action refusée : une action sémantique est attendue, avec une seule clé parmi goto, click {role, name}, fill {label, value}, ' +
        `select {label, option}, press {key, label?} ; aucune coordonnée n'est acceptée. Reçu : ${JSON.stringify(rawAction)}`,
    );
  }
  const recorded = placeholders(rawAction as Action, s.values);
  if (!(await waitReachable(b, restartWaitMs))) {
    throw new BenchError(`Application injoignable (${b.contract.baseUrl}${b.contract.health}) depuis ${restartWaitMs / 1000} s : action non exécutée ; réessayez quand elle répond.`);
  }
  const stepStart = Date.now();
  const step = await s.tab.step({ action: substitute(recorded, s.values), contract: b.contract, pool: b.pool, server: b.server, lock: b.lock });
  step.action = recorded;
  const unreachable = unreachableIn(step.measures, step.error) || (b.lastDownAt >= stepStart ? 'application signalée injoignable pendant le pas' : null);
  if (unreachable) return refuseDuringRestart(b, s, step, unreachable);
  const breaches = checkInvariants(step.measures, b.invariants);
  const ordinal = s.steps.length + 1;
  if (step.outcome === 'done') {
    s.steps.push(step);
    await saveStep(b.pool, s.captureId, ordinal, step, breaches);
  }
  s.lastActionAt = new Date();
  await b.publishState();
  return {
    step: step.outcome === 'done' ? ordinal : null,
    recorded: step.outcome === 'done',
    ...summarizeStep(step, breaches),
    ...(step.outcome === 'failed' ? { note: "Action impossible : le pas n'est pas enregistré ; la page est dans l'état observé." } : {}),
  };
}

async function refuseDuringRestart(b: Bench, s: Session, step: StepResult, signal: string) {
  const back = await waitReachable(b, restartWaitMs);
  const previous = s.steps.at(-1)?.measures.url;
  let restored: string | null = null;
  if (back) {
    const target = previous && !previous.startsWith('chrome-error://') ? previous : null;
    restored = await b.lock(() =>
      target ? s.tab.page.goto(target, { timeout: 5000 }).then(() => target, () => null) : s.tab.page.goto('about:blank').then(() => null, () => null),
    );
  }
  s.lastActionAt = new Date();
  await b.event('session-step-refused', { journey: s.journey, actor: s.agent, detail: { session: s.id, action: describeAction(step.action), signal } });
  await b.publishState();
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

export async function observe(b: Bench, sessionId: string) {
  const s = b.session(sessionId);
  const m = await s.tab.measure();
  return { url: m.url, aria: m.aria, pageHeight: m.pageHeight, steps: s.steps.length };
}

export async function closeSession(b: Bench, sessionId: string, reason: 'fermée' | 'proposée' | 'arrêt du banc' = 'fermée') {
  const s = b.session(sessionId);
  b.sessions.delete(sessionId);
  await s.tab.close();
  await b.pool.query('update capture set finished_at = now() where id = $1', [s.captureId]);
  await b.event('session-closed', { journey: s.journey, actor: s.agent, detail: { session: sessionId, capture: s.captureId, steps: s.steps.length, reason } });
  await b.publishState();
  return { closed: sessionId };
}
