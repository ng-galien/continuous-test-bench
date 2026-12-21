import { classifyContent, loadedAt, type ServerLoaded, type StepCoverage } from './coverage.ts';
import { all, one, readOnlyQuery } from './db.ts';
import { functionIndex, innermostFunction, sourceDirOf, unchangedLineMap } from './sources.ts';
import { BenchError, isScript, servedPath } from './common.ts';
import type { Project } from './project.ts';
import { headsOf } from './source-provider.ts';
import { readings } from './journey-description.ts';

type Reading = Pick<Project, 'id' | 'pool' | 'contract' | 'sources'>;

/** Parcours d'un projet : référence active, rejeux, et description (nature, phrase, pas lisibles avec leur écran). */
/** Parcours d'un projet ; avec `activeOnly`, seulement ceux qui ont une référence active (ni retirés ni encore à valider). */
export async function listJourneys(b: Reading, activeOnly = false) {
  const rows = await all<{ id: number; unit_id: number; name: string; last_clean_replay: { run: number; capture: number; at: string } | null }>(
    b.pool,
    `select j.id, j.unit_id, j.name, j.account, j.title, j.exclusive, j.state_group, jsonb_array_length(j.definition->'actions') as steps, r.id as reference, r.created_at as reference_since,
            v.validated_by, (select count(*) from proposal p where p.journey_name = j.name and p.project_id = j.project_id and p.status = 'pending')::int as pending_proposals,
            case when r.id is null then null else jsonb_build_object('capture', c.id, 'run', run.id, 'at', c.finished_at) end as seen_by_reference,
            (select jsonb_build_object('run', q.id, 'capture', q.capture_id, 'at', q.finished_at) from run q
              where q.journey_id = j.id and q.reference_id = r.id and q.outcome = 'clean' order by q.id desc limit 1) as last_clean_replay,
            x.replays, x.clean_share, x.last_replay_at, (select max(a.created_at) from reference a where a.journey_id = j.id) as last_reference_at
       from journey j left join reference r on r.journey_id = j.id and r.replaced_at is null
       cross join lateral (select count(*)::int as replays, round(100.0 * count(*) filter (where x.outcome = 'clean') / nullif(count(*), 0), 1)::float8 as clean_share,
                                  max(x.finished_at) as last_replay_at
                             from run x where x.journey_id = j.id and x.finished_at is not null and x.outcome is distinct from 'interrupted') x
       left join validation v on v.id = r.validation_id
       left join capture c on c.id = r.selection_capture_id
       left join run on run.capture_id = c.id where j.project_id = $1 and (not $2::boolean or r.id is not null) order by j.name`,
    [b.id, activeOnly],
  );
  const described = await readings(b.pool, rows.map((r) => r.id));
  return rows.map(({ id, ...r }) => ({ ...r, ...(described.get(id) ?? { nature: 'other' as const, intent: null, walkthrough: [] }) }));
}

export async function deviationDetail(b: Reading, id: number) {
  const d = await one<any>(b.pool, 'select d.*, r.capture_id, r.reference_id from deviation d join run r on r.id = d.run_id where d.id = $1', [id]);
  if (!d) throw new BenchError(`Écart inconnu : ${id}.`);
  const ref = await one<any>(
    b.pool,
    'select s.action, s.measures, s.trace_id from capture_step s join reference r on r.capture_id = s.capture_id where r.id = $1 and s.ordinal = $2',
    [d.reference_id, d.ordinal],
  );
  const obs = await one<any>(b.pool, 'select measures, coverage, trace_id from capture_step where capture_id = $1 and ordinal = $2', [d.capture_id, d.ordinal]);
  const spans = await all(
    b.pool,
    `select source, service, name, kind, round((end_ns - start_ns) / 1e6, 1) as duration_ms, status_code, attributes, span_id, parent_span_id
       from span where trace_id = $1 order by start_ns`,
    [d.trace_id],
  );
  return { deviation: d, referenceStep: ref, observedStep: obs, trace: spans };
}

/**
 * Couverture des exécutions proposées en remplacement, en attente : par fichier à sa version courante, lignes exécutées
 * par l'exécution proposée quand elles dépassent la part exercée par les références.
 */
export async function pendingCoverage(b: Reading, exercised: Map<string, number>) {
  const rows = await all<{ proposal: number; journey: string; run: number; coverage: StepCoverage }>(
    b.pool,
    `select p.id as proposal, p.journey_name as journey, p.run_id as run, s.coverage from proposal p
       join capture_step s on s.capture_id = p.capture_id and s.ordinal > 0 where p.status = 'pending' and p.project_id = $1 order by p.id, s.ordinal`,
    [b.id],
  );
  const heads = new Map((await b.sources.list()).map((f) => [f.path, f.version]));
  const byProposal = new Map<number, { proposal: number; journey: string; run: number | null; lines: Map<string, Set<number>> }>();
  for (const r of rows) {
    const e = byProposal.get(r.proposal) ?? { proposal: r.proposal, journey: r.journey, run: r.run, lines: new Map() };
    byProposal.set(r.proposal, e);
    for (const [file, c] of Object.entries(r.coverage || {})) {
      if (heads.get(file) !== c.hash) continue;
      const set = e.lines.get(file) ?? new Set<number>();
      c.lines.forEach((l) => set.add(l));
      e.lines.set(file, set);
    }
  }
  return [...byProposal.values()]
    .map((e) => ({
      proposal: e.proposal,
      journey: e.journey,
      ...(e.run ? { run: e.run } : {}),
      files: [...e.lines]
        .map(([file, set]) => ({ file, executedLines: set.size, exercisedByReferences: exercised.get(file) ?? 0 }))
        .filter((f) => f.executedLines > f.exercisedByReferences),
    }))
    .filter((e) => e.files.length);
}

/** Scripts serveur chargés par le processus observé d'un projet, tels que le banc les publie dans bench_state. */
export async function serverLoadedOf(pool: Reading['pool'], project: { id: number } | { name: string }): Promise<ServerLoaded | null> {
  const row = await one<{ loaded: ServerLoaded | null }>(
    pool,
    'id' in project
      ? `select e->'serverLoaded' as loaded from bench_state b cross join lateral jsonb_array_elements(b.projects) e
          join project p on p.name = e->>'project' where b.id = 1 and p.id = $1`
      : `select e->'serverLoaded' as loaded from bench_state b cross join lateral jsonb_array_elements(b.projects) e where b.id = 1 and e->>'project' = $1`,
    ['id' in project ? project.id : project.name],
  );
  return row?.loaded ?? null;
}

/** Scripts non rattachables d'un projet publiés par le banc : serveur (fichier, raison), navigateur (adresse, raison). */
export type Unattributed = { server: { file: string; reason: string }[]; browser: { url: string; reason: string }[] };

export async function unattributedOf(pool: Reading['pool'], project: { name: string }): Promise<Unattributed> {
  const row = await one<{ server: Record<string, string> | null; browser: { url: string; reason: string }[] | null }>(
    pool,
    `select e->'serverLoaded'->'unmapped' as server, e->'unmappedBrowser' as browser
       from bench_state b cross join lateral jsonb_array_elements(b.projects) e where b.id = 1 and e->>'project' = $1`,
    [project.name],
  ).catch(() => undefined);
  return {
    server: Object.entries(row?.server ?? {}).map(([file, reason]) => ({ file, reason })).sort((a, b) => a.file.localeCompare(b.file)),
    browser: (row?.browser ?? []).map(({ url, reason }) => ({ url, reason })),
  };
}

/**
 * Raison pour laquelle les lignes d'un fichier ne se rattachent pas aux pas, ou null : script serveur reçu différent du
 * disque sans carte ; fichier du navigateur sans ligne par un pas quand des scripts du navigateur sont servis sans carte.
 */
export function unattributedReason(u: Unattributed, file: { file: string; side: string; byStep: number }): string | null {
  if (file.side === 'server') return u.server.find((x) => x.file === file.file)?.reason ?? null;
  return u.browser.length && file.byStep === 0 ? `${u.browser.length} script${u.browser.length > 1 ? 's' : ''} du navigateur ${u.browser[0].reason}` : null;
}

/** Résumé des scripts non rattachables pour une lecture : nombre de fichiers concernés, scripts et raisons ; null sans aucun. */
export function unattributedSummary(u: Unattributed, concerned: string[]) {
  if (!u.server.length && !u.browser.length) return null;
  return {
    files: concerned.length,
    note: `${concerned.length} fichier(s) aux lignes non rattachables, sans taux : leurs lignes ne comptent dans aucune part.`,
    ...(u.browser.length ? { browserScripts: u.browser } : {}),
    ...(u.server.length ? { serverScripts: u.server } : {}),
  };
}

type CountedFile = { file: string; lines: number; byStep: number; startupOnly: number; notAttested: number };

/** Résumé de couverture : par dossier, puis les fichiers au plus grand nombre de lignes sans exécution attestée. */
export function coverageSummary(files: CountedFile[], top = 20) {
  const dirs = new Map<string, { dir: string; files: number; lines: number; byStep: number; exercised: number; notAttested: number }>();
  for (const f of files) {
    const dir = f.file.includes('/') ? f.file.slice(0, f.file.lastIndexOf('/')) : '.';
    const d = dirs.get(dir) ?? { dir, files: 0, lines: 0, byStep: 0, exercised: 0, notAttested: 0 };
    d.files++;
    d.lines += f.lines;
    d.byStep += f.byStep;
    d.exercised += f.byStep + f.startupOnly;
    d.notAttested += f.notAttested;
    dirs.set(dir, d);
  }
  return {
    byDirectory: [...dirs.values()].sort((a, b) => a.dir.localeCompare(b.dir)).map(({ exercised, ...d }) => ({ ...d, exercisedShare: share(exercised, d.lines) })),
    mostNotAttested: [...files].filter((f) => f.notAttested > 0).sort((a, b) => b.notAttested - a.notAttested || a.file.localeCompare(b.file)).slice(0, top)
      .map((f) => ({ file: f.file, notAttested: f.notAttested, lines: f.lines, exercisedShare: share(f.byStep + f.startupOnly, f.lines) })),
  };
}

export async function coverage(b: Reading) {
  const map = await coverageMap(b);
  const unattributed = await unattributedOf(b.pool, b.contract);
  const reasons = new Map(map.files.flatMap((f) => {
    const r = unattributedReason(unattributed, f);
    return r ? [[f.file, r] as const] : [];
  }));
  const pending = await pendingCoverage(b, new Map(map.files.map((f) => [f.file, f.byStep])));
  // Fichier mesuré sans détail de blocs : ses lignes non attestées seraient fausses ; lui seul est sans taux, hors des parts.
  const sides = new Map(map.files.map((f) => [f.file, f.side]));
  const withoutDetail = map.withoutDetail.map((w) => ({ ...w, side: sides.get(w.file) ?? 'browser', repair: withoutDetailRepair(sides.get(w.file) ?? 'browser', w.journey, b.contract.name) }));
  const undetailed = new Map(withoutDetail.map((w) => [w.file, w]));
  const counted = map.files.filter((f) => !reasons.has(f.file) && !undetailed.has(f.file));
  const sum = (k: 'lines' | 'byStep' | 'startupOnly' | 'notAttested') => counted.reduce((n, f) => n + f[k], 0);
  const notAttributed = unattributedSummary(unattributed, [...reasons.keys()]);
  const bySide = (side: string) => {
    const fs = counted.filter((f) => f.side === side);
    const lines = fs.reduce((n, f) => n + f.lines, 0);
    return { files: fs.length, lines, byStep: fs.reduce((n, f) => n + f.byStep, 0), exercisedShare: share(fs.reduce((n, f) => n + f.byStep + f.startupOnly, 0), lines) };
  };
  const head = {
    ...(withoutDetail.length ? { measure: `${withoutDetail.length} fichier(s) sans taux, mesurés sans détail de blocs par une capture de référence ; les autres parts les excluent`, withoutDetail } : {}),
    ...(notAttributed ? { notAttributed } : {}),
    exercisedShare: share(sum('byStep') + sum('startupOnly'), sum('lines')),
    byStepShare: share(sum('byStep'), sum('lines')),
    server: bySide('server'),
    browser: bySide('browser'),
    lines: sum('lines'),
    byStep: sum('byStep'),
    startupOnly: sum('startupOnly'),
    notAttested: sum('notAttested'),
  };
  return {
    ...head,
    files: map.files.map(({ file, side, lines, exercised, byStep, startupOnly, notAttested }) => ({
      file, side, lines, exercised, byStep, startupOnly, notAttested,
      ...(reasons.has(file) ? { notAttributed: reasons.get(file) } : {}),
      ...(undetailed.has(file) ? { withoutDetail: `mesuré sans détail de blocs par la capture ${undetailed.get(file)!.capture} (${undetailed.get(file)!.journey}) ; ${undetailed.get(file)!.repair}` } : {}),
    })),
    otherFiles: map.otherFiles,
    journeys: map.journeys,
    lastUncovered: map.lastUncovered,
    ...(pending.length ? { pendingProposals: pending } : {}),
    note: (pending.length ? 'pendingProposals : couverture des exécutions en attente de validation (proposition N), au-delà de celle des références ; elle compte une fois la proposition validée. ' : '') + 'Version vue par une référence : celle de son dernier passage propre, l\'enregistrement validé puis chaque rejeu sans écart (vue reference_seen_source). Chaque ligne significative d\'un script, à la version courante, est dans une classe : byStep, exécutée par un pas de ces passages ; startupOnly, niveau module d\'un script serveur que le processus observé a chargé à cette version, sans exécution par un pas ; notAttested, ni l\'un ni l\'autre. Le corps d\'une fonction appelée au chargement d\'un script serveur n\'est pas mesuré tant que l\'inspecteur se joint après le démarrage de l\'application : il est notAttested même s\'il a été exécuté. Part exercée (exercisedShare) : byStep et startupOnly ; byStepShare : byStep seul. Les autres fichiers (feuilles de style, schéma SQL) sont dans otherFiles.',
  };
}

/** Couverture résumée : taux global, par côté, par dossier, et les fichiers aux plus nombreuses lignes sans exécution attestée. */
export async function coverageDigest(b: Reading) {
  const { files, otherFiles, journeys, lastUncovered, pendingProposals, note, ...head } = await coverage(b);
  return { ...head, ...coverageSummary(files.filter((f) => !f.notAttributed && !f.withoutDetail)) };
}

/** Pas d'une capture de sélection tels que la couverture les lit : couverture des pas (ordinal > 0) et chemins réseau chargés. */
type SelectionCapture = { steps: StepCoverage[]; network: string[]; paths: Set<string> };

/** Captures de sélection lues, par numéro : une capture finie ne change plus ; seules les nouvelles sont lues en base. */
const selectionCaptures = new Map<number, SelectionCapture>();

/** Références actives de tous les projets : parcours, projet, capture de sélection ; petite table, lue par index. */
async function activeSelections(pool: Reading['pool']) {
  return all<{ name: string; project_id: number | null; capture: number }>(
    pool,
    `select j.name, j.project_id, r.selection_capture_id as capture from reference r join journey j on j.id = r.journey_id
      where r.replaced_at is null and r.selection_capture_id is not null`,
  );
}

/** Captures de sélection demandées, depuis le cache ; celles qui manquent sont lues en une requête ; le cache ne garde que les actives. */
export async function selectionCoverage(pool: Reading['pool'], captures: number[]): Promise<Map<number, SelectionCapture>> {
  const missing = [...new Set(captures)].filter((c) => !selectionCaptures.has(c));
  if (missing.length) {
    const rows = await all<{ capture_id: number; ordinal: number; coverage: StepCoverage | null; network: string[] }>(
      pool,
      `select s.capture_id, s.ordinal, case when s.ordinal > 0 then s.coverage end as coverage,
              coalesce((select jsonb_agg(n->>'path') from jsonb_array_elements(case when jsonb_typeof(s.measures->'network') = 'array' then s.measures->'network' else '[]' end) n
                         where n->>'path' is not null), '[]') as network
         from capture_step s where s.capture_id = any($1::int[]) order by s.capture_id, s.ordinal`,
      [missing],
    );
    for (const c of missing) selectionCaptures.set(c, { steps: [], network: [], paths: new Set() });
    for (const r of rows) {
      const entry = selectionCaptures.get(r.capture_id)!;
      entry.network.push(...r.network);
      if (r.ordinal > 0 && r.coverage) {
        entry.steps.push(r.coverage);
        for (const p of Object.keys(r.coverage)) entry.paths.add(p);
      }
    }
  }
  return new Map(captures.map((c) => [c, selectionCaptures.get(c)!]));
}

/** Oublie les captures qui ne sont plus la sélection d'une référence active. */
function forgetInactive(active: number[]) {
  const keep = new Set(active);
  for (const c of selectionCaptures.keys()) if (!keep.has(c)) selectionCaptures.delete(c);
}

/**
 * Captures de sélection qui font la couverture d'un projet : ses parcours, et ceux d'autres projets dont un pas a exécuté
 * un de ses fichiers. `key` change quand l'une d'elles change.
 */
export async function projectSelections(pool: Reading['pool'], projectId: number, ownPaths: string[]) {
  const active = await activeSelections(pool);
  const captures = await selectionCoverage(pool, active.map((a) => a.capture));
  forgetInactive(active.map((a) => a.capture));
  const own = new Set(ownPaths);
  const relevant = active.filter((a) => {
    if (a.project_id === projectId) return true;
    for (const p of captures.get(a.capture)!.paths) if (own.has(p)) return true;
    return false;
  });
  return {
    key: relevant.map((r) => r.capture).sort((x, y) => x - y).join(','),
    refs: relevant.flatMap((r) => captures.get(r.capture)!.steps.map((coverage) => ({ name: r.name, capture: r.capture, coverage }))),
    loadedBy: relevant.filter((r) => r.project_id === projectId).flatMap((r) => captures.get(r.capture)!.network.map((path) => ({ name: r.name, path }))),
  };
}

export async function coverageMap(b: Reading) {
  const list = await b.sources.list();
  const ownPaths = list.map((f) => f.path);
  const { refs, loadedBy } = await projectSelections(b.pool, b.id, ownPaths);
  const perJourney: Record<string, Record<string, string[]>> = {};
  const maps = new Map<string, Map<number, number>>();
  /** Une version vue par une référence autre que la courante compte par ses lignes inchangées dans la version courante. */
  const lineMapTo = async (hash: string, file: string, head: string) => {
    const key = `${hash}>${head}`;
    if (!maps.has(key)) {
      const [seen, current] = await Promise.all([b.sources.read(file, hash), b.sources.read(file, head)]);
      maps.set(key, seen && current ? unchangedLineMap(seen.content, current.content) : new Map());
    }
    return maps.get(key)!;
  };
  const linesByFile = new Map<string, Set<number>>();
  const heads = new Map(list.map((f) => [f.path, f.version]));
  const undetailed = new Map<string, { journey: string; capture: number }>();
  for (const r of refs) {
    perJourney[r.name] ||= {};
    for (const [file, c] of Object.entries(r.coverage)) {
      if (c.functions.some((f) => f.coarse) && !undetailed.has(file)) undetailed.set(file, { journey: r.name, capture: r.capture });
      perJourney[r.name][file] = [...new Set([...(perJourney[r.name][file] || []), ...c.functions.map((f) => f.name)])];
      const head = heads.get(file);
      if (!head) continue;
      const set = linesByFile.get(file) || new Set<number>();
      if (head === c.hash) c.lines.forEach((l) => set.add(l));
      else {
        const map = await lineMapTo(c.hash, file, head);
        for (const l of c.lines) if (map.has(l)) set.add(map.get(l)!);
      }
      linesByFile.set(file, set);
    }
  }
  const loaded = await serverLoadedOf(b.pool, { id: b.id });
  const files = [];
  const totals = { lines: 0, byStep: 0, startupOnly: 0, notAttested: 0 };
  const otherFiles: { file: string; side: string; kind: string; journeys: string[] }[] = [];
  const headFiles = await headsOf(b.sources, list.filter((f) => isScript(f.path)).map((f) => f.path));
  for (const { path: rel } of list) {
    if (!isScript(rel)) {
      const url = servedPath(b.contract, rel);
      const journeys = url ? [...new Set(loadedBy.filter((l) => l.path.split('?')[0] === url).map((l) => l.name))] : [];
      otherFiles.push({
        file: rel,
        side: sourceDirOf(b.contract, rel)?.side ?? 'server',
        kind: journeys.length ? 'chargé par les parcours' : url ? 'servi, chargé par aucun parcours' : 'non relié à un parcours',
        journeys,
      });
      continue;
    }
    const head = headFiles.get(rel);
    if (!head) continue;
    const content = head.content;
    const index = functionIndex(content, rel);
    const server = sourceDirOf(b.contract, rel)?.side === 'server';
    const classes = classifyContent(content, server ? 'server' : 'browser', linesByFile.get(rel) ?? [], loadedAt(loaded, rel, head.version), rel);
    const significant = classes.lines;
    const hitSet = new Set([...classes.byStep, ...classes.startupOnly]);
    totals.lines += significant.length;
    totals.byStep += classes.byStep.length;
    totals.startupOnly += classes.startupOnly.length;
    totals.notAttested += classes.notAttested.length;
    const owner = new Map(significant.map((l) => [l, innermostFunction(index, l)]));
    const functions = index.map((fn) => {
      const own = significant.filter((l) => owner.get(l) === fn);
      return {
        name: fn.name,
        start: fn.start,
        end: fn.end,
        lines: own.length,
        exercised: own.filter((l) => hitSet.has(l)).length,
        journeys: Object.keys(perJourney).filter((j) => perJourney[j][rel]?.includes(fn.name)),
      };
    });
    files.push({
      file: rel,
      side: server ? 'server' : 'browser',
      lines: significant.length,
      exercised: hitSet.size,
      byStep: classes.byStep.length,
      startupOnly: classes.startupOnly.length,
      notAttested: classes.notAttested.length,
      functions,
    });
  }
  const last = await one<{ body: any }>(b.pool, 'select r.body from response r join code_change c on c.id = r.change_id where c.project_id = $1 order by r.id desc limit 1', [b.id]);
  return {
    exercisedShare: share(totals.byStep + totals.startupOnly, totals.lines),
    files,
    otherFiles,
    journeys: perJourney,
    lastUncovered: (last?.body?.uncovered || []) as { file: string; function: string; lines: number[] }[],
    /** Fichiers dont une capture de sélection n'a que l'appel de fonctions, sans leurs blocs : lignes non attestées à tort. */
    withoutDetail: [...undetailed].filter(([f]) => heads.has(f)).sort(([a], [b]) => a.localeCompare(b)).map(([file, by]) => ({ file, ...by })),
  };
}

/** Réparation d'une mesure sans détail : côté serveur, relancer l'application (inspecteur joint dès le départ) puis rejouer ; côté navigateur, rejouer. */
export function withoutDetailRepair(side: string, journey: string, project: string): string {
  return side === 'server'
    ? `réparation : ctb app restart ${project}, puis ctb replay ${journey} (un rejeu propre mesuré en détail remplace la capture)`
    : `réparation : ctb replay ${journey} (un rejeu propre mesuré en détail remplace la capture)`;
}

const share = (n: number, total: number) => (total ? Math.round((n / total) * 1000) / 10 : 0);

export async function query(reader: Project['reader'], sql: string, limit?: number, offset?: number) {
  return readOnlyQuery(reader, sql, limit, offset);
}
