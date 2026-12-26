import { halfWrittenRules, halfWrittenText } from './compared-values.ts';
import { saveScreen } from './journey-description.ts';
import { dropDecidedScreens } from './proposal-screens.ts';
import { appDrainFile, draining, restartFile } from './drain.ts';
import crypto from 'node:crypto';
import { filterTargets, parseTargets } from './targets.ts';
import { checkInvariants, lineChanges, stepInvariants, type Deviation, type Variables } from './compare.ts';
import type pg from 'pg';
import { all, one } from './db.ts';
import { apartNotice } from './display/config.ts';
import { asAccountOf, besidePage, describeAction, kindOf, openRunner, shotThenDisplay, type Action, type DriverKind, type Runner, type StepResult } from './driver.ts';
import { hiddenValues, hideIn, HttpClient, hurlVocabulary, loadSecrets, receivedText, sensitiveNames, type HttpAction } from './http.ts';
import { checkedPath, HurlError, inferAsserts, literalBraces, jsonPathNodes, jsonPathOf, parseHurl, renderHurl, rereadText, sameShape, type HurlEntry } from './hurl.ts';
import { ajv, BenchError, generateValues, journeyByName, placeholders, saveDisplay, saveStep, substitute, validateAction, validateVariables, type JourneyDefinition } from './common.ts';
import type { HttpExchange } from './compare.ts';
import { playRestore, stepDrivers, unreachableIn, waitReachable } from './replay.ts';
import { activeRestore, restorePlan, writesOf, type Restored } from './restore.ts';
import { resumePendingChanges } from './selection.ts';
import type { Project } from './project.ts';
import { event, publishState } from './state.ts';
import { answered, playThrough, repeatable } from './interruption.ts';
import { placeOf } from './live.ts';
import { checkSessionOpen } from './limits.ts';
import { drawsOnGpu, pageScriptsOf, loadDisplay, runTimeoutMs, sessionOutageRetries, sessionRestartWaitMs } from './config.ts';
import { concurrencyOf, locksOf, parallel, placeIn, placeText, type Place } from './concurrency.ts';
import { httpStepView, plumbing, plumbingShare, responseOf, serverFunctions } from './thread.ts';
import { accountOf, accountSession, accountVariableNames, accountVariables, withAccount, type AccountSession } from './accounts.ts';
import { coupleName, splitCouple } from './couple.ts';
import { accountOfText } from './hurl.ts';
import { nameState } from './states.ts';

export { commonFunctions, plumbingShare } from './thread.ts';

const restartWaitMs = sessionRestartWaitMs();

export type Session = {
  id: string;
  agent: string;
  /** Mission qui a ouvert la session ; null en mode déclaré. */
  mission: number | null;
  /** Nom du couple parcours et compte (notes-suppression@lecteur), le parcours seul sans compte. */
  journey: string;
  /** Compte sous lequel le parcours tourne ; null : aucun. */
  account: string | null;
  /** Session du compte au dernier pas, pour reposer les cookies d'une session renouvelée. */
  accountAt?: number;
  title: string;
  variables: Record<string, { kind: 'unique'; prefix: string }>;
  /** Valeurs des variables : générées à l'ouverture, puis capturées par les pas HTTP. */
  values: Variables;
  generated: Variables;
  captureId: number;
  /** Pilote ouvert au premier pas, selon sa sorte : un parcours HTTP n'ouvre aucun navigateur. */
  tab: Runner | null;
  /** Client HTTP des pas joués sous un autre compte dans un parcours de navigateur ; la page reste ouverte. */
  aside?: Runner;
  kind: DriverKind | null;
  /** Fenêtre navigateur visible (false par défaut, aligné sur ctb replay). */
  headed?: boolean;
  steps: StepResult[];
  startedAt: Date;
  lastActionAt: Date | null;
  /** Exécution suivie en direct. */
  live?: string;
  /** Dernière action refusée ou impossible, non enregistrée : l'action suivante d'une autre sorte est retenue une fois. */
  refused?: { action: string; kind: string } | null;
  /** Place de concurrence du parcours enregistré (exclusif, groupe), rendue à la fermeture. */
  releasePlace?: () => void;
};

/** Vocabulaire des actions de session_act, un exemple par action. */
export const actionVocabulary =
  'goto {"goto": "/shelves/${shelf}"} ; click {"click": {"role": "button", "name": "Enregistrer"}} ; ' +
  'fill {"fill": {"label": "Titre", "value": "Dune"}} (champ désigné par son étiquette) ; select {"select": {"label": "Étagère", "option": "Romans"}} ; ' +
  'press {"press": {"key": "Enter", "label": "Recherche"}} (label facultatif : touche sur la page sans champ) ; reload {"reload": true} (recharge la page) ; ' +
  'hold {"hold": {"role": "button", "name": "Hold to delete", "ms": 1500}} (appui maintenu ms millisecondes, 100 à 10000, puis relâché) ; ' +
  'upload {"upload": {"files": ["fixtures/photo.png"], "label": "Upload images"}} (dépose un ou plusieurs fichiers dans le champ de fichier de ce nom accessible ; ' +
  'ou {"upload": {"files": ["fixtures/a.png", "fixtures/b.jpg"], "role": "button", "name": "Drag or click to import"}} : le bouton qui ouvre le sélecteur ; chemins relatifs au dossier bench/ du projet, sans en sortir ; glisser-déposer non traité) ; ' +
  'deux cibles de même nom : celle du dialogue modal ouvert, sinon "nth": 2 (rang, ordre du document) ou "within": {"role": "article", "name": "Note de Bob"} dans click, hover, hold, fill, select ; ' +
  'titre d\'un bloc dépliable (summary) : {"click": {"role": "summary", "name": "Détails"}} ; hover {"hover": {"role": "button", "name": "Aide"}} (survole, le pointeur y reste) ; ' +
  'scroll {"scroll": {"to": "end", "on": {"role": "dialog", "name": "Conditions"}}} ou {"scroll": {"by": 400}} (la page sans "on" ; pixels, négatif vers le haut) ; ' +
  'wheel {"wheel": {"by": -300, "at": [0.5, 0.5], "zoom": true}} (molette sur la plus grande surface dessinée ou sur "on" ; zoom : touche Ctrl tenue) ; ' +
  'pointer {"pointer": {"at": [0.5, 0.4], "to": [0.2, 0.4]}} (clic ou glisser au point d\'une surface dessinée) ; viewport {"viewport": {"width": 390, "height": 844, "touch": true}} ; double {"double": "stock en panne"} (jeu de browser.doubles, null pour les vraies réponses) ; date {"date": "2026-07-14T10:00:00+02:00"} ; ' +
  'back {"back": true} et forward {"forward": true} (retour et avance du navigateur, popstate compris) ; ' +
  'revisit {"revisit": 3} (revient à l\'adresse du pas 3 de l\'exécution, page créée pendant le parcours comprise) ; ' +
  'state {"state": "près de l\'arrivée"} (met la page dans un état déclaré par le projet, fichier browser.states du contrat, qui dit les fonctions appelées ; un nom inconnu rend la liste) ; ' +
  'wait {"wait": {"visible": {"role": "button", "name": "Rejouer"}}} ou {"wait": {"gone": {"text": "Chargement"}}} ou {"wait": {"request": {"method": "GET", "path": "/api/apps/2048/state", "status": 200}, "visible": {"text": "Partie enregistrée"}, "maxMs": 8000}} ' +
  '(attend, sans durée fixe, que tous les critères donnés soient remplis : élément visible, élément disparu, requête répondue pendant le pas ; au plus maxMs, 10 s par défaut ; en échec, nomme le critère manquant ; les requêtes observées pendant ce pas lui appartiennent) ; ' +
  'cible dans un iframe : cherchée dans la page et tous ses cadres ; présente dans plusieurs, précisez le cadre par "frame" (titre, nom ou rang, 0 pour la page) : {"click": {"role": "button", "name": "Dicter", "frame": "Jeu"}} ; ' +
  hurlVocabulary;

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
      ...(http.attempts ? { attempts: http.attempts } : {}),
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

/** Valeurs de la session d'un compte, pour un pas HTTP et pour le masquage ; aucune sans compte. */
async function accountValues(b: Project, account: string | null, kind: DriverKind | null): Promise<{ session: AccountSession | null; vars: Record<string, string> }> {
  if (!account) return { session: null, vars: {} };
  const session = await accountSession(b, account, kind);
  return { session, vars: accountVariables(session, b.contract.baseUrl) };
}

/** Titre et variables du même parcours sous un autre compte : parcours validé, ou proposition en attente. */
export async function sameJourney(b: Pick<Project, 'id' | 'pool'>, journey: string) {
  return one<{ title: string; definition: JourneyDefinition }>(
    b.pool,
    `select title, definition from journey where project_id = $2 and (name = $1 or starts_with(name, $1 || '@'))
     union all
     select definition->>'title', definition from proposal where project_id = $2 and status = 'pending' and (journey_name = $1 or starts_with(journey_name, $1 || '@'))
     limit 1`,
    [journey, b.id],
  );
}

export type OpenSessionInput = { journey: string; agent: string; title?: string; variables?: JourneyDefinition['variables']; account?: string; headed?: boolean; mission?: number | null };

/** Ouvre une session d'enregistrement, dans les plafonds de sessions du banc et de la mission. */
export async function openSession(b: Project, input: OpenSessionInput) {
  if (!input.agent?.trim()) throw new BenchError('Le nom de l\'agent est obligatoire.');
  if (draining(restartFile()) || draining())
    throw new BenchError("Relance du banc annoncée : aucune session ne s'ouvre avant elle, pour qu'aucun enregistrement ne soit coupé ; rejeux et lectures restent ouverts, ctb status dit quand le banc est revenu.");
  if (b.contract.site && draining(appDrainFile(b.name))) throw new BenchError(`Relevé de ${b.name} en cours (ctb site audit) : une seule page à la fois sur un site externe ; la session s'ouvre après lui.`);
  const release = await checkSessionOpen(b.shared, input.agent, input.mission ?? null);
  try {
    return await openWithinCaps(b, input);
  } finally {
    release();
  }
}

/** Place d'une session : la déclaration de concurrence de son parcours et son compte ; deux exécutions d'un même compte ne se chevauchent pas, session comprise. */
export const sessionPlace = (existing: { exclusive?: boolean; state_group?: string | null } | undefined, account: string | null): Place => ({
  ...(existing ? concurrencyOf(existing) : parallel),
  account,
});

async function openWithinCaps(b: Project, input: OpenSessionInput) {
  const named = splitCouple(input.journey);
  if (named.account && input.account && named.account !== input.account) throw new BenchError(`Compte en double : ${named.account} dans journey, ${input.account} dans account.`);
  const account = input.account ?? named.account;
  if (!/^[a-z0-9][a-z0-9-]*$/.test(named.journey)) throw new BenchError('Nom de parcours invalide : minuscules, chiffres et tirets.');
  if (input.variables !== undefined && !validateVariables(input.variables)) {
    throw new BenchError(`Variables invalides : ${ajv.errorsText(validateVariables.errors)} (prefix attendu : minuscules, chiffres et tirets).`);
  }
  if (account) {
    accountOf(b, account);
    await accountSession(b, account, null);
  }
  const reserved = Object.keys(input.variables ?? {}).filter((n) => (accountVariableNames as readonly string[]).includes(n));
  if (reserved.length) throw new BenchError(`Variable réservée au compte : ${reserved.join(', ')}.`);
  input = { ...input, journey: coupleName(named.journey, account) };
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
  const base = existing ?? (await sameJourney(b, named.journey));
  const title = input.title || base?.title;
  if (!title) throw new BenchError('Nouveau parcours : donnez un titre.');
  const variables = input.variables || base?.definition.variables || {};
  if (!validateVariables(variables)) {
    throw new BenchError(`Variables invalides : ${ajv.errorsText(validateVariables.errors)} (prefix attendu : minuscules, chiffres et tirets).`);
  }
  const values = generateValues(variables);
  // La session prend la place de concurrence de son parcours, comme un rejeu : elle attend les rejeux et sessions en
  // conflit au plus la durée d'un rejeu, puis est refusée en les nommant ; tant qu'elle est ouverte, ils l'attendent.
  const id = crypto.randomBytes(6).toString('hex');
  const want = placeIn(b.contract, sessionPlace(existing as { exclusive?: boolean; state_group?: string | null } | undefined, account ?? null));
  const releasePlace = await locksOf(b).take(want, `session ${id} (${input.journey}, ${input.agent})`, runTimeoutMs());
  try {
    return await openHeld(b, input, { id, title, variables, values, account: account ?? null, existing, releasePlace, want });
  } catch (e) {
    releasePlace();
    throw e;
  }
}

async function openHeld(
  b: Project,
  input: OpenSessionInput,
  o: { id: string; title: string; variables: Session['variables']; values: Variables; account: string | null; existing: Awaited<ReturnType<typeof journeyByName>>; releasePlace: () => void; want: Place },
) {
  const { id, title, variables, values, account, existing, releasePlace } = o;
  const capture = await one<{ id: number }>(
    b.pool,
    `insert into capture (journey_id, journey_name, origin, agent, variables, rules_hash, project_id, state) values ($1, $2, 'session', $3, $4, $5, $6, $7) returning id`,
    [existing?.id ?? null, input.journey, input.agent, values, b.rulesHash, b.id, await nameState(b)],
  );
  const mission = input.mission ?? null;
  if (mission !== null) await b.pool.query('update capture set mission_id = $2 where id = $1', [capture!.id, mission]);
  const live = b.live.begin({ project: b.name, kind: 'session', journey: input.journey, by: input.agent });
  b.sessions.set(id, { id, agent: input.agent, mission, journey: input.journey, account: account ?? null, title, variables, values, generated: { ...values }, captureId: capture!.id, tab: null, kind: null, headed: Boolean(input.headed), steps: [], startedAt: new Date(), lastActionAt: null, live, releasePlace });
  await event(b, 'session-opened', { journey: input.journey, actor: input.agent, mission, detail: { session: id, capture: capture!.id, ...(mission === null ? { identity: 'declared' } : {}) } });
  await publishState(b);
  return {
    session: id,
    journey: input.journey,
    ...(account ? { account } : {}),
    existingReference: Boolean(existing),
    ...(o.want.exclusive || o.want.group || o.want.account ? { concurrency: `${placeText(o.want)} : les rejeux et sessions en conflit attendent la fermeture de cette session` } : {}),
    variables: values,
    hint: 'Écrivez ${nom} dans les actions pour une variable du parcours ; le banc la remplace à chaque exécution.',
  };
}

export function session(b: Project, id: string): Session {
  const s = b.sessions.get(id);
  if (!s) throw new BenchError(`Session inconnue ou fermée : ${id}.`);
  return s;
}

/** Texte Hurl passé dans action : une chaîne, ou un objet à la seule clé hurl. */
const looksLikeHurl = (action: unknown) =>
  typeof action === 'string' || Boolean(action && typeof action === 'object' && Object.keys(action).length === 1 && 'hurl' in action);

/** Exemple d'appel de session_act pour un pas HTTP, sous un compte nommé quand `account` est donné. */
const httpExample = (session: string, account: string | null, baseUrl: string) =>
  JSON.stringify({ session, hurl: `${account ? `# compte : ${account}\n` : ''}# Lire le profil\nGET ${baseUrl}/api/…\nHTTP 200` });

/** Refus d'un pas HTTP passé dans action : le champ hurl, la ligne de compte, un exemple. */
export function httpStepForm(s: Pick<Session, 'id' | 'kind' | 'account'>, baseUrl: string): string {
  const head = 'Pas refusé, non exécuté : un pas HTTP ne passe pas par action ; il s\'écrit en texte Hurl dans le champ hurl de session_act';
  return s.kind === 'browser'
    ? `${head}, la première ligne « # compte : <nom> » nommant le compte déclaré qui joue la requête (celui du parcours compris), la page restant ouverte. Exemple : ${httpExample(s.id, s.account ?? '<nom>', baseUrl)}.`
    : `${head}. Exemple : ${httpExample(s.id, null, baseUrl)} ; « # compte : <nom> » en première ligne joue les requêtes sous un autre compte déclaré du projet.`;
}

export async function act(b: Project, sessionId: string, rawAction: unknown, fromHurl = false) {
  const s = session(b, sessionId);
  const kind = kindOf(rawAction);
  if (!fromHurl && (kind === 'http' || looksLikeHurl(rawAction))) throw new BenchError(httpStepForm(s, b.contract.baseUrl));
  // Pas HTTP sous un compte nommé (`as`) : joué par un client HTTP à part, sous la session de ce compte ; dans un parcours de navigateur, la page reste ouverte.
  const asAccount = kind === 'http' ? asAccountOf(rawAction) : null;
  if (s.kind && s.kind !== kind && !asAccount) {
    throw new BenchError(
      s.kind === 'http'
        ? `Pas refusé, non exécuté : la session enregistre un parcours HTTP, dont chaque pas est une requête du texte passé dans hurl, par exemple ${httpExample(s.id, null, b.contract.baseUrl)} ; ` +
            'un parcours de navigateur s\'enregistre dans une autre session : session_open, puis un premier pas {"goto": "/…"}.'
        : 'Pas refusé : la session enregistre un parcours de navigateur ; un parcours ne mêle pas pas de navigateur et pas HTTP.',
    );
  }
  if (!fromHurl && !validateAction(rawAction)) {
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
  const acc = await accountValues(b, asAccount ?? s.account, kind);
  if (asAccount) s.aside ??= s.tab?.kind === 'browser' ? besidePage(new HttpClient(), s.tab) : new HttpClient();
  else if (!s.tab) {
    s.tab = await openRunner(kind, b.browsers, Boolean(s.headed), acc.session?.cookies, kind === 'browser' ? pageScriptsOf(b.contract) : [], drawsOnGpu(b.contract));
    s.kind = kind;
    // Parcours de navigateur ouvert par des pas sous un autre compte : leur client passe à côté de la page qui s'ouvre.
    if (kind === 'browser' && s.aside) {
      await s.aside.close();
      s.aside = undefined;
    }
    s.accountAt = acc.session?.obtainedAt;
    const frames = s.tab.frames();
    if (frames) b.live.attach(s.live!, frames);
  }
  if (!(await waitReachable(b, restartWaitMs))) {
    throw new BenchError(`Application injoignable (${b.contract.baseUrl}${b.contract.health}) depuis ${restartWaitMs / 1000} s : action non exécutée ; réessayez quand elle répond.`);
  }
  if (!asAccount && acc.session && s.accountAt !== acc.session.obtainedAt) {
    await s.tab!.setCookies?.(acc.session.cookies);
    s.accountAt = acc.session.obtainedAt;
  }
  const runner = asAccount ? s.aside! : s.tab!;
  const ordinal = s.steps.length + 1;
  const httpAction = kind === 'http' ? (recorded as HttpAction) : null;
  const sensitive = httpAction ? sensitiveNames([...s.steps.map((st) => st.action), recorded], loadSecrets(b.contract)) : [];
  b.live.stepStart(s.live, ordinal, describeAction(recorded), httpAction ? httpStepView(httpAction, null) : undefined);
  const play = () => runner.step({
    action: substitute(recorded, s.values),
    contract: b.contract,
    pool: b.pool,
    server: b.server,
    rules: b.rules,
    visited: s.steps.map((st) => st.measures.url),
    variables: { ...s.values, ...acc.vars },
    hidden: { ...hiddenValues(sensitive, s.values), ...acc.vars },
    onTrace: (traceId) => b.live.trace(s.live, ordinal, traceId),
  });
  const { pid } = b.server;
  const played = await playThrough({
    play,
    lost: (tried) => unreachableIn(tried.measures, tried.error),
    flagged: (since) => b.lastDownAt >= since,
    intact: (tried) => tried.outcome === 'done' && answered(tried.measures) && b.server.pid === pid,
    back: () => waitReachable(b, restartWaitMs),
    reset: () => runner.restore(restorable(s)),
    retries: repeatable(recorded) ? sessionOutageRetries() : 0,
  });
  const { step } = played;
  step.action = recorded;
  if (kind === 'browser') {
    const notice = ordinal === 1 ? apartNotice(b.contract, loadDisplay(b.contract)) : null;
    step.warnings = [...(step.warnings ?? []), ...(notice ? [`display.json : ${notice}`] : []), ...halfWrittenRules(step.measures, b.rules).map(halfWrittenText)];
  }
  const hidden = { ...hiddenValues(sensitive, { ...s.values, ...(step.measures.http?.captured ?? {}) }), ...acc.vars };
  const unmet = step.measures.http?.failed;
  if (step.outcome === 'done' && unmet?.length) {
    step.outcome = 'failed';
    step.error = `assertion non tenue : ${unmet.map((f) => `${f.expected}, observé ${f.actual}`).join(' ; ')} ; ${receivedText(step.measures.http!.status, step.measures.http!.body)}`;
  }
  if ('signal' in played) {
    b.live.stepEnd(s.live, ordinal, { state: 'non enregistré', error: played.signal, durationMs: step.durationMs });
    return refuseInterrupted(b, s, step, played);
  }
  if (played.notice) step.warnings = [...(step.warnings ?? []), played.notice];
  const breaches = checkInvariants(step.measures, stepInvariants(b.invariants, b.contract, recorded), httpAction);
  b.live.stepEnd(s.live, ordinal, {
    state: step.outcome === 'failed' ? 'impossible' : breaches.length ? 'écarts' : 'fait',
    error: step.error,
    durationMs: step.durationMs,
    place: placeOf(step.measures.url),
    deviations: breaches.length,
    ...(httpAction
      ? { http: hideIn(httpStepView(httpAction, step.measures, { diffs: breaches, functions: serverFunctions(step.coverage, await plumbing(b.pool, b.id), [], null), variables: s.values }), hidden) }
      : {}),
  });
  const previous = s.steps.at(-1);
  if (step.outcome === 'done') {
    s.steps.push(step);
    s.refused = null;
    await saveStep(b.pool, s.captureId, ordinal, step, breaches, hidden);
    const tab = kind === 'browser' ? s.tab : null;
    const display = tab ? loadDisplay(b.contract) : null;
    const { shot, display: measured } = await shotThenDisplay(
      async () => (await tab?.shot?.().catch(() => null)) ?? null,
      async () => (display ? tab?.display?.(display, b.rules) : undefined),
    );
    if (measured) await saveDisplay(b.pool, s.captureId, ordinal, measured);
    if (shot) await saveScreen(b.pool, s.captureId, ordinal, shot);
    if (step.measures.http && Object.keys(step.measures.http.captured).length) {
      Object.assign(s.values, step.measures.http.captured);
      await b.pool.query('update capture set variables = $2 where id = $1', [s.captureId, hideIn(s.values, hidden)]);
    }
  } else {
    s.refused = { action: describeAction(recorded), kind: actionKind(recorded) };
  }
  const versions = await recordingVersions(b.pool, s.captureId);
  s.lastActionAt = new Date();
  await publishState(b);
  return hideIn({
    step: step.outcome === 'done' ? ordinal : null,
    recorded: step.outcome === 'done',
    ...(step.outcome === 'done' ? { codeVersion: versions.steps.at(-1)?.codeVersion ?? null } : {}),
    ...(versions.mixed ? { codeVersions: versions.groups, codeVersionsNote: versions.note } : {}),
    ...summarizeStep(step, breaches, previous, await plumbing(b.pool, b.id)),
    ...(step.outcome === 'failed' ? { note: "Action impossible : le pas n'est pas enregistré ; la page est dans l'état observé." } : {}),
  }, hidden);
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
      return { recorded, steps: session(b, sessionId).steps.length, stoppedAt: { step: session(b, sessionId).steps.length + 1, action: actions[i], reason: error.message }, notRun: actions.length - i - 1, ...(last ? { last } : {}) };
    }
    last = result;
    if (!result.recorded) {
      const reason = result.held ?? result.refused ?? result.error ?? result.note ?? 'pas non enregistré';
      return { recorded, steps: session(b, sessionId).steps.length, stoppedAt: { step: session(b, sessionId).steps.length + 1, action: actions[i], reason }, notRun: actions.length - i - 1, last };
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

/** Adresse du dernier pas enregistré, où remettre la page après une indisponibilité. */
function restorable(s: Session): string | null {
  const previous = s.steps.at(-1)?.measures.url;
  return previous && !previous.startsWith('chrome-error://') ? previous : null;
}

async function refuseInterrupted(b: Project, s: Session, step: StepResult, { signal, back, tried }: { signal: string; back: boolean; tried: number }) {
  const restored = back ? ((await s.tab?.restore(restorable(s))) ?? null) : null;
  s.lastActionAt = new Date();
  await event(b, 'session-step-refused', { journey: s.journey, actor: s.agent, detail: { session: s.id, action: describeAction(step.action), signal } });
  await publishState(b);
  return {
    step: null,
    recorded: false,
    refused: back
      ? `indisponibilité brève de l'application pendant le pas (reconstruction ou redémarrage)${tried ? `, encore là après ${tried + 1} essais` : ''} : ${signal}`
      : `application en panne : aucune réponse ${restartWaitMs / 1000} s après le pas : ${signal}`,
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
  await b.pool.query('delete from step_screen where capture_id = $1 and ordinal = $2', [s.captureId, ordinal]);
  b.live.dropStep(s.live, ordinal);
  s.refused = null;
  s.lastActionAt = new Date();
  await event(b, 'session-step-removed', { journey: s.journey, actor: s.agent, detail: { session: s.id, step: ordinal, action: describeAction(last.action) } });
  await publishState(b);
  const previous = s.steps.at(-1);
  // Requêtes d'écriture du pas retiré : leurs effets restent dans l'application, rien ne les défait.
  const writes = writesOf(last);
  return {
    removed: { step: ordinal, action: describeAction(last.action) },
    steps: s.steps.length,
    previousUrl: previous?.measures.url ?? null,
    ...(writes.length ? { notUndone: writes } : {}),
    note:
      (writes.length
        ? `Les effets de ce pas sur l'application ne sont pas défaits : ${writes.join(', ')} a écrit ses données, qui restent ; défaites-les par un pas de l'application si le parcours doit les retrouver absentes. `
        : '') +
      "Pas retiré de l'enregistrement. La page et les données de l'application restent dans l'état après ce pas : " +
      (previous ? `si le pas retiré a changé de page, revenez par goto sur l'adresse du pas ${s.steps.length} ; ` : '') +
      'session_observe montre la page.',
  };
}

export async function observe(b: Project, sessionId: string) {
  const s = session(b, sessionId);
  if (!s.tab) return { steps: 0, note: 'aucun pas : le pilote naît au premier pas' };
  const m = (await s.tab.observe()) as Record<string, unknown>;
  const hidden = { ...hiddenValues(sensitiveNames(s.steps.map((st) => st.action), loadSecrets(b.contract)), s.values), ...(await accountValues(b, s.account, s.kind)).vars };
  return s.kind === 'http' ? hideIn({ ...m, steps: s.steps.length }, hidden) : { url: m.url, aria: m.aria, pageHeight: m.pageHeight, steps: s.steps.length };
}

/**
 * Cibles actionnables de la page courante d'une session, telles qu'un pas les désigne (rôle et nom exact, libellé d'un
 * champ, cadre), filtrées par un texte du nom ou un rôle ; chacune avec l'action prête à passer à session_act.
 */
export async function sessionTargets(b: Project, sessionId: string, filter?: string) {
  const s = session(b, sessionId);
  if (!s.tab || s.kind !== 'browser') throw new BenchError('session_targets : aucune page ouverte dans cette session (parcours de navigateur, après un premier pas goto).');
  const m = (await s.tab.observe()) as { url?: string; aria?: string[] };
  const all = [...parseTargets(m.aria ?? []), ...((await s.tab.summaries?.()) ?? [])];
  const targets = filterTargets(all, filter);
  return { url: m.url ?? null, count: targets.length, ...(filter ? { of: all.length } : {}), targets };
}

export type CloseReason = 'fermée' | 'proposée' | 'arrêt du banc' | 'inactive' | 'mission finie';

/** Raison de fermeture des sessions fermées par le banc, dite à l'agent qui les rappelle. */
const closedByBench = new Map<string, { reason: CloseReason; at: Date; idleMs?: number }>();
const closedKept = 500;

/** Refus d'une session fermée par le banc (inactivité, fin de mission) ; undefined pour une autre. */
export function closedNote(sessionId: string): string | undefined {
  const c = closedByBench.get(sessionId);
  if (!c) return undefined;
  return c.reason === 'inactive'
    ? `Session ${sessionId} fermée par le banc pour inactivité le ${c.at.toISOString()}, sans action depuis ${Math.round((c.idleMs ?? 0) / 60000)} min ; ses pas restent enregistrés, rouvrez une session pour reprendre.`
    : `Session ${sessionId} fermée par le banc le ${c.at.toISOString()} : sa mission est finie.`;
}

/**
 * Remise en état d'une session fermée sans proposition : quand elle a joué au moins un pas qui écrit, les gestes de
 * remise en état de la référence active du parcours, avec les valeurs de la session, sur sa page ; sans remise en état,
 * les écritures jouées sont nommées. Rien quand les derniers pas de la session sont déjà ces gestes.
 */
export async function restoreAtClose(b: Project, s: Session): Promise<{ restored?: Restored[]; notUndone?: string[]; restoreNote?: string }> {
  const writes = [...new Set(s.steps.flatMap((st) => writesOf(st)))];
  if (!writes.length) return {};
  const active = await activeRestore(b.pool, b.id, s.journey);
  if (!active.actions.length) {
    return {
      notUndone: writes,
      restoreNote: `Parcours sans remise en état active : les écritures de la session restent dans l'application (${writes.join(', ')}) ; défaites-les par un pas de l'application, ou déclarez une remise en état (ctb restore, restore de session_propose).`,
    };
  }
  const plan = restorePlan(s.steps.map((st) => st.action), s.steps.length, active);
  if (plan.own) return {};
  const range = `pas ${active.from} à ${active.from + active.actions.length - 1} de la référence active`;
  if (!(await waitReachable(b, restartWaitMs))) {
    const restored: Restored[] = plan.steps.map((x) => ({ step: x.step, outcome: 'failed', error: `application injoignable depuis ${restartWaitMs / 1000} s` }));
    return { restored, notUndone: writes, restoreNote: `Remise en état non jouée (${range}) : application injoignable ; les écritures de la session restent (${writes.join(', ')}).` };
  }
  const acc = await accountValues(b, s.account, s.kind);
  const tab = s.tab ?? s.aside ?? new HttpClient();
  const drivers = stepDrivers(b, tab, acc.vars);
  const hidden = { ...hiddenValues(sensitiveNames(s.steps.map((st) => st.action), loadSecrets(b.contract)), s.values), ...acc.vars };
  try {
    const restored = await playRestore(b, drivers, plan.steps, { ...s.values }, hidden, s.steps.map((st) => st.measures.url));
    const failed = restored.filter((r) => r.outcome === 'failed');
    return {
      restored,
      restoreNote: failed.length
        ? `Remise en état jouée en partie (${range}) : ${failed.map((r) => `pas ${r.step} : ${r.error}`).join(' ; ')} ; les écritures de la session peuvent rester (${writes.join(', ')}).`
        : `Remise en état de la référence active jouée (${range}) avec les valeurs de la session, après ses écritures (${writes.join(', ')}).`,
    };
  } finally {
    await drivers.close().catch(() => {});
    if (!s.tab && !s.aside) await tab.close().catch(() => {});
  }
}

export async function closeSession(b: Project, sessionId: string, reason: CloseReason = 'fermée', idleMs?: number) {
  const s = session(b, sessionId);
  b.sessions.delete(sessionId);
  // Fermée sans proposition (par l'agent ou pour inactivité) : remise en état jouée avant de rendre la place.
  const undone = reason === 'fermée' || reason === 'inactive'
    ? await restoreAtClose(b, s).catch((e: Error) => ({ restoreNote: `Remise en état non jouée : ${e.message}` }))
    : {};
  s.releasePlace?.();
  if (reason === 'inactive' || reason === 'mission finie') {
    closedByBench.set(sessionId, { reason, at: new Date(), ...(idleMs !== undefined ? { idleMs } : {}) });
    if (closedByBench.size > closedKept) closedByBench.delete(closedByBench.keys().next().value!);
  }
  b.live.end(s.live, { outcome: reason });
  await s.tab?.close();
  await s.aside?.close();
  await recordingVersions(b.pool, s.captureId);
  await b.pool.query('update capture set finished_at = now() where id = $1', [s.captureId]);
  await dropDecidedScreens(b.pool);
  await event(b, 'session-closed', { journey: s.journey, actor: s.agent, mission: s.mission, detail: { session: sessionId, capture: s.captureId, steps: s.steps.length, reason, ...undone } });
  await publishState(b);
  if (reason !== 'arrêt du banc' && b.sessions.size === 0) resumePendingChanges(b);
  return { closed: sessionId, ...undone };
}

/** Sessions sans action depuis plus de `idleMs` (dernière action, ou ouverture) ; aucune pour 0. */
export function idleSessions(b: Pick<Project, 'sessions'>, idleMs: number, now = Date.now()): { id: string; idleMs: number }[] {
  if (!(idleMs > 0)) return [];
  return [...b.sessions.values()]
    .map((s) => ({ id: s.id, idleMs: now - (s.lastActionAt ?? s.startedAt).getTime() }))
    .filter((x) => x.idleMs > idleMs);
}

const idKey = /^(id|uuid|key|token)$|(Id|_id|Uuid|Token|_token)$/;

/** Variables ${nom} écrites dans la requête d'un pas. */
export function requestVariables(r: HttpAction['request']): string[] {
  const text = JSON.stringify([r.path, r.headers ?? {}, r.body ?? '', r.json ?? null, r.form ?? {}, r.cookies ?? {}]);
  return [...new Set([...text.matchAll(/\$\{([A-Za-z0-9_]+)\}/g)].map((m) => m[1]))];
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Liaison automatique : une valeur écrite dans la requête (segment de chemin, paramètre, en-tête, champ d'identifiant
 * du corps) égale à un identifiant ou un jeton rendu par un pas enregistré devient une capture de ce pas et ${nom}.
 */
async function autoBind(b: Project, s: Session, entry: HurlEntry) {
  const bound: { line?: number; value: string; variable: string; step: number }[] = [];
  const candidates: { value: string; step: number; query: string; name: string }[] = [];
  s.steps.forEach((st, i) => {
    const http = st.measures.http;
    if (!http) return;
    if (http.headers.location) candidates.push({ value: http.headers.location, step: i, query: 'header "Location"', name: 'location' });
    if (http.body && typeof http.body === 'object') {
      for (const node of jsonPathNodes(http.body, '$..*')) {
        const key = node.path.at(-1);
        if (typeof key !== 'string' || !idKey.test(key) || !['string', 'number'].includes(typeof node.value)) continue;
        const value = String(node.value);
        if (value.length < 2) continue;
        candidates.push({ value, step: i, query: `jsonpath "${jsonPathOf(node.path)}"`, name: key.replace(/[^A-Za-z0-9_]/g, '_') });
      }
    }
  });
  if (!candidates.length) return bound;
  const variableFor = async (c: (typeof candidates)[number]) => {
    const existing = Object.entries(s.values).find(([, v]) => v === c.value)?.[0];
    if (existing) return existing;
    let name = c.name;
    if (name in s.values) name = `${c.name}_${c.step + 1}`;
    const action = s.steps[c.step].action as HttpAction;
    action.capture = { ...(action.capture ?? {}), [name]: { query: c.query } };
    s.values[name] = c.value;
    await b.pool.query('update capture_step set action = $3 where capture_id = $1 and ordinal = $2', [s.captureId, c.step + 1, action]);
    const hidden = hiddenValues(sensitiveNames(s.steps.map((st) => st.action), loadSecrets(b.contract)), s.values);
    await b.pool.query('update capture set variables = $2 where id = $1', [s.captureId, hideIn(s.values, hidden)]);
    return name;
  };
  const r = entry.request;
  const segments = r.path.split(/([/?&=])/);
  for (let k = 0; k < segments.length; k++) {
    const c = candidates.find((x) => x.value === decodeURIComponent(segments[k]) && !x.value.startsWith('/'));
    if (!c) continue;
    const name = await variableFor(c);
    segments[k] = '${' + name + '}';
    bound.push({ line: entry.line, value: c.value, variable: name, step: c.step + 1 });
  }
  r.path = segments.join('');
  for (const [h, v] of Object.entries(r.headers ?? {})) {
    const token = /^(Bearer |Token )?(.+)$/i.exec(v)!;
    const c = candidates.find((x) => x.value === token[2]);
    if (!c) continue;
    const name = await variableFor(c);
    r.headers![h] = `${token[1] ?? ''}\${${name}}`;
    bound.push({ line: entry.line, value: c.value, variable: name, step: c.step + 1 });
  }
  if (r.body !== undefined && r.bodyType === 'json') {
    for (const c of candidates) {
      const re = new RegExp(`("[A-Za-z_]*(?:id|Id|_id|uuid|Uuid|token|Token|key)"\\s*:\\s*)(?:"${escapeRe(c.value)}"|${escapeRe(c.value)}(?![0-9.]))`, 'g');
      if (!re.test(r.body)) continue;
      const name = await variableFor(c);
      r.body = r.body.replace(re, (_m, head) => (/^-?\d+(\.\d+)?$/.test(c.value) ? `${head}\${${name}}` : `${head}"\${${name}}"`));
      bound.push({ line: entry.line, value: c.value, variable: name, step: c.step + 1 });
    }
  }
  return bound;
}

/**
 * Second passage d'un parcours HTTP : ses pas rejoués avec des variables neuves, sans enregistrement. Rend l'échange de
 * chaque pas joué, ses variables, et la raison d'un arrêt.
 */
export async function secondPass(b: Project, s: Pick<Session, 'variables' | 'account' | 'journey' | 'id' | 'captureId' | 'agent'>, actions: HttpAction[]) {
  const vars = generateValues(s.variables);
  const acc = await accountValues(b, s.account, 'http');
  const sensitive = sensitiveNames(actions, loadSecrets(b.contract));
  const client = new HttpClient();
  const exchanges: HttpExchange[] = [];
  let stopped: string | null = null;
  let reached = 0;
  for (const [i, a] of actions.entries()) {
    reached = i + 1;
    const step = await client.step({ action: substitute(a, vars), contract: b.contract, pool: b.pool, server: b.server, rules: b.rules, variables: { ...vars, ...acc.vars }, hidden: { ...hiddenValues(sensitive, vars), ...acc.vars } }).catch((e: Error) => {
      stopped = `pas ${i + 1} : ${e.message}`;
      return null;
    });
    if (!step) break;
    if (step.outcome === 'failed' || !step.measures.http) {
      stopped = `pas ${i + 1} (${a.alias}) : ${step.error}`;
      break;
    }
    Object.assign(vars, step.measures.http.captured);
    exchanges.push(step.measures.http);
  }
  // Le second passage écrit avec ses propres valeurs : il remet l'état comme un rejeu, puis s'inscrit, relié à sa session.
  const writes = [...new Set(actions.slice(0, reached).flatMap((action) => writesOf({ action })))];
  const active = await activeRestore(b.pool, b.id, s.journey);
  const plan = restorePlan(actions, reached, active);
  const hidden = { ...hiddenValues(sensitive, vars), ...acc.vars };
  const drivers = stepDrivers(b, client, acc.vars);
  const restored = plan.own || writes.length ? await playRestore(b, drivers, plan.steps, vars, hidden).finally(() => drivers.close().catch(() => {})) : [];
  await client.close().catch(() => {});
  const notUndone = writes.length && !active.actions.length ? writes : [];
  await event(b, 'session-second-pass', {
    journey: s.journey,
    actor: s.agent,
    detail: { session: s.id, capture: s.captureId, variables: hideIn(vars, hidden), ...(stopped ? { stopped } : {}), ...(writes.length ? { writes } : {}), ...(restored.length ? { restored } : {}), ...(notUndone.length ? { notUndone } : {}) },
  }).catch(() => {});
  return { exchanges, vars, stopped, hidden: acc.vars, restored, notUndone };
}

/** Variables connues avant chaque pas, captures du pas comprises (Hurl capture avant de vérifier). */
function varsByStep(steps: StepResult[], generated: Variables, values: Variables): Variables[] {
  const acc: Variables = { ...generated };
  return steps.map((st) => {
    for (const name of Object.keys((st.action as HttpAction).capture ?? {})) acc[name] = st.measures.http?.captured[name] ?? values[name];
    return { ...acc };
  });
}

/** Assertions de chaque pas HTTP de la session, déduites des deux passages ; celles de l'agent et les valeurs ignorées gardées. */
async function inferSession(b: Project, s: Session) {
  const actions = s.steps.map((st) => st.action as HttpAction);
  const pass = await secondPass(b, s, actions);
  const firstVars = varsByStep(s.steps, s.generated, s.values);
  const secondVars: Variables[] = [];
  const acc: Variables = {};
  for (const x of pass.exchanges) secondVars.push({ ...Object.assign(acc, x.captured) });
  const generatedNames = Object.keys(s.generated);
  const notes: string[] = [];
  for (const [i, st] of s.steps.entries()) {
    const a = st.action as HttpAction;
    const http = st.measures.http!;
    const second = pass.exchanges[i] ?? null;
    const stated = a.stated ?? [];
    const skip = [...stated, ...(a.ignored ?? []).map((x) => x.query)].map(checkedPath);
    const gen2 = second ? Object.fromEntries(generatedNames.map((n) => [n, pass.vars[n]])) : {};
    const { asserts } = inferAsserts(
      { body: http.body, headers: http.headers, vars: firstVars[i], binary: http.binary },
      second ? { body: second.body, headers: second.headers, vars: { ...gen2, ...secondVars[i] }, binary: second.binary } : null,
      { skip, generated: generatedNames, ownCaptures: Object.keys(a.capture ?? {}) },
    );
    for (const x of a.ignored ?? []) {
      const kept = second ? sameShape(x.query, http.body, firstVars[i], second.body, { ...gen2, ...secondVars[i] }) : null;
      if (kept) notes.push(`pas ${i + 1} (${a.alias}) : ${x.query} ignorée a la même forme aux deux passages ; à la place : ${x.query} ${kept}`);
    }
    if (second && second.status !== http.status) notes.push(`pas ${i + 1} (${a.alias}) : statut ${http.status}, puis ${second.status} au second passage`);
    const next: HttpAction = { ...a, status: http.status, asserts: [...stated, ...asserts] };
    st.action = next;
    await b.pool.query('update capture_step set action = $3 where capture_id = $1 and ordinal = $2', [s.captureId, i + 1, next]);
  }
  if (pass.stopped) notes.unshift(`second passage arrêté, ${pass.stopped} : les pas suivants n'ont aucune valeur de forme`);
  const failedRestore = pass.restored.filter((r) => r.outcome === 'failed');
  if (failedRestore.length) notes.push(`remise en état du second passage en échec : ${failedRestore.map((r) => `pas ${r.step} : ${r.error}`).join(' ; ')}`);
  if (pass.notUndone.length) notes.push(`parcours sans remise en état active : seuls les pas joués défont les écritures du second passage (${pass.notUndone.join(', ')})`);
  const text = sessionText(b, s);
  const flaws = rereadText(text, b.contract.baseUrl, s.steps.map((st, i) => ({ response: responseOf(st.measures.http), vars: firstVars[i] })));
  if (flaws.length) notes.push(`texte rendu relu avec des défauts : ${flaws.join(' ; ')}`);
  return notes;
}

/**
 * Requêtes HTTP d'un parcours de navigateur jouées sous un autre compte déclaré du projet (`# compte : <nom>` en tête du
 * texte) : un second compte agit pendant que la page du premier reste ouverte. Chaque requête devient un pas `as`.
 */
async function actHurlAs(b: Project, s: Session, sessionId: string, text: string, stated: string | null) {
  if (!stated) {
    throw new BenchError(
      'Texte refusé, aucun pas joué : dans un parcours de navigateur, une requête HTTP part sous un compte déclaré du projet, celui du parcours compris ; le texte commence par « # compte : <nom> ».',
    );
  }
  try {
    accountOf(b, stated);
  } catch (e) {
    throw new BenchError(`Texte refusé, aucun pas joué : ${(e as Error).message}`);
  }
  const acc = await accountValues(b, stated, 'http');
  let entries: HurlEntry[];
  try {
    entries = parseHurl(text, b.contract.baseUrl);
  } catch (e) {
    if (e instanceof HurlError) throw new BenchError(`Texte refusé, aucun pas joué : ${e.message}`);
    throw e;
  }
  entries = entries.map((e) => withAccount(e, acc.session, b.contract.baseUrl));
  refuseRecapture(s, entries);
  const known = new Set([...Object.keys(s.values), ...Object.keys(loadSecrets(b.contract)), ...Object.keys(acc.vars)]);
  for (const e of entries) {
    for (const name of requestVariables(e.request)) {
      if (!known.has(name)) throw new BenchError(`Texte refusé, aucun pas joué : ligne ${e.line} : variable inconnue {{${name}}} (variables de la session, captures des pas précédents, secrets du projet) ; ${literalBraces}.`);
    }
    for (const name of Object.keys(e.capture ?? {})) known.add(name);
  }
  const recorded: Record<string, unknown>[] = [];
  for (const [i, entry] of entries.entries()) {
    const { line, ...action } = entry;
    if (action.asserts?.length) action.stated = [...action.asserts];
    let result: any;
    try {
      result = await act(b, sessionId, { ...action, as: stated }, true);
    } catch (error) {
      if (!(error instanceof BenchError)) throw error;
      result = { recorded: false, refused: error.message };
    }
    if (!result.recorded) {
      const reason = result.held ?? result.refused ?? result.error ?? result.note ?? 'pas non enregistré';
      return hideIn({ recorded, steps: s.steps.length, stoppedAt: { line, alias: entry.alias, reason }, notRun: entries.length - i - 1 }, acc.vars);
    }
    const { recorded: _r, codeVersion: _c, outcome: _o, error: _e, ...detail } = result;
    recorded.push({ ...detail, account: stated });
  }
  await publishState(b);
  return hideIn({ recorded, steps: s.steps.length, account: stated }, acc.vars);
}

/** Texte Hurl des pas HTTP de la session. */
export const sessionText = (b: Project, s: Session) => renderHurl(s.steps.filter((st) => kindOf(st.action) === 'http').map((st) => st.action as HttpAction), b.contract.baseUrl, s.account);

/**
 * Parcours HTTP en texte Hurl : les entrées sont jouées dans l'ordre et ajoutées à la session, puis toute la session
 * est rejouée une seconde fois avec des variables neuves ; la réponse rend le texte complété des assertions déduites.
 */
/**
 * Une variable ne se capture qu'une fois par parcours : l'enregistrement garde une valeur par nom, et le pas qui a capturé
 * la première serait comparé à la seconde à chaque rejeu. Refus avant tout pas joué, qui nomme les deux pas.
 */
export function refuseRecapture(s: Pick<Session, 'steps'>, entries: Pick<HurlEntry, 'capture' | 'line' | 'alias'>[]) {
  const first = new Map<string, string>();
  s.steps.forEach((st, i) => {
    if (kindOf(st.action) !== 'http') return;
    const a = st.action as HttpAction;
    for (const name of Object.keys(a.capture ?? {})) if (!first.has(name)) first.set(name, `pas ${i + 1} (${a.alias})`);
  });
  for (const e of entries) {
    for (const name of Object.keys(e.capture ?? {})) {
      const earlier = first.get(name);
      if (earlier) throw new BenchError(`Texte refusé, aucun pas joué : ligne ${e.line} (${e.alias}) : ${name} est déjà capturée au ${earlier} ; une variable se capture une fois par parcours, nommez la seconde autrement (${name}_2) et utilisez ce nom dans les pas suivants.`);
      first.set(name, `texte ligne ${e.line} (${e.alias})`);
    }
  }
}

export async function actHurl(b: Project, sessionId: string, text: string) {
  const s = session(b, sessionId);
  const stated = accountOfText(text);
  // Navigateur : pas HTTP sous un compte déclaré, joué à côté de la page. HTTP : pas sous un autre compte que celui de la session (refus d'un membre au milieu du parcours d'un administrateur).
  if (s.kind === 'browser' || (stated !== null && stated !== s.account)) return actHurlAs(b, s, sessionId, text, stated);
  const acc = await accountValues(b, s.account, 'http');
  let entries: HurlEntry[];
  try {
    entries = parseHurl(text, b.contract.baseUrl);
  } catch (e) {
    if (e instanceof HurlError) throw new BenchError(`Texte refusé, aucun pas joué : ${e.message}`);
    throw e;
  }
  entries = entries.map((e) => withAccount(e, acc.session, b.contract.baseUrl));
  refuseRecapture(s, entries);
  const known = new Set([...Object.keys(s.values), ...Object.keys(loadSecrets(b.contract)), ...Object.keys(acc.vars)]);
  const bound: Awaited<ReturnType<typeof autoBind>> = [];
  for (const e of entries) {
    for (const x of await autoBind(b, s, e)) {
      bound.push(x);
      known.add(x.variable);
    }
    for (const name of requestVariables(e.request)) {
      if (!known.has(name)) throw new BenchError(`Texte refusé, aucun pas joué : ligne ${e.line} : variable inconnue {{${name}}} (variables de la session, captures des pas précédents, secrets du projet) ; ${literalBraces}.`);
    }
    for (const name of Object.keys(e.capture ?? {})) known.add(name);
  }
  const recorded: Record<string, unknown>[] = [];
  for (const [i, entry] of entries.entries()) {
    const { line, ...action } = entry;
    if (action.asserts?.length) action.stated = [...action.asserts];
    let result: any;
    try {
      result = await act(b, sessionId, action, true);
    } catch (error) {
      if (!(error instanceof BenchError)) throw error;
      result = { recorded: false, refused: error.message };
    }
    if (!result.recorded) {
      const reason = result.held ?? result.refused ?? result.error ?? result.note ?? 'pas non enregistré';
      const notes = s.steps.length ? await inferSession(b, s) : [];
      return hideIn({
        recorded,
        steps: s.steps.length,
        stoppedAt: { line, alias: entry.alias, reason },
        notRun: entries.length - i - 1,
        ...(bound.length ? { bound } : {}),
        ...(notes.length ? { notes } : {}),
        ...(s.steps.length ? { text: sessionText(b, s) } : {}),
      }, { ...hiddenValues(sensitiveNames([...s.steps.map((st) => st.action), action], loadSecrets(b.contract)), s.values), ...acc.vars });
    }
    const { recorded: _r, codeVersion: _c, outcome: _o, error: _e, ...detail } = result;
    recorded.push(detail);
  }
  const notes = await inferSession(b, s);
  await publishState(b);
  return hideIn({
    recorded,
    steps: s.steps.length,
    ...(bound.length ? { bound } : {}),
    ...(notes.length ? { notes } : {}),
    text: sessionText(b, s),
  }, { ...hiddenValues(sensitiveNames(s.steps.map((st) => st.action), loadSecrets(b.contract)), s.values), ...acc.vars });
}
