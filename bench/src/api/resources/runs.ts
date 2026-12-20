import { describeAction } from '../../driver.ts';
import { groupDeviations } from '../../compare.ts';
import { deviationDetail } from '../../readings.ts';
import { runState, runStates, type RunState } from '../codes.ts';
import { iso, isoOf, type ApiDb } from '../db.ts';
import { notFound } from '../errors.ts';
import { decodeCursor, pageOf } from '../pagination.ts';
import { link } from '../router.ts';
import { proposalOut, proposalSelect } from './proposals.ts';

/** Exécutions et écarts. */

const runSelect = `
  select r.id, r.trigger, r.requested_by, r.change_id, r.reference_id, r.capture_id, r.outcome, r.error, r.started_at, r.finished_at, r.state as source_state,
         j.name as journey, jp.name as journey_project, coalesce(x.name, jp.name) as project,
         (select count(*) from deviation d where d.run_id = r.id)::int as deviation_count,
         (select count(*) from capture_step s
           cross join lateral jsonb_array_elements(case when jsonb_typeof(s.display->'defects') = 'array' then s.display->'defects' else '[]'::jsonb end) d
           where s.capture_id = r.capture_id and coalesce(d->>'severity', 'error') <> 'indicator')::int as display_defects
    from run r join journey j on j.id = r.journey_id
    left join project jp on jp.id = j.project_id
    left join project x on x.id = r.project_id`;

function runOut(r: any) {
  return {
    id: r.id,
    journey: { project: r.journey_project ?? r.project, name: r.journey },
    project: r.project,
    state: runState(r.outcome),
    trigger: r.trigger,
    requestedBy: r.requested_by ?? null,
    change: r.change_id ?? null,
    reference: r.reference_id,
    sourceState: r.source_state ?? null,
    error: r.error ?? null,
    startedAt: isoOf(r.started_at),
    finishedAt: iso(r.finished_at),
    deviationCount: r.deviation_count,
    displayDefectCount: r.display_defects ?? 0,
    links: { self: link(`/runs/${r.id}`), report: link(`/runs/${r.id}/report`) },
  };
}

/** Condition SQL d'un état d'exécution. */
function stateCondition(n: number): string {
  return `$${n}::text[] is null or (case when r.outcome is null then 'running' when r.outcome = any(array[${runStates.map((s) => `'${s}'`).join(',')}]) then r.outcome else 'error' end) = any($${n}::text[])`;
}

export async function listRuns(
  db: ApiDb,
  filter: { project: string | null; journey: string | null; states: RunState[] | null; change: number | null },
  cursor: string | null,
  limit: number,
) {
  const before = decodeCursor(cursor, 'number');
  const projectCondition = filter.journey ? 'jp.name = $1 and j.name = $2' : '($1::text is null or coalesce(x.name, jp.name) = $1) and $2::text is null';
  const { rows } = await db.pool.query(
    `${runSelect} where ${projectCondition} and (${stateCondition(3)}) and ($4::int is null or r.change_id = $4) and ($5::int is null or r.id < $5)
      order by r.id desc limit $6`,
    [filter.project, filter.journey, filter.states, filter.change, before, limit + 1],
  );
  return pageOf(rows, limit, (r: any) => r.id, runOut);
}

export async function readRun(db: ApiDb, id: number) {
  const { rows } = await db.pool.query(`${runSelect} where r.id = $1`, [id]);
  const run = rows[0];
  if (!run) throw notFound(`Exécution inconnue : ${id}.`);
  const { rows: deviations } = await db.pool.query(
    `select d.id, d.ordinal as step, d.measure, d.class, d.kind, d.reference, d.observed, d.trace_id, d.changed_functions, s.action
       from deviation d left join capture_step s on s.capture_id = $2 and s.ordinal = d.ordinal where d.run_id = $1 order by d.id`,
    [id, run.capture_id],
  );
  const grouped = groupDeviations(
    deviations.map((r: any) => ({
      id: r.id,
      step: r.step,
      action: r.action ? describeAction(r.action) : '',
      measure: r.measure,
      class: r.class,
      kind: r.kind,
      reference: r.reference,
      observed: r.observed,
      traceId: r.trace_id,
      changedFunctions: r.changed_functions,
    })),
    await db.rulesOf(run.project),
  );
  const { rows: volatile } = await db.pool.query('select ordinal, volatile_ignored from run_step where run_id = $1 order by ordinal', [id]);
  const { rows: proposals } = await db.pool.query(`${proposalSelect} where p.run_id = $1 order by p.id`, [id]);
  const { rows: steps } = await db.pool.query<{ n: number }>('select count(*)::int as n from capture_step where capture_id = $1 and ordinal > 0', [run.capture_id]);
  return {
    ...runOut(run),
    steps: steps[0]?.n ?? 0,
    groups: grouped,
    volatileIgnored: volatile.flatMap((v: any) => (v.volatile_ignored || []).map((x: any) => ({ step: v.ordinal, ...x }))),
    proposals: proposals.map(proposalOut),
  };
}

const deviationSelect = `
  select d.id, d.run_id, d.ordinal, d.measure, d.class, d.kind, d.reference, d.observed, d.trace_id, d.changed_functions,
         j.name as journey, coalesce(jp.name, x.name) as journey_project
    from deviation d join run r on r.id = d.run_id join journey j on j.id = r.journey_id
    left join project jp on jp.id = j.project_id left join project x on x.id = r.project_id`;

function deviationOut(d: any) {
  return {
    id: d.id,
    run: d.run_id,
    journey: { project: d.journey_project, name: d.journey },
    step: d.ordinal,
    measure: d.measure,
    class: d.class,
    kind: d.kind,
    reference: d.reference ?? null,
    observed: d.observed ?? null,
    traceId: d.trace_id ?? null,
    changedFunctions: d.changed_functions ?? [],
  };
}

export async function listDeviations(db: ApiDb, run: number | null, cursor: string | null, limit: number) {
  const after = decodeCursor(cursor, 'number');
  if (run !== null) {
    const { rows } = await db.pool.query('select 1 from run where id = $1', [run]);
    if (!rows[0]) throw notFound(`Exécution inconnue : ${run}.`);
  }
  const { rows } = await db.pool.query(
    `${deviationSelect} where ($1::int is null or d.run_id = $1) and ($2::int is null or d.id ${run === null ? '<' : '>'} $2)
      order by d.id ${run === null ? 'desc' : 'asc'} limit $3`,
    [run, after, limit + 1],
  );
  return pageOf(rows, limit, (d: any) => d.id, deviationOut);
}

export async function readDeviation(db: ApiDb, id: number) {
  const { rows } = await db.pool.query(`${deviationSelect} where d.id = $1`, [id]);
  if (!rows[0]) throw notFound(`Écart inconnu : ${id}.`);
  const detail = await deviationDetail({ pool: db.pool } as Parameters<typeof deviationDetail>[0], id);
  return {
    ...deviationOut(rows[0]),
    referenceStep: detail.referenceStep ?? null,
    observedStep: detail.observedStep ?? null,
    trace: detail.trace as Record<string, unknown>[],
  };
}
