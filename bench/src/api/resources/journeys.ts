import { BenchError } from '../../common.ts';
import { applyDescription, screenOf, type DescriptionVia } from '../../journey-description.ts';
import { listJourneys } from '../../readings.ts';
import { iso, isoOf, type ApiDb } from '../db.ts';
import { ApiError, notFound } from '../errors.ts';
import { decodeCursor, pageOf } from '../pagination.ts';
import { RawReply } from '../router.ts';
import { requireWriter } from '../write.ts';
import { projectId } from './catalog.ts';

/** Parcours d'un projet, désignés par (projet, nom), et leurs références. */

async function journeysOf(db: ApiDb, project: string) {
  const id = await projectId(db, project);
  const rows = await listJourneys({ id, pool: db.pool } as Parameters<typeof listJourneys>[0]);
  const { rows: units } = await db.pool.query<{ id: number; name: string }>('select id, name from product_unit');
  const unitName = new Map(units.map((u) => [u.id, u.name]));
  return rows.map((r: any) => ({
    journey: { project, name: r.name as string },
    title: r.title,
    account: r.account ?? null,
    unit: r.unit_id == null ? null : (unitName.get(r.unit_id) ?? null),
    steps: r.steps == null ? null : Number(r.steps),
    reference:
      r.reference == null
        ? null
        : {
            id: r.reference,
            since: isoOf(r.reference_since),
            validatedBy: r.validated_by ?? null,
            seenBy: r.seen_by_reference ? { capture: r.seen_by_reference.capture, run: r.seen_by_reference.run ?? null, at: iso(r.seen_by_reference.at) } : null,
          },
    pendingProposals: Number(r.pending_proposals ?? 0),
    nature: r.nature,
    intent: r.intent ?? null,
    walkthrough: r.walkthrough,
  }));
}

/** Parcours de plusieurs projets, ceux d'un produit quand il est nommé. */
export async function journeysIn(db: ApiDb, filter: { product: string | null; project: string | null }) {
  const { rows } = await db.pool.query<{ name: string }>(
    `select x.name from project x where x.retired_at is null and ($2::text is null or x.name = $2)
        and ($1::text is null or exists (select 1 from product_project px join product p on p.id = px.product_id where px.project_id = x.id and p.name = $1 and p.retired_at is null))
      order by x.name`,
    [filter.product, filter.project],
  );
  if (filter.project && !rows.length) throw notFound(`Projet inconnu : ${filter.project}.`);
  if (filter.product) {
    const { rows: found } = await db.pool.query('select 1 from product where name = $1 and retired_at is null', [filter.product]);
    if (!found.length) throw notFound(`Produit inconnu : ${filter.product}.`);
  }
  return (await Promise.all(rows.map((r) => journeysOf(db, r.name)))).flat();
}

const admitted = ['nature', 'intent', 'steps', 'by'];

/** Change la description d'un parcours (nature, phrase, libellés) ; mêmes contrôles que ctb describe ; rend le parcours décrit. */
export async function describeJourney(db: ApiDb, project: string, name: string, body: unknown, token: { label: string; id: number | null } | null, via: DescriptionVia) {
  if (body === undefined || body === null || typeof body !== 'object' || Array.isArray(body)) throw new ApiError('invalid_body', `Corps JSON attendu : ${admitted.join(', ')}.`);
  const unknown = Object.keys(body).filter((k) => !admitted.includes(k));
  if (unknown.length) throw new ApiError('invalid_body', `Champs inconnus : ${unknown.join(', ')}. Champs admis : ${admitted.join(', ')}.`, { unknown });
  const b = body as Record<string, unknown>;
  if (typeof b.by !== 'string' || !b.by.trim()) throw new ApiError('invalid_body', 'by : nom de qui change la description, obligatoire.');
  const id = await projectId(db, project);
  const writer = requireWriter(db.writer);
  try {
    await applyDescription(writer, id, name, { nature: b.nature, intent: b.intent, labels: b.steps }, b.by, via, token ? { token: token.label } : {});
  } catch (error) {
    if (error instanceof BenchError) {
      if (/^Parcours inconnu/.test(error.message)) throw notFound(`Parcours inconnu : ${name} dans ${project}.`);
      throw new ApiError('invalid_body', error.message);
    }
    throw error;
  }
  return readJourney({ ...db, pool: writer }, project, name);
}

/** Écran d'un pas, copie du dernier rejeu propre d'un parcours nominal de navigateur. */
export async function journeyScreen(db: ApiDb, project: string, name: string, ordinal: number) {
  const shot = await screenOf(db.pool, project, name, ordinal);
  if (!shot) throw notFound(`Aucun écran du pas ${ordinal} du parcours ${name} dans ${project}.`);
  return shot;
}

export async function journeyScreenReply(db: ApiDb, project: string, name: string, ordinal: number) {
  return new RawReply('image/jpeg', (await journeyScreen(db, project, name, ordinal)).jpeg);
}

export async function listProjectJourneys(db: ApiDb, project: string, cursor: string | null, limit: number) {
  const after = decodeCursor(cursor, 'string');
  const rows = (await journeysOf(db, project)).filter((j) => after === null || j.journey.name > after).sort((a, b) => (a.journey.name < b.journey.name ? -1 : 1));
  return pageOf(rows.slice(0, limit + 1), limit, (j) => j.journey.name, (j) => j);
}

export async function referencesOf(db: ApiDb, project: string, name: string) {
  const id = await projectId(db, project);
  const { rows: found } = await db.pool.query<{ id: number }>('select id from journey where project_id = $1 and name = $2', [id, name]);
  if (!found[0]) throw notFound(`Parcours inconnu : ${name} dans ${project}.`);
  const { rows } = await db.pool.query(
    `select r.id, r.capture_id, r.selection_capture_id, r.proposal_id, r.created_at, r.replaced_at, r.replaced_by, v.validated_by, v.reason, v.at
       from reference r join validation v on v.id = r.validation_id where r.journey_id = $1 order by r.id desc`,
    [found[0].id],
  );
  return rows.map((r: any) => ({
    id: r.id,
    journey: { project, name },
    active: r.replaced_at == null,
    capture: r.capture_id,
    selectionCapture: r.selection_capture_id,
    proposal: r.proposal_id,
    validation: { by: r.validated_by, reason: r.reason, at: isoOf(r.at) },
    createdAt: isoOf(r.created_at),
    replacedAt: iso(r.replaced_at),
    replacedBy: r.replaced_by ?? null,
  }));
}

export async function readJourney(db: ApiDb, project: string, name: string) {
  const journey = (await journeysOf(db, project)).find((j) => j.journey.name === name);
  if (!journey) throw notFound(`Parcours inconnu : ${name} dans ${project}.`);
  return { ...journey, references: await referencesOf(db, project, name) };
}
