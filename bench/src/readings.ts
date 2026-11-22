import type { StepCoverage } from './coverage.ts';
import { all, one, readOnlyQuery } from './db.ts';
import { functionIndex, innermostFunction, significantLines, sourceDirOf, unchangedLineMap } from './sources.ts';
import { BenchError, isScript, servedPath } from './common.ts';
import type { Project } from './project.ts';

type Reading = Pick<Project, 'id' | 'pool' | 'contract' | 'sources'>;

export async function listJourneys(b: Reading) {
  return all<{ unit_id: number; name: string }>(
    b.pool,
    `select j.unit_id, j.name, j.account, j.title, jsonb_array_length(j.definition->'actions') as steps, r.id as reference, r.created_at as reference_since,
            v.validated_by, (select count(*) from proposal p where p.journey_name = j.name and p.project_id = j.project_id and p.status = 'pending')::int as pending_proposals,
            case when r.id is null then null else jsonb_build_object('capture', c.id, 'run', run.id, 'at', c.finished_at) end as seen_by_reference
       from journey j left join reference r on r.journey_id = j.id and r.replaced_at is null
       left join validation v on v.id = r.validation_id
       left join capture c on c.id = r.selection_capture_id
       left join run on run.capture_id = c.id where j.project_id = $1 order by j.name`,
    [b.id],
  );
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

export async function coverage(b: Reading) {
  const map = await coverageMap(b);
  const pending = await pendingCoverage(b, new Map(map.files.map((f: any) => [f.file, typeof f.exercised === 'number' ? f.exercised : 0])));
  return {
    exercisedShare: map.exercisedShare,
    files: map.files.map(({ file, lines, exercised }) => ({ file, lines, exercised })),
    otherFiles: map.otherFiles,
    journeys: map.journeys,
    lastUncovered: map.lastUncovered,
    ...(pending.length ? { pendingProposals: pending } : {}),
    note: (pending.length ? 'pendingProposals : couverture des exécutions en attente de validation (proposition N), au-delà de celle des références ; elle compte une fois la proposition validée. ' : '') + 'Version vue par une référence : celle de son dernier passage propre, l\'enregistrement validé puis chaque rejeu sans écart (vue reference_seen_source). Part exercée : lignes significatives des scripts exécutées par ces passages, rapportées à la version courante des fichiers ; les lignes de niveau module du serveur, exécutées au démarrage de l\'application, comptent comme exercées. Les autres fichiers (feuilles de style, schéma SQL) sont dans otherFiles.',
  };
}

export async function coverageMap(b: Reading) {
  const refs = await all<{ name: string; coverage: StepCoverage }>(
    b.pool,
    `select j.name, s.coverage from journey j join reference r on r.journey_id = j.id and r.replaced_at is null
       join capture_step s on s.capture_id = r.selection_capture_id and s.ordinal > 0 where j.project_id = $1`,
    [b.id],
  );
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
  const list = await b.sources.list();
  const heads = new Map(list.map((f) => [f.path, f.version]));
  for (const r of refs) {
    perJourney[r.name] ||= {};
    for (const [file, c] of Object.entries(r.coverage)) {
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
  const files = [];
  let total = 0;
  let covered = 0;
  const otherFiles: { file: string; side: string; kind: string; journeys: string[] }[] = [];
  const loadedBy = await all<{ name: string; path: string }>(
    b.pool,
    `select distinct j.name, n->>'path' as path from journey j join reference r on r.journey_id = j.id and r.replaced_at is null
       join capture_step s on s.capture_id = r.selection_capture_id, jsonb_array_elements(s.measures->'network') n where j.project_id = $1`,
    [b.id],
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
  const last = await one<{ body: any }>(b.pool, 'select r.body from response r join code_change c on c.id = r.change_id where c.project_id = $1 order by r.id desc limit 1', [b.id]);
  return {
    exercisedShare: total ? Math.round((covered / total) * 1000) / 10 : 0,
    files,
    otherFiles,
    journeys: perJourney,
    lastUncovered: (last?.body?.uncovered || []) as { file: string; function: string; lines: number[] }[],
  };
}

export async function query(reader: Project['reader'], sql: string, limit?: number, offset?: number) {
  return readOnlyQuery(reader, sql, limit, offset);
}
