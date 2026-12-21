import { groupDeviations } from './compare.ts';
import { splitCouple } from './accounts.ts';
import type { Rules } from './config.ts';
import { one } from './db.ts';
import { BenchError, type ChangedFile } from './common.ts';
import * as designation from './designation.ts';
import type { Project } from './project.ts';
import type { replay } from './replay.ts';
import { event, state } from './state.ts';

type ReplayResult = Awaited<ReturnType<typeof replay>>;

/** Changement traité, tel que sa réponse le rapporte. */
export type ChangeOutcome = {
  changeId: number;
  detectedAt: Date;
  origin: 'watch' | 'startup';
  carriedChanges: number[];
  files: ChangedFile[];
  journeys: string[];
  runs: ReplayResult[];
  readyAt: Date;
  delayMs: number;
  /** Raison de chaque parcours rejoué. */
  why?: Record<string, string>;
  /** Parcours non rejoués dont la dernière exécution, comparée à leur référence, n'est pas propre. */
  notClean?: { journey: string; run: number; outcome: string }[];
  /** États des sources du projet avant et après le changement. */
  states?: ChangeStates;
};

/** États d'un changement : identités avant et après, opération de gestion de versions reconnue, sources hors du suivi de Git. */
export type ChangeStates = {
  before: string | null;
  after: string | null;
  algorithm?: string;
  operation?: { kind: string; commit: string; branch: string | null; text: string };
  untracked?: string[];
  note?: string;
};

export { groupDeviations } from './compare.ts';

const defectSample = 3;

/**
 * Défauts d'affichage d'une exécution, regroupés par règle, largeur et valeur attendue : nombre d'éléments, les premiers
 * avec leur valeur mesurée et leurs pas ; ni image ni rectangle.
 */
/** Défauts groupés par règle, largeur et attendu ; sample éléments par groupe (tous avec Infinity), more dit combien sont omis. */
export function groupDefects(defects: any[], sample = defectSample) {
  const groups: any[] = [];
  for (const d of defects) {
    const key = JSON.stringify([d.rule, d.width, d.expected]);
    let g = groups.find((x) => x.key === key);
    if (!g) groups.push((g = { key, rule: d.rule, title: d.title, width: d.width, input: d.input, expected: d.expected, elements: [], changedFunctions: [] }));
    const e = g.elements.find((x: any) => x.element === d.element && x.value === d.value && x.detail === d.detail);
    if (e) {
      if (!e.steps.includes(d.step)) e.steps.push(d.step);
      if (d.imageFile && !(e.images ??= []).includes(d.imageFile)) e.images.push(d.imageFile);
    } else g.elements.push({ element: d.element, ...(d.label ? { label: d.label } : {}), value: d.value, ...(d.detail ? { detail: d.detail } : {}), steps: [d.step], ...(d.imageFile ? { images: [d.imageFile] } : {}) });
    for (const f of d.changedFunctions ?? []) if (!g.changedFunctions.some((x: any) => x.file === f.file && x.function === f.function)) g.changedFunctions.push(f);
  }
  return groups.map(({ key, elements, changedFunctions, ...g }) => ({
    ...g,
    count: elements.length,
    elements: elements.slice(0, sample),
    ...(elements.length > sample ? { more: elements.length - sample } : {}),
    ...(changedFunctions.length ? { changedFunctions } : {}),
  }));
}

/** Numéros de ligne en plages : [6,7,8,10] → "6-8, 10". */
export function lineRanges(lines: number[]): string {
  const sorted = [...new Set(lines)].sort((a, b) => a - b);
  const out: string[] = [];
  for (let i = 0; i < sorted.length; ) {
    let j = i;
    while (j + 1 < sorted.length && sorted[j + 1] === sorted[j] + 1) j++;
    out.push(sorted[i] === sorted[j] ? String(sorted[i]) : `${sorted[i]}-${sorted[j]}`);
    i = j + 1;
  }
  return out.join(', ');
}

/** Remplace, à toute profondeur, chaque liste de numéros sous la clé lines par ses plages. */
export function withLineRanges<T>(value: T): T {
  if (Array.isArray(value)) return value.map(withLineRanges) as T;
  if (!value || typeof value !== 'object' || value instanceof Date) return value;
  return Object.fromEntries(
    Object.entries(value).map(([k, v]) => [k, k === 'lines' && Array.isArray(v) && v.every((x) => typeof x === 'number') ? lineRanges(v) : withLineRanges(v)]),
  ) as T;
}

const indentOf = (line: unknown) => (typeof line === 'string' ? line.length - line.trimStart().length : 0);
const zoneSample = 3;
const trimmed = (v: unknown) => (typeof v === 'string' ? v.trim() : v);

/**
 * Regroupe les groupes d'écarts consécutifs d'une même zone de la page : même mesure et même classe, pas communs,
 * et, pour l'arbre d'accessibilité, chaque nœud au moins aussi profond que le premier de la zone.
 * Une zone d'un seul groupe garde la forme du groupe ; une zone plus large donne son nombre d'écarts,
 * le nombre par sorte, et ses premiers nœuds (les moins profonds) ; deviation_read ou detail donnent le reste.
 */
export function zoneGroups(groups: any[]) {
  const zones: any[][] = [];
  for (const g of groups) {
    const z = zones[zones.length - 1];
    const head = z?.[0];
    const sameZone =
      head &&
      head.measure === g.measure &&
      head.class === g.class &&
      (g.measure !== 'aria' || indentOf(g.observed ?? g.reference) >= indentOf(head.observed ?? head.reference)) &&
      g.steps.some((s: number) => z.some((x) => x.steps.includes(s))) &&
      (g.measure === 'aria' || g.measure === 'text' || g.measure === 'network');
    if (sameZone) z.push(g);
    else zones.push([g]);
  }
  return zones.map((z) => {
    const { traceIds, ...first } = z[0];
    if (z.length === 1) {
      const { changedFunctions, ...alone } = first;
      return changedFunctions?.length ? first : alone;
    }
    const fns: any[] = [];
    for (const g of z) for (const f of g.changedFunctions) if (!fns.some((x) => x.file === f.file && x.function === f.function)) fns.push(f);
    const kinds: Record<string, number> = {};
    for (const g of z) kinds[g.kind] = (kinds[g.kind] || 0) + g.ids.length;
    const minIndent = Math.min(...z.map((g) => indentOf(g.observed ?? g.reference)));
    const top = z.filter((g) => indentOf(g.observed ?? g.reference) === minIndent);
    const byDepth = [...z].sort((a, b) => indentOf(a.observed ?? a.reference) - indentOf(b.observed ?? b.reference));
    const sample = byDepth
      .slice(0, zoneSample)
      .map((g) => (g.kind === 'changed' ? { kind: g.kind, reference: trimmed(g.reference), observed: trimmed(g.observed) } : { kind: g.kind, [g.kind === 'removed' ? 'reference' : 'observed']: trimmed(g.kind === 'removed' ? g.reference : g.observed) }));
    return {
      ids: z.flatMap((g) => g.ids),
      steps: [...new Set(z.flatMap((g) => g.steps))].sort((a, b) => a - b),
      firstAction: first.firstAction,
      measure: first.measure,
      class: first.class,
      zone: z.length,
      kinds,
      sample,
      ...(top.length > zoneSample ? { moreAtSameDepth: top.length - zoneSample } : {}),
      ...(fns.length ? { changedFunctions: fns } : {}),
    };
  });
}

/** Réponse courte : plages de lignes, écarts par zone, valeurs ignorées comptées par règle, sans identifiants de trace. */
export function compactResponse(full: any) {
  const runs = full.runs.map((r: any) => {
    const rules: Record<string, number> = {};
    for (const v of r.volatileIgnored ?? []) for (const rule of v.rules ?? []) rules[rule] = (rules[rule] || 0) + 1;
    const { volatileIgnored, deviations, display, ...rest } = r;
    return {
      ...rest,
      deviations: zoneGroups(deviations ?? []),
      ...(display?.length ? { display: groupDefects(display) } : {}),
      ...(Object.keys(rules).length ? { volatileIgnored: rules } : {}),
    };
  });
  return withLineRanges({
    ...full,
    runs,
    note:
      'Réponse courte : lignes en plages ; écarts consécutifs d\'une même zone de la page regroupés (zone : nombre de groupes, kinds : écarts par sorte, sample : les nœuds les moins profonds, moreAtSameDepth : nœuds de même profondeur non montrés ; changedFunctions absent : aucune fonction modifiée désignée) ; ' +
      'volatileIgnored : valeurs ignorées comptées par règle ; display : défauts d\'affichage par règle, largeur et valeur attendue (count : éléments en défaut, elements : les premiers avec leurs pas, more : les autres). ids sert à deviation_read et à propose_replacement ; detail: true rend la réponse complète.',
  });
}

export async function recordInterruptedResponse(b: Project, c: ChangeOutcome, interruption: string) {
  const { changeId, detectedAt, origin, carriedChanges, files, journeys, runs, readyAt, delayMs } = c;
  const body = {
    change: { id: changeId, project: b.name, detectedAt, origin, includes: carriedChanges, files: files.map((f) => ({ path: f.path, functions: f.functions, lines: f.newChanged })), ...(c.states ? { state: c.states } : {}) },
    interrupted: interruption,
    replayed: [],
    notReplayed: journeys,
    runs: runs.map((r) => ({ journey: r.journey, project: r.project, run: r.run, outcome: r.outcome, error: (r as any).error, deviations: [], volatileIgnored: [] })),
    uncovered: [],
    unlinked: [],
    note: 'Changement repris avec le suivant : la réponse au changement suivant porte aussi ces fichiers.',
  };
  await b.pool.query('insert into response (change_id, ready_at, delay_ms, body) values ($1, $2, $3, $4)', [changeId, readyAt, delayMs, body]);
  await event(b, 'response', { change: changeId, detail: { delayMs, interrupted: interruption } });
  console.log(`changement ${changeId} : interrompu (${interruption}), repris au suivant`);
}

export async function recordResponse(
  b: Project,
  c: ChangeOutcome,
  appDown: { message: string; cause: string | null; during?: string } | null,
  uncovered: { file: string; function: string; lines: number[] }[],
  unlinked: { file: string; reason: string }[],
) {
  const { changeId, detectedAt, origin, carriedChanges, files, journeys, runs, readyAt, delayMs } = c;
  const body = {
    change: { id: changeId, project: b.name, detectedAt, origin, includes: carriedChanges, files: files.map((f) => ({ path: f.path, functions: f.functions, lines: f.newChanged })), ...(c.states ? { state: c.states } : {}) },
    ...(appDown ? { appDown } : {}),
    replayed: appDown && !appDown.during ? [] : runs.map((r) => r.journey),
    notReplayed: appDown && !appDown.during ? [] : journeys.filter((j) => !runs.some((r) => r.journey === j)),
    ...(c.notClean?.length ? { notCleanNotReplayed: c.notClean } : {}),
    runs: runs.map((r) => ({
      journey: r.journey,
      project: r.project,
      ...accountField(r.journey),
      run: r.run,
      ...(c.why?.[r.journey] ? { why: c.why[r.journey] } : {}),
      outcome: r.outcome,
      ...((r as any).error ? { error: (r as any).error } : {}),
      deviations: r.deviations,
      ...(r.display?.length ? { display: r.display } : {}),
      volatileIgnored: r.volatileIgnored.map((v) => ({ step: v.step, measure: v.measure, rules: v.rules, reference: v.reference, observed: v.observed })),
      ...(r.coverageMissing?.length ? { coverageMissing: r.coverageMissing } : {}),
    })),
    uncovered,
    unlinked,
  };
  await b.pool.query('insert into response (change_id, ready_at, delay_ms, body) values ($1, $2, $3, $4)', [changeId, readyAt, delayMs, body]);
  await event(b, 'response', {
    change: changeId,
    detail: { delayMs, replayed: body.replayed, deviations: runs.reduce((n, r) => n + r.deviations.length, 0), display: runs.reduce((n, r) => n + (r.display?.length ?? 0), 0), uncovered: uncovered.length, unlinked: unlinked.length },
  });
  const waiters = b.responseWaiters.splice(0);
  waiters.forEach((w) => w());
  console.log(`changement ${changeId}${c.states?.operation ? ` (${c.states.operation.text})` : ''} : ${body.replayed.length ? 'rejoué ' + body.replayed.join(', ') : 'aucun parcours rejoué'}, réponse en ${delayMs} ms`);
}

/** Condition SQL : la réponse porte un fichier désigné par un des chemins ($n), en préfixe depuis la racine ou à partir d'un dossier. */
export const touchesPaths = (n: number) =>
  `exists (select 1 from jsonb_array_elements(body->'change'->'files') f, unnest($${n}::text[]) p
            where starts_with(f->>'path', p) or position('/' || ltrim(p, '/') in f->>'path') > 0)`;

/** Exécutions d'une réponse : écarts groupés, causes dites une fois, désignations communes à tous les groupes retirées de chacun. */
/** Compte d'un couple parcours@compte, nommé dans la réponse. */
const accountField = (journey: string) => {
  const { account } = splitCouple(journey);
  return account ? { account } : {};
};

/** Phrase de la note quand une exécution a joué des pas sans couverture serveur. */
export function coverageMissingNote(runs: { coverageMissing?: unknown[] }[]): string {
  return runs.some((r) => r.coverageMissing?.length)
    ? ' coverageMissing : pas joués sans couverture serveur (step, action, reason) ; la version vue par la référence n\'est pas mise à jour par ce rejeu.'
    : '';
}

export function shapeRuns(bodyRuns: any[], rules?: Rules, rulesOf?: (project: string) => Rules | undefined) {
  const { causes, perRun } = designation.summarizeFromCauses(bodyRuns.map((r: any) => ({
    journey: r.journey,
    groups: groupDeviations(r.deviations ?? [], (r.project ? rulesOf?.(r.project) : undefined) ?? rules),
  })));
  const { inEveryGroup, groupsByRun } = designation.hoistCommonDesignations(perRun.map((r) => r.groups));
  const runs = bodyRuns.map((r: any, i: number) => ({
    journey: r.journey,
    ...(r.project ? { project: r.project } : {}),
    ...accountField(r.journey),
    run: r.run,
    ...(r.why ? { why: r.why } : {}),
    outcome: r.outcome,
    ...(r.error ? { error: r.error } : {}),
    deviationCount: (r.deviations ?? []).length,
    ...(perRun[i].fromCause ? { fromCause: perRun[i].fromCause } : {}),
    deviations: groupsByRun[i],
    ...(r.display?.length ? { displayCount: r.display.length, display: r.display } : {}),
    volatileIgnored: r.volatileIgnored,
    ...(r.coverageMissing?.length ? { coverageMissing: r.coverageMissing } : {}),
  }));
  return { causes, inEveryGroup, runs };
}

/**
 * Réponse à un rejeu demandé par un agent, de la forme de change_response : fichiers changés depuis la version vue par
 * la référence (designatedFiles, avec le changement qui les a portés), écarts groupés et désignés.
 */
export function replayReply(run: any, files: ChangedFile[], detail = false, rules?: Rules) {
  const { causes, inEveryGroup, runs } = shapeRuns([
    { ...run, volatileIgnored: (run.volatileIgnored ?? []).map((v: any) => ({ step: v.step, measure: v.measure, rules: v.rules, reference: v.reference, observed: v.observed })) },
  ], rules);
  const full = {
    journey: run.journey,
    ...accountField(run.journey),
    run: run.run,
    ...(run.state ? { state: run.state } : {}),
    outcome: run.outcome,
    ...(run.error ? { error: run.error } : {}),
    ...(run.retriedAfter ? { retriedAfter: run.retriedAfter } : {}),
    designatedFiles: files.map((f) => ({ path: f.path, ...(f.change ? { change: f.change } : {}), ...(f.standing ? { standing: true } : {}), ...(f.toHash ? {} : { deleted: true }) })),
    ...(causes.length ? { causes } : {}),
    ...(inEveryGroup.length ? { changedFunctionsInEveryGroup: inEveryGroup } : {}),
    runs,
    note:
      'Rejeu demandé : state est l\'état des sources du projet au départ du rejeu ; désignations sur les fichiers changés depuis la version vue par la référence (designatedFiles). Écarts identiques regroupés : ids et steps listent chaque écart du groupe ; deviation_read donne le détail d\'un id.' +
      (causes.length ? ' causes : fichier supprimé ou script qui ne s\'exécute plus, dit une fois ; fromCause résume les écarts qui en découlent.' : '') +
      (run.retriedAfter ? ` Rejeu ${run.retriedAfter.run} surpris par une construction cassée : interrompu sans écart ni échec, remis en état, puis repris (ce rejeu-ci).` : '') +
      coverageMissingNote(runs),
  };
  if (detail) return full;
  const short = compactResponse(full);
  return { ...short, note: `${full.note} ${short.note}` };
}

export async function awaitResponse(b: Project, after: number | undefined, timeoutMs: number, change?: number, paths?: string[], detail = false, signal?: AbortSignal) {
  if (paths?.length && change !== undefined) throw new BenchError('change_response : paths et change s\'excluent ; paths choisit le premier changement qui porte un de ces fichiers.');
  const wanted = paths?.map((p) => p.trim()).filter(Boolean) ?? [];
  if (change !== undefined && after !== undefined) throw new BenchError('change_response : after et change s\'excluent ; change lit la réponse d\'un changement donné, after attend le premier changement suivant.');
  if (change !== undefined && !(await one(b.pool, 'select 1 from code_change where id = $1 and project_id = $2', [change, b.id]))) {
    const last = await one<{ id: number }>(b.pool, 'select max(id) as id from code_change where project_id = $1', [b.id]);
    throw new BenchError(`Aucun changement ${change} dans ${b.name} : le dernier changement enregistré est le ${last?.id ?? 'aucun'}.`);
  }
  const deadline = Date.now() + Math.min(Math.max(timeoutMs, 0), 120000);
  for (;;) {
    const params: unknown[] = change !== undefined ? [change] : [...(after === undefined ? [] : [after]), ...(wanted.length ? [wanted] : [])];
    const byPath = wanted.length ? ` and ${touchesPaths(after === undefined ? 1 : 2)}` : '';
    const own = ` and change_id in (select id from code_change where project_id = $${params.length + 1})`;
    const row = await one<any>(
      b.pool,
      change !== undefined
        ? `select * from response where change_id = $1${own} order by id desc limit 1`
        : after === undefined
          ? `select * from response where not (body ? 'interrupted')${byPath}${own} order by id desc limit 1`
          : `select * from response where change_id > $1 and not (body ? 'interrupted')${byPath}${own} order by change_id asc limit 1`,
      [...params, b.id],
    );
    if (row) {
      const body = row.body;
      const { causes, inEveryGroup, runs } = shapeRuns(body.runs, b.rules, (project) => b.shared.projects.get(project)?.rules);
      const later = await one<{ id: number; files: string[] }>(
        b.pool,
        `select c.id, array(select f->>'path' from jsonb_array_elements(c.files) f where f->>'path' = any($2)) as files from code_change c
          where c.id > $1 and c.project_id = $3 and exists (select 1 from jsonb_array_elements(c.files) f where f->>'path' = any($2)) order by c.id desc limit 1`,
        [row.change_id, (body.change?.files ?? []).map((f: any) => f.path), b.id],
      );
      const full = {
        changeId: row.change_id,
        readyAt: row.ready_at,
        delayMs: row.delay_ms,
        ...body,
        ...(later ? { supersededBy: { change: later.id, files: later.files } } : {}),
        ...(causes.length ? { causes } : {}),
        ...(inEveryGroup.length ? { changedFunctionsInEveryGroup: inEveryGroup } : {}),
        runs,
        note:
          (body.interrupted && body.note ? `${body.note} ` : '') +
          'Écarts identiques regroupés : ids et steps listent chaque écart du groupe ; deviation_read donne le détail d\'un id. why : raison du rejeu de chaque parcours.' +
          (later ? ` supersededBy : le changement ${later.id}, plus récent, porte aussi ${later.files.join(', ')} ; sa réponse ({"change": ${later.id}}) donne l\'état le plus récent de ces fichiers.` : '') +
          (body.notCleanNotReplayed?.length ? ' notCleanNotReplayed : parcours non touchés par ce changement dont la dernière exécution n\'est pas propre ; leur état n\'est pas vérifié par cette réponse.' : '') +
          (causes.length ? ' causes : fichier supprimé ou script qui ne s\'exécute plus, dit une fois ; fromCause résume par exécution les écarts qui en découlent (ids pour deviation_read) au lieu de les lister.' : '') +
          (inEveryGroup.length ? ' changedFunctionsInEveryGroup : désignations communes à tous les groupes, retirées de chaque groupe.' : '') +
          coverageMissingNote(runs),
      };
      if (detail) return full;
      const short = compactResponse(full);
      return { ...short, note: `${full.note} ${short.note}` };
    }
    if (Date.now() >= deadline || signal?.aborted) {
      const capped = timeoutMs > 120000 ? { waitCappedMs: 120000, waitNote: `Attente demandée ${timeoutMs} ms, plafonnée à 120000 ms : rappelez pour attendre davantage.` } : {};
      if (!wanted.length) return { pending: true, ...capped, state: state(b) };
      const last = await one<{ id: number }>(b.pool, `select max(r.change_id) as id from response r join code_change c on c.id = r.change_id where c.project_id = $1`, [b.id]);
      return { pending: true, ...capped, paths: wanted, lastChange: last?.id ?? null, note: `Aucune réponse à un changement qui porte ${wanted.join(', ')}${after !== undefined ? ` après le changement ${after}` : ''} pendant l'attente.`, state: state(b) };
    }
    await new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(t);
        signal?.removeEventListener('abort', done);
        resolve();
      };
      const t = setTimeout(done, Math.max(0, deadline - Date.now()));
      b.responseWaiters.push(done);
      signal?.addEventListener('abort', done, { once: true });
    });
  }
}
