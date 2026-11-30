import { listJourneys } from '../../readings.ts';
import { iso, isoOf, type ApiDb } from '../db.ts';
import { notFound } from '../errors.ts';
import { decodeCursor, pageOf } from '../pagination.ts';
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
  }));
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
