import { all } from './db.ts';
import type { Project } from './project.ts';
import { otelServiceName } from './settings/contract.ts';

export type RelatedJourney = { journey: string; owner: Project; why: string; renewAccount?: string };

/** Un passage est établi par l'origine d'une requête ou par la trace reçue d'un serveur du produit. */
export async function relatedJourneys(changed: Project): Promise<RelatedJourney[]> {
  if (changed.shared.projects.size < 2) return [];
  const origin = new URL(changed.contract.baseUrl).origin;
  const service = otelServiceName(changed.contract);
  const dependencies = await all<{ journey: string; project: string; account: string | null; login: boolean }>(
    changed.pool,
    `select j.name as journey, pr.name as project, j.account, evidence.login
      from product_project own
      join product p on p.id = own.product_id and p.retired_at is null
      join product_project other on other.product_id = p.id and other.project_id <> own.project_id
      join project pr on pr.id = other.project_id and pr.retired_at is null
      join journey j on j.project_id = pr.id
      join reference r on r.journey_id = j.id and r.replaced_at is null
      left join lateral (
        select cap.capture_id from run cap where cap.reference_id = r.id order by cap.id desc limit 1
      ) last_run on true
      left join lateral (
        select e.detail from loop_event e
          where e.project_id = pr.id and e.kind = 'account-session' and e.detail->>'account' = j.account
          order by e.id desc limit 1
      ) session on j.account is not null
      cross join lateral (
        select coalesce(session.detail->'origins' ? $2, false) or exists (
          select 1 from span t where t.trace_id = session.detail->>'traceId' and t.source = 'server' and t.service = $3
        ) as login
      ) evidence
      where own.project_id = $1 and (evidence.login or exists (
        select 1 from capture_step st
          where st.capture_id in (r.capture_id, r.selection_capture_id, last_run.capture_id)
          and (exists (
            select 1 from span t where t.trace_id = st.trace_id and t.source = 'server' and t.service = $3
          ) or exists (
            select 1 from jsonb_array_elements(st.measures->'network') req where req->>'origin' = $2
          ))
      ))
      order by j.name`,
    [changed.id, origin, service],
  );
  const related: RelatedJourney[] = [];
  for (const row of dependencies) {
    const owner = changed.shared.projects.get(row.project);
    if (!owner) continue;
    const why = row.login ? `${changed.name} atteint par la connexion du compte ${row.account}` : `${changed.name} observé dans les pas du parcours`;
    related.push({ journey: row.journey, owner, why, ...(row.login && row.account ? { renewAccount: row.account } : {}) });
  }
  return related;
}
