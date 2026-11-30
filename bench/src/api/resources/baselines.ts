import { baselineState, runState } from '../codes.ts';
import { iso, isoOf, type ApiDb } from '../db.ts';
import { notFound } from '../errors.ts';
import { decodeCursor, pageOf } from '../pagination.ts';
import { link } from '../router.ts';
import { trackedNow, untrackedSeenNote } from '../../states.ts';

/** Baselines d'un produit. */

const baselineSql = `
  select b.id, p.name as product, b.requested_by, b.started_at, b.finished_at, b.outcome, b.reason, b.versions,
         (select count(*)::int from baseline_run br where br.baseline_id = b.id) as run_count
    from baseline b join product p on p.id = b.product_id`;

function baselineOut(b: any) {
  return {
    id: b.id,
    product: b.product,
    state: baselineState(b.outcome),
    requestedBy: b.requested_by ?? null,
    startedAt: isoOf(b.started_at),
    finishedAt: iso(b.finished_at),
    reason: b.reason ?? null,
    runCount: b.run_count,
    links: { self: link(`/baselines/${b.id}`), report: link(`/baselines/${b.id}/report`), product: link(`/products/${encodeURIComponent(b.product)}`) },
  };
}

async function productId(db: ApiDb, name: string): Promise<number> {
  const { rows } = await db.pool.query<{ id: number }>('select id from product where name = $1', [name]);
  if (!rows[0]) throw notFound(`Produit inconnu : ${name}.`);
  return rows[0].id;
}

export async function listBaselines(db: ApiDb, product: string, cursor: string | null, limit: number) {
  const id = await productId(db, product);
  const before = decodeCursor(cursor, 'number');
  const { rows } = await db.pool.query(`${baselineSql} where b.product_id = $1 and ($2::int is null or b.id < $2) order by b.id desc limit $3`, [id, before, limit + 1]);
  return pageOf(rows, limit, (b: any) => b.id, baselineOut);
}

export async function latestBaseline(db: ApiDb, product: string) {
  const id = await productId(db, product);
  const { rows } = await db.pool.query(`${baselineSql} where b.product_id = $1 order by b.id desc limit 1`, [id]);
  if (!rows[0]) throw notFound(`Aucune baseline pour le produit ${product}.`);
  return readBaseline(db, rows[0].id);
}

/** Chemins que Git suit maintenant dans le dossier inscrit d'un projet ; null sans dossier ou hors dépôt. */
async function trackedOf(db: ApiDb, project: string): Promise<Set<string> | null> {
  const { rows } = await db.pool.query<{ dir: string | null }>('select dir from project where name = $1', [project]);
  return rows[0]?.dir ? trackedNow(rows[0].dir) : null;
}

export async function readBaseline(db: ApiDb, id: number) {
  const { rows } = await db.pool.query(`${baselineSql} where b.id = $1`, [id]);
  if (!rows[0]) throw notFound(`Baseline inconnue : ${id}.`);
  const { rows: runs } = await db.pool.query(
    'select br.project, br.journey, br.run_id, r.outcome from baseline_run br join run r on r.id = br.run_id where br.baseline_id = $1 order by br.run_id',
    [id],
  );
  return {
    ...baselineOut(rows[0]),
    versions: Array.isArray(rows[0].versions) ? rows[0].versions : [],
    sourceStates: await Promise.all((Array.isArray(rows[0].versions) ? rows[0].versions : []).filter((v: any) => v?.state).map(async (v: any) => {
      const untracked: string[] = Array.isArray(v.untracked) ? v.untracked : [];
      const tracked = untracked.length ? await trackedOf(db, String(v.project)) : null;
      return { project: String(v.project), state: String(v.state), algorithm: String(v.algorithm ?? 'sha1'), untracked, note: untracked.length ? untrackedSeenNote(untracked, tracked, 'à la baseline') : null };
    })),
    runs: runs.map((r: any) => ({ journey: { project: r.project, name: r.journey }, run: r.run_id, state: runState(r.outcome), link: link(`/runs/${r.run_id}`) })),
  };
}
