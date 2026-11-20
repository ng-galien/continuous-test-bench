import type { StepCoverage } from './coverage.ts';
import { all, one, readOnlyQuery } from './db.ts';
import { functionIndex, innermostFunction, significantLines, sourceDirOf } from './sources.ts';
import { BenchError, isScript, servedPath } from './common.ts';
import type { Bench } from './engine.ts';

export async function listJourneys(b: Bench) {
  return all(
    b.pool,
    `select j.name, j.title, jsonb_array_length(j.definition->'actions') as steps, r.id as reference, r.created_at as reference_since,
            v.validated_by, (select count(*) from proposal p where p.journey_name = j.name and p.status = 'pending')::int as pending_proposals,
            case when r.id is null then null else jsonb_build_object('capture', c.id, 'run', run.id, 'at', c.finished_at) end as seen_by_reference
       from journey j left join reference r on r.journey_id = j.id and r.replaced_at is null
       left join validation v on v.id = r.validation_id
       left join capture c on c.id = r.selection_capture_id
       left join run on run.capture_id = c.id order by j.name`,
  );
}

export async function deviationDetail(b: Bench, id: number) {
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

export async function coverage(b: Bench) {
  const map = await coverageMap(b);
  return {
    exercisedShare: map.exercisedShare,
    files: map.files.map(({ file, lines, exercised }) => ({ file, lines, exercised })),
    otherFiles: map.otherFiles,
    journeys: map.journeys,
    lastUncovered: map.lastUncovered,
    note: 'Version vue par une référence : celle de son dernier passage propre, l\'enregistrement validé puis chaque rejeu sans écart (vue reference_seen_source). Part exercée : lignes significatives des scripts exécutées par ces passages, rapportées à la version courante des fichiers ; les lignes de niveau module du serveur, exécutées au démarrage de l\'application, comptent comme exercées. Les autres fichiers (feuilles de style, schéma SQL) sont dans otherFiles.',
  };
}

export async function coverageMap(b: Bench) {
  const refs = await all<{ name: string; coverage: StepCoverage }>(
    b.pool,
    `select j.name, s.coverage from journey j join reference r on r.journey_id = j.id and r.replaced_at is null
       join capture_step s on s.capture_id = r.selection_capture_id and s.ordinal > 0`,
  );
  const perJourney: Record<string, Record<string, string[]>> = {};
  const linesByFile = new Map<string, Set<number>>();
  const list = await b.sources.list();
  const heads = new Map(list.map((f) => [f.path, f.version]));
  for (const r of refs) {
    perJourney[r.name] ||= {};
    for (const [file, c] of Object.entries(r.coverage)) {
      perJourney[r.name][file] = [...new Set([...(perJourney[r.name][file] || []), ...c.functions.map((f) => f.name)])];
      if (heads.get(file) === c.hash) {
        const set = linesByFile.get(file) || new Set<number>();
        c.lines.forEach((l) => set.add(l));
        linesByFile.set(file, set);
      }
    }
  }
  const files = [];
  let total = 0;
  let covered = 0;
  const otherFiles: { file: string; side: string; kind: string; journeys: string[] }[] = [];
  const loadedBy = await all<{ name: string; path: string }>(
    b.pool,
    `select distinct j.name, n->>'path' as path from journey j join reference r on r.journey_id = j.id and r.replaced_at is null
       join capture_step s on s.capture_id = r.selection_capture_id, jsonb_array_elements(s.measures->'network') n`,
  );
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
    const content = (await b.sources.read(rel))?.content;
    if (content === undefined) continue;
    const significant = significantLines(content, content.split('\n').map((_, i) => i + 1));
    const index = functionIndex(content);
    const server = sourceDirOf(b.contract, rel)?.side === 'server';
    const hitSet = new Set(significant.filter((l) => linesByFile.get(rel)?.has(l) || (server && !innermostFunction(index, l))));
    total += significant.length;
    covered += hitSet.size;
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
    files.push({ file: rel, side: server ? 'server' : 'browser', lines: significant.length, exercised: hitSet.size, functions });
  }
  const last = await one<{ body: any }>(b.pool, 'select body from response order by id desc limit 1');
  return {
    exercisedShare: total ? Math.round((covered / total) * 1000) / 10 : 0,
    files,
    otherFiles,
    journeys: perJourney,
    lastUncovered: (last?.body?.uncovered || []) as { file: string; function: string; lines: number[] }[],
  };
}

export async function query(b: Bench, sql: string) {
  return readOnlyQuery(b.reader, sql);
}
