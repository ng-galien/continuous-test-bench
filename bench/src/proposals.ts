import { diffArrays } from 'diff';
import { compareStep, deviationKey, type Measures, type Variables } from './compare.ts';
import { halfWrittenRules, halfWrittenText, treatedValues, type ComparedValue, type HalfWrittenRule } from './compared-values.ts';
import { captureDisplay } from './display-defects.ts';
import type { Rules } from './config.ts';
import { zoneGroups } from './response.ts';
import { all, one } from './db.ts';
import { describeAction, kindOf } from './driver.ts';
import type { HttpAction } from './http.ts';
import { activeReference, ajv, BenchError, resolveJourneyName, validateJourney, type JourneyDefinition, capturedNames } from './common.ts';
import type { Project } from './project.ts';
import { event } from './state.ts';
import { actHurl, closeSession, openSession, secondPass, session } from './sessions.ts';
import { accountOfText, aliasTooLong, HurlError, parseHurl, portableHurl, renderHurl, requestBlock, stripComment, stripExportedLogin } from './hurl.ts';
import { accountSession, operatorHurl, withAccount } from './accounts.ts';
import { coupleName, splitCouple } from './couple.ts';
import { journeyText, textCheck } from './thread.ts';
import { accountLogin } from './account-view.ts';
import { activationRefusal, awaitsOtherReviewer, decide, noRules, pendingReason, proposalDescription, writtenIn } from './review.ts';
import { hiddenValues, hideIn, loadSecrets, receivedText, sensitiveNames } from './http.ts';
export { awaitDecision, awaitProposal, capNote, decisionOf, maxWaitMs, writtenIn } from './review.ts';
import { urlToSource } from './sources.ts';
import { recordingVersions } from './sessions.ts';
import { proposalUnit } from './products.ts';
import { checkRefusal, hurlCheck } from './hurl-check.ts';
import { applyConcurrency, checkConcurrency, type Concurrency } from './concurrency.ts';
import { currentDescription, declaredDescription, type Description, type Nature } from './journey-description.ts';

/** Nombre de défauts d'affichage bloquants (hors indicateurs) sur les pas d'une capture. */
export async function displayDefectCount(pool: Pick<Project['pool'], 'query'>, captureId: number): Promise<number> {
  const row = await one<{ n: number }>(
    pool as any,
    `select count(*)::int as n
       from capture_step cs
       cross join lateral jsonb_array_elements(
         case
           when jsonb_typeof(cs.display) = 'array' then cs.display
           when jsonb_typeof(cs.display -> 'defects') = 'array' then cs.display -> 'defects'
           else '[]'::jsonb
         end
       ) as d
      where cs.capture_id = $1
        and cs.display is not null
        and coalesce(d ->> 'severity', 'error') <> 'indicator'`,
    [captureId],
  );
  return row?.n ?? 0;
}

/** Propositions en attente sur un parcours, pour prévenir un second proposant. */
export async function pendingOn(b: Project, journey: string, except?: number) {
  return all<{ proposal: number; kind: string; run: number | null; proposedBy: string; createdAt: Date }>(
    b.pool,
    `select id as proposal, kind, run_id as run, proposed_by as "proposedBy", created_at as "createdAt" from proposal
      where journey_name = $1 and status = 'pending' and id <> $2 and project_id = $3 order by id`,
    [journey, except ?? 0, b.id],
  );
}

const pendingWarning = (journey: string, others: { proposal: number; proposedBy: string; run: number | null }[]) =>
  others.length
    ? {
        alreadyPending: others,
        warning: `Une proposition est déjà en attente sur ${journey} : ${others.map((o) => `${o.proposal} par ${o.proposedBy}${o.run ? ` (exécution ${o.run})` : ''}`).join(', ')}. Si elle porte les mêmes écarts, la vôtre est un doublon : la première validée rend l'autre comparée à une référence remplacée.`,
      }
    : {};

/**
 * Texte corrigé d'un parcours HTTP : requêtes, captures et options identiques aux pas enregistrés ; ses assertions et
 * valeurs ignorées remplacent celles des pas, une fois vérifiées par un passage neuf.
 */
async function applyText(b: Project, s: ReturnType<typeof session>, text: string) {
  const refused = (m: string) => new BenchError(`Texte refusé, rien n'est proposé : ${m}`);
  let entries;
  try {
    entries = parseHurl(text, b.contract.baseUrl);
  } catch (e) {
    if (e instanceof HurlError) throw refused(e.message);
    throw e;
  }
  if (s.kind !== 'http') throw refused('la session n\'enregistre pas un parcours HTTP.');
  const stated = accountOfText(text);
  if (stated !== null && stated !== s.account) throw refused(`compte du texte ${stated}, compte de la session ${s.account ?? 'aucun'}.`);
  if (s.account) {
    const session = await accountSession(b, s.account, 'http');
    entries = entries.map((e) => withAccount(e, session, b.contract.baseUrl));
  }
  if (entries.length !== s.steps.length) throw refused(`${entries.length} requêtes pour ${s.steps.length} pas enregistrés.`);
  const actions = entries.map((e, i) => {
    const recorded = s.steps[i].action as HttpAction;
    if (requestBlock(e, b.contract.baseUrl) !== requestBlock(recorded, b.contract.baseUrl)) {
      throw refused(`ligne ${e.line} : requête, captures ou options différentes du pas ${i + 1} enregistré ; une autre requête se joue par session_act.`);
    }
    const { line, ...rest } = e;
    return { ...recorded, alias: rest.alias, status: rest.status ?? recorded.status, asserts: rest.asserts ?? [], stated: rest.asserts ?? [], ...(rest.ignored ? { ignored: rest.ignored } : { ignored: undefined }) } as HttpAction;
  });
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  /** Ligne d'une assertion non tenue dans l'entrée du pas ; la ligne de la requête à défaut. */
  const lineOf = (i: number, expected: string) => {
    const start = entries[i].line!;
    const end = entries[i + 1]?.line ?? lines.length + 1;
    for (let k = start; k < end; k++) {
      const t = stripComment(lines[k - 1].trim());
      if (t && (expected === t || expected.startsWith(t + ' ('))) return k;
    }
    return start;
  };
  const pass = await secondPass(b, s, actions);
  for (const [i, x] of pass.exchanges.entries()) {
    const unmet = [...(x.failed ?? []), ...(actions[i].status !== undefined && actions[i].status !== x.status ? [{ expected: `HTTP ${actions[i].status}`, actual: String(x.status) }] : [])];
    if (unmet.length) throw refused(hideIn(unmet.map((f) => `ligne ${lineOf(i, f.expected)} (pas ${i + 1}) : attendu ${f.expected}, observé ${f.actual}`).join(' ; ') + ` ; ${receivedText(x.status, x.body)}.`, { ...hiddenValues(sensitiveNames(actions, loadSecrets(b.contract)), pass.vars), ...pass.hidden }));
  }
  if (pass.stopped) throw refused(`passage de vérification arrêté, ${pass.stopped}.`);
  for (const [i, a] of actions.entries()) {
    s.steps[i].action = JSON.parse(JSON.stringify(a));
    await b.pool.query('update capture_step set action = $3 where capture_id = $1 and ordinal = $2', [s.captureId, i + 1, s.steps[i].action]);
  }
}

/** Description déclarée par le proposant d'une référence : nature, action de l'utilisateur, libellé de chaque pas. */
export type Declared = { nature?: unknown; intent?: unknown; labels?: unknown };

/** Le proposant a déclaré une description : nature, phrase ou libellés. */
export const isDeclared = (d: Declared) => d.nature !== undefined || d.intent !== undefined || d.labels !== undefined;

/** Lignes couvertes par la référence active d'un parcours que la nouvelle capture ne couvre plus, par fichier, avec les pas qui les couvraient. */
export type CoverageLoss = { files: { file: string; lines: number }[]; steps: string[] };

/**
 * Perte de couverture d'un remplacement de référence : lignes de la mesure de sélection active (à la version que la
 * nouvelle capture a vue, ou à toute version si elle ne voit plus le fichier) absentes de la nouvelle capture et
 * qu'aucune autre référence active du projet n'exerce à la même version : seules comptent les lignes dont le taux du
 * projet baisserait. Une ligne de code partagé exercée selon l'ordre ou l'état du serveur (démarrage paresseux, cache)
 * l'est par d'autres parcours et ne compte pas. Null sans perte.
 */
export async function coverageLoss(pool: Project['pool'], projectId: number, journey: string, captureId: number): Promise<CoverageLoss | null> {
  type Row = { ordinal: number; action: unknown; started_at: Date; coverage: Record<string, { hash: string; lines: number[]; side?: string }> | null };
  const old = await all<Row>(
    pool,
    `select s.ordinal, s.action, s.started_at, s.coverage from journey j join reference r on r.journey_id = j.id and r.replaced_at is null
       join capture_step s on s.capture_id = coalesce(r.selection_capture_id, r.capture_id) and s.ordinal > 0
      where j.name = $1 and j.project_id = $2 order by s.ordinal`,
    [journey, projectId],
  );
  if (!old.length) return null;
  const fresh = await all<Row>(pool, 'select ordinal, action, started_at, coverage from capture_step where capture_id = $1 and ordinal > 0', [captureId]);
  /**
   * Lignes d'un fichier serveur, à cette version, déjà exécutées par un pas du projet dans le processus de l'application
   * en cours à `at` (depuis le dernier démarrage du projet ou relance de l'application). Une ligne qu'un processus
   * n'exécute qu'une fois (chargement paresseux d'un module, constante calculée au premier appel) n'apparaît qu'au premier
   * pas qui la déclenche.
   */
  const ranBefore = async (file: string, hash: string, at: Date) =>
    new Set(
      (await all<{ line: number }>(
        pool,
        `select distinct l::int as line from capture_step s join capture c on c.id = s.capture_id
           cross join lateral jsonb_array_elements_text(s.coverage->$2->'lines') l
          where c.project_id = $1 and s.started_at < $4 and s.coverage->$2->>'hash' = $3
            and s.started_at >= coalesce((select max(e.at) from loop_event e where e.project_id = $1 and e.kind in ('project-started', 'app-restarted') and e.at <= $4), '-infinity')`,
        [projectId, file, hash, at],
      )).map((r) => r.line),
    );
  const freshStart = fresh.reduce<Date | null>((m, r) => (m === null || r.started_at < m ? r.started_at : m), null);
  const files = [...new Set(old.flatMap((r) => Object.keys(r.coverage ?? {})))];
  const elsewhere = await all<{ file: string; hash: string; line: number }>(
    pool,
    `select distinct f.key as file, f.value->>'hash' as hash, l::int as line
       from journey j join reference r on r.journey_id = j.id and r.replaced_at is null
       join capture_step s on s.capture_id = coalesce(r.selection_capture_id, r.capture_id) and s.ordinal > 0
       cross join lateral jsonb_each(s.coverage) f cross join lateral jsonb_array_elements_text(f.value->'lines') l
      where j.project_id = $1 and j.name <> $2 and f.key = any($3::text[])`,
    [projectId, journey, files],
  );
  const coveredElsewhere = new Set(elsewhere.map((e) => `${e.file}|${e.hash}|${e.line}`));
  const kept = new Map<string, { hashes: Set<string>; lines: Set<number> }>();
  for (const r of fresh) {
    for (const [file, c] of Object.entries(r.coverage ?? {})) {
      const k = kept.get(file) ?? { hashes: new Set(), lines: new Set() };
      k.hashes.add(c.hash);
      c.lines.forEach((l) => k.lines.add(l));
      kept.set(file, k);
    }
  }
  const lost = new Map<string, Set<number>>();
  const steps = new Set<string>();
  for (const r of old) {
    for (const [file, c] of Object.entries(r.coverage ?? {})) {
      const k = kept.get(file);
      if (k && !k.hashes.has(c.hash)) continue;
      let missing = c.lines.filter((l) => !k?.lines.has(l) && !coveredElsewhere.has(`${file}|${c.hash}|${l}`));
      if (missing.length && c.side === 'server' && freshStart) {
        // Exécutée une fois par processus : première fois au pas de la référence, déjà faite avant la nouvelle capture.
        const [inReference, inFresh] = await Promise.all([ranBefore(file, c.hash, r.started_at), ranBefore(file, c.hash, freshStart)]);
        missing = missing.filter((l) => inReference.has(l) || !inFresh.has(l));
      }
      if (!missing.length) continue;
      const set = lost.get(file) ?? new Set<number>();
      missing.forEach((l) => set.add(l));
      lost.set(file, set);
      steps.add(`pas ${r.ordinal} (${describeAction(r.action as never)})`);
    }
  }
  if (!lost.size) return null;
  return { files: [...lost].map(([file, l]) => ({ file, lines: l.size })).sort((a, b) => b.lines - a.lines), steps: [...steps] };
}

export const lossText = (loss: CoverageLoss) =>
  `${loss.files.slice(0, 8).map((f) => `${f.file} (${f.lines} ligne${f.lines > 1 ? 's' : ''})`).join(', ')}${loss.files.length > 8 ? ` et ${loss.files.length - 8} autres fichiers` : ''} ; pas de la référence active qui les couvraient : ${loss.steps.slice(0, 8).join(', ')}${loss.steps.length > 8 ? '…' : ''}`;

export async function proposeReference(b: Project, sessionId: string, agent: string, reason: string, text?: string, unit?: string, mission: number | null = null, declared: Declared = {}, forceLoss?: string) {
  const s = session(b, sessionId);
  if (mission !== null) agent = s.agent;
  const assigned = await proposalUnit(b.pool, b.id, s.journey, unit);
  if (!reason?.trim()) throw new BenchError('Une raison est obligatoire.');
  if (!s.steps.length) throw new BenchError('La session ne contient aucun pas réussi.');
  const fallbackLabels = s.steps.map((st) => (kindOf(st.action) === 'http' ? (st.action as HttpAction).alias : describeAction(st.action)));
  const description: Description = declaredDescription(declared, await currentDescription(b.pool, b.id, s.journey), s.steps.length, fallbackLabels);
  if (text !== undefined) await applyText(b, s, text);
  const loss = await coverageLoss(b.pool, b.id, s.journey, s.captureId);
  if (loss && !forceLoss?.trim()) {
    throw new BenchError(
      `Remplacement refusé : la nouvelle référence de ${s.journey} ne couvre plus des lignes que l'active couvre : ${lossText(loss)}. ` +
        'Complétez le parcours avec ces pas, ou forcez avec une raison écrite, gardée sur la proposition : forceLoss (session_propose, hurl_apply) ou --force-loss "<raison>" (ctb hurl --apply).',
    );
  }
  if (loss) reason = `${reason} · remplacement avec perte de couverture, forcé : ${forceLoss!.trim()} (${lossText(loss)})`;
  const definition: JourneyDefinition = { name: s.journey, title: s.title, variables: s.variables, ...(s.account ? { account: s.account } : {}), actions: s.steps.map((st) => st.action) };
  if (!validateJourney(definition)) throw new BenchError(`Parcours invalide : ${journeyErrorsText(definition, validateJourney.errors ?? [])}`);
  const proposal = await one<{ id: number }>(
    b.pool,
    `insert into proposal (journey_name, kind, capture_id, proposed_by, reason, definition, project_id, unit_id, nature, intent, step_labels, described)
     values ($1, 'reference', $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) returning id`,
    [s.journey, s.captureId, agent || s.agent, reason, definition, b.id, assigned.id, description.nature, description.intent, JSON.stringify(description.labels), isDeclared(declared)],
  );
  if (mission !== null) await b.pool.query('update proposal set mission_id = $2 where id = $1', [proposal!.id, mission]);
  await event(b, 'proposal', { proposal: proposal!.id, journey: s.journey, actor: agent || s.agent, mission, detail: { kind: 'reference', steps: s.steps.length } });
  const versions = await recordingVersions(b.pool, s.captureId);
  await closeSession(b, sessionId, 'proposée');
  return {
    proposal: proposal!.id,
    status: 'pending',
    unit: assigned.name,
    nature: description.nature,
    ...(description.intent ? { intent: description.intent } : {}),
    ...(versions.mixed ? { codeVersions: versions.groups, warning: versions.note } : {}),
    ...pendingWarning(s.journey, await pendingOn(b, s.journey, proposal!.id)),
    steps: definition.actions.map((a, i) => (description.labels[i] ? `${description.labels[i]} · ${describeAction(a)}` : describeAction(a))),
    validation: `En attente de l'autorité : ctb validate ${proposal!.id} --by "<nom>" --reason "<raison>" (geste hors des outils des agents).`,
  };
}

/** Erreurs de validation d'une définition ; un alias trop long d'un pas HTTP nommé par son pas, son texte et la limite. */
export function journeyErrorsText(definition: Pick<JourneyDefinition, 'actions'>, errors: { instancePath: string; keyword: string }[]): string {
  const alias = errors.map((e) => (e.keyword === 'maxLength' ? /^\/actions\/(\d+)\/alias$/.exec(e.instancePath) : null)).find(Boolean);
  if (alias) {
    const i = Number(alias[1]);
    const text = String((definition.actions[i] as { alias?: unknown }).alias ?? '');
    return `pas ${i + 1} : ${aliasTooLong([...text].length, text)}`;
  }
  return ajv.errorsText(errors as Parameters<typeof ajv.errorsText>[0]);
}

/** Texte de validation d'une proposition appliquée aussitôt, à la place de l'attente de l'autorité. */
export const appliedValidation = (reference: number | null | undefined, by: string) => `Validée et appliquée par ${by} : référence ${reference ?? '?'} active.`;

/** Un chemin d'agent désigne un fichier : préfixe depuis la racine, ou à partir d'un dossier. */
export const matchesPath = (file: string, p: string) => file.startsWith(p) || file.includes('/' + p.replace(/^\/+/, ''));

/**
 * Origine de chaque écart d'une exécution : fichiers désignés (fonctions modifiées exécutées) et, pour une requête,
 * le fichier servi à son adresse ; avec les changements qui ont touché ces fichiers depuis la version vue par la référence.
 */
export async function originsOf(b: Project, runId: number) {
  const rows = await all<{ id: number; measure: string; reference: unknown; observed: unknown; changed_functions: any[] }>(
    b.pool,
    'select id, measure, reference, observed, changed_functions from deviation where run_id = $1 order by id',
    [runId],
  );
  const window = await one<{ since: Date | null; until: Date }>(
    b.pool,
    `select greatest(c.finished_at, (select max(k.finished_at) from run p join capture k on k.id = p.capture_id
                                     where p.reference_id = r.reference_id and p.outcome = 'clean' and p.started_at < r.started_at)) as since,
            r.started_at as until
       from run r join reference f on f.id = r.reference_id join capture c on c.id = f.capture_id where r.id = $1`,
    [runId],
  );
  const origins = new Map<number, string[]>();
  for (const d of rows) {
    const files = new Set<string>((d.changed_functions || []).map((f: any) => f.file));
    if (d.measure === 'network') {
      for (const v of [d.observed, d.reference]) {
        const path = typeof v === 'string' ? v.split(' ')[1] : undefined;
        const source = path?.startsWith('/') ? urlToSource(b.contract, new URL(path, b.contract.baseUrl).href) : undefined;
        if (source) files.add(source.path);
      }
    }
    origins.set(d.id, [...files]);
  }
  const allFiles = [...new Set([...origins.values()].flat())];
  const changes = new Map<string, number[]>();
  for (const file of allFiles) {
    const ids = await all<{ id: number }>(
      b.pool,
      `select id from code_change where files @> jsonb_build_array(jsonb_build_object('path', $1::text))
          and ($2::timestamptz is null or detected_at > $2) and ($3::timestamptz is null or detected_at <= $3) and project_id = $4 order by id`,
      [file, window?.since ?? null, window?.until ?? null, b.id],
    );
    changes.set(file, ids.map((r) => r.id));
  }
  const byOrigin: { files: string[]; changes: number[]; deviations: number[] }[] = [];
  for (const [id, files] of origins) {
    const key = files.join(' ');
    let g = byOrigin.find((x) => x.files.join(' ') === key);
    if (!g) byOrigin.push((g = { files, changes: [...new Set(files.flatMap((f) => changes.get(f) ?? []))].sort((a, b) => a - b), deviations: [] }));
    g.deviations.push(id);
  }
  return { origins, changes, byOrigin };
}

const originText = (files: string[], changes: Map<string, number[]>) =>
  files.length ? files.map((f) => `${f}${changes.get(f)?.length ? ` (changement ${changes.get(f)!.join(', ')})` : ''}`).join(', ') : 'origine non désignée';

/**
 * Explication de chaque écart : par son numéro, ou par les fichiers de ses origines. Un écart dont une origine n'est
 * couverte par aucune explication de fichier n'est pas expliqué : il est rendu dans partial, avec ses autres origines.
 */
export function assignExplanations(
  origins: Map<number, string[]>,
  explanations: { deviation?: number; deviations?: number[]; file?: string; explanation: string }[],
) {
  const explained = new Map<number, { explanation: string; foreign?: true; origin?: string[] }>();
  const partial = new Map<number, { file: string; otherOrigins: string[] }>();
  const byFile = explanations.filter((e) => e.file?.trim() && e.explanation?.trim());
  for (const e of explanations) {
    if (!e.explanation?.trim()) continue;
    for (const id of [e.deviation, ...(e.deviations || [])].filter((x) => x !== undefined)) explained.set(Number(id), { explanation: e.explanation });
  }
  for (const [id, files] of origins) {
    if (explained.has(id)) continue;
    const hits = byFile.filter((e) => files.some((f) => matchesPath(f, e.file!)));
    if (!hits.length) continue;
    const otherOrigins = files.filter((f) => !hits.some((e) => matchesPath(f, e.file!)));
    if (otherOrigins.length) partial.set(id, { file: [...new Set(hits.map((e) => e.file!))].join(', '), otherOrigins });
    else explained.set(id, { explanation: [...new Set(hits.map((e) => e.explanation))].join(' ; ') });
  }
  return { explained, partial };
}

export async function proposeReplacement(
  b: Project,
  input: { run: number; agent: string; reason: string; files?: string[]; explanations?: { deviation?: number; deviations?: number[]; file?: string; explanation: string }[]; mission?: number | null },
) {
  const mission = input.mission ?? null;
  if (!input.agent?.trim()) throw new BenchError('Le nom de l\'agent est obligatoire.');
  if (!input.reason?.trim()) throw new BenchError('Une raison est obligatoire.');
  const run = await one<{ id: number; journey_id: number; capture_id: number; outcome: string; project_id: number }>(b.pool, 'select * from run where id = $1', [input.run]);
  if (!run || (run.project_id !== undefined && run.project_id !== b.id)) throw new BenchError(`Exécution inconnue dans ${b.name} : ${input.run}.`);
  if (run.outcome === 'failed') throw new BenchError('Un pas de cette exécution n\'a pas pu être rejoué : réenregistrez le parcours en session.');
  if (run.outcome === 'error') {
    // Rejeu en erreur après des pas comparés (délai limite) : ses écarts se proposent si tous ses pas ont été rejoués.
    const kept = await one<{ deviations: number; steps: number; expected: number }>(
      b.pool,
      `select (select count(*)::int from deviation where run_id = $1) as deviations,
              (select count(*)::int from capture_step where capture_id = $2 and ordinal > 0) as steps,
              (select jsonb_array_length(definition->'actions') from journey where id = $3) as expected`,
      [run.id, run.capture_id, run.journey_id],
    );
    if (!kept?.deviations) throw new BenchError('Cette exécution a fini en erreur sans écart constaté : rejouez le parcours.');
    if (kept.steps < kept.expected) {
      throw new BenchError(`Cette exécution s'est arrêtée au pas ${kept.steps} sur ${kept.expected} : une référence ne se remplace que par un rejeu complet ; rejouez le parcours, puis proposez sur ce rejeu.`);
    }
  } else if (run.outcome !== 'deviations') throw new BenchError('Cette exécution ne présente aucun écart : rien à remplacer.');
  const active = await activeReference(b.pool, run.journey_id);
  const runRef = await one<{ reference_id: number }>(b.pool, 'select reference_id from run where id = $1', [run.id]);
  if (active && runRef && runRef.reference_id !== active.id) {
    const by = await one<{ proposal_id: number }>(b.pool, 'select proposal_id from reference where id = $1', [active.id]);
    throw new BenchError(
      `L'exécution ${run.id} a été comparée à la référence ${runRef.reference_id}, remplacée depuis par la référence ${active.id} (proposition ${by?.proposal_id}) : rejouez le parcours ; s'il reste un écart, proposez sur la nouvelle exécution.`,
    );
  }
  const { origins, changes, byOrigin } = await originsOf(b, run.id);
  const own = (input.files ?? []).map((p) => p.trim()).filter(Boolean);
  const givenExplanations = input.explanations ?? [];
  const { explained, partial } = assignExplanations(origins, givenExplanations);
  if (!givenExplanations.length) {
    for (const id of origins.keys()) explained.set(id, { explanation: input.reason.trim() });
  }
  const foreign: number[] = [];
  if (own.length) {
    for (const [id, files] of origins) {
      if (explained.has(id) || partial.has(id) || !files.length || files.some((f) => own.some((p) => matchesPath(f, p)))) continue;
      explained.set(id, { explanation: `Hors des fichiers du proposant : écart venant de ${originText(files, changes)}.`, foreign: true, origin: files });
      foreign.push(id);
    }
  }
  const missing = [...origins.keys()].filter((id) => !explained.has(id));
  if (missing.length) {
    const parts = byOrigin
      .map((g) => ({ ...g, deviations: g.deviations.filter((id) => missing.includes(id)) }))
      .filter((g) => g.deviations.length)
      .map((g) => `${g.deviations.join(', ')} (${originText(g.files, changes)})`);
    const partly = missing.filter((id) => partial.has(id));
    const partText = partly.length
      ? ` Expliqués par un fichier, avec une autre origine sans explication : ${partly.map((id) => `${id} (fichier expliqué ${partial.get(id)!.file} ; autres origines ${partial.get(id)!.otherOrigins.join(', ')})`).join(' ; ')}.`
      : '';
    throw new BenchError(
      `Écarts sans explication : ${parts.join(' ; ')}.${partText} Une référence ne change jamais sur un écart inexpliqué. ` +
        'Une explication peut couvrir tous les écarts venant d\'un fichier ({"file": "…", "explanation": "…"}) ; avec files (vos fichiers), les écarts venant seulement des fichiers des autres sont montrés comme tels sans votre explication.',
    );
  }
  const journey = await one<{ name: string; definition: JourneyDefinition; unit_id: number }>(b.pool, 'select name, definition, unit_id from journey where id = $1', [run.journey_id]);
  const proposal = await one<{ id: number }>(
    b.pool,
    `insert into proposal (journey_name, kind, capture_id, run_id, proposed_by, reason, explanations, definition, project_id, unit_id)
     values ($1, 'replacement', $2, $3, $4, $5, $6, $7, $8, $9) returning id`,
    [journey!.name, run.capture_id, run.id, input.agent, input.reason, JSON.stringify([...explained].map(([deviation, e]) => ({ deviation, ...e }))), journey!.definition, b.id, journey!.unit_id],
  );
  if (mission !== null) await b.pool.query('update proposal set mission_id = $2 where id = $1', [proposal!.id, mission]);
  await event(b, 'proposal', { proposal: proposal!.id, run: run.id, journey: journey!.name, actor: input.agent, mission, detail: { kind: 'replacement', replaces: active?.id } });
  return {
    proposal: proposal!.id,
    status: 'pending',
    comparedTo: active?.id ?? null,
    ...(foreign.length ? { foreign: { deviations: foreign, note: 'Écarts venant seulement des fichiers d\'autres changements, montrés comme tels au validateur.' } } : {}),
    byOrigin: byOrigin.map((g) => ({ origin: originText(g.files, changes), deviations: g.deviations })),
    ...pendingWarning(journey!.name, await pendingOn(b, journey!.name, proposal!.id)),
    validation: `En attente de l'autorité : ctb validate ${proposal!.id} --by "<nom>" --reason "<raison>" (geste hors des outils des agents).`,
  };
}

/** Référence contre laquelle une proposition compare, référence active du parcours et, si elles diffèrent, le remplacement survenu depuis. */
export async function comparedTo(b: Project, proposal: { id: number; kind: string; status: string; journey_name: string; run_id: number | null; created_at: Date }) {
  const base = proposal.run_id
    ? await one<{ id: number }>(b.pool, 'select reference_id as id from run where id = $1', [proposal.run_id])
    : await one<{ id: number }>(
        b.pool,
        `select r.id from reference r join journey j on j.id = r.journey_id
          where j.name = $1 and r.created_at <= $2 and (r.replaced_at is null or r.replaced_at > $2) order by r.id desc limit 1`,
        [proposal.journey_name, proposal.created_at],
      );
  const active = await one<{ id: number; proposal_id: number; created_at: Date }>(
    b.pool,
    'select r.id, r.proposal_id, r.created_at from reference r join journey j on j.id = r.journey_id where j.name = $1 and r.replaced_at is null',
    [proposal.journey_name],
  );
  if (!base && active?.proposal_id === proposal.id) return { reference: null, active: active.id, becameReference: active.id, note: `Première référence du parcours : devenue la référence ${active.id}.` };
  if (!base) return { reference: null, active: active?.id ?? null, note: active ? `Parcours référencé depuis la proposition : référence active ${active.id}.` : 'Parcours sans référence : proposition d\'une première référence.' };
  if (base.id === active?.id) return { reference: base.id, active: active.id };
  const replaced = await one<{ replaced_at: Date; replaced_by: number; by_proposal: number }>(
    b.pool,
    'select r.replaced_at, r.replaced_by, n.proposal_id as by_proposal from reference r left join reference n on n.id = r.replaced_by where r.id = $1',
    [base.id],
  );
  if (replaced?.by_proposal === proposal.id) return { reference: base.id, active: active?.id ?? null, becameReference: replaced.replaced_by };
  return {
    reference: base.id,
    active: active?.id ?? null,
    replacedSince: replaced?.replaced_at ?? null,
    replacedBy: replaced?.replaced_by ? { reference: replaced.replaced_by, proposal: replaced.by_proposal } : null,
    note:
      `La référence ${base.id} comparée par cette proposition a été remplacée depuis par la référence ${replaced?.replaced_by} (proposition ${replaced?.by_proposal})${active && active.id !== replaced?.replaced_by ? ` ; référence active : ${active.id}` : ''}. ` +
      (proposal.status !== 'pending' ? '' : proposal.kind === 'replacement' ? 'Sa validation sera refusée : rejouez le parcours et proposez de nouveau si un écart demeure.' : 'Sa validation remplacerait la référence active sans comparaison avec elle.'),
  };
}

/** Versions des fichiers vues par une capture, par chemin, d'après sa couverture. */
async function sourcesSeen(b: Project, captureId: number) {
  const rows = await all<{ path: string; hash: string }>(
    b.pool,
    `select distinct key as path, value->>'hash' as hash from capture_step s, jsonb_each(s.coverage) where s.capture_id = $1 and jsonb_typeof(s.coverage) = 'object'`,
    [captureId],
  );
  return new Map(rows.map((r) => [r.path, r.hash]));
}

async function currentSources(b: Project) {
  return new Set((await all<{ path: string }>(b.pool, "select path from source_head where starts_with(path, $1 || '/')", [b.name])).map((r) => r.path));
}

/** Un fichier vu par la référence et pas par la proposition n'est retiré que s'il n'existe plus ; sinon il est non vu par cette exécution. */
export function splitRemoved<S extends { removed: string[] }>(sources: S, existing: Set<string>): S & { notSeen?: string[] } {
  const notSeen = sources.removed.filter((p) => existing.has(p));
  return { ...sources, removed: sources.removed.filter((p) => !existing.has(p)), ...(notSeen.length ? { notSeen } : {}) };
}

/** Fichiers vus par la référence comparée et par la proposition : changés, ajoutés, retirés, et déplacés au contenu identique. */
export function compareSources(before: Map<string, string>, after: Map<string, string>) {
  const removed = [...before.keys()].filter((p) => !after.has(p));
  const added = [...after.keys()].filter((p) => !before.has(p));
  const moved: { from: string; to: string }[] = [];
  for (const to of added) {
    const from = removed.find((p) => before.get(p) === after.get(to) && !moved.some((m) => m.from === p));
    if (from) moved.push({ from, to });
  }
  return {
    unchanged: [...after.keys()].filter((p) => before.get(p) === after.get(p)).length,
    changed: [...after.keys()].filter((p) => before.has(p) && before.get(p) !== after.get(p)),
    movedIdenticalContent: moved,
    added: added.filter((p) => !moved.some((m) => m.to === p)),
    removed: removed.filter((p) => !moved.some((m) => m.from === p)),
  };
}

const networkLine = (n: { method: string; path: string; status: number; failure?: string; type?: string }) => `${n.method} ${n.path} → ${n.failure || n.status}${n.type === 'stylesheet' ? ' (feuille de style)' : ''}`;

/** Ce qui change d'un pas au suivant : url, lignes de l'arbre ajoutées et retirées. */
export function stepChanges(previous: Measures | undefined, current: Measures) {
  if (!previous) return { url: current.url, aria: current.aria };
  const added: string[] = [];
  const removed: string[] = [];
  for (const part of diffArrays(previous.aria, current.aria)) {
    if (part.added) added.push(...part.value);
    else if (part.removed) removed.push(...part.value);
  }
  const newPage = previous.url !== current.url;
  return {
    ...(newPage ? { url: current.url } : {}),
    aria:
      added.length || removed.length
        ? { ...(added.length ? { added } : {}), ...(removed.length && !newPage ? { removed } : {}), ...(removed.length && newPage ? { removedFromPreviousPage: removed.length } : {}) }
        : 'inchangé',
  };
}

/** Vue courte d'une proposition pour le validateur ; `detail` rend la vue complète (proposalDetail). */
export async function proposalView(b: Project, id: number, allElements = false) {
  const proposal = await one<any>(b.pool, 'select p.*, x.name as project from proposal p left join project x on x.id = p.project_id where p.id = $1', [id]);
  if (!proposal) throw new BenchError(`Proposition inconnue : ${id}.`);
  const capture = await one<{ variables: Variables }>(b.pool, 'select variables from capture where id = $1', [proposal.capture_id]);
  const variables = capture?.variables || {};
  const rows = await all<any>(
    b.pool,
    'select ordinal, action, measures, breaches, duration_ms from capture_step where capture_id = $1 and ordinal > 0 order by ordinal',
    [proposal.capture_id],
  );
  const captured = capturedNames(rows.map((r) => r.action));
  const base = await comparedTo(b, proposal);
  const baseRef = base.reference ? await one<{ capture_id: number; selection_capture_id: number }>(b.pool, 'select capture_id, selection_capture_id from reference where id = $1', [base.reference]) : undefined;

  const ignored = new Map<string, { rule: string; count: number; steps: Set<number>; example: Omit<ComparedValue, 'rules'> }>();
  const halfWritten = new Map<string, HalfWrittenRule>();
  const steps = rows.map((r, i) => {
    const m = r.measures as Measures;
    const { asserts } = r.action as HttpAction;
    for (const { rules: applied, ...example } of treatedValues(m, (value) => (writtenIn(value, r.action, variables, captured) ? noRules : b.rules), b.rules, variables, captured, !asserts)) {
      for (const rule of applied) {
        const e = ignored.get(rule) ?? { rule, count: 0, steps: new Set<number>(), example: { ...example, value: example.value.trim(), asCompared: example.asCompared.trim() } };
        e.count++;
        e.steps.add(r.ordinal);
        ignored.set(rule, e);
      }
    }
    for (const half of m.http ? [] : halfWrittenRules(m, b.rules)) if (!halfWritten.has(half.rule)) halfWritten.set(half.rule, half);
    if (m.http) return { step: r.ordinal, action: describeAction(r.action), ...(r.breaches.length ? { invariants: r.breaches } : {}), durationMs: r.duration_ms };
    return {
      step: r.ordinal,
      action: describeAction(r.action),
      ...stepChanges(i ? (rows[i - 1].measures as Measures) : undefined, m),
      network: m.network.map(networkLine),
      ...(m.console.length ? { console: m.console } : {}),
      ...(r.breaches.length ? { invariants: r.breaches } : {}),
      durationMs: r.duration_ms,
    };
  });

  let sources: (ReturnType<typeof compareSources> & { notSeen?: string[] }) | undefined;
  if (baseRef) sources = splitRemoved(compareSources(await sourcesSeen(b, baseRef.selection_capture_id), await sourcesSeen(b, proposal.capture_id)), await currentSources(b));
  const movedTo = new Map((sources?.movedIdenticalContent ?? []).map((m) => [m.to, m.from]));
  const markMoved = (fns: any[]) => fns.map((f) => (movedTo.has(f.file) ? { ...f, movedIdenticalContentFrom: movedTo.get(f.file) } : f));

  let deviations: any[] = [];
  let computedCount = 0;
  let origins: { origin: string; deviations: number[] }[] | undefined;
  let foreignIds = new Set<number>();
  if (proposal.run_id) {
    const explanations = new Map<number, string>((proposal.explanations || []).map((e: any) => [Number(e.deviation), e.explanation]));
    const { changes, byOrigin } = await originsOf(b, proposal.run_id);
    origins = byOrigin.map((g) => ({ origin: originText(g.files, changes), deviations: g.deviations }));
    foreignIds = new Set((proposal.explanations || []).filter((e: any) => e.foreign).map((e: any) => Number(e.deviation)));
    const raw = await all<any>(
      b.pool,
      `select d.id, d.ordinal as step, d.measure, d.class, d.kind, d.reference, d.observed, d.changed_functions, s.action
         from deviation d left join capture_step s on s.capture_id = $2 and s.ordinal = d.ordinal where d.run_id = $1 order by d.id`,
      [proposal.run_id, proposal.capture_id],
    );
    deviations = byExplanation(raw.map((d) => ({ ...d, changedFunctions: markMoved(d.changed_functions || []), explanation: explanations.get(d.id) ?? null })), b.rules);
  } else if (baseRef) {
    const refRows = await all<any>(b.pool, 'select ordinal, action, measures from capture_step where capture_id = $1 and ordinal > 0 order by ordinal', [baseRef.capture_id]);
    const refVars = (await one<{ variables: Variables }>(b.pool, 'select variables from capture where id = $1', [baseRef.capture_id]))?.variables || {};
    const found: any[] = [];
    for (let i = 0; i < Math.max(refRows.length, rows.length); i++) {
      const ref = refRows[i];
      const obs = rows[i];
      const step = (obs ?? ref).ordinal;
      const action = describeAction((obs ?? ref).action);
      if (!ref || !obs) {
        found.push({ step, action, measure: 'step', class: 'strict', kind: ref ? 'removed' : 'added', reference: ref ? describeAction(ref.action) : null, observed: obs ? describeAction(obs.action) : null, changedFunctions: [] });
        continue;
      }
      if (JSON.stringify(ref.action) !== JSON.stringify(obs.action)) found.push({ step, action, measure: 'action', class: 'strict', kind: 'changed', reference: describeAction(ref.action), observed: action, changedFunctions: [] });
      for (const d of compareStep(ref.measures, obs.measures, b.rules, refVars, variables, capturedNames(refRows.map((r: any) => r.action)), obs.action).deviations) found.push({ step, action, ...d, changedFunctions: [] });
    }
    computedCount = found.length;
    deviations = byExplanation(found.map((d) => ({ ...d, explanation: undefined })), b.rules);
  }

  const validation = await one(b.pool, 'select decision, validated_by, reason, at from validation where proposal_id = $1', [id]);
  const versions = await recordingVersions(b.pool, proposal.capture_id);
  const deviationIds = deviations.flatMap((e) => e.ids);
  const breaches = rows.flatMap((r) => (r.breaches || []).map((x: any) => ({ step: r.ordinal, measure: x.measure, kind: x.kind, observed: x.observed })));
  const consoleSteps = rows.filter((r) => (r.measures as Measures).console.length).map((r) => ({ step: r.ordinal, messages: (r.measures as Measures).console }));
  const checks = {
    steps: rows.length,
    invariants: breaches.length ? breaches : 'respectés à chaque pas',
    console: consoleSteps.length ? consoleSteps : 'aucune erreur',
  };
  const explainedCount = proposal.run_id ? deviations.filter((e) => e.explanation).reduce((n, e) => n + e.ids.length, 0) : 0;
  return {
    proposal: { id: proposal.id, project: proposal.project, journey: proposal.journey_name, ...(proposal.definition?.account ? { account: proposal.definition.account, login: accountLogin(b.contract, proposal.definition.account) } : {}), kind: proposal.kind, status: proposal.status, run: proposal.run_id, proposedBy: proposal.proposed_by, reason: proposal.reason, createdAt: proposal.created_at, ...(proposal.kind === 'reference' ? { description: proposalDescription(proposal) } : {}) },
    ...(proposal.run_id ? { deviationCount: deviationIds.length, allExplained: explainedCount === deviationIds.length } : {}),
    checks,
    ...(proposal.status === 'pending' ? { pending: await pendingReason(b.pool, proposal.id, proposal.capture_id) } : {}),
    ...(await captureDisplay(b.pool, proposal.capture_id, allElements)),
    comparedTo: base,
    ...(versions.mixed ? { codeVersions: versions.groups, codeVersionsNote: versions.note } : { codeVersion: versions.steps[0]?.codeVersion ?? null }),
    ...(proposal.run_id ? await (async () => { const sib = await siblings(b, proposal); return sib.length ? { siblings: sib } : {}; })() : {}),
    ...(proposal.status === 'pending' ? await (async () => { const o = await pendingOn(b, proposal.journey_name, proposal.id); return o.length ? { otherPending: o } : {}; })() : {}),
    variables,
    ...(sources ? { sources } : {}),
    ...(origins ? { byOrigin: origins } : {}),
    ...(proposal.run_id ? { deviations: deviations.map((e) => (e.ids.length && e.ids.every((x: number) => foreignIds.has(x)) ? { foreign: true, ...e } : e)) } : baseRef ? { againstReference: { reference: base.reference, deviationCount: computedCount, deviations } } : {}),
    ignoredAtReplay: [...ignored.values()].map((e) => ({ rule: e.rule, count: e.count, steps: [...e.steps], example: e.example })),
    ...(halfWritten.size ? { ruleWarnings: [...halfWritten.values()].map(halfWrittenText) } : {}),
    // Texte Hurl : parcours HTTP seulement ; un parcours de navigateur aux pas HTTP sous un compte (as) n'en a pas.
    ...(rows.length && rows.every((r) => kindOf(r.action) === 'http') && rows.some((r) => (r.measures as Measures).http)
      ? (() => {
          const text = journeyText(rows.map((r) => ({ action: r.action, measures: r.measures })), b.contract.baseUrl, variables, Object.keys(proposal.definition?.variables ?? {}), b.rules, proposal.definition?.account);
          const flaws = textCheck(text, b.contract.baseUrl, rows, variables);
          const account = proposal.definition?.account ?? null;
          const operator = (() => {
            try {
              return { ...operatorHurl(b, account, text), variables: proposal.definition?.variables ?? {} };
            } catch (e) {
              return { refused: (e as Error).message };
            }
          })();
          return { text, ...(flaws.length ? { textCheck: flaws } : {}), operator };
        })()
      : {}),
    steps,
    validation,
    note:
      'Vue courte : le pas 1 donne l\'arbre entier, chaque pas suivant ce qui change par rapport au précédent ; valeurs ignorées au rejeu regroupées par règle ; ' +
      'sources : fichiers vus par la référence comparée et par la proposition, movedIdenticalContent pour un déplacement sans changement de contenu, removed pour un fichier qui n\'existe plus, notSeen pour un fichier présent que cette exécution n\'a pas exécuté. ' +
      'checks en tête : invariants globaux et erreurs console sur tous les pas ; deviationCount et allExplained ; siblings : remplacements mesurés sur la même version du code (codeVersion), avec sameExplanations. ' +
      (proposal.run_id ? '' : baseRef ? 'againstReference : comparaison pas à pas avec la référence comparée, comme au rejeu. ' : '') +
      'detail: true (ctb proposal <id> --full) rend chaque pas en entier.',
  };
}

/**
 * Remplacements nés du même changement de code : propositions dont l'exécution a été mesurée sur la même version du code
 * (dernier changement détecté avant son début), avec leur parcours, état, nombre d'écarts et si leurs explications sont
 * les mêmes que celles de cette proposition.
 */
async function siblings(b: Project, proposal: { id: number; run_id: number; explanations: any[] }) {
  const texts = (e: any[]) => JSON.stringify([...new Set((e || []).map((x: any) => x.explanation))].sort());
  const rows = await all<{ id: number; journey: string; status: string; run: number; explanations: any[]; deviations: number; version: number | null }>(
    b.pool,
    `with v as (select (select max(c.id) from code_change c where c.detected_at <= r.started_at and c.project_id = r.project_id) as version from run r where r.id = $1)
     select p.id, p.journey_name as journey, p.status, p.run_id as run, p.explanations,
            (select count(*)::int from deviation d where d.run_id = p.run_id) as deviations, v.version
       from proposal p join run r on r.id = p.run_id, v
      where p.kind = 'replacement' and p.id <> $2
        and r.project_id = $3
        and (select max(c.id) from code_change c where c.detected_at <= r.started_at and c.project_id = r.project_id) is not distinct from v.version
      order by p.id`,
    [proposal.run_id, proposal.id, b.id],
  );
  const own = texts(proposal.explanations);
  return rows.map((r) => ({ proposal: r.id, journey: r.journey, status: r.status, run: r.run, deviationCount: r.deviations, codeVersion: r.version, sameExplanations: texts(r.explanations) === own }));
}

/** Écarts groupés par explication, puis par zone de la page. */
function byExplanation(deviations: any[], rules?: Rules) {
  const out: { explanation: string | null | undefined; groups: any[] }[] = [];
  for (const d of deviations) {
    let e = out.find((x) => x.explanation === d.explanation);
    if (!e) out.push((e = { explanation: d.explanation, groups: [] }));
    const { key, rules: applied } = deviationKey(d, rules);
    const g = e.groups.find((x) => x.key === key);
    if (g) {
      if (applied.length && (g.reference !== d.reference || g.observed !== d.observed)) g.volatile = applied;
      g.ids.push(d.id);
      if (!g.steps.includes(d.step)) g.steps.push(d.step);
      for (const f of d.changedFunctions) if (!g.changedFunctions.some((x: any) => x.file === f.file && x.function === f.function)) g.changedFunctions.push(f);
    } else e.groups.push({ key, ids: [d.id], steps: [d.step], firstAction: d.action ? (typeof d.action === 'string' ? d.action : describeAction(d.action)) : undefined, measure: d.measure, class: d.class, kind: d.kind, reference: d.reference, observed: d.observed, changedFunctions: [...d.changedFunctions] });
  }
  return out.map((e) => {
    const zones = zoneGroups(e.groups.map(({ key, ...g }) => g)).map((z: any) => (z.ids.every((x: unknown) => x === undefined) ? (({ ids, ...rest }) => rest)(z) : z));
    return { ...(e.explanation !== undefined ? { explanation: e.explanation } : {}), ids: e.groups.flatMap((g) => g.ids).filter((x) => x !== undefined), deviations: zones };
  });
}

/** Garde d'acceptation rapide d'une exécution : uniquement outcome === 'deviations' et 0 défaut d'affichage. */
export function checkAcceptEligibility(run: { id: number; outcome: string | null }, displayDefects: number): void {
  if (run.outcome === 'failed') {
    throw new BenchError(`Exécution ${run.id} refusée : un pas est impossible (failed) ; réenregistrez ou corrigez le parcours.`);
  }
  if (run.outcome === 'error') {
    throw new BenchError(`Exécution ${run.id} refusée : exécution en erreur technique ; rejouez le parcours.`);
  }
  if (run.outcome !== 'deviations') {
    throw new BenchError(`Exécution ${run.id} refusée : issue « ${run.outcome ?? 'en cours'} », seuls les rejeux avec écarts (deviations) s'acceptent.`);
  }
  if (displayDefects > 0) {
    throw new BenchError(`Exécution ${run.id} refusée : ${displayDefects} défaut${displayDefects > 1 ? 's' : ''} d'affichage bloquant${displayDefects > 1 ? 's' : ''} (porte dure : 0 défaut d'affichage requis).`);
  }
}

/**
 * Acceptation rapide (unitaire ou en lot) d'exécutions en écart sans défaut d'affichage :
 * vérifie outcome === 'deviations' et 0 défaut d'affichage, crée la proposition de remplacement avec la raison
 * et active immédiatement la nouvelle référence en base.
 */
export async function acceptRuns(
  b: Project,
  input: { runs?: number[]; journeys?: string[]; agent: string; reason: string; mission?: number | null },
) {
  if (!input.agent?.trim()) throw new BenchError("Le nom de l'acteur (--by / agent) est obligatoire.");
  if (!input.reason?.trim()) throw new BenchError('Une raison (--reason) est obligatoire.');
  const runIds = new Set<number>(input.runs ?? []);
  for (const given of input.journeys ?? []) {
    const jName = await resolveJourneyName(b.pool, given, b.id);
    const latest = await one<{ id: number }>(
      b.pool,
      `select r.id from run r join journey j on j.id = r.journey_id
        where j.project_id = $1 and j.name = $2 and r.finished_at is not null
        order by r.id desc limit 1`,
      [b.id, jName],
    );
    if (!latest) throw new BenchError(`Aucune exécution terminée trouvée pour le parcours ${jName} dans ${b.name}.`);
    runIds.add(latest.id);
  }
  if (!runIds.size) throw new BenchError('Donnez au moins un numéro de run ou un nom de parcours (--journey).');
  const accepted: { run: number; journey: string; proposal: number; reference: number | null; status: string }[] = [];
  for (const runId of runIds) {
    const run = await one<{ id: number; journey_id: number; capture_id: number; outcome: string | null; project_id: number; journey: string }>(
      b.pool,
      'select r.id, r.journey_id, r.capture_id, r.outcome, r.project_id, j.name as journey from run r join journey j on j.id = r.journey_id where r.id = $1',
      [runId],
    );
    if (!run || run.project_id !== b.id) throw new BenchError(`Exécution inconnue dans ${b.name} : ${runId}.`);
    const defects = await displayDefectCount(b.pool, run.capture_id);
    checkAcceptEligibility(run, defects);
    const created = await proposeReplacement(b, { run: run.id, agent: input.agent, reason: input.reason, mission: input.mission ?? null });
    const applied = await decide(b.pool, created.proposal, 'validated', input.agent, input.reason);
    accepted.push({ run: run.id, journey: run.journey, proposal: created.proposal, reference: applied.reference, status: 'validated' });
  }
  return { count: accepted.length, accepted };
}

/**
 * Concurrence demandée au dépôt d'une proposition, vérifiée avant de jouer un pas ; null sans demande. Elle se pose à
 * l'activation de la référence : une proposition laissée en attente la refuse.
 */
export function concurrencyAtProposal(input: { exclusive?: boolean; group?: string | null; proposeOnly?: boolean }): Concurrency | null {
  if (input.exclusive === undefined && (input.group === undefined || input.group === null)) return null;
  const declared = checkConcurrency({ exclusive: input.exclusive, group: input.group });
  if (input.proposeOnly) throw new BenchError("La concurrence se pose à l'activation de la référence : sans proposition en attente, ou après validation par ctb concurrency.");
  return declared;
}

/**
 * Injection Hurl directe en une étape : retire le bloc de login exporté si présent, exécute le Hurl contre l'instance
 * vivante, conserve strictement les [Asserts] et # ignorée écrits dans le Hurl injecté, déduit les libellés depuis les
 * alias `# ...`, et active directement la nouvelle référence en base (sauf si proposeOnly vaut true).
 */
export async function applyHurl(
  b: Project,
  input: {
    journey: string;
    account?: string;
    hurl: string;
    agent: string;
    reason?: string;
    title?: string;
    unit?: string;
    variables?: JourneyDefinition['variables'];
    nature?: Nature;
    intent?: string;
    steps?: string[];
    proposeOnly?: boolean;
    mission?: number | null;
    exclusive?: boolean;
    group?: string | null;
    forceLoss?: string;
    /** Remise en état redéclarée par l'appelant, posée après l'activation : celle de la référence active n'est pas héritée. */
    restoreDeclared?: boolean;
  },
) {
  if (!input.agent?.trim()) throw new BenchError("Le nom de l'acteur (--by / agent) est obligatoire.");
  if (!input.hurl?.trim()) throw new BenchError('Le texte Hurl est vide.');
  const declared = concurrencyAtProposal(input);
  const cleanedHurl = stripExportedLogin(input.hurl);
  const named = splitCouple(input.journey);
  const account = input.account ?? named.account ?? accountOfText(cleanedHurl) ?? undefined;
  const fullJourney = coupleName(named.journey, account);
  const checked = await hurlCheck(b, { journey: input.journey, account: input.account, hurl: input.hurl, variables: input.variables });
  if (!checked.ok) throw new BenchError(checkRefusal(checked));
  const inputEntries = parseHurl(cleanedHurl, b.contract.baseUrl);
  const existing = await one<{ id: number; title: string; definition: JourneyDefinition; nature: Nature; intent: string | null }>(
    b.pool,
    'select id, title, definition, nature, intent from journey where project_id = $1 and name = $2',
    [b.id, fullJourney],
  );
  const opened = await openSession(b, {
    journey: named.journey,
    account,
    agent: input.agent,
    title: input.title ?? existing?.title ?? input.intent ?? `Parcours ${named.journey}`,
    variables: input.variables ?? existing?.definition.variables,
    mission: input.mission ?? null,
  });
  try {
    const acted = (await actHurl(b, opened.session, cleanedHurl)) as any;
    if (acted.stoppedAt) {
      throw new BenchError(`Pas arrêté (ligne ${acted.stoppedAt.line}, ${acted.stoppedAt.alias}) : ${acted.stoppedAt.reason}`);
    }
    if (!input.proposeOnly) {
      const refused = await activationRefusal(b.pool, session(b, opened.session).captureId);
      if (refused) throw new BenchError(refused);
    }
    const inferredEntries = parseHurl(acted.text, b.contract.baseUrl);
    const mergedEntries = inferredEntries.map((inf, idx) => {
      const user = inputEntries[idx];
      if (!user) return inf;
      const hasExplicitAsserts = Boolean(user.asserts?.length || user.ignored?.length);
      return {
        ...inf,
        alias: user.alias,
        ...(user.status !== undefined ? { status: user.status } : {}),
        ...(hasExplicitAsserts ? { asserts: user.asserts ?? [], ignored: user.ignored } : {}),
      };
    });
    const finalText = renderHurl(mergedEntries, b.contract.baseUrl, account ?? null);
    const reason = input.reason?.trim() || `Mise à jour Hurl de ${fullJourney}`;
    const autoLabels = inputEntries.map((e) => e.alias);
    const created = await proposeReference(
      b,
      opened.session,
      input.agent,
      reason,
      finalText,
      input.unit,
      input.mission ?? null,
      {
        nature: input.nature ?? existing?.nature,
        intent: input.intent ?? existing?.intent ?? undefined,
        labels: input.steps ?? (input.nature === 'nominal' || existing?.nature === 'nominal' ? autoLabels : undefined),
      },
      input.forceLoss,
    );
    const deposited = await one<{ capture_id: number }>(b.pool, 'select capture_id from proposal where id = $1', [created.proposal]);
    if (input.proposeOnly || (deposited && (await awaitsOtherReviewer(b.pool, deposited.capture_id)))) {
      return { ...created, journey: fullJourney, steps: inputEntries.length, text: finalText };
    }
    const applied = await decide(b.pool, created.proposal, 'validated', input.agent, reason, {}, { restoreDeclared: Boolean(input.restoreDeclared) });
    const set = declared ? await applyConcurrency(b.pool, { id: b.id, name: b.name }, fullJourney, declared, input.agent, 'proposal') : null;
    return {
      ...created,
      journey: fullJourney,
      steps: inputEntries.length,
      status: 'validated',
      validation: appliedValidation(applied.reference, input.agent),
      reference: applied.reference,
      autoApplied: true,
      ...(set ? { concurrency: set.text } : {}),
      text: finalText,
    };
  } catch (err) {
    if (b.sessions.has(opened.session)) await closeSession(b, opened.session, 'fermée').catch(() => {});
    throw err;
  }
}
