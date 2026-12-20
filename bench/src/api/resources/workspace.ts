import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { loadProject } from '../../config.ts';
import type { Mission } from '../../missions.ts';
import * as repository from '../../repository.ts';
import { observeWorkspaceState, stateRow, workingWorkspaceState } from '../../states.ts';
import {
  collectServerExtraIgnoreRules,
  isGitignoreFile,
  loadWorkspaceIgnore,
  type IgnoreRuleGroup,
} from '../../workspace-ignore.ts';
import { inspectSafePath, listWorkingFiles, maxWorkspaceBytes } from '../../workspace-proxy.ts';
import { wsShellExec } from '../../workspace-shell.ts';
import {
  activeTxForProject,
  assertNotProjectSecret,
  assertTxPath,
  extendTransactionScope,
  normalizeWorkspacePath,
  recordTxOp,
  requireWritableTx,
  secretsRelPath,
  syncTransactionBranch,
  writableTxStates,
  type TxCaller,
  type TxProject,
} from '../../workspace-tx.ts';
import type { ApiDb } from '../db.ts';
import { ApiError, invalidParameter, notFound } from '../errors.ts';
import type { Context } from '../router.ts';
import { requireWriter } from '../write.ts';

/**
 * Endpoints HTTP du workspace distribué, authentifiés par jeton de mission (`Authorization: Bearer ctbm_…`) :
 * - `GET  /api/v1/projects/{project}/ws/snapshot` : instantané complet (ou manifeste) d'un état immuable (MVCC `:ro`) ou du workspace actif (`coder`) ;
 * - `POST /api/v1/projects/{project}/ws/apply`    : applique un lot de deltas locaux (`upsert` / `delete`) au workspace du coder détenteur et capture le nouvel état ;
 * - `POST /api/v1/projects/{project}/ws/exec`     : proxy shell réel (`/bin/sh -c`) RW pour le coder actif, vue OS `:ro` pour le reviewer.
 */

export const maxApplyBodyBytes = 8 * 1024 * 1024;
const maxApplyChanges = 500;
const sha256Hex = (buf: Buffer) => crypto.createHash('sha256').update(buf).digest('hex');

export type SnapshotFile = {
  path: string;
  mode: '100644' | '100755';
  sha256: string;
  size: number;
  tracked?: boolean;
  contentBase64?: string;
};

type ApplyChange =
  | { op: 'upsert'; path: string; contentBase64: string; mode?: '100644' | '100755' }
  | { op: 'delete'; path: string };

function callerOf(mission: Mission): TxCaller {
  return { agent: mission.agent, role: mission.role, missionId: mission.id };
}

async function resolveProject(db: ApiDb, projectName: string, requireWrite: boolean): Promise<TxProject> {
  const pool = requireWrite ? requireWriter(db.writer) : (db.writer ?? db.pool);
  const { rows } = await pool.query<{ id: number; name: string; dir: string | null }>(
    'select id, name, dir from project where name = $1 and retired_at is null',
    [projectName],
  );
  const row = rows[0];
  if (!row) throw notFound(`Projet inconnu : ${projectName}.`);
  if (!row.dir || !fs.existsSync(row.dir)) throw notFound(`Dossier du projet introuvable : ${projectName}.`);
  const contract = loadProject(row.dir);
  return { id: row.id, name: row.name, contract, pool };
}

function stripStatePrefix(repoPath: string, prefix: string): string | null {
  if (!prefix) return repoPath;
  if (!repoPath.startsWith(prefix + '/')) return null;
  return repoPath.slice(prefix.length + 1);
}

/** Retourne l'ensemble des chemins relatifs au projet déjà suivis dans l'index Git (`git ls-files --cached`). */
async function projectTrackedPaths(project: TxProject, repo: repository.Repository | null): Promise<Set<string>> {
  const out = new Set<string>();
  if (!repo) return out;
  const raw = await repository.git(project.contract.dir, ['ls-files', '--full-name', '--cached', '-z', '--', '.']).catch(() => null);
  if (!raw) return out;
  for (const p of raw.split('\0').filter(Boolean)) {
    const rel = stripStatePrefix(p, repo.prefix);
    if (!rel) continue;
    try {
      out.add(normalizeWorkspacePath(rel));
    } catch {}
  }
  return out;
}

async function snapshotFromState(
  project: TxProject,
  stateId: string,
  manifestOnly: boolean,
): Promise<{ state: string; files: SnapshotFile[]; ignoreRules: IgnoreRuleGroup[] } | null> {
  const row = await stateRow(project.pool, project.id, stateId);
  if (!row) return null;
  const repo = await repository.repositoryOf(project.contract.dir);
  const secRel = secretsRelPath(project.contract);
  const trackedSet = await projectTrackedPaths(project, repo);
  const files: SnapshotFile[] = [];
  let hasRootGitignore = false;

  for (const entry of row.files) {
    if (entry.mode === '120000') continue;
    const rel = stripStatePrefix(entry.path, row.prefix);
    if (!rel) continue;
    let norm: string;
    try {
      norm = normalizeWorkspacePath(rel);
    } catch {
      continue;
    }
    if (secRel && norm.toLowerCase() === secRel.toLowerCase()) continue;

    let buf: Buffer | null = null;
    if (repo) buf = await repository.readObject(repo, entry.blob);
    if (buf === null && entry.version) {
      const { rows } = await project.pool.query<{ content: string }>('select content from source_blob where hash = $1', [entry.version]);
      if (rows[0]) buf = Buffer.from(rows[0].content, 'utf8');
    }
    if (buf === null || buf.length > maxWorkspaceBytes) continue;

    if (norm === '.gitignore') hasRootGitignore = true;
    const mode: '100644' | '100755' = entry.mode === '100755' ? '100755' : '100644';
    files.push({
      path: norm,
      mode,
      sha256: sha256Hex(buf),
      size: buf.length,
      tracked: trackedSet.size > 0 ? trackedSet.has(norm) : true,
      ...(manifestOnly ? {} : { contentBase64: buf.toString('base64') }),
    });
  }
  files.sort((a, b) => a.path.localeCompare(b.path));
  // Un état `source_state` peut ne pas inclure `.gitignore` : on relaie alors les règles du disque pour protéger les artefacts locaux ignorés au ré-attachement `:ro`.
  const ignoreRules = collectServerExtraIgnoreRules(project.contract.dir, repo, {
    includeProjectGitignores: !hasRootGitignore,
    secretsRel: secRel,
  });
  return { state: row.state, files, ignoreRules };
}

async function snapshotFromWorking(
  project: TxProject,
  manifestOnly: boolean,
): Promise<{ state: string; files: SnapshotFile[]; ignoreRules: IgnoreRuleGroup[] }> {
  const repo = await repository.repositoryOf(project.contract.dir);
  const secRel = secretsRelPath(project.contract);
  const [listed, trackedSet] = await Promise.all([
    listWorkingFiles(project.contract, null),
    projectTrackedPaths(project, repo),
  ]);
  const files: SnapshotFile[] = [];

  for (const item of listed) {
    let norm: string;
    try {
      norm = normalizeWorkspacePath(item.path);
    } catch {
      continue;
    }
    let abs: string;
    let stat: fs.Stats | null;
    try {
      const inspected = inspectSafePath(project.contract, norm);
      abs = inspected.abs;
      stat = inspected.stat;
    } catch {
      continue;
    }
    if (!stat || !stat.isFile() || stat.size > maxWorkspaceBytes) continue;
    try {
      assertNotProjectSecret(project.contract, norm, stat);
    } catch {
      continue;
    }
    const buf = fs.readFileSync(abs);
    const mode: '100644' | '100755' = (stat.mode & 0o111) !== 0 ? '100755' : '100644';
    files.push({
      path: norm,
      mode,
      sha256: sha256Hex(buf),
      size: buf.length,
      ...(trackedSet.has(norm) ? { tracked: true } : {}),
      ...(manifestOnly ? {} : { contentBase64: buf.toString('base64') }),
    });
  }
  files.sort((a, b) => a.path.localeCompare(b.path));
  const cur = await workingWorkspaceState(project.contract, repo);
  const ignoreRules = collectServerExtraIgnoreRules(project.contract.dir, repo, { secretsRel: secRel });
  return { state: cur.state, files, ignoreRules };
}

/** GET /api/v1/projects/{project}/ws/snapshot */
export async function apiWsSnapshot(ctx: Context<ApiDb>) {
  const mission = ctx.mission;
  if (!mission) throw new ApiError('unauthorized', 'Jeton de mission requis.');
  const project = await resolveProject(ctx.db, ctx.params.project, false);
  const explicitState = ctx.query.get('state')?.trim() || null;
  const manifestOnly = ctx.query.get('manifestOnly') === '1' || ctx.query.get('manifestOnly') === 'true';

  if (explicitState && !/^[0-9a-f]{7,64}$/i.test(explicitState)) {
    throw invalidParameter(`state : empreinte hexadécimale attendue (${explicitState}).`);
  }

  const activeTx = await activeTxForProject(project.pool, project.id).catch(() => undefined);
  const holdsWritableTx = Boolean(
    mission.role === 'coder' &&
      activeTx &&
      writableTxStates.includes(activeTx.state) &&
      activeTx.holderAgent === mission.agent &&
      (activeTx.holderMissionId === null || activeTx.holderMissionId === mission.id),
  );

  const readOnly = Boolean(explicitState || !holdsWritableTx);

  if (readOnly) {
    const targetState = explicitState ?? activeTx?.candidateState ?? activeTx?.baseState ?? null;
    if (targetState) {
      const fromState = await snapshotFromState(project, targetState, manifestOnly);
      if (fromState) {
        return {
          project: project.name,
          role: mission.role,
          readOnly: true,
          state: fromState.state,
          ignoreRules: fromState.ignoreRules,
          files: fromState.files,
        };
      }
      if (explicitState) throw notFound(`État inconnu pour ${project.name} : ${explicitState}.`);
    }
    const working = await snapshotFromWorking(project, manifestOnly);
    return {
      project: project.name,
      role: mission.role,
      readOnly: true,
      state: working.state,
      ignoreRules: working.ignoreRules,
      files: working.files,
    };
  }

  const working = await snapshotFromWorking(project, manifestOnly);
  return {
    project: project.name,
    role: mission.role,
    readOnly: false,
    state: working.state,
    ignoreRules: working.ignoreRules,
    files: working.files,
  };
}

function parseApplyBody(body: unknown): ApplyChange[] {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new ApiError('invalid_body', 'Corps JSON attendu : { changes: [...] }.');
  }
  const rawChanges = (body as { changes?: unknown }).changes;
  if (!Array.isArray(rawChanges) || rawChanges.length === 0) {
    throw new ApiError('invalid_body', 'changes : tableau non vide d\'opérations attendu.');
  }
  if (rawChanges.length > maxApplyChanges) {
    throw new ApiError('invalid_body', `changes : au plus ${maxApplyChanges} opérations par lot.`);
  }
  const parsed: ApplyChange[] = [];
  for (const item of rawChanges) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new ApiError('invalid_body', 'Chaque élément de changes doit être un objet.');
    }
    const c = item as Record<string, unknown>;
    if (typeof c.path !== 'string' || !c.path.trim()) {
      throw new ApiError('invalid_body', 'change.path : chemin relatif attendu.');
    }
    if (c.op === 'delete') {
      parsed.push({ op: 'delete', path: c.path });
    } else if (c.op === 'upsert') {
      if (typeof c.contentBase64 !== 'string') {
        throw new ApiError('invalid_body', `change.contentBase64 requis pour upsert (${c.path}).`);
      }
      const mode = c.mode === undefined ? '100644' : c.mode === '100644' || c.mode === '100755' ? c.mode : null;
      if (!mode) throw new ApiError('invalid_body', `change.mode invalide (${String(c.mode)}) : 100644 ou 100755 attendu.`);
      parsed.push({ op: 'upsert', path: c.path, contentBase64: c.contentBase64, mode });
    } else {
      throw new ApiError('invalid_body', `change.op invalide (${String(c.op)}) : upsert ou delete attendu.`);
    }
  }
  return parsed;
}

/** POST /api/v1/projects/{project}/ws/apply */
export async function apiWsApply(ctx: Context<ApiDb>) {
  const mission = ctx.mission;
  if (!mission) throw new ApiError('unauthorized', 'Jeton de mission requis.');
  if (mission.role !== 'coder') {
    throw new ApiError('forbidden', `sync : refusé pour le rôle ${mission.role} (rôle coder requis).`);
  }
  const changes = parseApplyBody(ctx.body);
  const project = await resolveProject(ctx.db, ctx.params.project, true);
  const caller = callerOf(mission);
  const tx = await requireWritableTx(project, caller, 'sync');

  // Validation complète avant toute écriture sur disque (chemins, tailles, symlinks, secrets et règles d'exclusion).
  const validated: (
    | { op: 'upsert'; rel: string; buf: Buffer; mode: '100644' | '100755' }
    | { op: 'delete'; rel: string }
  )[] = [];
  const gitignoreOverrides = new Map<string, string | null>();

  for (const ch of changes) {
    const rel = normalizeWorkspacePath(ch.path);
    assertTxPath(project.contract, tx, rel, 'sync');
    const { stat } = inspectSafePath(project.contract, rel);
    if (ch.op === 'upsert') {
      if (stat && !stat.isFile()) {
        throw new ApiError('refused', `ws_apply : ${rel} existe et n'est pas un fichier ordinaire.`);
      }
      const buf = Buffer.from(ch.contentBase64, 'base64');
      if (buf.length > maxWorkspaceBytes) {
        throw new ApiError('payload_too_large', `ws_apply : ${rel} dépasse ${maxWorkspaceBytes} octets.`);
      }
      if (isGitignoreFile(rel)) {
        gitignoreOverrides.set(rel, buf.toString('utf8'));
      }
      validated.push({ op: 'upsert', rel, buf, mode: ch.mode ?? '100644' });
    } else {
      if (stat && !stat.isFile()) {
        throw new ApiError('refused', `ws_apply : seul un fichier ordinaire peut être supprimé (${rel}).`);
      }
      if (isGitignoreFile(rel)) {
        gitignoreOverrides.set(rel, null);
      }
      validated.push({ op: 'delete', rel });
    }
  }

  // Défense en profondeur symétrique : refuse toute mutation sur un chemin non suivi ignoré par les règles du projet
  // (en prenant en compte les éventuels `.gitignore` modifiés/supprimés dans le même lot).
  const repo = await repository.repositoryOf(project.contract.dir);
  const secRel = secretsRelPath(project.contract);
  const trackedSet = await projectTrackedPaths(project, repo);
  const extraRules = collectServerExtraIgnoreRules(project.contract.dir, repo, { secretsRel: secRel });
  const ignore = loadWorkspaceIgnore(project.contract.dir, {
    secretsRel: secRel,
    extraRules,
    trackedPaths: trackedSet,
    gitignoreOverrides,
  });

  for (const item of validated) {
    if (ignore.isIgnored(item.rel, false)) {
      throw new ApiError(
        'refused',
        `ws_apply : chemin ignoré par les règles d'exclusion du projet (${item.rel}).`,
      );
    }
  }

  const applied: { op: 'upsert' | 'delete'; path: string; sha256?: string; mode?: '100644' | '100755'; size?: number }[] = [];
  for (const item of validated) {
    const { abs, stat, realRoot } = inspectSafePath(project.contract, item.rel);
    if (item.op === 'upsert') {
      const parent = path.dirname(abs);
      if (!fs.existsSync(parent)) fs.mkdirSync(parent, { recursive: true });
      const realParent = fs.realpathSync(parent);
      if (realParent !== realRoot && !realParent.startsWith(realRoot + path.sep)) {
        throw new ApiError('forbidden', `ws_apply : chemin hors du projet : ${item.rel}.`);
      }
      fs.writeFileSync(abs, item.buf);
      fs.chmodSync(abs, item.mode === '100755' ? 0o755 : 0o644);
      applied.push({ op: 'upsert', path: item.rel, sha256: sha256Hex(item.buf), mode: item.mode, size: item.buf.length });
    } else {
      if (stat && stat.isFile()) {
        fs.unlinkSync(abs);
        // Nettoie les dossiers parents devenus vides (après `rm -rf` ou `mv` dans le miroir POSIX local).
        let dir = path.dirname(abs);
        while (dir !== realRoot && dir.startsWith(realRoot + path.sep)) {
          try {
            if (fs.readdirSync(dir).length > 0) break;
            fs.rmdirSync(dir);
            dir = path.dirname(dir);
          } catch {
            break;
          }
        }
      }
      applied.push({ op: 'delete', path: item.rel });
    }
  }

  const beforeState = tx.currentState;
  const after = await observeWorkspaceState(project);
  await project.pool.query('update workspace_tx set current_state = $2, updated_at = now() where id = $1', [tx.id, after.state]);
  for (const a of applied) {
    await recordTxOp(
      project.pool,
      tx.id,
      a.op === 'upsert' ? 'write' : 'delete',
      caller,
      { path: a.path, source: 'ws_apply', ...(a.size !== undefined ? { bytes: a.size } : {}) },
      beforeState,
      after.state,
    );
  }

  return {
    tx: tx.id,
    project: project.name,
    beforeState,
    state: after.state,
    applied,
  };
}

/** POST /api/v1/projects/{project}/ws/exec */
export async function apiWsExec(ctx: Context<ApiDb>) {
  const mission = ctx.mission;
  if (!mission) throw new ApiError('unauthorized', 'Jeton de mission requis.');
  if (!ctx.body || typeof ctx.body !== 'object' || Array.isArray(ctx.body)) {
    throw new ApiError('invalid_body', 'Corps JSON attendu : { command, args?, cwd?, state?, timeoutMs? }.');
  }
  const b = ctx.body as Record<string, unknown>;
  if (typeof b.command !== 'string' || !b.command.trim()) {
    throw new ApiError('invalid_body', 'command : texte non vide attendu.');
  }
  if (b.args !== undefined && !(Array.isArray(b.args) && b.args.every((a) => typeof a === 'string'))) {
    throw new ApiError('invalid_body', 'args : tableau de textes attendu.');
  }
  if (b.cwd !== undefined && typeof b.cwd !== 'string') {
    throw new ApiError('invalid_body', 'cwd : texte attendu.');
  }
  if (b.state !== undefined && typeof b.state !== 'string') {
    throw new ApiError('invalid_body', 'state : texte attendu.');
  }
  if (b.timeoutMs !== undefined && (typeof b.timeoutMs !== 'number' || !Number.isInteger(b.timeoutMs))) {
    throw new ApiError('invalid_body', 'timeoutMs : entier attendu.');
  }

  const explicitState = typeof b.state === 'string' && b.state.trim() ? b.state.trim() : undefined;
  const needWrite = !explicitState && mission.role === 'coder';
  const project = await resolveProject(ctx.db, ctx.params.project, needWrite);
  return wsShellExec(project, callerOf(mission), {
    command: b.command,
    args: b.args as string[] | undefined,
    cwd: b.cwd as string | undefined,
    state: explicitState,
    timeoutMs: b.timeoutMs as number | undefined,
  });
}

/** POST /api/v1/projects/{project}/ws/scope */
export async function apiWsScope(ctx: Context<ApiDb>) {
  const mission = ctx.mission;
  if (!mission) throw new ApiError('unauthorized', 'Jeton de mission requis.');
  if (mission.role !== 'coder') {
    throw new ApiError('forbidden', `tx_scope : refusé pour le rôle ${mission.role} (rôle coder requis).`);
  }
  if (!ctx.body || typeof ctx.body !== 'object' || Array.isArray(ctx.body)) {
    throw new ApiError('invalid_body', 'Corps JSON attendu : { scope?: string[], remove?: string[], tx?: number }.');
  }
  const b = ctx.body as Record<string, unknown>;
  if (b.scope !== undefined && !(Array.isArray(b.scope) && b.scope.every((x) => typeof x === 'string'))) {
    throw new ApiError('invalid_body', 'scope : tableau de textes attendu.');
  }
  if (b.remove !== undefined && !(Array.isArray(b.remove) && b.remove.every((x) => typeof x === 'string'))) {
    throw new ApiError('invalid_body', 'remove : tableau de textes attendu.');
  }
  if (b.tx !== undefined && (typeof b.tx !== 'number' || !Number.isInteger(b.tx))) {
    throw new ApiError('invalid_body', 'tx : entier attendu.');
  }
  const project = await resolveProject(ctx.db, ctx.params.project, true);
  return extendTransactionScope(project, callerOf(mission), {
    tx: b.tx as number | undefined,
    scope: b.scope as string[] | undefined,
    remove: b.remove as string[] | undefined,
  });
}

/** POST /api/v1/projects/{project}/ws/sync */
export async function apiWsSync(ctx: Context<ApiDb>) {
  const mission = ctx.mission;
  if (!mission) throw new ApiError('unauthorized', 'Jeton de mission requis.');
  if (mission.role !== 'coder' && mission.role !== 'maintainer') {
    throw new ApiError('forbidden', `tx_sync : refusé pour le rôle ${mission.role}.`);
  }
  const b = ctx.body && typeof ctx.body === 'object' && !Array.isArray(ctx.body) ? (ctx.body as Record<string, unknown>) : {};
  if (b.remote !== undefined && typeof b.remote !== 'string') throw new ApiError('invalid_body', 'remote : texte attendu.');
  if (b.sourceBranch !== undefined && typeof b.sourceBranch !== 'string') throw new ApiError('invalid_body', 'sourceBranch : texte attendu.');
  if (b.branch !== undefined && typeof b.branch !== 'string') throw new ApiError('invalid_body', 'branch : texte attendu.');
  const project = await resolveProject(ctx.db, ctx.params.project, true);
  return syncTransactionBranch(project, callerOf(mission), {
    remote: b.remote as string | undefined,
    sourceBranch: b.sourceBranch as string | undefined,
    branch: b.branch as string | undefined,
  });
}
