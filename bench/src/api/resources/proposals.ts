import { proposalDetail } from '../../review.ts';
import type { ProposalState } from '../codes.ts';
import { iso, isoOf, type ApiDb } from '../db.ts';
import { notFound } from '../errors.ts';
import { decodeCursor, pageOf } from '../pagination.ts';

/** Propositions de référence et de remplacement, avec leur décision ; le parcours est désigné par le projet de la proposition. */

export const proposalSelect = `
  select p.id, p.journey_name, p.kind, p.status, p.run_id, p.proposed_by, p.reason, p.created_at, p.withdrawn_by, p.withdrawn_at,
         x.name as project, v.decision, v.validated_by, v.reason as decision_reason, v.at as decided_at
    from proposal p left join project x on x.id = p.project_id left join validation v on v.proposal_id = p.id`;

export function proposalOut(p: any) {
  return {
    id: p.id,
    journey: { project: p.project ?? '', name: p.journey_name },
    project: p.project ?? null,
    kind: p.kind,
    state: p.status,
    run: p.run_id ?? null,
    proposedBy: p.proposed_by,
    reason: p.reason,
    createdAt: isoOf(p.created_at),
    decision: p.decision ? { decision: p.decision, by: p.validated_by, reason: p.decision_reason, at: isoOf(p.decided_at) } : null,
    withdrawal: p.withdrawn_by ? { by: p.withdrawn_by, at: iso(p.withdrawn_at) } : null,
  };
}

export async function listProposals(
  db: ApiDb,
  filter: { project: string | null; journey: string | null; states: ProposalState[] | null },
  cursor: string | null,
  limit: number,
) {
  const before = decodeCursor(cursor, 'number');
  const { rows } = await db.pool.query(
    `${proposalSelect} where ($1::text is null or x.name = $1) and ($2::text is null or p.journey_name = $2) and ($3::text[] is null or p.status = any($3))
       and ($4::int is null or p.id < $4) order by p.id desc limit $5`,
    [filter.project, filter.journey, filter.states, before, limit + 1],
  );
  return pageOf(rows, limit, (p: any) => p.id, proposalOut);
}

export async function readProposal(db: ApiDb, id: number) {
  const { rows } = await db.pool.query(`${proposalSelect} where p.id = $1`, [id]);
  if (!rows[0]) throw notFound(`Proposition inconnue : ${id}.`);
  const detail = await proposalDetail(db.pool, await db.rulesOf(rows[0].project), id);
  return {
    ...proposalOut(rows[0]),
    variables: (detail.variables ?? {}) as Record<string, unknown>,
    deviations: detail.deviations as Record<string, unknown>[],
    steps: detail.steps as Record<string, unknown>[],
  };
}
