import crypto from 'node:crypto';
import type pg from 'pg';
import { coupleName } from './accounts.ts';
import { baseline } from './baseline.ts';
import { BenchError } from './common.ts';
import type { Project } from './project.ts';
import { agentReplay } from './selection.ts';

/** Tâches demandées par l'API et exécutées par le banc : rejeu d'un parcours, baseline d'un produit. */

export const jobKinds = ['replay', 'baseline'] as const;
export type JobKind = (typeof jobKinds)[number];
export const jobStates = ['queued', 'running', 'succeeded', 'failed'] as const;
export type JobState = (typeof jobStates)[number];

export type JobRow = {
  id: number;
  kind: JobKind;
  project: string | null;
  journey: string | null;
  account: string | null;
  product: string | null;
  state: JobState;
  requestedBy: string;
  createdAt: Date;
  startedAt: Date | null;
  finishedAt: Date | null;
  run: number | null;
  baseline: number | null;
  error: string | null;
};

export const jobSelect = `
  select j.id, j.kind, x.name as project, j.journey, j.account, d.name as product, j.state, j.requested_by as "requestedBy",
         j.created_at as "createdAt", j.started_at as "startedAt", j.finished_at as "finishedAt", j.run_id as run, j.baseline_id as baseline, j.error
    from job j left join project x on x.id = j.project_id left join product d on d.id = j.product_id`;

/** Refus d'inscription : code stable, message, détails. */
export class JobRefusal extends Error {
  name = 'JobRefusal';
  code: 'baseline_running' | 'idempotency_conflict';
  details: Record<string, unknown>;
  constructor(code: JobRefusal['code'], message: string, details: Record<string, unknown>) {
    super(message);
    this.code = code;
    this.details = details;
  }
}

export type JobRequest =
  | { kind: 'replay'; projectId: number; journey: string; account: string | null }
  | { kind: 'baseline'; productId: number };

/** Empreinte de la demande, comparée quand une clé d'idempotence revient. */
export function requestHash(request: JobRequest): string {
  const canonical = request.kind === 'replay' ? ['replay', request.projectId, request.journey, request.account ?? ''] : ['baseline', request.productId];
  return crypto.createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}

async function byId(db: Pick<pg.Pool, 'query'>, id: number): Promise<JobRow | undefined> {
  return (await db.query<JobRow>(`${jobSelect} where j.id = $1`, [id])).rows[0];
}

export async function readJob(db: Pick<pg.Pool, 'query'>, id: number): Promise<JobRow | undefined> {
  return byId(db, id);
}

/**
 * Inscrit une tâche ; rend la tâche existante quand la même clé revient avec la même demande. Une baseline en attente ou
 * en cours sur le produit refuse l'inscription d'une autre.
 */
export async function enqueueJob(
  pool: pg.Pool,
  request: JobRequest,
  by: { label: string; tokenId: number | null; key: string | null },
): Promise<{ job: JobRow; created: boolean }> {
  const hash = requestHash(request);
  const client = await pool.connect();
  try {
    await client.query('begin');
    if (by.key !== null) {
      await client.query("select pg_advisory_xact_lock(hashtext('ctb-job-key'), hashtext($1))", [`${by.tokenId ?? 0}:${by.key}`]);
      const { rows } = await client.query<{ id: number; request_hash: string }>(
        'select id, request_hash from job where token_id is not distinct from $1 and idempotency_key = $2',
        [by.tokenId, by.key],
      );
      if (rows[0]) {
        await client.query('commit');
        if (rows[0].request_hash !== hash) {
          throw new JobRefusal('idempotency_conflict', `Clé d'idempotence déjà employée pour une autre demande (tâche ${rows[0].id}).`, { job: rows[0].id });
        }
        return { job: (await byId(pool, rows[0].id))!, created: false };
      }
    }
    if (request.kind === 'baseline') {
      await client.query("select pg_advisory_xact_lock(hashtext('ctb-job-baseline'), $1)", [request.productId]);
      const { rows: [job] } = await client.query<{ id: number }>(
        "select id from job where kind = 'baseline' and product_id = $1 and state in ('queued', 'running') order by id limit 1",
        [request.productId],
      );
      const { rows: [running] } = await client.query<{ id: number }>(
        'select id from baseline where product_id = $1 and outcome is null order by id desc limit 1',
        [request.productId],
      );
      if (job || running) {
        const { rows: [p] } = await client.query<{ name: string }>('select name from product where id = $1', [request.productId]);
        throw new JobRefusal('baseline_running', `Baseline déjà ${running ? 'en cours' : 'demandée'} pour le produit ${p?.name ?? request.productId}.`, {
          ...(job ? { job: job.id } : {}),
          ...(running ? { baseline: running.id } : {}),
        });
      }
    }
    const { rows: [{ id }] } = await client.query<{ id: number }>(
      `insert into job (kind, project_id, journey, account, product_id, requested_by, token_id, idempotency_key, request_hash)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9) returning id`,
      [
        request.kind,
        request.kind === 'replay' ? request.projectId : null,
        request.kind === 'replay' ? request.journey : null,
        request.kind === 'replay' ? request.account : null,
        request.kind === 'baseline' ? request.productId : null,
        by.label,
        by.tokenId,
        by.key,
        hash,
      ],
    );
    await client.query('commit');
    return { job: (await byId(pool, id))!, created: true };
  } catch (error) {
    await client.query('rollback').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

/** Prend la plus ancienne tâche en attente d'une des sortes données ; undefined sans tâche. */
export async function claimJob(pool: Pick<pg.Pool, 'query'>, kinds: readonly JobKind[]): Promise<JobRow | undefined> {
  if (!kinds.length) return undefined;
  const { rows } = await pool.query<{ id: number }>(
    `update job set state = 'running', started_at = now()
      where id = (select id from job where state = 'queued' and kind = any($1::text[]) order by id for update skip locked limit 1)
      returning id`,
    [kinds],
  );
  return rows[0] ? byId(pool, rows[0].id) : undefined;
}

export async function finishJob(pool: Pick<pg.Pool, 'query'>, id: number, outcome: { run?: number | null; baseline?: number | null; error?: string | null }) {
  await pool.query(
    `update job set state = $2, finished_at = now(), run_id = coalesce($3, run_id), baseline_id = coalesce($4, baseline_id), error = $5
      where id = $1 and state = 'running'`,
    [id, outcome.error ? 'failed' : 'succeeded', outcome.run ?? null, outcome.baseline ?? null, outcome.error ?? null],
  );
}

export const orphanReason = 'arrêt du banc pendant la tâche';

/** Tâches laissées en cours par un banc arrêté : closes en échec. */
export async function failOrphanJobs(pool: Pick<pg.Pool, 'query'>): Promise<number[]> {
  const { rows } = await pool.query<{ id: number }>(
    "update job set state = 'failed', finished_at = now(), error = $1 where state = 'running' returning id",
    [orphanReason],
  );
  return rows.map((r) => r.id);
}

/** Intervalle de prise des tâches, en millisecondes (CTB_JOB_POLL_MS, 1000 par défaut). */
export const jobPollMs = (env: NodeJS.ProcessEnv = process.env) => Math.max(50, Number(env.CTB_JOB_POLL_MS || 1000));
/** Tâches exécutées en même temps (CTB_JOB_CONCURRENCY, 2 par défaut) ; une seule baseline à la fois. */
export const jobConcurrency = (env: NodeJS.ProcessEnv = process.env) => Math.max(1, Math.floor(Number(env.CTB_JOB_CONCURRENCY || 2)));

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
