import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BenchError } from './common.ts';
import type { Contract } from './config.ts';
import { observeWorkspaceState } from './states.ts';
import {
  activeTxForProject,
  assertNotProjectSecret,
  captureTxMutation,
  normalizeWorkspacePath,
  requireWritableTx,
  secretsRelPath,
  type TxCaller,
  type TxProject,
} from './workspace-tx.ts';
import { viewClose, viewOpen } from './workspace-views.ts';

/**
 * Proxy shell réel (`/bin/sh -c`) pour les agents :
 * - Aucune liste blanche artificielle de binaires : `grep`, `python3`, `open()`, pipes `|`, redirections, `node --test`, `npm`, etc. fonctionnent nativement.
 * - Isolation imposée par rôle et par l'OS :
 *   - `coder` détenteur de la transaction active (`open` / `changes_required`) sans `state` explicite : exécution en lecture-écriture dans le workspace avec capture automatique de l'état résultant `S1k`.
 *   - `reviewer` (ou tout appelant en lecture seule, ou tout appel avec un `state` immuable explicite) : exécution dans une vue OS en lecture seule (`chmod -R a-w`) de l'état demandé ; toute écriture échoue nativement avec `EACCES`/`PermissionError`.
 * - Environnement assaini (zéro `CTB_*`, `PG*`, ni valeurs de `contract.secrets`), rédaction des secrets en sortie, garde-fous `.git`/secrets, délai maximal + SIGKILL de groupe de processus et sorties bornées.
 */

export const maxShellOutputBytes = 128 * 1024;
export const defaultShellTimeoutMs = 60_000;
export const maxShellTimeoutMs = 300_000;

export type ShellExecInput = {
  command: string;
  args?: string[];
  cwd?: string;
  state?: string;
  timeoutMs?: number;
  viewsBaseDir?: string;
};

export type ShellExecResult = {
  mode: 'writable' | 'readonly';
  project: string;
  tx: number | null;
  command: string;
  cwd: string | null;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  durationMs: number;
  stdout: string;
  stderr: string;
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
  beforeState: string | null;
  state: string;
  viewId: string | null;
  untracked?: string[];
};

const mutatingGitPattern =
  /(?:^|[;&|(\n])\s*git\s+(?:-[A-Za-z](?:\s+\S+)?\s+|--[a-z-]+(?:=\S+)?\s+)*(?:commit|push|pull|fetch|reset|checkout|switch|branch|merge|rebase|cherry-pick|clean|update-ref|filter-branch|tag|stash|add|rm|mv|config|init|clone|worktree|gc|prune|remote)\b/i;

const directGitDirPattern = /(?:^|[\s"'`/=;(|&])\.git(?:\/|$|[\s"'`;|&)])/i;

/** Échappe un argument pour `/bin/sh -c` avec guillemets simples POSIX. */
export function shellQuote(arg: string): string {
  if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(arg)) return arg;
  return `'${arg.replaceAll("'", "'\\''")}'`;
}

/** Construit la ligne de commande shell à partir de `command` et d'éventuels `args`. */
export function buildShellCommand(command: string, args?: string[]): string {
  if (typeof command !== 'string' || !command.trim()) throw new BenchError('ws_exec : command obligatoire.');
  if (command.includes('\0')) throw new BenchError('ws_exec : octet nul interdit dans command.');
  if (args !== undefined) {
    for (const arg of args) {
      if (typeof arg !== 'string' || arg.includes('\0')) throw new BenchError('ws_exec : argument invalide.');
    }
    return [command.trim(), ...args].map(shellQuote).join(' ');
  }
  return command;
}

function normalizeOptionalSubdir(raw?: string | null): string | null {
  if (raw === undefined || raw === null) return null;
  const trimmed = raw.trim().replace(/\/+$/, '');
  if (!trimmed || trimmed === '.') return null;
  return normalizeWorkspacePath(trimmed);
}

function resolveSafeSubdir(rootDir: string, contract: Pick<Contract, 'dir' | 'secrets'>, rel: string | null): string {
  const realRoot = fs.realpathSync(rootDir);
  if (!rel) return realRoot;
  assertNotProjectSecret(contract, rel);
  const segments = rel.split('/');
  let current = realRoot;
  for (const seg of segments) {
    current = path.join(current, seg);
    let st: fs.Stats;
    try {
      st = fs.lstatSync(current);
    } catch {
      throw new BenchError(`ws_exec : dossier introuvable : ${rel}.`);
    }
    if (st.isSymbolicLink()) throw new BenchError(`ws_exec : lien symbolique interdit dans cwd : ${rel}.`);
    if (!st.isDirectory()) throw new BenchError(`ws_exec : cwd n'est pas un dossier : ${rel}.`);
  }
  const realTarget = fs.realpathSync(current);
  if (realTarget !== realRoot && !realTarget.startsWith(realRoot + path.sep)) {
    throw new BenchError(`ws_exec : dossier cwd hors du projet : ${rel}.`);
  }
  return realTarget;
}

function validateShellGuardrails(contract: Pick<Contract, 'dir' | 'secrets'>, shellCommand: string, writable: boolean): void {
  const lower = shellCommand.toLowerCase();
  const secRel = secretsRelPath(contract);
  if (secRel) {
    const secNorm = secRel.toLowerCase();
    const secBase = path.posix.basename(secNorm);
    if (lower.includes(secNorm) || (secBase && lower.includes(secBase))) {
      throw new BenchError('ws_exec : accès au fichier de secrets du projet interdit.');
    }
  }
  if (directGitDirPattern.test(shellCommand)) {
    throw new BenchError('ws_exec : accès direct au dossier .git interdit.');
  }
  if (writable && mutatingGitPattern.test(shellCommand)) {
    throw new BenchError('ws_exec : mutation directe de Git interdite (utilisez les transitions tx_*).');
  }
}

export function loadProjectSecretValues(contract: Pick<Contract, 'secrets'>): string[] {
  if (!contract.secrets || !fs.existsSync(contract.secrets)) return [];
  try {
    const raw = JSON.parse(fs.readFileSync(contract.secrets, 'utf8')) as Record<string, unknown>;
    return Object.values(raw).filter((v): v is string => typeof v === 'string' && v.length >= 4);
  } catch {
    return [];
  }
}

export function redactSecretValues(text: string, secretValues: readonly string[]): string {
  let out = text;
  for (const s of secretValues) {
    if (s) out = out.replaceAll(s, '[REDACTED]');
  }
  return out;
}

const safeToolchainEnvKeys = [
  'JAVA_HOME',
  'M2_HOME',
  'MAVEN_HOME',
  'MAVEN_OPTS',
  'GRADLE_USER_HOME',
  'GOPATH',
  'GOMODCACHE',
  'GOCACHE',
  'CARGO_HOME',
  'RUSTUP_HOME',
  'FLUTTER_ROOT',
  'PUB_CACHE',
  'NVM_DIR',
  'NODE_PATH',
  'npm_config_cache',
  'CI',
  'NODE_ENV',
  'TZ',
] as const;

function sanitizedShellEnv(homeDir: string): NodeJS.ProcessEnv {
  const realHome = os.homedir();
  const out: NodeJS.ProcessEnv = {
    PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
    HOME: homeDir,
    TMPDIR: homeDir,
    CTB_TEST_TMPDIR: homeDir,
    LANG: process.env.LANG ?? 'C.UTF-8',
    LC_ALL: 'C',
    NO_COLOR: '1',
    PYTHONDONTWRITEBYTECODE: '1',
  };
  for (const key of safeToolchainEnvKeys) {
    const val = process.env[key];
    if (val) out[key] = val;
  }
  // Relie les caches d'outillage existants (Maven ~/.m2, Gradle, npm, Dart pub-cache) pour éviter des retéléchargements réseau.
  for (const cacheName of ['.m2', '.gradle', '.npm', '.pub-cache']) {
    const hostCache = path.join(realHome, cacheName);
    const linkPath = path.join(homeDir, cacheName);
    try {
      if (fs.existsSync(hostCache) && !fs.existsSync(linkPath)) {
        fs.symlinkSync(hostCache, linkPath, 'dir');
      }
    } catch {}
  }
  return out;
}

async function resolveReadOnlyTargetState(project: TxProject, explicitState?: string): Promise<string> {
  if (explicitState?.trim()) return explicitState.trim();
  const active = await activeTxForProject(project.pool, project.id).catch(() => undefined);
  if (active?.candidateState) return active.candidateState;
  if (active?.baseState) return active.baseState;
  const observed = await observeWorkspaceState(project);
  return observed.state;
}

async function spawnShellCommand(
  shellCommand: string,
  absCwd: string,
  timeoutMs: number,
  secretValues: readonly string[],
): Promise<{
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  durationMs: number;
  stdout: string;
  stderr: string;
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
}> {
  const execHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ctb-wssh-home-'));
  const started = Date.now();
  let exitCode: number | null = null;
  let signal: NodeJS.Signals | null = null;
  let timedOut = false;
  let stdoutTruncated = false;
  let stderrTruncated = false;
  const stdoutChunks: Buffer[] = [];
  const stderrChunks: Buffer[] = [];
  let stdoutBytes = 0;
  let stderrBytes = 0;

  try {
    await new Promise<void>((resolve, reject) => {
      const child = spawn('/bin/sh', ['-c', shellCommand], {
        cwd: absCwd,
        env: sanitizedShellEnv(execHome),
        detached: process.platform !== 'win32',
        stdio: ['ignore', 'pipe', 'pipe'],
      });

      const killTree = () => {
        if (child.pid && process.platform !== 'win32') {
          try {
            process.kill(-child.pid, 'SIGKILL');
          } catch {}
        }
        try {
          child.kill('SIGKILL');
        } catch {}
      };

      const timer = setTimeout(() => {
        timedOut = true;
        killTree();
      }, timeoutMs);
      timer.unref?.();

      child.stdout.on('data', (chunk: Buffer) => {
        if (stdoutBytes >= maxShellOutputBytes) {
          stdoutTruncated = true;
          return;
        }
        const remaining = maxShellOutputBytes - stdoutBytes;
        if (chunk.length > remaining) {
          stdoutChunks.push(chunk.subarray(0, remaining));
          stdoutBytes = maxShellOutputBytes;
          stdoutTruncated = true;
        } else {
          stdoutChunks.push(chunk);
          stdoutBytes += chunk.length;
        }
      });

      child.stderr.on('data', (chunk: Buffer) => {
        if (stderrBytes >= maxShellOutputBytes) {
          stderrTruncated = true;
          return;
        }
        const remaining = maxShellOutputBytes - stderrBytes;
        if (chunk.length > remaining) {
          stderrChunks.push(chunk.subarray(0, remaining));
          stderrBytes = maxShellOutputBytes;
          stderrTruncated = true;
        } else {
          stderrChunks.push(chunk);
          stderrBytes += chunk.length;
        }
      });

      child.on('error', (err) => {
        clearTimeout(timer);
        reject(new BenchError(`ws_exec : impossible de lancer /bin/sh (${err.message}).`));
      });

      child.on('close', (code, sig) => {
        clearTimeout(timer);
        exitCode = code;
        signal = sig;
        resolve();
      });
    });
  } finally {
    fs.rmSync(execHome, { recursive: true, force: true });
  }

  return {
    exitCode,
    signal,
    timedOut,
    durationMs: Date.now() - started,
    stdout: redactSecretValues(Buffer.concat(stdoutChunks).toString('utf8'), secretValues),
    stderr: redactSecretValues(Buffer.concat(stderrChunks).toString('utf8'), secretValues),
    stdoutTruncated,
    stderrTruncated,
  };
}

/**
 * Exécute une commande shell réelle (`/bin/sh -c`) avec isolation imposée par rôle :
 * - `coder`/`operator` sans `state` explicite : exécution en écriture dans `/workspace` (requiert la transaction active) + capture d'état `S1k`.
 * - `reviewer` (ou tout rôle lecture seule, ou tout appel avec `state`) : exécution dans une vue OS en lecture seule (`chmod -R a-w`) nettoyée en `finally`.
 */
export async function wsShellExec(
  project: TxProject,
  caller: TxCaller,
  input: ShellExecInput,
): Promise<ShellExecResult> {
  const shellCommand = buildShellCommand(input.command, input.args);
  const relCwd = normalizeOptionalSubdir(input.cwd);
  const timeoutMs = input.timeoutMs ?? defaultShellTimeoutMs;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > maxShellTimeoutMs) {
    throw new BenchError(`ws_exec : timeoutMs doit être un entier entre 100 et ${maxShellTimeoutMs}.`);
  }

  const explicitState = input.state?.trim() || undefined;
  const wantWritable = !explicitState && (caller.role === 'coder' || caller.role === 'operator');
  validateShellGuardrails(project.contract, shellCommand, wantWritable);
  const secretValues = loadProjectSecretValues(project.contract);

  if (wantWritable) {
    const tx = await requireWritableTx(project, caller, 'ws_exec');
    const absCwd = resolveSafeSubdir(project.contract.dir, project.contract, relCwd);
    const run = await spawnShellCommand(shellCommand, absCwd, timeoutMs, secretValues);
    const { beforeState, after } = await captureTxMutation(project, tx, caller, 'exec', {
      command: shellCommand,
      cwd: relCwd,
      exitCode: run.exitCode,
      signal: run.signal,
      timedOut: run.timedOut,
      durationMs: run.durationMs,
      stdout: run.stdout.slice(0, 4096),
      stderr: run.stderr.slice(0, 4096),
      stdoutTruncated: run.stdoutTruncated,
      stderrTruncated: run.stderrTruncated,
    });
    return {
      mode: 'writable',
      project: project.name,
      tx: tx.id,
      command: shellCommand,
      cwd: relCwd,
      ...run,
      beforeState,
      state: after.state,
      viewId: null,
      untracked: after.untracked,
    };
  }

  const targetState = await resolveReadOnlyTargetState(project, explicitState);
  const view = await viewOpen(project, { state: targetState, missionId: caller.missionId, baseDir: input.viewsBaseDir });
  try {
    const absCwd = resolveSafeSubdir(view.path, project.contract, relCwd);
    const run = await spawnShellCommand(shellCommand, absCwd, timeoutMs, secretValues);
    return {
      mode: 'readonly',
      project: project.name,
      tx: null,
      command: shellCommand,
      cwd: relCwd,
      ...run,
      beforeState: null,
      state: view.state,
      viewId: view.viewId,
    };
  } finally {
    await viewClose(view.viewId).catch(() => {});
  }
}
