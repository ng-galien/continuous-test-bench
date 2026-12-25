import type pg from 'pg';
import { BenchError } from './common.ts';
import { describeAction, type Action } from './driver.ts';

/** Écrans d'une proposition : ceux de son enregistrement, ou du rejeu qu'elle propose, gardés jusqu'à sa décision. */

type Reader = Pick<pg.Pool, 'query'>;
export type ProposalScreen = { step: number; label: string; jpeg: Buffer; width: number; height: number };
export type ProposalScreens = { proposal: number; journey: string; project: string; steps: number; screens: ProposalScreen[] };

export async function proposalScreens(db: Reader, proposal: number): Promise<ProposalScreens> {
  const { rows: [head] } = await db.query<{ capture_id: number; journey_name: string; project: string; status: string; step_labels: (string | null)[] | null }>(
    'select p.capture_id, p.journey_name, x.name as project, p.status, p.step_labels from proposal p join project x on x.id = p.project_id where p.id = $1', [proposal]);
  if (!head) throw new BenchError(`Proposition inconnue : ${proposal}.`);
  const { rows } = await db.query<{ ordinal: number; action: Action; jpeg: Buffer | null; width: number; height: number }>(
    `select c.ordinal, c.action, s.jpeg, s.width, s.height from capture_step c
       left join step_screen s on s.capture_id = c.capture_id and s.ordinal = c.ordinal
      where c.capture_id = $1 and c.ordinal > 0 order by c.ordinal`, [head.capture_id]);
  const screens = rows.flatMap(({ ordinal, action, jpeg, width, height }) => (jpeg ? [{ step: ordinal, label: head.step_labels?.[ordinal - 1] ?? describeAction(action), jpeg, width, height }] : []));
  if (!screens.length) {
    const why = head.status === 'pending' ? "enregistrée avant que le banc ne garde ces écrans, ou parcours sans page" : 'le banc les garde jusqu’à la décision ; ensuite, ctb run <rejeu> --screen <pas>';
    throw new BenchError(`Proposition ${proposal} (${head.journey_name}) : aucun écran ; ${why}.`);
  }
  return { proposal, journey: head.journey_name, project: head.project, steps: rows.length, screens };
}

/** Retire les écrans des enregistrements finis qu'aucune proposition en attente ne montre plus. */
export async function dropDecidedScreens(db: Reader): Promise<void> {
  await db.query(
    `delete from step_screen s using capture k
      where k.id = s.capture_id and k.origin = 'session' and k.finished_at is not null
        and not exists (select 1 from proposal p where p.capture_id = k.id and p.status = 'pending')`);
}
