import type pg from 'pg';
import { listJudgments, openJudgments, pendingStates, type Judgment } from '../judgment.ts';
import { judgmentLine, openText } from '../judgment-text.ts';

/** Jugements à traiter d'un jeu, ouverts et corrigés à revérifier : ceux qu'un point de son contrat mesure, et ceux de l'unité dont les parcours ouvrent sa page. */
export async function gameJudgments(db: Pick<pg.Pool, 'query'>, game: string, url: string): Promise<Judgment[]> {
  const page = new URL(url).pathname;
  const { rows } = await db.query<{ id: number }>(
    `select g.id from judgment g
      where g.status = any($1::text[])
        and (starts_with(g.measured_by, 'point:' || $2 || '/')
             or exists (select 1 from journey j where j.project_id = g.project_id and (j.id = g.journey_id or j.unit_id = g.unit_id)
                         and split_part(split_part(j.definition->'actions'->0->>'goto', '?', 1), '#', 1) = $3 and $3 <> '/'))`,
    [pendingStates, game, page],
  );
  return rows.length ? listJudgments(db, { ids: rows.map((row) => row.id) }) : [];
}

export const gameJudgmentsText = (judgments: Judgment[]): string =>
  [`Jugements : ${openText(openJudgments(judgments))}`, ...judgments.map((g) => `  ${judgmentLine(g)}`)].join('\n');
