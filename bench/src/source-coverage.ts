import type pg from 'pg';
import { describeAction, type Action } from './driver.ts';
import type { Contract } from './config.ts';
import { all } from './db.ts';
import type { FileKind } from '../shapes/trace.ts';
import { fileKindOf, languageOf, type SourceProvider } from './source-provider.ts';
import { functionIndex, innermostFunction, sourceDirOf } from './sources.ts';
import { isScript } from './common.ts';
import { classifyContent, loadedAt, type Loaded } from './coverage.ts';
import { serverLoadedOf } from './readings.ts';

export type LineHit = { journey: string; step: number; action: string };

type StepRow = { journey: string; ordinal: number; action: Action; cov: { hash: string; lines: number[] } };

/**
 * Lignes d'une version : hits, exécutées par un pas ; startup, exécutées au chargement mesuré, sinon niveau module d'un
 * script serveur chargé à cette version par le processus observé ; missed, lignes non attestées (ni par un pas, ni au démarrage).
 */
function analyse(content: string, side: string, steps: StepRow[], loaded: Loaded, filePath?: string) {
  const index = functionIndex(content, filePath);
  const hits: Record<number, LineHit[]> = {};
  for (const s of steps) {
    for (const l of s.cov.lines) (hits[l] ||= []).push({ journey: s.journey, step: s.ordinal, action: describeAction(s.action) });
  }
  const classes = classifyContent(content, side, Object.keys(hits).map(Number), loaded, filePath);
  const significant = classes.lines;
  const startup = classes.startupOnly;
  const missed = classes.notAttested;
  const owner = new Map(significant.map((l) => [l, innermostFunction(index, l)]));
  const functions = index.map((fn) => {
    const own = significant.filter((l) => owner.get(l) === fn);
    const journeys = [...new Set(own.flatMap((l) => (hits[l] || []).map((h) => h.journey)))].sort();
    return { name: fn.name, start: fn.start, end: fn.end, lines: own.length, exercised: own.filter((l) => hits[l]).length, journeys };
  });
  // Même règle que la part exercée de la table des fichiers : exécutées par un pas, ou attestées au démarrage.
  const counts = {
    lines: significant.length,
    exercised: classes.byStep.length + startup.length,
    byStep: classes.byStep.length,
    startup: startup.length,
    missed: missed.length,
    notAttested: missed.length,
  };
  return { hits, startup, missed, functions, counts };
}

export type MapFunction = { name: string; start: number; end: number; lines: number; exercised: number; journeys: string[] };
export type CoverageMapView = {
  files: { file: string; side: string; lines: number; exercised: number; functions: MapFunction[] }[];
  otherFiles: { file: string; side: string; kind: string; journeys: string[] }[];
};

/** Fichier de l'arbre : chemin, type, côté, lignes significatives (null sans code), lignes exercées, fonctions exercées et totales, version modifiée depuis la référence, lignes modifiées non exercées, parcours (indices). */
export type TreeFile = { p: string; k: FileKind; s: 'server' | 'browser'; l: number | null; e: number; fh: number; fn: number; m: 0 | 1; u: number; j: number[] };

/**
 * Arbre de couverture du dépôt : tous les fichiers du fournisseur, avec la couverture des références actives quand elle existe.
 * Les fonctions sont à plat : [indice du fichier, nom, première ligne, lignes, lignes exercées].
 */
export function coverageTree(
  list: { path: string; side: 'server' | 'browser' }[],
  map: CoverageMapView,
  modified: Set<string>,
  uncovered: { file: string; lines: number[] }[] = [],
) {
  const byFile = new Map(map.files.map((f) => [f.file, f]));
  const other = new Map(map.otherFiles.map((f) => [f.file, f]));
  const journeys: string[] = [];
  const journeyIndex = new Map<string, number>();
  const ji = (name: string) => {
    let i = journeyIndex.get(name);
    if (i === undefined) {
      i = journeys.push(name) - 1;
      journeyIndex.set(name, i);
    }
    return i;
  };
  const changed = new Map<string, number>();
  for (const u of uncovered) changed.set(u.file, (changed.get(u.file) || 0) + u.lines.length);
  const paths = [...new Set([...list.map((f) => f.path), ...byFile.keys(), ...other.keys()])].sort();
  const sideOf = new Map(list.map((f) => [f.path, f.side]));
  const files: TreeFile[] = [];
  const functions: [number, string, number, number, number][] = [];
  for (const p of paths) {
    const f = byFile.get(p);
    const o = other.get(p);
    const side = (sideOf.get(p) || f?.side || o?.side || 'server') as 'server' | 'browser';
    const idx = files.length;
    if (f) {
      const js = new Set<number>();
      for (const fn of f.functions) {
        for (const j of fn.journeys) js.add(ji(j));
        functions.push([idx, fn.name, fn.start, fn.lines, fn.exercised]);
      }
      files.push({ p, k: fileKindOf(p), s: side, l: f.lines, e: f.exercised, fh: f.functions.filter((x) => x.exercised > 0).length, fn: f.functions.length, m: modified.has(p) ? 1 : 0, u: changed.get(p) || 0, j: [...js].sort((a, b) => a - b) });
    } else {
      files.push({ p, k: fileKindOf(p), s: side, l: null, e: 0, fh: 0, fn: 0, m: modified.has(p) ? 1 : 0, u: changed.get(p) || 0, j: (o?.journeys || []).map(ji) });
    }
  }
  return { files, functions, journeys };
}

/** Couverture d'un fichier portée sur ses lignes, version courante et version vue par les références actives (vue reference_seen_source). */
export async function fileCoverage(
  pool: pg.Pool,
  provider: SourceProvider,
  contract: Contract,
  path: string,
  uncovered: { file: string; function: string; lines: number[]; change?: number; at?: string }[] = [],
) {
  const dir = sourceDirOf(contract, path);
  if (!dir) return null;
  const head = await provider.read(path);
  if (!head) return null;
  const rows = await all<StepRow>(
    pool,
    `select j.name as journey, s.ordinal, s.action, s.coverage->$1 as cov
       from journey j join reference r on r.journey_id = j.id and r.replaced_at is null
       join capture_step s on s.capture_id = r.selection_capture_id and s.ordinal > 0
      where s.coverage ? $1 order by j.name, s.ordinal`,
    [path],
  );
  const seenRows = await all<{ hash: string; steps: number }>(
    pool,
    `select hash, sum(steps)::int as steps from reference_seen_source
      where path = $1 and hash is distinct from $2 group by hash order by 2 desc, 1`,
    [path, head.version],
  );
  const served = dir.side === 'browser' && dir.urlPrefix ? dir.urlPrefix + path.slice(dir.dir.length + 1) : null;
  const loaded = served
    ? await all<{ journey: string }>(
        pool,
        `select distinct j.name as journey
           from journey j join reference r on r.journey_id = j.id and r.replaced_at is null
           join capture_step s on s.capture_id = r.selection_capture_id and s.ordinal > 0,
           jsonb_array_elements(s.measures->'network') n
          where split_part(n->>'path', '?', 1) = $1 and j.project_id = (select id from project where name = $2) order by 1`,
        [served, contract.name],
      )
    : [];
  const onHead = rows.filter((r) => r.cov?.hash === head.version);
  const others = rows.filter((r) => r.cov?.hash && r.cov.hash !== head.version);
  const seenVersion = seenRows[0]?.hash ?? null;
  const seen = seenVersion ? await provider.read(path, seenVersion) : null;
  const seenJourneys = [...new Set(others.filter((r) => r.cov.hash === seenVersion).map((r) => r.journey))];
  const seenCaptures = seenJourneys.length
    ? await all<{ journey: string; capture: number; at: Date }>(
        pool,
        `select j.name as journey, c.id as capture, c.started_at as at
           from journey j join reference r on r.journey_id = j.id and r.replaced_at is null join capture c on c.id = r.selection_capture_id
          where j.name = any($1) and j.project_id = (select id from project where name = $2) order by j.name`,
        [seenJourneys, contract.name],
      )
    : [];
  const serverLoaded = dir.side === 'server' && isScript(path) ? await serverLoadedOf(pool, { name: contract.name }) : null;
  const current = isScript(path) ? analyse(head.content, dir.side, onHead, loadedAt(serverLoaded, path, head.version), path) : null;
  const previous = seen && isScript(path) ? analyse(seen.content, dir.side, others.filter((r) => r.cov.hash === seenVersion), loadedAt(serverLoaded, path, seen.version), path) : null;
  return {
    path,
    side: dir.side,
    language: languageOf(path),
    script: isScript(path),
    head: { version: head.version, content: head.content },
    seen: seen ? { version: seen.version, content: seen.content, journeys: seenJourneys, captures: seenCaptures } : null,
    journeys: [...new Set(onHead.map((r) => r.journey))],
    loadedBy: loaded.map((l) => l.journey),
    current,
    previous,
    unexercisedChanges: uncovered.filter((u) => u.file === path),
  };
}
