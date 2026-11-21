import { execFileSync } from 'node:child_process';
import { root } from './config.ts';
import { all, one } from './db.ts';
import type pg from 'pg';
import { BenchError, insertEvent } from './common.ts';

export function resolveCommit(ref: string, cwd = root): string | undefined {
  if (!/^[0-9a-f]{4,40}$/i.test(ref)) return undefined;
  try {
    return execFileSync('git', ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() || undefined;
  } catch {
    return undefined;
  }
}

export async function feedback(
  pool: pg.Pool,
  input: { agent: string; nature: string; text: string; about?: string; delayMs?: number; source?: 'agent' | 'humain'; project?: number | null },
) {
  const natures = ['lent', 'pénible', 'ambigu', 'manquant', 'utile'];
  if (!input.agent?.trim()) throw new BenchError('Le nom de l\'agent est obligatoire.');
  if (!natures.includes(input.nature)) throw new BenchError(`Nature attendue : ${natures.join(', ')}.`);
  if (!input.text?.trim()) throw new BenchError('Le texte du retour est obligatoire.');
  const row = await one<{ id: number; at: Date }>(
    pool,
    'insert into feedback (agent, nature, text, about, delay_ms, status, source, project_id) values ($1, $2, $3, $4, $5, $6, $7, $8) returning id, at',
    [input.agent.trim(), input.nature, input.text.trim(), input.about ?? null, input.delayMs ?? null, input.nature === 'utile' ? null : 'ouvert', input.source ?? 'agent', input.project ?? null],
  );
  await insertEvent(pool, input.project ?? null, 'feedback', { actor: input.agent, detail: { feedback: row!.id, nature: input.nature } });
  return { feedback: row!.id, at: row!.at };
}

export async function settleFeedback(pool: pg.Pool, input: { feedback: number; status: string; commit?: string; reason?: string; by: string }) {
  const statuses = ['ouvert', 'corrigé', 'non retenu'];
  if (!statuses.includes(input.status)) throw new BenchError(`État attendu : ${statuses.join(', ')}.`);
  if (!input.by?.trim()) throw new BenchError('Le nom de qui consigne la suite est obligatoire (by).');
  const current = await one<{ nature: string; project_id: number | null }>(pool, 'select nature, project_id from feedback where id = $1', [input.feedback]);
  if (!current) throw new BenchError(`Aucun retour ${input.feedback}.`);
  if (current.nature === 'utile' && input.status !== 'corrigé')
    throw new BenchError(`Le retour ${input.feedback} est un retour utile : il n'attend pas de suite ; seule la suite corrigé, avec son commit, consigne une suggestion qu'il portait.`);
  let commit: string | null = null;
  if (input.status === 'corrigé') {
    if (!input.commit?.trim()) throw new BenchError('Un retour corrigé porte le commit qui le corrige (commit).');
    commit = resolveCommit(input.commit.trim()) ?? null;
    if (!commit) throw new BenchError(`Le commit ${input.commit} est inconnu du dépôt.`);
  } else if (input.commit) throw new BenchError('Seul un retour corrigé porte un commit.');
  if (input.status === 'non retenu' && !input.reason?.trim()) throw new BenchError('Un retour non retenu porte sa raison (reason).');
  const row = await one(
    pool,
    `update feedback set status = $2, fix_commit = $3, reason = $4, settled_by = $5, settled_at = now() where id = $1
     returning id, nature, status, fix_commit as commit, reason, settled_by as by, settled_at as at`,
    [input.feedback, input.status, commit, input.reason?.trim() || null, input.by.trim()],
  );
  await insertEvent(pool, current.project_id, 'feedback-follow-up', {
    actor: input.by.trim(),
    detail: { feedback: input.feedback, status: input.status, ...(commit ? { commit } : {}), ...(input.reason?.trim() ? { reason: input.reason.trim() } : {}) },
  });
  return row;
}

/** Retire un retour déposé pour un essai, avec ses événements ; seul son auteur le retire. */
export async function withdrawFeedback(pool: pg.Pool, input: { feedback: number; by: string }) {
  if (!input.by?.trim()) throw new BenchError('Le nom de qui retire le retour est obligatoire (by).');
  const current = await one<{ agent: string }>(pool, 'select agent from feedback where id = $1', [input.feedback]);
  if (!current) throw new BenchError(`Aucun retour ${input.feedback}.`);
  if (current.agent !== input.by.trim()) throw new BenchError(`Le retour ${input.feedback} est de ${current.agent} : seul son auteur le retire.`);
  const events = await pool.query(
    "delete from loop_event where kind in ('feedback', 'feedback-follow-up') and (detail->>'feedback')::int = $1",
    [input.feedback],
  );
  await pool.query('delete from feedback where id = $1', [input.feedback]);
  return { feedback: input.feedback, withdrawn: true, events: events.rowCount };
}

export async function listFeedback(pool: pg.Pool, filter: { status?: string } = {}) {
  return all(
    pool,
    `select f.id, f.at, f.agent, p.name as project, f.source, f.nature, f.text, f.about, f.delay_ms, f.status, f.fix_commit as commit, f.reason, f.settled_by, f.settled_at
       from feedback f left join project p on p.id = f.project_id
      where $1::text is null or f.status = $1 order by f.id`,
    [filter.status ?? null],
  );
}
