import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** Dépôt Git qui contient le dossier d'un projet. */
export type Repository = {
  /** Dossier racine du dépôt. */
  root: string;
  /** Chemin du dossier du projet dans le dépôt, sans barre finale ; vide à la racine. */
  prefix: string;
  algorithm: 'sha1' | 'sha256';
};

/** Observation du dépôt d'un projet ; `repository: false` pour un projet hors de tout dépôt Git. */
export type RepositoryView =
  | { repository: false }
  | {
      repository: true;
      root: string;
      prefix: string;
      remote: string | null;
      branch: string | null;
      commit: string | null;
      /** Dossier du projet exactement le commit courant : aucun fichier modifié, ajouté ou non suivi (hors fichiers ignorés). */
      clean: boolean;
    };

export type TreeEntry = { mode: string; type: string; id: string; path: string };

/** Environnement des commandes Git : sans variables héritées qui désigneraient un autre dépôt ou un autre index. */
function gitEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) if (!k.startsWith('GIT_')) env[k] = v;
  return { ...env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C', ...extra };
}

export class GitError extends Error {}

export function git(dir: string, args: string[], options: { input?: string | Buffer; env?: Record<string, string>; encoding?: 'buffer' } = {}): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile('git', ['-C', dir, ...args], { env: gitEnv(options.env), maxBuffer: 256 * 1024 * 1024, encoding: 'utf8' }, (error, stdout, stderr) => {
      if (error) reject(new GitError(`git ${args[0]} : ${String(stderr || error.message).trim()}`));
      else resolve(stdout);
    });
    if (options.input !== undefined) child.stdin!.end(options.input);
  });
}

function gitBuffer(dir: string, args: string[]): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    execFile('git', ['-C', dir, ...args], { env: gitEnv(), maxBuffer: 256 * 1024 * 1024, encoding: 'buffer' }, (error, stdout, stderr) => {
      if (error) reject(new GitError(`git ${args[0]} : ${String(stderr || error.message).trim()}`));
      else resolve(stdout);
    });
  });
}

const optional = (p: Promise<string>) => p.then((s) => s.trim() || null, () => null);

/** Dépôt du dossier ; null hors de tout dépôt Git ou sans Git sur la machine. */
export async function repositoryOf(dir: string): Promise<Repository | null> {
  if (!fs.existsSync(dir)) return null;
  const out = await optional(git(dir, ['rev-parse', '--show-toplevel', '--show-prefix', '--show-object-format']));
  if (!out) return null;
  const [root, prefix, format] = out.split('\n');
  if (!root) return null;
  return { root, prefix: (prefix ?? '').replace(/\/$/, ''), algorithm: format?.trim() === 'sha256' ? 'sha256' : 'sha1' };
}

/** Adresse distante sans identifiants. */
export function publicRemote(url: string): string {
  try {
    const u = new URL(url);
    if (u.username || u.password) {
      u.username = '';
      u.password = '';
    }
    return u.toString();
  } catch {
    return url;
  }
}

/** Adresse distante, branche, commit courant et propreté du dossier du projet ; lecture seule, sans rafraîchir l'index. */
export async function observeRepository(dir: string): Promise<RepositoryView> {
  const repo = await repositoryOf(dir);
  if (!repo) return { repository: false };
  const [remote, branch, commit, status] = await Promise.all([
    optional(git(dir, ['config', '--get', 'remote.origin.url'])),
    optional(git(dir, ['symbolic-ref', '-q', '--short', 'HEAD'])),
    optional(git(dir, ['rev-parse', '-q', '--verify', 'HEAD^{commit}'])),
    git(dir, ['status', '--porcelain', '-z', '--untracked-files=normal', '--', '.']).catch(() => null),
  ]);
  return {
    repository: true,
    root: repo.root,
    prefix: repo.prefix,
    remote: remote ? publicRemote(remote) : null,
    branch,
    commit,
    clean: commit !== null && status === '',
  };
}

/** Chemins du dépôt suivis par Git sous le dossier du projet (chemins depuis la racine du dépôt). */
export async function trackedPaths(dir: string): Promise<Set<string>> {
  const out = await git(dir, ['ls-files', '-z', '--full-name', '--cached', '--', '.']);
  return new Set(out.split('\0').filter(Boolean));
}

/** Commit désigné par une révision ; null si le dépôt ne le connaît pas. */
export async function resolveCommit(repo: Pick<Repository, 'root'>, rev: string): Promise<string | null> {
  if (rev.startsWith('-')) return null;
  return optional(git(repo.root, ['rev-parse', '-q', '--verify', '--end-of-options', `${rev}^{commit}`]));
}

/** Entrées d'un commit sous un chemin du dépôt, récursivement. */
export async function listTree(repo: Pick<Repository, 'root'>, commit: string, prefix: string): Promise<TreeEntry[]> {
  const out = await git(repo.root, ['ls-tree', '-r', '-z', '--full-tree', commit, ...(prefix ? ['--', prefix + '/'] : [])]);
  return out.split('\0').filter(Boolean).map((line) => {
    const tab = line.indexOf('\t');
    const [mode, type, id] = line.slice(0, tab).split(' ');
    return { mode, type, id, path: line.slice(tab + 1) };
  });
}

/** Commit épinglé d'un sous-module à un chemin du dépôt, dans un commit donné ; null si le chemin n'est pas un sous-module. */
export async function gitlinkAt(repo: Pick<Repository, 'root'>, commit: string, at: string): Promise<string | null> {
  const out = await git(repo.root, ['ls-tree', '-z', '--full-tree', commit, '--', at]).catch(() => '');
  const line = out.split('\0').find(Boolean);
  if (!line) return null;
  const [mode, type, id] = line.slice(0, line.indexOf('\t')).split(' ');
  return mode === '160000' && type === 'commit' ? id : null;
}

/** Contenu d'un objet du dépôt ; null s'il manque. */
export function readObject(repo: Pick<Repository, 'root'>, id: string): Promise<Buffer | null> {
  return gitBuffer(repo.root, ['cat-file', 'blob', id]).catch(() => null);
}

/** Référence privée qui garde les états d'un projet ; hors des branches et des étiquettes, elle ne part pas dans un push ordinaire. */
export const stateRef = (project: string) => `refs/ctb/states/${project}`;

const author = { GIT_AUTHOR_NAME: 'continuous-test-bench', GIT_AUTHOR_EMAIL: 'continuous-test-bench@localhost', GIT_COMMITTER_NAME: 'continuous-test-bench', GIT_COMMITTER_EMAIL: 'continuous-test-bench@localhost' };

const locks = new Map<string, Promise<unknown>>();

function serialized<T>(key: string, task: () => Promise<T>): Promise<T> {
  const previous = locks.get(key) ?? Promise.resolve();
  const next = previous.catch(() => {}).then(task);
  locks.set(key, next);
  void next.finally(() => { if (locks.get(key) === next) locks.delete(key); }).catch(() => {});
  return next;
}

export type StoredFile = { path: string; mode: string; blob: string; abs: string; symlink: boolean };

/**
 * Garde un état dans le dépôt : objets écrits sans filtre, arbre écrit par un index temporaire, commit fabriqué chaîné
 * au précédent sous la référence privée du projet. Ni l'index du dépôt, ni ses branches, ni HEAD, ni son dossier de
 * travail, ni sa configuration ne sont touchés. Rend le commit qui garde l'état.
 */
export function storeState(repo: Repository, project: string, tree: string, files: StoredFile[]): Promise<string> {
  return serialized(`${repo.root}\0${project}`, async () => {
    const ref = stateRef(project);
    const tip = await optional(git(repo.root, ['rev-parse', '-q', '--verify', `${ref}^{commit}`]));
    if (tip && (await optional(git(repo.root, ['rev-parse', `${tip}^{tree}`]))) === tree) return tip;
    const check = files.length ? await git(repo.root, ['cat-file', '--batch-check'], { input: files.map((f) => f.blob).join('\n') + '\n' }) : '';
    const missing = new Set(check.split('\n').filter((l) => l.endsWith(' missing')).map((l) => l.split(' ')[0]));
    for (const f of files.filter((x) => missing.has(x.blob))) {
      missing.delete(f.blob);
      const written = f.symlink
        ? await git(repo.root, ['hash-object', '-w', '--no-filters', '--stdin'], { input: fs.readlinkSync(f.abs) })
        : await git(repo.root, ['hash-object', '-w', '--no-filters', '--', f.abs]);
      if (written.trim() !== f.blob) throw new GitError(`contenu de ${f.path} modifié pendant la garde de l'état`);
    }
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ctb-state-'));
    try {
      const env = { GIT_INDEX_FILE: path.join(temp, 'index') };
      await git(repo.root, ['read-tree', '--empty'], { env });
      if (files.length) {
        await git(repo.root, ['update-index', '-z', '--index-info'], { env, input: files.map((f) => `${f.mode} ${f.blob}\t${f.path}\0`).join('') });
      }
      const written = (await git(repo.root, ['write-tree'], { env })).trim();
      if (written !== tree) throw new GitError(`arbre écrit ${written} différent de l'état calculé ${tree}`);
    } finally {
      fs.rmSync(temp, { recursive: true, force: true });
    }
    const commit = (await git(repo.root, ['commit-tree', tree, ...(tip ? ['-p', tip] : []), '-m', `État des sources de ${project}`], { env: author })).trim();
    const zero = '0'.repeat(repo.algorithm === 'sha256' ? 64 : 40);
    await git(repo.root, ['update-ref', '--no-deref', ref, commit, tip ?? zero]);
    return commit;
  });
}
