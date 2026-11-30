import type { Rules } from '../../config.ts';
import { shapeRuns } from '../../response.ts';
import { runState } from '../codes.ts';
import { iso, isoOf, type ApiDb } from '../db.ts';
import { notFound } from '../errors.ts';
import { decodeCursor, pageOf } from '../pagination.ts';
import { link } from '../router.ts';

/** Changements de code et réponse du banc à chacun. */

const changeSelect = `
  select c.id, c.detected_at, c.ready_at, c.origin, c.includes, c.files, c.from_state, c.to_state, c.operation, x.name as project,
         exists (select 1 from response r where r.change_id = c.id) as responded
    from code_change c left join project x on x.id = c.project_id`;

function changeOut(c: any) {
  return {
    id: c.id,
    project: c.project ?? null,
    origin: c.origin,
    detectedAt: isoOf(c.detected_at),
    readyAt: iso(c.ready_at),
    includes: c.includes ?? [],
    files: (c.files ?? []).map((f: any) => ({
      path: String(f.path),
      side: f.side ?? null,
      functions: (f.functions ?? []).map(String),
      lines: (f.newChanged ?? f.lines ?? []).map(Number),
    })),
    sourceStates: { before: c.from_state ?? null, after: c.to_state ?? null, operation: c.operation ?? null },
    responded: Boolean(c.responded),
    links: { self: link(`/changes/${c.id}`), report: link(`/changes/${c.id}/report`) },
  };
}

export async function listChanges(db: ApiDb, project: string | null, cursor: string | null, limit: number) {
  const before = decodeCursor(cursor, 'number');
  const { rows } = await db.pool.query(
    `${changeSelect} where ($1::text is null or x.name = $1) and ($2::int is null or c.id < $2) order by c.id desc limit $3`,
    [project, before, limit + 1],
  );
  return pageOf(rows, limit, (c: any) => c.id, changeOut);
}

const nameOf = (x: any): string => (typeof x === 'string' ? x : String(x?.journey ?? x?.name ?? ''));

export async function readChange(db: ApiDb, id: number) {
  const { rows } = await db.pool.query(`${changeSelect} where c.id = $1`, [id]);
  const change = rows[0];
  if (!change) throw notFound(`Changement inconnu : ${id}.`);
  const { rows: responses } = await db.pool.query('select ready_at, delay_ms, body from response where change_id = $1 order by id desc limit 1', [id]);
  const row = responses[0];
  if (!row) return { ...changeOut(change), response: null };
  const body = row.body ?? {};
  const bodyRuns: any[] = body.runs ?? [];
  const rules = new Map<string, Rules>();
  for (const p of new Set([change.project, ...bodyRuns.map((r) => r.project)].filter(Boolean))) rules.set(p, await db.rulesOf(p));
  const { causes, inEveryGroup, runs } = shapeRuns(bodyRuns, change.project ? rules.get(change.project) : undefined, (p) => rules.get(p));
  const projectOfJourney = new Map<string, string>(bodyRuns.filter((r) => r.project).map((r) => [r.journey, r.project]));
  const ref = (x: any) => {
    const name = nameOf(x);
    return { project: (typeof x === 'object' && x?.project) || projectOfJourney.get(name) || change.project || '', name };
  };
  const paths = (body.change?.files ?? []).map((f: any) => f.path);
  const { rows: later } = await db.pool.query<{ id: number; files: string[] }>(
    `select c.id, array(select f->>'path' from jsonb_array_elements(c.files) f where f->>'path' = any($2)) as files from code_change c
      where c.id > $1 and c.project_id = (select project_id from code_change where id = $1)
        and exists (select 1 from jsonb_array_elements(c.files) f where f->>'path' = any($2)) order by c.id desc limit 1`,
    [id, paths],
  );
  return {
    ...changeOut(change),
    response: {
      readyAt: isoOf(row.ready_at),
      delayMs: row.delay_ms,
      interrupted: body.interrupted ?? null,
      appDown: body.appDown ?? null,
      replayed: (body.replayed ?? []).map(ref),
      notReplayed: (body.notReplayed ?? []).map(ref),
      notCleanNotReplayed: (body.notCleanNotReplayed ?? []).map((x: any) => ({ journey: ref(x), run: x?.run ?? null, state: runState(x?.outcome) })),
      runs: runs.map((r: any, i: number) => ({
        run: r.run ?? null,
        journey: ref(bodyRuns[i]),
        state: runState(r.outcome),
        why: r.why ?? null,
        error: r.error ?? null,
        deviationCount: r.deviationCount,
        deviations: r.deviations ?? [],
        volatileIgnored: r.volatileIgnored ?? [],
        ...(r.display ? { display: r.display } : {}),
        ...(r.fromCause ? { fromCause: r.fromCause } : {}),
        ...(r.coverageMissing ? { coverageMissing: r.coverageMissing } : {}),
      })),
      causes: causes ?? [],
      changedFunctionsInEveryGroup: inEveryGroup ?? [],
      uncovered: body.uncovered ?? [],
      unlinked: body.unlinked ?? [],
      supersededBy: later[0] ? { change: later[0].id, files: later[0].files } : null,
    },
  };
}
