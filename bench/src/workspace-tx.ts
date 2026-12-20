import fs from 'node:fs';
import path from 'node:path';
import type pg from 'pg';
import { BenchError, insertEvent } from './common.ts';
import type { Contract } from './config.ts';
import { all, one } from './db.ts';
import type { Role } from './missions.ts';
import * as repository from './repository.ts';
import {
  commitWorkspaceState,
  compareFiles,
  layoutOf,
  observeWorkspaceState,
  skipWorktreePaths,
  stateRow,
  workingWorkspaceState,
  type StateFile,
} from './states.ts';
import { isGitInternalPath, isSecretWorkspacePath } from './workspace-ignore.ts';

/**
 * Transactions séquentielles de workspace sur tronc unique (trunk + promotion fast-forward vers main).
 * Une seule transaction active par projet à la fois ; chaque transition garde la cohérence Git et journalise ses actes.
 */

export const txStates = ['open', 'reviewing', 'accepted', 'changes_required', 'committed', 'rolled_back', 'expired'] as const;
export type TxState = (typeof txStates)[number];
export const activeTxStates: readonly TxState[] = ['open', 'reviewing', 'accepted', 'changes_required'];
export const writableTxStates: readonly TxState[] = ['open', 'changes_required'];

export type TxCaller = {
  agent: string;
  role: Role | 'operator';
  missionId: number | null;
};

export type TxProject = {
  id: number;
  name: string;
  contract: Contract;
  pool: pg.Pool;
};

export type AnnouncedVsWritten = {
  declaredScope: string[];
  added: string[];
  removed: string[];
  modified: string[];
  written: string[];
  inScope: string[];
  outOfScope: string[];
  untouchedDeclared: string[];
  untracked: string[];
};

export type TxOpRow = {
  id: number;
  txId: number;
  kind: string;
  actor: string;
  missionId: number | null;
  detail: Record<string, unknown>;
  beforeState: string | null;
  afterState: string | null;
  createdAt: Date;
};

export type TxRow = {
  id: number;
  projectId: number;
  project: string;
  taskRef: string;
  declaredScope: string[];
  state: TxState;
  baseState: string;
  baseCommit: string;
  baseBranch: string;
  currentState: string;
  candidateState: string | null;
  holderAgent: string;
  holderMissionId: number | null;
  writerClosedAt: Date | null;
  reviewVerdict: 'accept' | 'changes_required' | null;
  reviewState: string | null;
  reviewedBy: string | null;
  reviewedMissionId: number | null;
  reviewReason: string | null;
  reviewedAt: Date | null;
  announcedVsWritten: AnnouncedVsWritten | null;
  commitSha: string | null;
  commitTree: string | null;
  commitMessage: string | null;
  committedAt: Date | null;
  rolledBackAt: Date | null;
  rollbackReason: string | null;
  promotedAt: Date | null;
  promotedBranch: string | null;
  promotedBy: string | null;
  promotedCommit: string | null;
  pushedRemote: string | null;
  expiresAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
};

export const defaultTxTtlMs = 30 * 60 * 1000;
export const txNotMigrated = 'La table workspace_tx manque : appliquez bench/sql/migrations/0090-workspace-transactions.sql à la base du banc.';

const selectTx = `
  select t.id, t.project_id as "projectId", p.name as project, t.task_ref as "taskRef",
         t.declared_scope as "declaredScope", t.state, t.base_state as "baseState",
         t.base_commit as "baseCommit", t.base_branch as "baseBranch",
         t.current_state as "currentState", t.candidate_state as "candidateState",
         t.holder_agent as "holderAgent", t.holder_mission_id as "holderMissionId",
         t.writer_closed_at as "writerClosedAt", t.review_verdict as "reviewVerdict",
         t.review_state as "reviewState", t.reviewed_by as "reviewedBy",
         t.reviewed_mission_id as "reviewedMissionId", t.review_reason as "reviewReason",
         t.reviewed_at as "reviewedAt", t.announced_vs_written as "announcedVsWritten",
         t.commit_sha as "commitSha", t.commit_tree as "commitTree",
         t.commit_message as "commitMessage", t.committed_at as "committedAt",
         t.rolled_back_at as "rolledBackAt", t.rollback_reason as "rollbackReason",
         t.promoted_at as "promotedAt", t.promoted_branch as "promotedBranch",
         t.promoted_by as "promotedBy", t.promoted_commit as "promotedCommit",
         t.pushed_remote as "pushedRemote", t.expires_at as "expiresAt",
         t.created_at as "createdAt", t.updated_at as "updatedAt"
    from workspace_tx t
    join project p on p.id = t.project_id`;

const selectOp = `
  select id, tx_id as "txId", kind, actor, mission_id as "missionId", detail,
         before_state as "beforeState", after_state as "afterState", created_at as "createdAt"
    from workspace_tx_op`;

const branchPattern = /^[A-Za-z0-9][A-Za-z0-9._\/-]{0,127}$/;
const remotePattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const hexStatePattern = /^[0-9a-f]{7,64}$/i;

export async function txReady(pool: pg.Pool): Promise<boolean> {
  const row = await one<{ ready: boolean }>(
    pool,
    `select to_regclass('public.workspace_tx') is not null and to_regclass('public.workspace_tx_op') is not null as ready`,
  );
  return Boolean(row?.ready);
}

async function requireTxReady(pool: pg.Pool): Promise<void> {
  if (!(await txReady(pool))) throw new BenchError(txNotMigrated);
}

/** Normalise un chemin relatif au dossier du projet ; refuse traversée, chemin absolu, octet nul et segment .git. */
export function normalizeWorkspacePath(raw: string): string {
  if (typeof raw !== 'string' || !raw.trim()) throw new BenchError('Chemin relatif au projet attendu.');
  if (raw.includes('\0') || raw.includes('\\')) throw new BenchError(`Chemin interdit : ${raw}.`);
  const trimmed = raw.trim().replace(/\/+$/, '');
  if (!trimmed || trimmed.startsWith('/')) throw new BenchError(`Chemin relatif au projet attendu : ${raw}.`);
  const segments = trimmed.split('/');
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..') throw new BenchError(`Traversée hors du projet interdite : ${raw}.`);
    if (seg.toLowerCase() === '.git') throw new BenchError('Accès au dossier .git interdit.');
  }
  return segments.join('/');
}

/** Chemin relatif du fichier de secrets déclaré dans le contrat du projet, ou null. */
export function secretsRelPath(contract: Pick<Contract, 'dir' | 'secrets'>): string | null {
  if (!contract.secrets) return null;
  const rel = path.relative(contract.dir, contract.secrets).split(path.sep).join('/');
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
  return rel;
}

function stripPrefix(repoRel: string, prefix: string): string | null {
  if (!prefix) return repoRel;
  if (!repoRel.startsWith(prefix + '/')) return null;
  return repoRel.slice(prefix.length + 1);
}

function matchesScope(filePath: string, scopeEntry: string): boolean {
  return filePath === scopeEntry || filePath.startsWith(scopeEntry + '/');
}

function assertRole(caller: TxCaller, allowedRoles: readonly (Role | 'operator')[], action: string): void {
  if (!allowedRoles.includes(caller.role)) {
    throw new BenchError(`${action} : refusé pour le rôle ${caller.role}.`);
  }
}

function assertBranchName(name: string, label: string): string {
  const clean = name.trim();
  if (!branchPattern.test(clean) || clean.includes('..') || clean.endsWith('/') || clean.endsWith('.lock')) {
    throw new BenchError(`${label} invalide : ${name}.`);
  }
  return clean;
}

function assertRemoteName(name: string): string {
  const clean = name.trim();
  if (!remotePattern.test(clean)) throw new BenchError(`Nom de remote invalide : ${name}.`);
  return clean;
}

/** Formate une transaction pour les réponses MCP et API. */
export function formatTx(tx: TxRow, operations?: TxOpRow[]) {
  return {
    id: tx.id,
    project: tx.project,
    taskRef: tx.taskRef,
    state: tx.state,
    baseState: tx.baseState,
    currentState: tx.currentState,
    candidateState: tx.candidateState,
    baseCommit: tx.baseCommit,
    baseBranch: tx.baseBranch,
    holder: { agent: tx.holderAgent, mission: tx.holderMissionId },
    declaredScope: tx.declaredScope,
    writerClosedAt: tx.writerClosedAt ? new Date(tx.writerClosedAt).toISOString() : null,
    announcedVsWritten: tx.announcedVsWritten,
    review: tx.reviewVerdict
      ? {
          verdict: tx.reviewVerdict,
          state: tx.reviewState,
          by: tx.reviewedBy,
          mission: tx.reviewedMissionId,
          reason: tx.reviewReason,
          at: tx.reviewedAt ? new Date(tx.reviewedAt).toISOString() : null,
        }
      : null,
    commit: tx.commitSha
      ? {
          sha: tx.commitSha,
          tree: tx.commitTree,
          message: tx.commitMessage,
          at: tx.committedAt ? new Date(tx.committedAt).toISOString() : null,
        }
      : null,
    rollback: tx.rolledBackAt
      ? {
          at: new Date(tx.rolledBackAt).toISOString(),
          reason: tx.rollbackReason,
        }
      : null,
    promotion: tx.promotedAt
      ? {
          branch: tx.promotedBranch,
          commit: tx.promotedCommit,
          by: tx.promotedBy,
          remote: tx.pushedRemote,
          at: new Date(tx.promotedAt).toISOString(),
        }
      : null,
    expiresAt: tx.expiresAt ? new Date(tx.expiresAt).toISOString() : null,
    createdAt: new Date(tx.createdAt).toISOString(),
    updatedAt: new Date(tx.updatedAt).toISOString(),
    ...(operations
      ? {
          operations: operations.map((op) => ({
            id: op.id,
            kind: op.kind,
            actor: op.actor,
            mission: op.missionId,
            detail: op.detail,
            beforeState: op.beforeState,
            afterState: op.afterState,
            at: new Date(op.createdAt).toISOString(),
          })),
        }
      : {}),
  };
}

export async function txById(pool: pg.Pool, id: number): Promise<TxRow | undefined> {
  return one<TxRow>(pool, `${selectTx} where t.id = $1`, [id]);
}

export async function activeTxForProject(pool: pg.Pool, projectId: number): Promise<TxRow | undefined> {
  return one<TxRow>(pool, `${selectTx} where t.project_id = $1 and t.state = any($2)`, [projectId, activeTxStates]);
}

export async function txOperations(pool: pg.Pool, txId: number, limit = 100): Promise<TxOpRow[]> {
  const rows = await all<TxOpRow>(pool, `${selectOp} where tx_id = $1 order by id desc limit $2`, [txId, limit]);
  return rows.reverse();
}

export async function recordTxOp(
  pool: pg.Pool,
  txId: number,
  kind: string,
  caller: TxCaller,
  detail: Record<string, unknown>,
  beforeState: string | null,
  afterState: string | null,
): Promise<void> {
  await pool.query(
    `insert into workspace_tx_op (tx_id, kind, actor, mission_id, detail, before_state, after_state)
     values ($1, $2, $3, $4, $5, $6, $7)`,
    [txId, kind, caller.agent, caller.missionId, JSON.stringify(detail), beforeState, afterState],
  );
}

/** Parse `git status --porcelain -z --untracked-files=all -- .` pour le dossier du projet. */
async function gitProjectStatus(dir: string, prefix: string, secretsRel: string | null): Promise<{
  unmerged: string[];
  untracked: string[];
  added: string[];
  modified: string[];
  removed: string[];
  allEntries: string[];
}> {
  const unmergedRaw = await repository.git(dir, ['diff', '--name-only', '--diff-filter=U', '--', '.']).catch(() => '');
  const unmerged = unmergedRaw
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .map((p) => stripPrefix(p, prefix) ?? p);

  const raw = await repository.git(dir, ['status', '--porcelain', '-z', '--untracked-files=all', '--', '.']);
  const tokens = raw.split('\0');
  const untracked: string[] = [];
  const added: string[] = [];
  const modified: string[] = [];
  const removed: string[] = [];
  const allEntries: string[] = [];

  for (let i = 0; i < tokens.length; i++) {
    const entry = tokens[i];
    if (!entry || entry.length < 4) continue;
    const xy = entry.slice(0, 2);
    const repoPath = entry.slice(3);
    // Pour les renommages / copies en -z, le chemin source suit immédiatement.
    let oldRepoPath: string | null = null;
    if (xy[0] === 'R' || xy[0] === 'C' || xy[1] === 'R' || xy[1] === 'C') {
      oldRepoPath = tokens[i + 1] ?? null;
      i++;
    }
    const rel = stripPrefix(repoPath, prefix);
    if (!rel) continue;
    if (secretsRel && rel.toLowerCase() === secretsRel.toLowerCase()) continue;
    allEntries.push(rel);
    if (xy === '??') {
      untracked.push(rel);
    } else if (xy.includes('U') || xy === 'AA' || xy === 'DD') {
      if (!unmerged.includes(rel)) unmerged.push(rel);
    } else if (xy.includes('D')) {
      removed.push(rel);
    } else if (xy[0] === 'A' || xy[1] === 'A') {
      added.push(rel);
    } else if (xy[0] === 'R' || xy[1] === 'R') {
      added.push(rel);
      if (oldRepoPath) {
        const oldRel = stripPrefix(oldRepoPath, prefix);
        if (oldRel) removed.push(oldRel);
      }
    } else {
      modified.push(rel);
    }
  }
  return {
    unmerged: [...new Set(unmerged)].sort(),
    untracked: [...new Set(untracked)].sort(),
    added: [...new Set(added)].sort(),
    modified: [...new Set(modified)].sort(),
    removed: [...new Set(removed)].sort(),
    allEntries: [...new Set(allEntries)].sort(),
  };
}

function computeAnnouncedVsWritten(
  declaredScope: string[],
  baseFiles: Pick<StateFile, 'path' | 'mode' | 'blob'>[],
  candidateFiles: Pick<StateFile, 'path' | 'mode' | 'blob'>[],
  prefix: string,
  gitStatus: { added: string[]; modified: string[]; removed: string[]; untracked: string[] },
  sourceUntracked: string[],
): AnnouncedVsWritten {
  const diff = compareFiles(baseFiles, candidateFiles);
  const toRel = (p: string) => stripPrefix(p, prefix) ?? p;

  const addedSet = new Set([...diff.added.map(toRel), ...gitStatus.added, ...gitStatus.untracked]);
  const removedSet = new Set([...diff.removed.map(toRel), ...gitStatus.removed]);
  const modifiedSet = new Set([...diff.modified.map(toRel), ...gitStatus.modified]);
  // Un fichier ajouté ou supprimé n'est pas répété dans modified.
  for (const a of addedSet) modifiedSet.delete(a);
  for (const r of removedSet) modifiedSet.delete(r);

  const added = [...addedSet].sort();
  const removed = [...removedSet].sort();
  const modified = [...modifiedSet].sort();
  const written = [...new Set([...added, ...modified, ...removed])].sort();
  const untracked = [...new Set([...gitStatus.untracked, ...sourceUntracked.map(toRel)])].sort();

  const inScope = declaredScope.length ? written.filter((w) => declaredScope.some((s) => matchesScope(w, s))) : [...written];
  const outOfScope = declaredScope.length ? written.filter((w) => !declaredScope.some((s) => matchesScope(w, s))) : [];
  const untouchedDeclared = declaredScope.filter((s) => !written.some((w) => matchesScope(w, s)));

  return {
    declaredScope: [...declaredScope],
    added,
    removed,
    modified,
    written,
    inScope,
    outOfScope,
    untouchedDeclared,
    untracked,
  };
}

/** Ouvre une transaction séquentielle exclusive sur le projet : capture S0 et verrouille la file écrivaine. */
export async function openTransaction(
  project: TxProject,
  caller: TxCaller,
  input: { taskRef: string; scope?: string[]; ttlMs?: number; branch?: string },
) {
  await requireTxReady(project.pool);
  assertRole(caller, ['coder', 'operator'], 'tx_open');
  if (!caller.agent?.trim()) throw new BenchError('tx_open : agent obligatoire.');
  const taskRef = input.taskRef?.trim();
  if (!taskRef) throw new BenchError('tx_open : taskRef obligatoire.');
  const scope = [...new Set((input.scope ?? []).map((s) => normalizeWorkspacePath(s)))].sort();
  const ttlMs = input.ttlMs ?? defaultTxTtlMs;
  if (!(ttlMs > 0)) throw new BenchError('tx_open : ttlMs doit être strictement positif.');
  const expectedBranch = assertBranchName(input.branch ?? 'trunk', 'branche');

  const existing = await activeTxForProject(project.pool, project.id);
  if (existing) {
    throw new BenchError(
      `Une transaction est déjà active sur ${project.name} : #${existing.id} (état ${existing.state}, détenue par ${existing.holderAgent}, tâche ${existing.taskRef}). Attendez sa clôture (tx_commit ou tx_rollback).`,
    );
  }

  const repo = await repository.repositoryOf(project.contract.dir);
  if (!repo) throw new BenchError(`tx_open : le projet ${project.name} n'est pas dans un dépôt Git.`);
  const view = await repository.observeRepository(project.contract.dir);
  if (!view.repository || !view.commit) throw new BenchError(`tx_open : dépôt Git sans commit courant pour ${project.name}.`);
  if (view.branch !== expectedBranch) {
    throw new BenchError(`tx_open : branche attendue « ${expectedBranch} », branche courante « ${view.branch ?? 'tête détachée'} ».`);
  }
  const status = await gitProjectStatus(project.contract.dir, repo.prefix, secretsRelPath(project.contract));
  if (status.unmerged.length) {
    throw new BenchError(`tx_open : conflits Git en cours dans ${project.name} : ${status.unmerged.join(', ')}.`);
  }
  if (!view.clean) {
    throw new BenchError(`tx_open : le dossier de travail de ${project.name} n'est pas propre (${status.allEntries.join(', ') || 'modifications en attente'}).`);
  }

  const base = await observeWorkspaceState(project);
  const headDelivered = await commitWorkspaceState(project.contract, repo, view.commit);
  if (headDelivered.state !== base.state) {
    throw new BenchError(`tx_open : l'état du dossier (${base.state.slice(0, 12)}) diffère du commit HEAD (${headDelivered.state.slice(0, 12)}).`);
  }

  let row: { id: number } | undefined;
  try {
    row = await one<{ id: number }>(
      project.pool,
      `insert into workspace_tx (
         project_id, task_ref, declared_scope, state, base_state, base_commit, base_branch,
         current_state, holder_agent, holder_mission_id, expires_at
       ) values ($1, $2, $3, 'open', $4, $5, $6, $4, $7, $8, now() + ($9::bigint * interval '1 millisecond'))
       returning id`,
      [project.id, taskRef, JSON.stringify(scope), base.state, view.commit, view.branch, caller.agent.trim(), caller.missionId, ttlMs],
    );
  } catch (error: any) {
    if (error?.code === '23505') {
      const active = await activeTxForProject(project.pool, project.id);
      throw new BenchError(
        active
          ? `Une transaction est déjà active sur ${project.name} : #${active.id} (état ${active.state}, détenue par ${active.holderAgent}, tâche ${active.taskRef}).`
          : `Une transaction est déjà active sur ${project.name}.`,
      );
    }
    throw error;
  }

  const txId = row!.id;
  await recordTxOp(project.pool, txId, 'open', caller, { taskRef, scope, branch: view.branch, baseCommit: view.commit }, base.state, base.state);
  await insertEvent(project.pool, project.id, 'tx-opened', {
    actor: caller.agent,
    mission: caller.missionId ?? undefined,
    detail: { tx: txId, taskRef, baseState: base.state, baseCommit: view.commit, branch: view.branch, scope },
  });
  return formatTx((await txById(project.pool, txId))!, await txOperations(project.pool, txId));
}

/**
 * Vérifie qu'un chemin du workspace peut être écrit dans la transaction :
 * - `.git` et les secrets du projet sont toujours interdits ;
 * - si une portée est déclarée (`declaredScope`), le chemin doit y appartenir (sinon étendre via `tx_scope`).
 * Tous les fichiers livrables du projet (code, tests, manifests, configs, CSS, SQL, assets, scripts) sont admis
 * et entrent intégralement dans l'état S1 relu et commité.
 */
export function txPathRefusal(contract: Pick<Contract, 'dir' | 'secrets'>, declaredScope: readonly string[], rel: string): string | null {
  if (isGitInternalPath(rel)) {
    return `${rel} touche le dossier interne .git (interdit)`;
  }
  if (isSecretWorkspacePath(rel, secretsRelPath(contract))) {
    return `${rel} désigne le fichier de secrets du projet (interdit)`;
  }
  if (declaredScope.length && !declaredScope.some((s) => matchesScope(rel, s))) {
    return `${rel} est hors de la portée déclarée (${declaredScope.join(', ')}) : étendez-la par tx_scope ou ctb ws scope`;
  }
  return null;
}

export function assertTxPath(contract: Pick<Contract, 'dir' | 'secrets'>, tx: Pick<TxRow, 'id' | 'declaredScope'>, rel: string, action: string): void {
  const refusal = txPathRefusal(contract, tx.declaredScope, rel);
  if (refusal) throw new BenchError(`${action} : transaction #${tx.id} : ${refusal}.`);
}

/** Étend (ou ajuste) la portée déclarée d'une transaction ; une relecture déjà rendue tombe, l'état candidat n'étant plus celui relu. */
export async function extendTransactionScope(
  project: TxProject,
  caller: TxCaller,
  input: { tx?: number; scope?: string[]; remove?: string[] },
) {
  await requireTxReady(project.pool);
  assertRole(caller, ['coder', 'operator'], 'tx_scope');
  const tx = await resolveTargetTx(project, input.tx);
  const sameHolder =
    caller.missionId !== null
      ? tx.holderMissionId === caller.missionId && tx.holderAgent === caller.agent
      : tx.holderAgent === caller.agent;
  if (!sameHolder) throw new BenchError(`tx_scope : la transaction #${tx.id} est détenue par ${tx.holderAgent}, pas par ${caller.agent}.`);
  if (!writableTxStates.includes(tx.state) && tx.state !== 'reviewing' && tx.state !== 'accepted') {
    throw new BenchError(`tx_scope : impossible dans l'état ${tx.state}.`);
  }
  const added = [...new Set((input.scope ?? []).map((s) => normalizeWorkspacePath(s)))].filter((s) => !tx.declaredScope.includes(s));
  const removed = [...new Set((input.remove ?? []).map((s) => normalizeWorkspacePath(s)))].filter((s) => tx.declaredScope.includes(s));
  if (!added.length && !removed.length) throw new BenchError('tx_scope : aucun changement de portée à appliquer.');
  const removedSet = new Set(removed);
  const scope = [...tx.declaredScope.filter((s) => !removedSet.has(s)), ...added].sort();
  const detail = { added, removed, scope, previousState: tx.state };
  if (typeof (project.pool as any).connect === 'function') {
    const client = await project.pool.connect();
    try {
      await client.query('begin');
      await client.query(
        `update workspace_tx
            set declared_scope = $2, state = 'open', writer_closed_at = null, candidate_state = null,
                review_verdict = null, review_state = null, reviewed_by = null,
                reviewed_mission_id = null, review_reason = null, reviewed_at = null, updated_at = now()
          where id = $1`,
        [tx.id, JSON.stringify(scope)],
      );
      await client.query(
        `insert into workspace_tx_op (tx_id, kind, actor, mission_id, detail, before_state, after_state)
         values ($1, $2, $3, $4, $5, $6, $7)`,
        [tx.id, 'scope', caller.agent, caller.missionId, JSON.stringify(detail), tx.currentState, tx.currentState],
      );
      await client.query('commit');
    } catch (error) {
      await client.query('rollback').catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  } else {
    await project.pool.query(
      `update workspace_tx
          set declared_scope = $2, state = 'open', writer_closed_at = null, candidate_state = null,
              review_verdict = null, review_state = null, reviewed_by = null,
              reviewed_mission_id = null, review_reason = null, reviewed_at = null, updated_at = now()
        where id = $1`,
      [tx.id, JSON.stringify(scope)],
    );
    await recordTxOp(project.pool, tx.id, 'scope', caller, detail, tx.currentState, tx.currentState);
  }
  await insertEvent(project.pool, project.id, 'tx-scope', {
    actor: caller.agent,
    mission: caller.missionId ?? undefined,
    detail: { tx: tx.id, added, removed, scope },
  });
  return formatTx((await txById(project.pool, tx.id))!, await txOperations(project.pool, tx.id));
}

/** Vérifie que l'appelant détient la transaction active ouverte en écriture ; rouvre depuis changes_required si besoin. */
export async function requireWritableTx(project: TxProject, caller: TxCaller, action: string): Promise<TxRow> {
  await requireTxReady(project.pool);
  assertRole(caller, ['coder', 'operator'], action);
  const tx = await activeTxForProject(project.pool, project.id);
  if (!tx) throw new BenchError(`${action} : aucune transaction active sur ${project.name} ; ouvrez-en une par tx_open.`);
  if (tx.expiresAt && new Date(tx.expiresAt).getTime() <= Date.now()) {
    throw new BenchError(`${action} : la transaction #${tx.id} est échue.`);
  }
  const sameHolder =
    caller.missionId !== null
      ? tx.holderMissionId === caller.missionId && tx.holderAgent === caller.agent
      : tx.holderAgent === caller.agent;
  if (!sameHolder) {
    throw new BenchError(`${action} : la transaction #${tx.id} est détenue par ${tx.holderAgent}, pas par ${caller.agent}.`);
  }
  if (!writableTxStates.includes(tx.state) && tx.state !== 'accepted') {
    throw new BenchError(`${action} : l'écriture sur la transaction #${tx.id} est close (état ${tx.state}).`);
  }
  if (tx.state === 'changes_required' || tx.state === 'accepted') {
    const previousState = tx.state;
    await project.pool.query(
      `update workspace_tx
          set state = 'open', writer_closed_at = null, candidate_state = null,
              review_verdict = null, review_state = null, reviewed_by = null,
              reviewed_mission_id = null, review_reason = null, reviewed_at = null,
              updated_at = now()
        where id = $1`,
      [tx.id],
    );
    await insertEvent(project.pool, project.id, 'tx-reopened', {
      actor: caller.agent,
      mission: caller.missionId ?? undefined,
      detail: { tx: tx.id, from: previousState, action },
    });
    return (await txById(project.pool, tx.id))!;
  }
  return tx;
}

/** Capture l'état nommé après une mutation du workspace et l'inscrit dans la transaction et son journal. */
export async function captureTxMutation(
  project: TxProject,
  tx: TxRow,
  caller: TxCaller,
  kind: 'write' | 'edit' | 'delete' | 'move' | 'mkdir' | 'exec',
  detail: Record<string, unknown>,
) {
  const beforeState = tx.currentState;
  const after = await observeWorkspaceState(project);
  await project.pool.query('update workspace_tx set current_state = $2, updated_at = now() where id = $1', [tx.id, after.state]);
  await recordTxOp(project.pool, tx.id, kind, caller, detail, beforeState, after.state);
  return { beforeState, after };
}

/** Lit l'état d'une transaction (active par défaut, ou désignée par son numéro) avec ses opérations optionnelles. */
export async function transactionStatus(project: TxProject, txId?: number, options: { includeOperations?: boolean } = {}) {
  await requireTxReady(project.pool);
  const tx = txId !== undefined ? await txById(project.pool, txId) : await activeTxForProject(project.pool, project.id);
  if (tx && tx.projectId !== project.id) throw new BenchError(`Transaction #${tx.id} : appartient au projet ${tx.project}, pas à ${project.name}.`);
  if (!tx) {
    if (txId !== undefined) throw new BenchError(`Transaction inconnue : #${txId}.`);
    const latest = await one<TxRow>(project.pool, `${selectTx} where t.project_id = $1 order by t.id desc limit 1`, [project.id]);
    return { project: project.name, active: null, latest: latest ? formatTx(latest) : null };
  }
  const ops = options.includeOperations === false ? undefined : await txOperations(project.pool, tx.id);
  const summary = formatTx(tx);
  const detailed = ops ? formatTx(tx, ops) : summary;
  return {
    project: project.name,
    active: activeTxStates.includes(tx.state) ? detailed : null,
    transaction: activeTxStates.includes(tx.state) ? summary : detailed,
  };
}

/** Liste les transactions d'un projet, les plus récentes d'abord. */
export async function listTransactions(pool: pg.Pool, projectId: number, filter: { state?: string | null; limit?: number } = {}) {
  await requireTxReady(pool);
  if (filter.state && !(txStates as readonly string[]).includes(filter.state)) {
    throw new BenchError(`État de transaction inconnu : ${filter.state}. États : ${txStates.join(', ')}.`);
  }
  const limit = Math.min(Math.max(filter.limit ?? 20, 1), 200);
  const rows = await all<TxRow>(
    pool,
    `${selectTx} where t.project_id = $1 and ($2::text is null or t.state = $2) order by t.id desc limit $3`,
    [projectId, filter.state ?? null, limit],
  );
  return rows.map((r) => formatTx(r));
}

async function resolveTargetTx(project: TxProject, txId?: number): Promise<TxRow> {
  const tx = txId !== undefined ? await txById(project.pool, txId) : await activeTxForProject(project.pool, project.id);
  if (!tx) throw new BenchError(txId !== undefined ? `Transaction inconnue : #${txId}.` : `Aucune transaction active sur ${project.name}.`);
  if (tx.projectId !== project.id) throw new BenchError(`Transaction #${tx.id} : appartient au projet ${tx.project}, pas à ${project.name}.`);
  return tx;
}

/** Clôt le droit d'écriture du coder, fige l'état candidat S1 et calcule le bilan annoncé vs écrit. */
export async function finishTransaction(project: TxProject, caller: TxCaller, input: { tx?: number; summary?: string } = {}) {
  await requireTxReady(project.pool);
  assertRole(caller, ['coder', 'operator'], 'tx_finish');
  const tx = await resolveTargetTx(project, input.tx);
  const sameHolder =
    caller.missionId !== null
      ? tx.holderMissionId === caller.missionId && tx.holderAgent === caller.agent
      : tx.holderAgent === caller.agent;
  if (!sameHolder) throw new BenchError(`tx_finish : la transaction #${tx.id} est détenue par ${tx.holderAgent}, pas par ${caller.agent}.`);
  if (!writableTxStates.includes(tx.state)) {
    throw new BenchError(`tx_finish : impossible dans l'état ${tx.state} (attendu : open ou changes_required).`);
  }

  const repo = await repository.repositoryOf(project.contract.dir);
  if (!repo) throw new BenchError(`tx_finish : dépôt Git introuvable pour ${project.name}.`);
  const view = await repository.observeRepository(project.contract.dir);
  if (!view.repository || view.branch !== tx.baseBranch || view.commit !== tx.baseCommit) {
    throw new BenchError(
      `tx_finish : le dépôt a dérivé hors transaction (attendu ${tx.baseBranch}@${tx.baseCommit.slice(0, 12)}, vu ${view.repository ? `${view.branch ?? 'détachée'}@${view.commit?.slice(0, 12)}` : 'aucun'}).`,
    );
  }
  const status = await gitProjectStatus(project.contract.dir, repo.prefix, secretsRelPath(project.contract));
  if (status.unmerged.length) throw new BenchError(`tx_finish : conflits Git en cours : ${status.unmerged.join(', ')}.`);

  const changed = [...new Set([...status.added, ...status.modified, ...status.removed, ...status.untracked])];
  const refused = changed.map((rel) => txPathRefusal(project.contract, tx.declaredScope, rel)).filter((r): r is string => r !== null);
  if (refused.length) {
    throw new BenchError(`tx_finish : la transaction #${tx.id} touche des fichiers que l'état relu ne porterait pas ou que le commit refuserait : ${refused.join(' ; ')}.`);
  }

  const candidate = await observeWorkspaceState(project);
  const baseRow = await stateRow(project.pool, project.id, tx.baseState);
  const announcedVsWritten = computeAnnouncedVsWritten(
    tx.declaredScope,
    baseRow?.files ?? [],
    candidate.files,
    repo.prefix,
    status,
    candidate.untracked,
  );

  await project.pool.query(
    `update workspace_tx
        set state = 'reviewing', current_state = $2, candidate_state = $2,
            writer_closed_at = now(), announced_vs_written = $3,
            review_verdict = null, review_state = null, reviewed_by = null,
            reviewed_mission_id = null, review_reason = null, reviewed_at = null,
            expires_at = greatest(coalesce(expires_at, now()), now() + interval '24 hours'),
            updated_at = now()
      where id = $1`,
    [tx.id, candidate.state, JSON.stringify(announcedVsWritten)],
  );
  await recordTxOp(
    project.pool,
    tx.id,
    'finish',
    caller,
    { summary: input.summary?.trim() || null, announcedVsWritten },
    tx.currentState,
    candidate.state,
  );
  await insertEvent(project.pool, project.id, 'tx-finished', {
    actor: caller.agent,
    mission: caller.missionId ?? undefined,
    detail: { tx: tx.id, baseState: tx.baseState, candidateState: candidate.state, announcedVsWritten },
  });
  return formatTx((await txById(project.pool, tx.id))!, await txOperations(project.pool, tx.id));
}

/** Consigne le verdict d'un relecteur distinct sur l'état candidat exact S1. */
export async function reviewTransaction(
  project: TxProject,
  caller: TxCaller,
  input: { tx?: number; verdict: 'accept' | 'changes_required'; state: string; reason: string },
) {
  await requireTxReady(project.pool);
  assertRole(caller, ['reviewer', 'operator'], 'tx_review');
  if (!caller.agent?.trim()) throw new BenchError('tx_review : nom du relecteur obligatoire.');
  if (input.verdict !== 'accept' && input.verdict !== 'changes_required') {
    throw new BenchError('tx_review : verdict attendu parmi accept ou changes_required.');
  }
  const reason = input.reason?.trim();
  if (!reason) throw new BenchError('tx_review : reason obligatoire.');
  const wantedState = input.state?.trim();
  if (!wantedState || !hexStatePattern.test(wantedState)) {
    throw new BenchError('tx_review : state attendu (empreinte hexadécimale de l\'état candidat S1).');
  }

  const tx = await resolveTargetTx(project, input.tx);
  if (tx.state !== 'reviewing' || !tx.candidateState) {
    throw new BenchError(`tx_review : la transaction #${tx.id} n'est pas en attente de relecture (état ${tx.state}).`);
  }
  if (caller.agent.trim() === tx.holderAgent || (caller.missionId !== null && tx.holderMissionId === caller.missionId)) {
    throw new BenchError(`tx_review : auto-relecture interdite (${caller.agent} est l'auteur de la transaction #${tx.id}).`);
  }
  if (tx.candidateState !== wantedState && !tx.candidateState.startsWith(wantedState.toLowerCase())) {
    throw new BenchError(`tx_review : état revu ${wantedState} différent de l'état candidat ${tx.candidateState}.`);
  }

  const nextState: TxState = input.verdict === 'accept' ? 'accepted' : 'changes_required';
  await project.pool.query(
    `update workspace_tx
        set state = $2, review_verdict = $3, review_state = $4,
            reviewed_by = $5, reviewed_mission_id = $6, review_reason = $7,
            reviewed_at = now(),
            expires_at = greatest(coalesce(expires_at, now()), now() + interval '24 hours'),
            updated_at = now()
      where id = $1`,
    [tx.id, nextState, input.verdict, tx.candidateState, caller.agent.trim(), caller.missionId, reason],
  );
  await recordTxOp(
    project.pool,
    tx.id,
    'review',
    caller,
    { verdict: input.verdict, state: tx.candidateState, reason },
    tx.candidateState,
    tx.candidateState,
  );
  await insertEvent(project.pool, project.id, 'tx-reviewed', {
    actor: caller.agent,
    mission: caller.missionId ?? undefined,
    detail: { tx: tx.id, verdict: input.verdict, state: tx.candidateState, reason },
  });
  return formatTx((await txById(project.pool, tx.id))!, await txOperations(project.pool, tx.id));
}

/** Crée le commit atomique sur trunk après contrôles de cohérence Git, acceptation distincte et vérification tree(HEAD) === S1. */
export async function commitTransaction(project: TxProject, caller: TxCaller, input: { tx?: number; message?: string } = {}) {
  await requireTxReady(project.pool);
  assertRole(caller, ['coder', 'operator'], 'tx_commit');
  const tx = await resolveTargetTx(project, input.tx);
  if (caller.role === 'coder') {
    const sameHolder =
      caller.missionId !== null
        ? tx.holderMissionId === caller.missionId && tx.holderAgent === caller.agent
        : tx.holderAgent === caller.agent;
    if (!sameHolder) throw new BenchError(`tx_commit : la transaction #${tx.id} est détenue par ${tx.holderAgent}, pas par ${caller.agent}.`);
  }
  if (tx.state !== 'accepted' || tx.reviewVerdict !== 'accept' || !tx.candidateState || tx.reviewState !== tx.candidateState) {
    throw new BenchError(`tx_commit : la transaction #${tx.id} requiert l'acceptation d'un relecteur sur l'état candidat exact (état courant : ${tx.state}).`);
  }
  if (!tx.reviewedBy || tx.reviewedBy === tx.holderAgent) {
    throw new BenchError(`tx_commit : un relecteur distinct de l'auteur ${tx.holderAgent} est exigé avant commit.`);
  }

  const repo = await repository.repositoryOf(project.contract.dir);
  if (!repo) throw new BenchError(`tx_commit : dépôt Git introuvable pour ${project.name}.`);
  const view = await repository.observeRepository(project.contract.dir);
  if (!view.repository || view.branch !== tx.baseBranch) {
    throw new BenchError(`tx_commit : branche attendue « ${tx.baseBranch} », branche courante « ${view.repository ? (view.branch ?? 'tête détachée') : 'aucune'} ».`);
  }
  if (view.commit !== tx.baseCommit) {
    throw new BenchError(`tx_commit : HEAD (${view.commit?.slice(0, 12)}) a bougé depuis baseCommit (${tx.baseCommit.slice(0, 12)}).`);
  }

  const status = await gitProjectStatus(project.contract.dir, repo.prefix, secretsRelPath(project.contract));
  if (status.unmerged.length) {
    throw new BenchError(`tx_commit : conflits Git présents : ${status.unmerged.join(', ')}.`);
  }

  const nowObserved = await observeWorkspaceState(project);
  if (nowObserved.state !== tx.candidateState) {
    const candidateRow = await stateRow(project.pool, project.id, tx.candidateState).catch(() => null);
    const drift = candidateRow ? compareFiles(candidateRow.files, nowObserved.files) : null;
    const drifted = drift ? [...drift.added, ...drift.modified, ...drift.removed] : [];
    const detail = drifted.length ? ` (fichiers modifiés/ajoutés : ${drifted.join(', ')})` : '';
    throw new BenchError(
      `tx_commit : le workspace (${nowObserved.state.slice(0, 12)}) a changé après la relecture de S1 (${tx.candidateState.slice(0, 12)})${detail}. Relancez tx_finish et une nouvelle relecture.`,
    );
  }

  // Garde sur les fichiers non suivis :
  // - tout fichier non suivi hors `.git`, secrets, liens symboliques et règles `.gitignore` (déjà filtrées par Git)
  //   est admis s'il appartient à `declaredScope` (ou sans restriction de portée quand `declaredScope` est vide).
  const realRoot = fs.realpathSync(project.contract.dir);
  const unauthorizedUntracked = status.untracked.filter((u) => {
    let norm: string;
    try {
      norm = normalizeWorkspacePath(u);
      const abs = path.join(realRoot, norm);
      const st = fs.lstatSync(abs);
      if (st.isSymbolicLink()) return true;
      assertNotProjectSecret(project.contract, norm, st);
    } catch {
      return true;
    }
    if (tx.declaredScope.length > 0) {
      return !tx.declaredScope.some((s) => matchesScope(norm, s));
    }
    return false;
  });
  if (unauthorizedUntracked.length) {
    throw new BenchError(
      `tx_commit : fichiers non suivis non autorisés dans le workspace : ${unauthorizedUntracked.join(', ')} (aucun fichier untracked oublié ou hors portée déclarée n'est admis au commit).`,
    );
  }
  if (!status.allEntries.length) {
    throw new BenchError(`tx_commit : aucune modification à commiter sur ${project.name}.`);
  }

  await repository.git(project.contract.dir, ['add', '-u', '--', '.']);
  if (status.untracked.length) {
    await repository.git(project.contract.dir, ['add', '--', ...status.untracked]);
  }

  const headline = input.message?.trim() || tx.taskRef;
  const [configuredName, configuredEmail] = await Promise.all([
    repository.git(project.contract.dir, ['config', '--get', 'user.name']).then((s) => s.trim(), () => ''),
    repository.git(project.contract.dir, ['config', '--get', 'user.email']).then((s) => s.trim(), () => ''),
  ]);
  const identityArgs: string[] = [];
  if (!configuredName) identityArgs.push('-c', 'user.name=Developer');
  if (!configuredEmail) identityArgs.push('-c', 'user.email=developer@localhost');
  await repository.git(project.contract.dir, [...identityArgs, 'commit', '-m', headline]);

  const newHead = (await repository.git(project.contract.dir, ['rev-parse', 'HEAD'])).trim();
  const delivered = await commitWorkspaceState(project.contract, repo, newHead);
  const afterView = await repository.observeRepository(project.contract.dir);
  if (delivered.state !== tx.candidateState || !afterView.repository || !afterView.clean) {
    await repository.git(project.contract.dir, ['reset', '--soft', tx.baseCommit]).catch(() => {});
    throw new BenchError(
      `tx_commit : incohérence post-commit (tree(HEAD) = ${delivered.state.slice(0, 12)}, attendu S1 = ${tx.candidateState.slice(0, 12)}, propre = ${afterView.repository ? afterView.clean : false}). Commit annulé.`,
    );
  }

  await project.pool.query(
    `update workspace_tx
        set state = 'committed', commit_sha = $2, commit_tree = $3, commit_message = $4,
            committed_at = now(), updated_at = now()
      where id = $1`,
    [tx.id, newHead, delivered.state, headline],
  );
  await recordTxOp(
    project.pool,
    tx.id,
    'commit',
    caller,
    { commitSha: newHead, commitTree: delivered.state, branch: tx.baseBranch, message: headline },
    tx.candidateState,
    delivered.state,
  );
  await insertEvent(project.pool, project.id, 'tx-committed', {
    actor: caller.agent,
    mission: caller.missionId ?? undefined,
    detail: { tx: tx.id, commitSha: newHead, state: delivered.state, branch: tx.baseBranch, reviewedBy: tx.reviewedBy },
  });
  return {
    ...formatTx((await txById(project.pool, tx.id))!, await txOperations(project.pool, tx.id)),
    treeMatchesCandidate: delivered.state === tx.candidateState,
  };
}

/** Annule une transaction active : archive l'état courant dans refs/ctb/states, restaure S0 proprement et libère la file. */
export async function rollbackTransaction(
  project: TxProject,
  caller: TxCaller,
  input: { tx?: number; reason?: string } = {},
  options: { asExpired?: boolean } = {},
) {
  await requireTxReady(project.pool);
  if (!options.asExpired) {
    assertRole(caller, ['coder', 'maintainer', 'operator'], 'tx_rollback');
  }
  const tx = await resolveTargetTx(project, input.tx);
  if (!activeTxStates.includes(tx.state)) {
    throw new BenchError(`tx_rollback : la transaction #${tx.id} n'est plus active (état ${tx.state}).`);
  }
  if (!options.asExpired && caller.role === 'coder') {
    const sameHolder =
      caller.missionId !== null
        ? tx.holderMissionId === caller.missionId && tx.holderAgent === caller.agent
        : tx.holderAgent === caller.agent;
    if (!sameHolder) throw new BenchError(`tx_rollback : la transaction #${tx.id} est détenue par ${tx.holderAgent}, pas par ${caller.agent}.`);
  }

  const archived = await observeWorkspaceState(project);
  const { repo } = await layoutOf(project.contract);
  if (!repo) throw new BenchError(`tx_rollback : dépôt Git introuvable pour ${project.name}.`);

  // Préserve les fichiers marqués `--skip-worktree` (ex. réécritures Kubernetes de `bench/contract.json`).
  const skippedPaths = [...(await skipWorktreePaths(project.contract.dir))];
  const savedSkipped = new Map<string, Buffer>();
  for (const repoRel of skippedPaths) {
    const abs = path.join(repo.root, repoRel);
    if (fs.existsSync(abs)) savedSkipped.set(repoRel, fs.readFileSync(abs));
    await repository.git(repo.root, ['update-index', '--no-skip-worktree', '--', repoRel]).catch(() => {});
  }

  try {
    if (!repo.prefix) {
      await repository.git(repo.root, ['reset', '--hard', tx.baseCommit]);
      await repository.git(repo.root, ['clean', '-fd']);
    } else {
      await repository.git(repo.root, ['reset', tx.baseCommit, '--', repo.prefix]);
      await repository.git(repo.root, ['checkout', tx.baseCommit, '--', repo.prefix]);
      await repository.git(repo.root, ['clean', '-fd', '--', repo.prefix]);
    }
  } finally {
    for (const repoRel of skippedPaths) {
      const saved = savedSkipped.get(repoRel);
      if (saved !== undefined) {
        const abs = path.join(repo.root, repoRel);
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, saved);
      }
      await repository.git(repo.root, ['update-index', '--skip-worktree', '--', repoRel]).catch(() => {});
    }
  }

  const restored = await workingWorkspaceState(project.contract, repo);
  const afterView = await repository.observeRepository(project.contract.dir);
  if (restored.state !== tx.baseState || !afterView.repository || !afterView.clean) {
    throw new BenchError(
      `tx_rollback : échec de restauration exacte vers S0 (${tx.baseState.slice(0, 12)}, obtenu ${restored.state.slice(0, 12)}).`,
    );
  }

  const reason = input.reason?.trim() || (options.asExpired ? 'transaction échue ou mission terminée' : 'annulation demandée');
  const nextState: TxState = options.asExpired ? 'expired' : 'rolled_back';
  await project.pool.query(
    `update workspace_tx
        set state = $2, current_state = $3, rolled_back_at = now(), rollback_reason = $4, updated_at = now()
      where id = $1`,
    [tx.id, nextState, archived.state, reason],
  );
  await recordTxOp(
    project.pool,
    tx.id,
    options.asExpired ? 'expire' : 'rollback',
    caller,
    { reason, archivedState: archived.state, archivedCommit: archived.commit, restoredState: restored.state },
    archived.state,
    restored.state,
  );
  await insertEvent(project.pool, project.id, options.asExpired ? 'tx-expired' : 'tx-rolled-back', {
    actor: caller.agent,
    mission: caller.missionId ?? undefined,
    detail: { tx: tx.id, archivedState: archived.state, restoredState: restored.state, reason },
  });

  return {
    ...formatTx((await txById(project.pool, tx.id))!, await txOperations(project.pool, tx.id)),
    archivedState: archived.state,
    archivedCommit: archived.commit,
    restoredState: restored.state,
  };
}

/** Avance main en fast-forward strict sur un état commité attesté de trunk (zéro merge, zéro MR) et pousse optionnellement vers le remote. */
export async function promoteTransaction(
  project: TxProject,
  caller: TxCaller,
  input: { state?: string; tx?: number; targetBranch?: string; remote?: string; push?: boolean } = {},
) {
  await requireTxReady(project.pool);
  assertRole(caller, ['maintainer', 'operator'], 'tx_promote');
  const targetBranch = assertBranchName(input.targetBranch ?? 'main', 'branche cible');
  const remote = assertRemoteName(input.remote ?? 'origin');
  const shouldPush = input.push === true;

  let tx: TxRow | undefined;
  if (input.tx !== undefined) {
    tx = await txById(project.pool, input.tx);
    if (!tx || tx.projectId !== project.id) throw new BenchError(`tx_promote : transaction inconnue #${input.tx} sur ${project.name}.`);
    if (tx.state !== 'committed' || !tx.commitSha || !tx.commitTree) {
      throw new BenchError(`tx_promote : la transaction #${tx.id} n'est pas commitée (état ${tx.state}).`);
    }
    if (input.state && tx.commitTree !== input.state && !tx.commitTree.startsWith(input.state.toLowerCase())) {
      throw new BenchError(`tx_promote : la transaction #${tx.id} livre ${tx.commitTree}, pas ${input.state}.`);
    }
  } else if (input.state?.trim()) {
    const wanted = input.state.trim().toLowerCase();
    if (!hexStatePattern.test(wanted)) throw new BenchError(`tx_promote : empreinte d'état invalide (${input.state}).`);
    const rows = await all<TxRow>(
      project.pool,
      `${selectTx} where t.project_id = $1 and t.state = 'committed' and t.commit_sha is not null
         and (t.commit_tree = $2 or starts_with(t.commit_tree, $2))
       order by t.committed_at desc, t.id desc limit 2`,
      [project.id, wanted],
    );
    if (!rows.length) {
      throw new BenchError(
        `tx_promote : aucun commit attesté sur trunk ne correspond à l'état ${input.state} (un instantané non commité de refs/ctb/states ne peut pas être promu).`,
      );
    }
    tx = rows.find((r) => r.commitTree === wanted) ?? rows[0];
  } else {
    tx = await one<TxRow>(
      project.pool,
      `${selectTx} where t.project_id = $1 and t.state = 'committed' and t.commit_sha is not null order by t.committed_at desc, t.id desc limit 1`,
      [project.id],
    );
    if (!tx) throw new BenchError(`tx_promote : aucune transaction commitée à promouvoir sur ${project.name}.`);
  }

  const repo = await repository.repositoryOf(project.contract.dir);
  if (!repo) throw new BenchError(`tx_promote : dépôt Git introuvable pour ${project.name}.`);
  const commitSha = tx.commitSha!;

  // Vérifie que le commit est bien porté par trunk (baseBranch) et livre exactement l'état attesté.
  const baseRef = `refs/heads/${tx.baseBranch}`;
  try {
    await repository.git(repo.root, ['merge-base', '--is-ancestor', commitSha, baseRef]);
  } catch {
    throw new BenchError(`tx_promote : le commit ${commitSha.slice(0, 12)} n'est pas ancêtre de ${tx.baseBranch}.`);
  }
  const delivered = await commitWorkspaceState(project.contract, repo, commitSha);
  if (delivered.state !== tx.commitTree) {
    throw new BenchError(`tx_promote : l'état livré par ${commitSha.slice(0, 12)} (${delivered.state.slice(0, 12)}) diffère de l'état attesté (${tx.commitTree!.slice(0, 12)}).`);
  }

  const targetRef = `refs/heads/${targetBranch}`;
  const previousCommit = await repository
    .git(repo.root, ['rev-parse', '-q', '--verify', `${targetRef}^{commit}`])
    .then((s) => s.trim() || null)
    .catch(() => null);

  if (previousCommit && previousCommit !== commitSha) {
    try {
      await repository.git(repo.root, ['merge-base', '--is-ancestor', previousCommit, commitSha]);
    } catch {
      throw new BenchError(
        `tx_promote : avancement non fast-forward refusé (${targetBranch} est à ${previousCommit.slice(0, 12)}, non ancêtre de ${commitSha.slice(0, 12)}).`,
      );
    }
  }

  const currentBranch = await repository
    .git(repo.root, ['symbolic-ref', '-q', '--short', 'HEAD'])
    .then((s) => s.trim() || null)
    .catch(() => null);

  if (previousCommit !== commitSha) {
    if (currentBranch === targetBranch) {
      const view = await repository.observeRepository(project.contract.dir);
      if (!view.repository || !view.clean) {
        throw new BenchError(`tx_promote : impossible d'avancer la branche courante ${targetBranch} sur un dossier non propre.`);
      }
      await repository.git(repo.root, ['merge', '--ff-only', commitSha]);
    } else if (previousCommit) {
      await repository.git(repo.root, ['update-ref', targetRef, commitSha, previousCommit]);
    } else {
      await repository.git(repo.root, ['update-ref', targetRef, commitSha]);
    }
  }

  let pushedRefs: string[] = [];
  if (shouldPush) {
    const remoteUrl = await repository
      .git(repo.root, ['config', '--get', `remote.${remote}.url`])
      .then((s) => s.trim())
      .catch(() => '');
    if (!remoteUrl) throw new BenchError(`tx_promote : remote Git « ${remote} » introuvable.`);
    // Pousse uniquement la branche cible (`targetBranch`), sans créer de branche `trunk` parasite sur le remote.
    await repository.git(repo.root, ['push', remote, `${targetRef}:${targetRef}`]);
    pushedRefs = [targetBranch];
  }

  await project.pool.query(
    `update workspace_tx
        set promoted_at = now(), promoted_branch = $2, promoted_by = $3,
            promoted_commit = $4, pushed_remote = coalesce($5, pushed_remote),
            updated_at = now()
      where id = $1`,
    [tx.id, targetBranch, caller.agent, commitSha, shouldPush ? remote : null],
  );
  await recordTxOp(
    project.pool,
    tx.id,
    'promote',
    caller,
    { targetBranch, previousCommit, commitSha, state: tx.commitTree, pushed: shouldPush, remote: shouldPush ? remote : null, pushedRefs },
    tx.commitTree,
    tx.commitTree,
  );
  await insertEvent(project.pool, project.id, 'tx-promoted', {
    actor: caller.agent,
    mission: caller.missionId ?? undefined,
    detail: { tx: tx.id, state: tx.commitTree, commitSha, targetBranch, pushed: shouldPush, remote: shouldPush ? remote : null },
  });

  return {
    transaction: formatTx((await txById(project.pool, tx.id))!),
    state: tx.commitTree!,
    commit: commitSha,
    previousCommit,
    targetBranch,
    fastForward: true,
    pushed: shouldPush,
    remote: shouldPush ? remote : null,
    pushedRefs,
  };
}

/**
 * Synchronise la branche locale du workspace (`trunk` par défaut) par fast-forward strict depuis un remote Git
 * (ex. `origin/bootstrap` ou `origin/main`) lorsqu'aucune transaction n'est active et que le dossier est propre.
 * Préserve les fichiers `--skip-worktree` (ex. réécritures Kubernetes de `bench/contract.json`).
 */
export async function syncTransactionBranch(
  project: TxProject,
  caller: TxCaller,
  input: { remote?: string; sourceBranch?: string; branch?: string } = {},
) {
  await requireTxReady(project.pool);
  assertRole(caller, ['coder', 'maintainer', 'operator'], 'tx_sync');
  const existing = await activeTxForProject(project.pool, project.id);
  if (existing) {
    throw new BenchError(
      `tx_sync : impossible pendant la transaction active #${existing.id} (état ${existing.state}, détenue par ${existing.holderAgent}).`,
    );
  }
  const remote = assertRemoteName(input.remote ?? 'origin');
  const localBranch = assertBranchName(input.branch ?? 'trunk', 'branche locale');
  const sourceBranch = assertBranchName(input.sourceBranch ?? (process.env.CTB_GIT_BRANCH || 'main'), 'branche distante');

  const repo = await repository.repositoryOf(project.contract.dir);
  if (!repo) throw new BenchError(`tx_sync : dépôt Git introuvable pour ${project.name}.`);
  const view = await repository.observeRepository(project.contract.dir);
  if (!view.repository || !view.commit) throw new BenchError(`tx_sync : dépôt Git sans commit courant pour ${project.name}.`);
  if (view.branch !== localBranch) {
    throw new BenchError(`tx_sync : branche attendue « ${localBranch} », branche courante « ${view.branch ?? 'tête détachée'} ».`);
  }
  if (!view.clean) {
    throw new BenchError(`tx_sync : le dossier de travail de ${project.name} n'est pas propre.`);
  }
  const remoteUrl = await repository
    .git(repo.root, ['config', '--get', `remote.${remote}.url`])
    .then((s) => s.trim())
    .catch(() => '');
  if (!remoteUrl) throw new BenchError(`tx_sync : remote Git « ${remote} » introuvable.`);

  await repository.git(repo.root, ['fetch', '-q', remote, sourceBranch]);
  const fetchHead = (await repository.git(repo.root, ['rev-parse', 'FETCH_HEAD'])).trim();
  const previousCommit = view.commit;

  if (fetchHead !== previousCommit) {
    const canFf = await repository
      .git(repo.root, ['merge-base', '--is-ancestor', previousCommit, fetchHead])
      .then(() => true, () => false);
    if (!canFf) {
      throw new BenchError(
        `tx_sync : la branche locale ${localBranch} (${previousCommit.slice(0, 12)}) n'est pas ancêtre de ${remote}/${sourceBranch} (${fetchHead.slice(0, 12)}) ; promouvez vos commits ou résolvez la divergence.`,
      );
    }

    const skippedPaths = [...(await skipWorktreePaths(project.contract.dir))];
    const savedSkipped = new Map<string, Buffer>();
    for (const repoRel of skippedPaths) {
      const abs = path.join(repo.root, repoRel);
      if (fs.existsSync(abs)) savedSkipped.set(repoRel, fs.readFileSync(abs));
      await repository.git(repo.root, ['update-index', '--no-skip-worktree', '--', repoRel]).catch(() => {});
      await repository.git(repo.root, ['checkout', '-q', '--', repoRel]).catch(() => {});
    }
    try {
      await repository.git(repo.root, ['merge', '--ff-only', fetchHead]);
    } finally {
      for (const repoRel of skippedPaths) {
        const saved = savedSkipped.get(repoRel);
        if (saved !== undefined) {
          const abs = path.join(repo.root, repoRel);
          fs.mkdirSync(path.dirname(abs), { recursive: true });
          fs.writeFileSync(abs, saved);
        }
        await repository.git(repo.root, ['update-index', '--skip-worktree', '--', repoRel]).catch(() => {});
      }
    }
  }

  const observed = await observeWorkspaceState(project);
  await insertEvent(project.pool, project.id, 'tx-synced', {
    actor: caller.agent,
    mission: caller.missionId ?? undefined,
    detail: { remote, sourceBranch, branch: localBranch, previousCommit, commit: fetchHead, state: observed.state, updated: fetchHead !== previousCommit },
  });
  return {
    project: project.name,
    remote,
    sourceBranch,
    branch: localBranch,
    previousCommit,
    commit: fetchHead,
    state: observed.state,
    updated: fetchHead !== previousCommit,
  };
}

/**
 * Expire et annule proprement vers S0 :
 * 1) toute transaction active dont expires_at <= now() ;
 * 2) toute transaction ouverte en écriture (open ou changes_required) dont la mission détentrice est stopped ou expired.
 * Les transactions en reviewing ou accepted ne sont pas annulées par la fin/arrêt/expiration de la mission du coder.
 */
export async function expireDueTransactions(pool: pg.Pool, projects: ReadonlyMap<string, TxProject>): Promise<number[]> {
  if (!(await txReady(pool).catch(() => false))) return [];
  const rows = await all<{ id: number; project: string; reason: string }>(
    pool,
    `select t.id, p.name as project,
            case
              when t.expires_at is not null and t.expires_at <= now() then 'bail expiré'
              else 'mission détentrice ' || m.state
            end as reason
       from workspace_tx t
       join project p on p.id = t.project_id
       left join mission m on m.id = t.holder_mission_id
      where (t.state = any($1) and t.expires_at is not null and t.expires_at <= now())
         or (t.state = any($2) and m.state in ('stopped', 'expired'))
      order by t.id`,
    [activeTxStates, writableTxStates],
  );
  const expired: number[] = [];
  for (const r of rows) {
    const project = projects.get(r.project);
    if (!project) continue;
    try {
      await rollbackTransaction(
        project,
        { agent: 'keeper', role: 'operator', missionId: null },
        { tx: r.id, reason: r.reason },
        { asExpired: true },
      );
      expired.push(r.id);
    } catch {
      // Un échec transitoire sera retenté au prochain passage du gardien.
    }
  }
  return expired;
}

/** Vérifie qu'un chemin du workspace n'est pas le fichier de secrets du projet (par nom ou par inode). */
export function assertNotProjectSecret(contract: Pick<Contract, 'dir' | 'secrets'>, rel: string, stat?: fs.Stats | null): void {
  const secRel = secretsRelPath(contract);
  if (secRel && rel.toLowerCase() === secRel.toLowerCase()) {
    throw new BenchError('Accès au fichier de secrets du projet interdit.');
  }
  if (secRel && stat && contract.secrets) {
    try {
      const secStat = fs.lstatSync(contract.secrets);
      if (stat.dev === secStat.dev && stat.ino === secStat.ino) {
        throw new BenchError('Accès au fichier de secrets du projet interdit.');
      }
    } catch (error) {
      if (error instanceof BenchError) throw error;
    }
  }
}
