import { coupleName } from '../../accounts.ts';
import { enqueueJob, jobKinds, jobSelect, jobStates, readJob, type JobKind, type JobRow, type JobState } from '../../jobs.ts';
import { iso, isoOf, type ApiDb } from '../db.ts';
import { ApiError, conflict, invalidParameter, notFound } from '../errors.ts';
import { decodeCursor, pageOf } from '../pagination.ts';
import { link, Reply, type Context } from '../router.ts';
import { requireWriter } from '../write.ts';

/** Tâches : l'API inscrit une ligne job ; le banc la prend, rejoue ou lance la baseline, puis la clôt. */

export function jobOut(j: JobRow) {
  const links: Record<string, string> = { self: link(`/jobs/${j.id}`) };
  if (j.run !== null) Object.assign(links, { run: link(`/runs/${j.run}`), report: link(`/runs/${j.run}/report`) });
  if (j.baseline !== null) Object.assign(links, { baseline: link(`/baselines/${j.baseline}`), report: link(`/baselines/${j.baseline}/report`) });
  return {
    id: j.id,
    kind: j.kind,
    state: j.state,
    request: j.kind === 'replay' ? { project: j.project, journey: j.journey, account: j.account } : { product: j.product },
    requestedBy: j.requestedBy,
    createdAt: isoOf(j.createdAt),
    startedAt: iso(j.startedAt),
    finishedAt: iso(j.finishedAt),
    run: j.run,
    baseline: j.baseline,
    error: j.error,
    links,
  };
}

const text = (body: any, name: string, optional = false): string | null => {
  const v = body?.[name];
  if (v === undefined || v === null || v === '') {
    if (optional) return null;
    throw new ApiError('invalid_body', `${name} : texte attendu.`);
  }
  if (typeof v !== 'string' || !v.trim()) throw new ApiError('invalid_body', `${name} : texte attendu.`);
  return v.trim();
};

function keyOf(ctx: Context<ApiDb>): string | null {
  const raw = ctx.req.headers['idempotency-key'];
  const key = (Array.isArray(raw) ? raw[0] : raw)?.trim();
  if (!key) return null;
  if (key.length > 200) throw invalidParameter('Idempotency-Key : 200 caractères au plus.');
  return key;
}

function only(body: unknown, admitted: string[]) {
  if (body === undefined || body === null || typeof body !== 'object' || Array.isArray(body)) throw new ApiError('invalid_body', `Corps JSON attendu : ${admitted.join(', ')}.`);
  const unknown = Object.keys(body).filter((k) => !admitted.includes(k));
  if (unknown.length) throw new ApiError('invalid_body', `Champs inconnus : ${unknown.join(', ')}. Champs admis : ${admitted.join(', ')}.`, { unknown });
}

async function enqueued(ctx: Context<ApiDb>, request: Parameters<typeof enqueueJob>[1]) {
  const { job, created } = await enqueueJob(requireWriter(ctx.db.writer), request, { label: ctx.token!.label, tokenId: ctx.token!.id, key: keyOf(ctx) });
  const out = jobOut(job);
  return new Reply(created ? 202 : 200, out, { location: out.links.self });
}

/** POST /jobs/replay : rejeu d'un parcours désigné par son projet, son nom et son compte facultatif. */
export async function postReplay(ctx: Context<ApiDb>) {
  only(ctx.body, ['project', 'journey', 'account']);
  const project = text(ctx.body, 'project')!;
  const journey = text(ctx.body, 'journey')!;
  const account = text(ctx.body, 'account', true);
  if (account && journey.includes('@')) throw new ApiError('invalid_body', 'Le compte se donne par account ou par parcours@compte, pas les deux.');
  const { rows: [p] } = await ctx.db.pool.query<{ id: number; dir: string | null; retired_at: Date | null }>('select id, dir, retired_at from project where name = $1', [project]);
  if (!p) throw notFound(`Projet inconnu : ${project}.`);
  if (!p.dir || p.retired_at) throw conflict('refused', `Projet retiré : ${project}.`);
  const name = coupleName(journey, account);
  const { rows: [j] } = await ctx.db.pool.query<{ reference: number | null }>(
    'select (select r.id from reference r where r.journey_id = j.id and r.replaced_at is null) as reference from journey j where j.project_id = $1 and j.name = $2',
    [p.id, name],
  );
  if (!j) throw notFound(`Parcours inconnu : ${name} dans ${project}.`);
  if (!j.reference) throw conflict('refused', `Aucune référence active : ${name} dans ${project}.`);
  const split = name.indexOf('@');
  return enqueued(ctx, { kind: 'replay', projectId: p.id, journey: split < 0 ? name : name.slice(0, split), account: split < 0 ? null : name.slice(split + 1) });
}

/** POST /jobs/baseline : baseline d'un produit. */
export async function postBaseline(ctx: Context<ApiDb>) {
  only(ctx.body, ['product']);
  const product = text(ctx.body, 'product')!;
  const { rows: [p] } = await ctx.db.pool.query<{ id: number }>('select id from product where name = $1 and retired_at is null', [product]);
  if (!p) throw notFound(`Produit inconnu : ${product}.`);
  return enqueued(ctx, { kind: 'baseline', productId: p.id });
}

export async function listJobs(db: ApiDb, filter: { kinds: JobKind[] | null; states: JobState[] | null }, cursor: string | null, limit: number) {
  const before = decodeCursor(cursor, 'number');
  const { rows } = await db.pool.query<JobRow>(
    `${jobSelect} where ($1::text[] is null or j.kind = any($1)) and ($2::text[] is null or j.state = any($2)) and ($3::int is null or j.id < $3)
      order by j.id desc limit $4`,
    [filter.kinds, filter.states, before, limit + 1],
  );
  return pageOf(rows, limit, (j) => j.id, jobOut);
}

export async function getJob(db: ApiDb, id: number) {
  const job = await readJob(db.pool, id);
  if (!job) throw notFound(`Tâche inconnue : ${id}.`);
  return jobOut(job);
}

export { jobKinds, jobStates };
