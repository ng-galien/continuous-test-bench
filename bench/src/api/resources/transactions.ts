import { loadProject } from '../../config.ts';
import type { ApiDb } from '../db.ts';
import { ApiError, invalidParameter, notFound } from '../errors.ts';
import { requireWriter } from '../write.ts';
import {
  activeTxForProject,
  activeTxStates,
  commitTransaction,
  formatTx,
  listTransactions,
  txById,
  txNotMigrated,
  txOperations,
  txReady,
  txStates,
} from '../../workspace-tx.ts';

/** Lecture des transactions séquentielles de workspace pour l'API HTTP et l'uplink JSON-RPC. */

async function registeredProject(db: ApiDb, name: string): Promise<{ id: number; name: string }> {
  const { rows } = await db.pool.query<{ id: number; name: string }>('select id, name from project where name = $1', [name]);
  if (!rows[0]) throw notFound(`Projet inconnu : ${name}.`);
  return rows[0];
}

async function ensureReady(db: ApiDb) {
  if (!(await txReady(db.pool))) throw new ApiError('refused', txNotMigrated);
}

/** Transaction active du projet (ou transaction désignée par txId) avec son bilan annoncé vs écrit et ses opérations. */
export async function apiTxStatus(db: ApiDb, projectName: string, txId?: number | null) {
  await ensureReady(db);
  const project = await registeredProject(db, projectName);
  const tx = txId !== undefined && txId !== null ? await txById(db.pool, txId) : await activeTxForProject(db.pool, project.id);
  if (tx && tx.projectId !== project.id) {
    throw notFound(`Transaction #${tx.id} introuvable dans le projet ${project.name}.`);
  }
  if (!tx) {
    if (txId !== undefined && txId !== null) throw notFound(`Transaction inconnue : #${txId}.`);
    const recent = await listTransactions(db.pool, project.id, { limit: 1 });
    return { project: project.name, active: null, latest: recent[0] ?? null };
  }
  const ops = await txOperations(db.pool, tx.id);
  const formatted = formatTx(tx, ops);
  return {
    project: project.name,
    active: activeTxStates.includes(tx.state) ? formatted : null,
    transaction: formatted,
  };
}

/** Liste des transactions d'un projet (les plus récentes d'abord). */
export async function apiTxList(db: ApiDb, projectName: string, filter: { state?: string | null; limit?: number | null } = {}) {
  await ensureReady(db);
  const project = await registeredProject(db, projectName);
  if (filter.state && !(txStates as readonly string[]).includes(filter.state)) {
    throw invalidParameter(`state : valeurs attendues parmi ${txStates.join(', ')}.`);
  }
  const limit = filter.limit ?? 20;
  if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
    throw invalidParameter('limit : entier de 1 à 200 attendu.');
  }
  const items = await listTransactions(db.pool, project.id, { state: filter.state, limit });
  return { project: project.name, items };
}

/** Lecture directe d'une transaction par identifiant avec son journal d'opérations. */
export async function apiTxById(db: ApiDb, id: number) {
  await ensureReady(db);
  const tx = await txById(db.pool, id);
  if (!tx) throw notFound(`Transaction inconnue : #${id}.`);
  const ops = await txOperations(db.pool, tx.id);
  return formatTx(tx, ops);
}

/** Commite sur trunk une transaction acceptée après revue distincte, à la demande d'un opérateur autorisé (uplink). */
export async function apiTxCommit(
  db: ApiDb,
  projectName: string,
  input: { tx?: number; message?: string; by?: string } = {},
) {
  await ensureReady(db);
  const writer = requireWriter(db.writer);
  const { rows } = await writer.query<{ id: number; name: string; dir: string | null }>(
    'select id, name, dir from project where name = $1',
    [projectName],
  );
  const row = rows[0];
  if (!row) throw notFound(`Projet inconnu : ${projectName}.`);
  if (!row.dir) throw new ApiError('refused', `Projet ${projectName} sans dossier de travail enregistré.`);
  const contract = loadProject(row.dir);
  return commitTransaction(
    { id: row.id, name: row.name, contract, pool: writer },
    { agent: input.by?.trim() || 'operator', role: 'operator', missionId: null },
    { tx: input.tx, message: input.message },
  );
}
