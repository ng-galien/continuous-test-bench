import type pg from 'pg';
import { describeAction, type Action } from './browser.ts';
import type { Contract } from './config.ts';
import { all } from './db.ts';
import { languageOf, type SourceProvider } from './source-provider.ts';
import { functionIndex, innermostFunction, significantLines, sourceDirOf } from './sources.ts';

export type LineHit = { journey: string; step: number; action: string };

type StepRow = { journey: string; ordinal: number; action: Action; cov: { hash: string; lines: number[] } };

const scriptExtensions = ['.js', '.mjs', '.cjs', '.ts', '.mts', '.cts'];
const isScript = (p: string) => scriptExtensions.some((e) => p.endsWith(e));

function analyse(content: string, side: string, steps: StepRow[]) {
  const all = content.split('\n').map((_, i) => i + 1);
  const significant = significantLines(content, all);
  const index = functionIndex(content);
  const hits: Record<number, LineHit[]> = {};
  for (const s of steps) {
    for (const l of s.cov.lines) (hits[l] ||= []).push({ journey: s.journey, step: s.ordinal, action: describeAction(s.action) });
  }
  const startup: number[] = [];
  const missed: number[] = [];
  for (const l of significant) {
    if (hits[l]) continue;
    if (side === 'server' && !innermostFunction(index, l)) startup.push(l);
    else missed.push(l);
  }
  const owner = new Map(significant.map((l) => [l, innermostFunction(index, l)]));
  const functions = index.map((fn) => {
    const own = significant.filter((l) => owner.get(l) === fn);
    const journeys = [...new Set(own.flatMap((l) => (hits[l] || []).map((h) => h.journey)))].sort();
    return { name: fn.name, start: fn.start, end: fn.end, lines: own.length, exercised: own.filter((l) => hits[l]).length, journeys };
  });
  const counted = significant.filter((l) => hits[l]).length;
  // Même règle que la part exercée de la table des fichiers : lignes significatives, niveau module du serveur compté exercé.
  const counts = { lines: significant.length, exercised: counted + startup.length, startup: startup.length, missed: missed.length };
  return { hits, startup, missed, functions, counts };
}

/** Couverture d'un fichier portée sur ses lignes, version courante et version vue par les références actives. */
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
  const stepsOf = (capture: 'selection_capture_id' | 'capture_id') =>
    all<StepRow>(
      pool,
      `select j.name as journey, s.ordinal, s.action, s.coverage->$1 as cov
         from journey j join reference r on r.journey_id = j.id and r.replaced_at is null
         join capture_step s on s.capture_id = r.${capture} and s.ordinal > 0
        where s.coverage ? $1 order by j.name, s.ordinal`,
      [path],
    );
  const rows = await stepsOf('selection_capture_id');
  const recorded = await stepsOf('capture_id');
  const served = dir.side === 'browser' && dir.urlPrefix ? dir.urlPrefix + path.slice(dir.dir.length + 1) : null;
  const loaded = served
    ? await all<{ journey: string }>(
        pool,
        `select distinct j.name as journey
           from journey j join reference r on r.journey_id = j.id and r.replaced_at is null
           join capture_step s on s.capture_id = r.selection_capture_id and s.ordinal > 0,
           jsonb_array_elements(s.measures->'network') n
          where split_part(n->>'path', '?', 1) = $1 order by 1`,
        [served],
      )
    : [];
  const onHead = rows.filter((r) => r.cov?.hash === head.version);
  const others = recorded.filter((r) => r.cov?.hash && r.cov.hash !== head.version);
  const counts = new Map<string, number>();
  for (const r of others) counts.set(r.cov.hash, (counts.get(r.cov.hash) || 0) + 1);
  const seenVersion = [...counts].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
  const seen = seenVersion ? await provider.read(path, seenVersion) : null;
  const current = isScript(path) ? analyse(head.content, dir.side, onHead) : null;
  const previous = seen && isScript(path) ? analyse(seen.content, dir.side, others.filter((r) => r.cov.hash === seenVersion)) : null;
  return {
    path,
    side: dir.side,
    language: languageOf(path),
    script: isScript(path),
    head: { version: head.version, content: head.content },
    seen: seen ? { version: seen.version, content: seen.content, journeys: [...new Set(others.filter((r) => r.cov.hash === seenVersion).map((r) => r.journey))] } : null,
    journeys: [...new Set(onHead.map((r) => r.journey))],
    loadedBy: loaded.map((l) => l.journey),
    current,
    previous,
    unexercisedChanges: uncovered.filter((u) => u.file === path),
  };
}
