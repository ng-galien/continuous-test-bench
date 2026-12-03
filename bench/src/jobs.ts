import type pg from 'pg';
import { coupleName } from './accounts.ts';
import { baseline } from './baseline.ts';
import { BenchError, insertEvent } from './common.ts';
import { jobConcurrency, jobPollMs } from './config.ts';
import { jobKinds, readJob, type JobKind, type JobRow } from './job-queue.ts';
import type { Project } from './project.ts';
import { agentReplay } from './selection.ts';

/** Tâches demandées par l'API ou l'écran et exécutées par le banc : rejeu d'un parcours, baseline d'un produit. */

export { enqueueJob, JobRefusal, jobKinds, jobSelect, jobStates, readJob, requestHash } from './job-queue.ts';
export type { JobKind, JobRequest, JobRow, JobState } from './job-queue.ts';

/** Prend la plus ancienne tâche en attente d'une des sortes données ; undefined sans tâche. */
export async function claimJob(pool: Pick<pg.Pool, 'query'>, kinds: readonly JobKind[]): Promise<JobRow | undefined> {
  if (!kinds.length) return undefined;
  const { rows } = await pool.query<{ id: number }>(
    `update job set state = 'running', started_at = now()
      where id = (select id from job where state = 'queued' and kind = any($1::text[]) order by id for update skip locked limit 1)
      returning id`,
    [kinds],
  );
  return rows[0] ? readJob(pool, rows[0].id) : undefined;
}

type FailedJobRow = {
  id: number;
  kind: JobKind;
  project_id: number | null;
  project: string | null;
  journey: string | null;
  account: string | null;
  product: string | null;
  requested_by: string;
  baseline_id: number | null;
  error: string | null;
};

async function emitJobFailed(pool: Pick<pg.Pool, 'query'>, row: FailedJobRow) {
  const journey = row.kind === 'replay' && row.journey ? coupleName(row.journey, row.account) : null;
  await insertEvent(pool, row.project_id ?? null, 'job-failed', {
    journey: journey ?? undefined,
    actor: row.requested_by,
    detail: {
      job: row.id,
      kind: row.kind,
      product: row.product ?? null,
      project: row.project ?? null,
      journey,
      baseline: row.baseline_id ?? null,
      error: row.error,
    },
  });
}

export async function finishJob(pool: Pick<pg.Pool, 'query'>, id: number, outcome: { run?: number | null; baseline?: number | null; error?: string | null }) {
  const failed = Boolean(outcome.error);
  const { rows } = await pool.query<FailedJobRow>(
    `with updated as (
       update job set state = $2, finished_at = now(), run_id = coalesce($3, run_id), baseline_id = coalesce($4, baseline_id), error = $5
        where id = $1 and state = 'running'
       returning id, kind, project_id, journey, account, product_id, requested_by, baseline_id, error
     )
     select u.id, u.kind, u.project_id, x.name as project, u.journey, u.account, d.name as product,
            u.requested_by, u.baseline_id, u.error
       from updated u
       left join project x on x.id = u.project_id
       left join product d on d.id = u.product_id`,
    [id, failed ? 'failed' : 'succeeded', outcome.run ?? null, outcome.baseline ?? null, outcome.error ?? null],
  );
  if (failed && rows[0]) await emitJobFailed(pool, rows[0]);
}

export const orphanReason = 'arrêt du banc pendant la tâche';

/** Tâches laissées en cours par un banc arrêté : closes en échec. */
export async function failOrphanJobs(pool: Pick<pg.Pool, 'query'>): Promise<number[]> {
  const { rows } = await pool.query<FailedJobRow>(
    `with updated as (
       update job set state = 'failed', finished_at = now(), error = $1 where state = 'running'
       returning id, kind, project_id, journey, account, product_id, requested_by, baseline_id, error
     )
     select u.id, u.kind, u.project_id, x.name as project, u.journey, u.account, d.name as product,
            u.requested_by, u.baseline_id, u.error
       from updated u
       left join project x on x.id = u.project_id
       left join product d on d.id = u.product_id
       order by u.id`,
    [orphanReason],
  );
  for (const row of rows) await emitJobFailed(pool, row);
  return rows.map((r) => r.id);
}

/** Intervalle de prise des tâches (jobs.pollMs) et tâches exécutées en même temps (jobs.concurrency) ; une seule baseline à la fois. */
export { jobConcurrency, jobPollMs };

export type JobBench = { shared: { pool: pg.Pool }; projects: ReadonlyMap<string, Project> };

const messageOf = (error: unknown) => (error instanceof BenchError ? error.message : `Erreur du banc : ${(error as Error)?.message ?? error}`);

/** Exécute une tâche prise : rejeu par agentReplay, baseline par baseline(), demandeur transmis. */
export async function executeJob(bench: JobBench, job: JobRow, signal?: AbortSignal): Promise<void> {
  const pool = bench.shared.pool;
  if (job.kind === 'replay') {
    const project = job.project ? bench.projects.get(job.project) : undefined;
    if (!project) return finishJob(pool, job.id, { error: `Projet non observé par le banc : ${job.project}.` });
    try {
      const { run } = await agentReplay(project, coupleName(job.journey!, job.account), job.requestedBy);
      const id = typeof run.run === 'number' ? run.run : null;
      return finishJob(pool, job.id, id === null ? { error: (run as { error?: string }).error ?? 'Rejeu sans exécution.' } : { run: id });
    } catch (error) {
      return finishJob(pool, job.id, { error: messageOf(error) });
    }
  }
  try {
    const result = await baseline(pool, job.product!, bench.projects, signal, job.requestedBy);
    return finishJob(pool, job.id, { baseline: result.baseline });
  } catch (error) {
    const { rows: [row] } = await pool.query<{ id: number }>(
      `select b.id from baseline b join product p on p.id = b.product_id
        where p.name = $1 and b.requested_by = $2 and b.started_at >= $3 order by b.id desc limit 1`,
      [job.product, job.requestedBy, job.startedAt ?? job.createdAt],
    );
    return finishJob(pool, job.id, { baseline: row?.id ?? null, error: messageOf(error) });
  }
}

/** Vrai quand la table des tâches existe dans la base. */
export async function jobsReady(pool: Pick<pg.Pool, 'query'>): Promise<boolean> {
  const { rows } = await pool.query<{ ok: boolean }>("select to_regclass('job') is not null as ok");
  return Boolean(rows[0]?.ok);
}

/** Exécuteur des tâches du banc : prend les tâches en attente à intervalle, une baseline à la fois. */
export function startJobRunner(bench: JobBench, options: { pollMs?: number; concurrency?: number; log?: (line: string) => void } = {}) {
  const pollMs = options.pollMs ?? jobPollMs();
  const concurrency = options.concurrency ?? jobConcurrency();
  const log = options.log ?? ((line: string) => console.error(line));
  const controller = new AbortController();
  const running = new Map<number, { kind: JobKind; done: Promise<void> }>();
  let ready: boolean | null = null;
  let ticking = false;
  let stopped = false;

  const tick = async () => {
    if (ticking || stopped) return;
    ticking = true;
    try {
      if (ready === null) {
        ready = await jobsReady(bench.shared.pool);
        if (ready) {
          const orphans = await failOrphanJobs(bench.shared.pool);
          if (orphans.length) log(`tâches closes en échec (${orphanReason}) : ${orphans.join(', ')}`);
        }
      }
      if (!ready) return;
      while (!stopped && running.size < concurrency) {
        const baselineBusy = [...running.values()].some((r) => r.kind === 'baseline');
        const job = await claimJob(bench.shared.pool, baselineBusy ? ['replay'] : jobKinds);
        if (!job) break;
        const done = executeJob(bench, job, controller.signal)
          .catch((error) => log(`tâche ${job.id} : ${(error as Error).message}`))
          .finally(() => running.delete(job.id));
        running.set(job.id, { kind: job.kind, done });
      }
    } catch (error) {
      log(`tâches : ${(error as Error).message}`);
      ready = null;
    } finally {
      ticking = false;
    }
  };
  const timer = setInterval(() => void tick(), pollMs);
  void tick();
  return {
    tick,
    running: () => [...running.keys()],
    async stop() {
      stopped = true;
      clearInterval(timer);
      controller.abort();
      await Promise.allSettled([...running.values()].map((r) => r.done));
    },
  };
}
