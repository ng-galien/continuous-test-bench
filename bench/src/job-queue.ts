import crypto from 'node:crypto';
import type pg from 'pg';

/** Inscription et lecture des tâches demandées au banc : rejeu d'un parcours, baseline d'un produit. */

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
