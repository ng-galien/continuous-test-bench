import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type pg from 'pg';
import { fileOf, type Contract } from './config.ts';
import { hashOf, listSources, sourceDirOf } from './sources.ts';
import * as repository from './repository.ts';
import type { Repository, RepositoryView } from './repository.ts';
import { isGitInternalPath, isSecretWorkspacePath, loadWorkspaceIgnore } from './workspace-ignore.ts';

/**
 * État des sources d'un projet : l'ensemble exact de ses fichiers sources (ceux que son contrat déclare), commités ou
 * non, à leur chemin dans le dépôt du projet. Son identité est l'empreinte de l'arbre Git de ces seuls fichiers : deux
 * états de même contenu ont la même identité, et le même calcul sur un commit rend l'identité de l'état qu'il livre.
 */

export type Algorithm = 'sha1' | 'sha256';
export type GitMode = '100644' | '100755' | '120000';
export type StateFile = { path: string; mode: GitMode; blob: string; version?: string };
export type SourceState = {
  project: string;
  state: string;
  algorithm: Algorithm;
  prefix: string;
  files: StateFile[];
  /** Fichiers sources que Git ne suit pas ou ignore ; aucun commit ne livre alors cet état. */
  untracked: string[];
};

type Layout = { prefix: string; algorithm: Algorithm };

const objectId = (algorithm: Algorithm, type: string, body: Buffer) =>
  crypto.createHash(algorithm).update(`${type} ${body.length}\0`).update(body).digest('hex');

export const blobId = (algorithm: Algorithm, content: Buffer) => objectId(algorithm, 'blob', content);

/** Empreinte de l'arbre Git formé par ces fichiers (chemins depuis la racine du dépôt). */
export function treeId(algorithm: Algorithm, files: Pick<StateFile, 'path' | 'mode' | 'blob'>[]): string {
  type Node = { files: Map<string, { mode: string; blob: string }>; dirs: Map<string, Node> };
  const root: Node = { files: new Map(), dirs: new Map() };
  for (const f of files) {
    const parts = f.path.split('/');
    let node = root;
    for (const part of parts.slice(0, -1)) {
      if (!node.dirs.has(part)) node.dirs.set(part, { files: new Map(), dirs: new Map() });
      node = node.dirs.get(part)!;
    }
    node.files.set(parts[parts.length - 1], { mode: f.mode, blob: f.blob });
  }
  const write = (node: Node): string => {
    const entries = [
      ...[...node.files].map(([name, f]) => ({ name, key: name, mode: f.mode, id: f.blob })),
      ...[...node.dirs].map(([name, child]) => ({ name, key: name + '/', mode: '40000', id: write(child) })),
    ].sort((a, b) => Buffer.compare(Buffer.from(a.key), Buffer.from(b.key)));
    const body = Buffer.concat(entries.flatMap((e) => [Buffer.from(`${e.mode} ${e.name}\0`), Buffer.from(e.id, 'hex')]));
    return objectId(algorithm, 'tree', body);
  };
  return write(root);
}

/** Chemin dans le dépôt d'un chemin enregistré (préfixé par le nom du projet). */
export function repoPath(contract: Pick<Contract, 'name'>, prefix: string, registered: string): string {
  const rel = registered === contract.name ? '' : registered.slice(contract.name.length + 1);
  return [prefix, rel].filter(Boolean).join('/');
}

/** Chemin enregistré d'un chemin du dépôt ; null hors du dossier du projet. */
export function registeredPath(contract: Pick<Contract, 'name'>, prefix: string, inRepo: string): string | null {
  if (prefix && !inRepo.startsWith(prefix + '/')) return null;
  return `${contract.name}/${prefix ? inRepo.slice(prefix.length + 1) : inRepo}`;
}

type Cached = { stamp: string; mode: GitMode; blob: string; version: string; content: string; symlink: boolean };
const fileCache = new Map<string, Cached>();

function readSource(abs: string, algorithm: Algorithm): Cached {
  const stat = fs.lstatSync(abs, { bigint: true });
  const stamp = [algorithm, stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs, stat.mode].join('/');
  const cached = fileCache.get(abs);
  if (cached?.stamp === stamp) return cached;
  const symlink = stat.isSymbolicLink();
  const bytes = symlink ? Buffer.from(fs.readlinkSync(abs)) : fs.readFileSync(abs);
  const content = bytes.toString('utf8');
  const entry: Cached = {
    stamp,
    symlink,
    mode: symlink ? '120000' : (Number(stat.mode) & 0o100) ? '100755' : '100644',
    blob: blobId(algorithm, bytes),
    version: hashOf(content),
    content,
  };
  fileCache.set(abs, entry);
  return entry;
}

/** Disposition des chemins de l'état : celle du dépôt du projet, ou la racine du projet avec sha1 hors de tout dépôt. */
export async function layoutOf(contract: Pick<Contract, 'dir'>): Promise<{ repo: Repository | null; layout: Layout }> {
  const repo = await repository.repositoryOf(contract.dir);
  return { repo, layout: repo ? { prefix: repo.prefix, algorithm: repo.algorithm } : { prefix: '', algorithm: 'sha1' } };
}

/** État du dossier de travail d'un projet, avec le contenu de chaque fichier pour le garder. */
export function workingState(contract: Contract, layout: Layout): SourceState & { contents: Map<string, { abs: string; content: string; symlink: boolean }> } {
  const files: StateFile[] = [];
  const contents = new Map<string, { abs: string; content: string; symlink: boolean }>();
  for (const rel of listSources(contract)) {
    const abs = fileOf(contract, rel);
    let entry: Cached;
    try {
      entry = readSource(abs, layout.algorithm);
    } catch {
      continue;
    }
    const at = repoPath(contract, layout.prefix, rel);
    files.push({ path: at, mode: entry.mode, blob: entry.blob, version: entry.version });
    contents.set(at, { abs, content: entry.content, symlink: entry.symlink });
  }
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { project: contract.name, state: treeId(layout.algorithm, files), algorithm: layout.algorithm, prefix: layout.prefix, files, untracked: [], contents };
}

/** État que livre un commit du dépôt du projet : ses fichiers retenus par le même contrat. */
export async function commitState(contract: Contract, repo: Repository, commit: string): Promise<SourceState> {
  const files: StateFile[] = [];
  for (const e of await repository.listTree(repo, commit, repo.prefix)) {
    if (e.type !== 'blob') continue;
    const rel = registeredPath(contract, repo.prefix, e.path);
    if (rel && sourceDirOf(contract, rel)) files.push({ path: e.path, mode: e.mode as GitMode, blob: e.id });
  }
  return { project: contract.name, state: treeId(repo.algorithm, files), algorithm: repo.algorithm, prefix: repo.prefix, files, untracked: [] };
}

export type StateDiff = { added: string[]; removed: string[]; modified: string[] };

export function compareFiles(from: Pick<StateFile, 'path' | 'mode' | 'blob'>[], to: Pick<StateFile, 'path' | 'mode' | 'blob'>[]): StateDiff {
  const a = new Map(from.map((f) => [f.path, `${f.mode} ${f.blob}`]));
  const b = new Map(to.map((f) => [f.path, `${f.mode} ${f.blob}`]));
  return {
    added: [...b.keys()].filter((p) => !a.has(p)).sort(),
    removed: [...a.keys()].filter((p) => !b.has(p)).sort(),
    modified: [...b.keys()].filter((p) => a.has(p) && a.get(p) !== b.get(p)).sort(),
  };
}

export const diffSize = (d: StateDiff) => d.added.length + d.removed.length + d.modified.length;

/** Phrase de la conséquence d'une source non suivie par Git. */
export const untrackedNote = (files: string[]) =>
  `sources hors du suivi de Git : ${files.join(', ')} ; aucun commit ne livre cet état`;

/**
 * Phrase des sources non suivies d'un état enregistré : le constat date de l'observation de l'état ; avec `trackedNow`,
 * suivi actuel de Git, elle dit lesquelles Git suit maintenant et lesquelles restent hors de son suivi.
 */
export function untrackedSeenNote(files: string[], trackedNow: Set<string> | null = null, when = "quand l'état a été vu"): string {
  let note = `sources hors du suivi de Git ${when} : ${files.join(', ')}`;
  if (trackedNow) {
    const now = files.filter((f) => trackedNow.has(f));
    const still = files.filter((f) => !trackedNow.has(f));
    if (now.length) note += ` ; suivies par Git maintenant : ${now.join(', ')}`;
    if (still.length) note += ` ; toujours hors du suivi de Git : ${still.join(', ')}`;
  }
  return note;
}

/** Chemins que Git suit maintenant dans le dossier d'un projet ; null hors dépôt. */
export async function trackedNow(dir: string): Promise<Set<string> | null> {
  return repository.trackedPaths(dir).catch(() => null);
}

/**
 * Écart entre les sources reçues d'un projet et l'état attesté par une baseline : fichiers absents parce que Git ne les
 * suivait pas à la baseline, fichiers au contenu différent, ajoutés, retirés.
 */
export function compareToAttested(contract: Contract, attested: Pick<SourceState, 'state' | 'algorithm' | 'prefix' | 'files' | 'untracked'>) {
  const received = workingState(contract, { prefix: attested.prefix, algorithm: attested.algorithm });
  const diff = compareFiles(attested.files, received.files);
  const untracked = new Set(attested.untracked);
  return {
    conform: received.state === attested.state,
    received: received.state,
    untrackedMissing: diff.removed.filter((p) => untracked.has(p)),
    removed: diff.removed.filter((p) => !untracked.has(p)),
    modified: diff.modified,
    added: diff.added,
  };
}

/** Lignes qui disent l'écart d'un projet à l'état de sa baseline ; `tracked` : chemins que Git suit dans le checkout reçu. */
export function attestedLines(project: string, baseline: number | undefined, attested: Pick<SourceState, 'state'>, gap: ReturnType<typeof compareToAttested>, tracked: Set<string> | null = null): string[] {
  const of = `baseline${baseline ? ` ${baseline}` : ''}`;
  if (gap.conform) return [`Sources de ${project} conformes à la ${of} (état ${attested.state.slice(0, 12)}).`];
  const lines = [`Sources de ${project} différentes de l'état de la ${of} (état attesté ${attested.state.slice(0, 12)}, reçu ${gap.received.slice(0, 12)}) :`];
  if (gap.untrackedMissing.length) lines.push(`  absents, ${untrackedSeenNote(gap.untrackedMissing, tracked, 'à la baseline').replace(/^sources /, '')}`);
  if (gap.modified.length) lines.push(`  contenu différent : ${gap.modified.join(', ')}`);
  if (gap.added.length) lines.push(`  ajoutés depuis la baseline : ${gap.added.join(', ')}`);
  if (gap.removed.length) lines.push(`  retirés depuis la baseline : ${gap.removed.join(', ')}`);
  return lines;
}

/** État courant du dossier de travail d'un projet et ses sources hors du suivi de Git, sans rien écrire. */
export async function currentState(contract: Contract) {
  const { repo, layout } = await layoutOf(contract);
  const current = workingState(contract, layout);
  if (repo) {
    const tracked = await repository.trackedPaths(contract.dir).catch(() => null);
    if (tracked) current.untracked = current.files.filter((f) => !tracked.has(f.path)).map((f) => f.path);
  }
  return { repo, layout, current };
}

type Owner = { id: number; name: string; contract: Contract; pool: pg.Pool };

/**
 * Calcule l'état courant d'un projet, l'enregistre en base et le garde dans son dépôt. Une garde impossible dans le
 * dépôt n'empêche pas l'état d'être nommé : la raison est rendue dans `storeError`.
 */
export async function observeState(owner: Owner, storeBlob?: (path: string, content: string) => Promise<string>): Promise<SourceState & { commit: string | null; storeError?: string }> {
  const { repo, layout, current } = await currentState(owner.contract);
  const known = await owner.pool.query<{ repository_commit: string | null }>('select repository_commit from source_state where project_id = $1 and state = $2', [owner.id, current.state]);
  let commit = known.rows[0]?.repository_commit ?? null;
  let storeError: string | undefined;
  if (repo) {
    try {
      commit = await repository.storeState(repo, owner.name, current.state, current.files.map((f) => ({ path: f.path, mode: f.mode, blob: f.blob, ...current.contents.get(f.path)! })));
    } catch (error) {
      storeError = (error as Error).message;
    }
  }
  if (!known.rows.length && storeBlob) {
    for (const f of current.files) {
      const c = current.contents.get(f.path)!;
      if (!c.symlink) await storeBlob(registeredPath(owner.contract, layout.prefix, f.path)!, c.content);
    }
  }
  await owner.pool.query(
    `insert into source_state (project_id, state, algorithm, prefix, files, untracked, repository_commit) values ($1, $2, $3, $4, $5, $6, $7)
     on conflict (project_id, state) do update set untracked = excluded.untracked, repository_commit = coalesce(excluded.repository_commit, source_state.repository_commit)`,
    [owner.id, current.state, current.algorithm, current.prefix, JSON.stringify(current.files), JSON.stringify(current.untracked), commit],
  );
  const { contents: _contents, ...state } = current;
  return { ...state, commit, ...(storeError ? { storeError } : {}) };
}

const lastState = new Map<number, string>();

/** Dernier état observé d'un projet par ce processus. */
export const lastObserved = (projectId: number) => lastState.get(projectId) ?? null;

/** Observe l'état courant d'un projet et le retient comme dernier état ; une erreur ne bloque pas l'appelant. */
export async function advanceState(owner: Owner, storeBlob?: (path: string, content: string) => Promise<string>) {
  try {
    const named = await observeState(owner, storeBlob);
    lastState.set(owner.id, named.state);
    return named;
  } catch (error) {
    console.error(`état des sources de ${owner.name} non nommé`, error);
    return null;
  }
}

/** Observe et garde l'état courant d'un projet sans en faire le point de départ du prochain changement ; null en cas d'erreur. */
export async function nameState(owner: Owner): Promise<string | null> {
  try {
    return (await observeState(owner)).state;
  } catch (error) {
    console.error(`état des sources de ${owner.name} non nommé`, error);
    return null;
  }
}

/** Résumé d'un état pour une réponse : identité, algorithme et, s'il y en a, sources hors du suivi de Git. */
export function stateSummary(s: Pick<SourceState, 'state' | 'algorithm' | 'untracked'>) {
  return { state: s.state, algorithm: s.algorithm, ...(s.untracked.length ? { untracked: s.untracked, note: untrackedNote(s.untracked) } : {}) };
}

/** Opération de gestion de versions reconnue à l'arrivée d'un changement. */
export type Operation = { kind: 'branch-switch' | 'checkout' | 'restore'; commit: string; branch: string | null; text: string };

const lastHead = new Map<string, { commit: string | null; branch: string | null }>();

/** Retient le commit et la branche courants du dépôt d'un projet, pour reconnaître un changement de branche ensuite. */
export async function noteHead(contract: Contract): Promise<void> {
  const view = await repository.observeRepository(contract.dir).catch(() => null);
  if (view?.repository) lastHead.set(contract.dir, { commit: view.commit, branch: view.branch });
}

/**
 * Qualifie un changement : l'état d'arrivée est celui du commit courant et ce commit ou la branche viennent de changer
 * (changement de branche, retour à un commit), ou le commit n'a pas bougé et le dossier revient à son état.
 */
export async function recognizeOperation(contract: Contract, from: string | null, to: string): Promise<Operation | null> {
  const { repo } = await layoutOf(contract);
  if (!repo) return null;
  const view = await repository.observeRepository(contract.dir).catch(() => null);
  if (!view?.repository || !view.commit) return null;
  const before = lastHead.get(contract.dir);
  lastHead.set(contract.dir, { commit: view.commit, branch: view.branch });
  const head = await commitState(contract, repo, view.commit).catch(() => null);
  if (!head || head.state !== to || from === to) return null;
  const short = view.commit.slice(0, 12);
  if (before && before.branch !== view.branch) {
    return { kind: 'branch-switch', commit: view.commit, branch: view.branch, text: `changement de branche vers ${view.branch ?? `le commit ${short} (tête détachée)`} : état du commit ${short}` };
  }
  if (before && before.commit !== view.commit) {
    return { kind: 'checkout', commit: view.commit, branch: view.branch, text: `retour au commit ${short} : état de ce commit` };
  }
  return { kind: 'restore', commit: view.commit, branch: view.branch, text: `retour au commit courant ${short} : le dossier revient à son état` };
}

export type StateRow = { state: string; algorithm: Algorithm; prefix: string; files: StateFile[]; untracked: string[]; repository_commit: string | null; first_seen_at: Date };

function projectSecretsRel(contract: Pick<Contract, 'dir' | 'secrets'>): string | null {
  if (!contract.secrets) return null;
  const rel = path.relative(contract.dir, contract.secrets).replaceAll('\\', '/');
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
  return rel;
}

function stripRepoPrefix(repoPath: string, prefix: string): string | null {
  if (!prefix) return repoPath;
  if (!repoPath.startsWith(prefix + '/')) return null;
  return repoPath.slice(prefix.length + 1);
}

/** Chemins du dépôt marqués `--skip-worktree` dans l'index Git sous le dossier du projet. */
export async function skipWorktreePaths(dir: string): Promise<Set<string>> {
  const out = await repository.git(dir, ['ls-files', '-v', '-z', '--full-name', '--', '.']).catch(() => '');
  const set = new Set<string>();
  for (const entry of out.split('\0')) {
    if (entry.length > 2 && (entry[0] === 'S' || entry[0] === 's') && entry[1] === ' ') {
      set.add(entry.slice(2));
    }
  }
  return set;
}

type WorkspaceCached = { stamp: string; mode: GitMode; blob: string; version?: string; binary: boolean };
const workspaceFileCache = new Map<string, WorkspaceCached>();

function readWorkspaceFile(abs: string, algorithm: Algorithm): WorkspaceCached {
  const stat = fs.lstatSync(abs, { bigint: true });
  const stamp = [algorithm, stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs, stat.mode].join('/');
  const cached = workspaceFileCache.get(abs);
  if (cached?.stamp === stamp) return cached;
  const bytes = fs.readFileSync(abs);
  const binary = bytes.includes(0);
  const entry: WorkspaceCached = {
    stamp,
    mode: (Number(stat.mode) & 0o100) ? '100755' : '100644',
    blob: blobId(algorithm, bytes),
    binary,
    ...(binary ? {} : { version: hashOf(bytes.toString('utf8')) }),
  };
  workspaceFileCache.set(abs, entry);
  return entry;
}

/**
 * État complet du workspace livrable d'un projet : tous les fichiers versionnables du dossier
 * (code, tests, manifests, configs, CSS, SQL, assets binaires, scripts exécutables), filtrés par
 * `.gitignore` + invariants de sécurité (`.git`, secrets, liens symboliques), et respectueux des
 * fichiers `--skip-worktree` (ex. réécritures Kubernetes de `bench/contract.json`).
 */
export async function workingWorkspaceState(
  contract: Contract,
  repo: Repository | null,
): Promise<SourceState & { contents: Map<string, { abs: string; symlink: boolean }> }> {
  const layout: Layout = repo ? { prefix: repo.prefix, algorithm: repo.algorithm } : { prefix: '', algorithm: 'sha1' };
  const secRel = projectSecretsRel(contract);
  const files: StateFile[] = [];
  const contents = new Map<string, { abs: string; symlink: boolean }>();
  let trackedSet: Set<string> | null = null;
  const relCandidates: string[] = [];

  if (repo) {
    const [raw, tracked] = await Promise.all([
      repository.git(contract.dir, ['ls-files', '--full-name', '--cached', '--others', '--exclude-standard', '-z', '--', '.']).catch(() => null),
      repository.trackedPaths(contract.dir).catch(() => null),
    ]);
    trackedSet = tracked;
    if (raw !== null) {
      for (const p of new Set(raw.split('\0').filter(Boolean))) {
        const rel = stripRepoPrefix(p, repo.prefix);
        if (rel) relCandidates.push(rel);
      }
    }
  }

  if (!relCandidates.length && !repo) {
    const realRoot = fs.realpathSync(contract.dir);
    const ignore = loadWorkspaceIgnore(realRoot, { secretsRel: secRel });
    const walk = (absDir: string, relDir: string) => {
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(absDir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const d of entries) {
        const rel = relDir ? `${relDir}/${d.name}` : d.name;
        if (d.isSymbolicLink() || isGitInternalPath(rel) || isSecretWorkspacePath(rel, secRel)) continue;
        if (d.isDirectory()) {
          if (ignore.isIgnored(rel, true)) continue;
          walk(path.join(absDir, d.name), rel);
        } else if (d.isFile()) {
          if (ignore.isIgnored(rel, false)) continue;
          relCandidates.push(rel);
        }
      }
    };
    walk(realRoot, '');
  }

  const skipped = repo ? await skipWorktreePaths(contract.dir) : new Set<string>();
  const headMap = new Map<string, { mode: GitMode; blob: string }>();
  if (repo && skipped.size > 0) {
    const headTree = await repository.listTree(repo, 'HEAD', repo.prefix).catch(() => []);
    for (const e of headTree) {
      if (e.type === 'blob' && e.mode !== '120000') {
        headMap.set(e.path, { mode: e.mode === '100755' ? '100755' : '100644', blob: e.id });
      }
    }
  }

  const realRoot = fs.realpathSync(contract.dir);
  for (const rel of relCandidates) {
    if (isGitInternalPath(rel) || isSecretWorkspacePath(rel, secRel)) continue;
    const at = layout.prefix ? `${layout.prefix}/${rel}` : rel;
    const abs = path.join(realRoot, rel);
    if (skipped.has(at) && headMap.has(at)) {
      const h = headMap.get(at)!;
      files.push({ path: at, mode: h.mode, blob: h.blob });
      contents.set(at, { abs, symlink: false });
      continue;
    }
    let st: fs.Stats;
    try {
      st = fs.lstatSync(abs);
    } catch {
      continue;
    }
    if (st.isSymbolicLink() || !st.isFile()) continue;
    const entry = readWorkspaceFile(abs, layout.algorithm);
    files.push({ path: at, mode: entry.mode, blob: entry.blob, ...(entry.version ? { version: entry.version } : {}) });
    contents.set(at, { abs, symlink: false });
  }

  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const untracked = trackedSet ? files.filter((f) => !trackedSet!.has(f.path)).map((f) => f.path) : [];
  return {
    project: contract.name,
    state: treeId(layout.algorithm, files),
    algorithm: layout.algorithm,
    prefix: layout.prefix,
    files,
    untracked,
    contents,
  };
}

/** État complet du workspace livré par un commit Git donné (hors `.git`, secrets et liens symboliques). */
export async function commitWorkspaceState(contract: Contract, repo: Repository, commit: string): Promise<SourceState> {
  const secRel = projectSecretsRel(contract);
  const files: StateFile[] = [];
  for (const e of await repository.listTree(repo, commit, repo.prefix)) {
    if (e.type !== 'blob' || e.mode === '120000') continue;
    const rel = stripRepoPrefix(e.path, repo.prefix);
    if (!rel || isGitInternalPath(rel) || isSecretWorkspacePath(rel, secRel)) continue;
    files.push({ path: e.path, mode: e.mode === '100755' ? '100755' : '100644', blob: e.id });
  }
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { project: contract.name, state: treeId(repo.algorithm, files), algorithm: repo.algorithm, prefix: repo.prefix, files, untracked: [] };
}

/** Observe et archive l'état complet livrable du workspace (utilisé par les transactions `tx_*` et vues `:ro`). */
export async function observeWorkspaceState(owner: Owner): Promise<SourceState & { commit: string | null; storeError?: string }> {
  const { repo } = await layoutOf(owner.contract);
  const current = await workingWorkspaceState(owner.contract, repo);
  const known = await owner.pool.query<{ repository_commit: string | null }>('select repository_commit from source_state where project_id = $1 and state = $2', [owner.id, current.state]);
  let commit = known.rows[0]?.repository_commit ?? null;
  let storeError: string | undefined;
  if (repo) {
    try {
      commit = await repository.storeState(
        repo,
        owner.name,
        current.state,
        current.files.map((f) => ({ path: f.path, mode: f.mode, blob: f.blob, ...current.contents.get(f.path)! })),
      );
    } catch (error) {
      storeError = (error as Error).message;
    }
  }
  await owner.pool.query(
    `insert into source_state (project_id, state, algorithm, prefix, files, untracked, repository_commit) values ($1, $2, $3, $4, $5, $6, $7)
     on conflict (project_id, state) do update set untracked = excluded.untracked, repository_commit = coalesce(excluded.repository_commit, source_state.repository_commit)`,
    [owner.id, current.state, current.algorithm, current.prefix, JSON.stringify(current.files), JSON.stringify(current.untracked), commit],
  );
  const { contents: _contents, ...state } = current;
  return { ...state, commit, ...(storeError ? { storeError } : {}) };
}

type Query = Pick<pg.Pool, 'query'>;

export async function stateRow(db: Query, projectId: number, state: string): Promise<StateRow | null> {
  const { rows } = await db.query<StateRow>(
    'select state, algorithm, prefix, files, untracked, repository_commit, first_seen_at from source_state where project_id = $1 and (state = $2 or ($2 ~ \'^[0-9a-f]{7,63}$\' and starts_with(state, $2))) order by first_seen_at limit 2',
    [projectId, state],
  );
  return rows.length === 1 ? rows[0] : rows.find((r) => r.state === state) ?? null;
}

/** Ce que le banc sait d'un état : changements, rejeux, références, baselines. */
export async function knowledgeOf(db: Query, project: { id: number; name: string }, state: string) {
  const [changes, runs, references, baselines] = await Promise.all([
    db.query(
      `select id, detected_at, from_state, to_state, operation from code_change where project_id = $1 and (from_state = $2 or to_state = $2) order by id`,
      [project.id, state],
    ),
    db.query(
      `select r.id, j.name as journey, r.trigger, r.outcome, r.started_at from run r join journey j on j.id = r.journey_id where r.project_id = $1 and r.state = $2 order by r.id`,
      [project.id, state],
    ),
    db.query(
      `select ref.id, j.name as journey, ref.created_at, ref.replaced_at is null as active from reference ref join capture c on c.id = ref.capture_id join journey j on j.id = ref.journey_id
        where c.project_id = $1 and c.state = $2 order by ref.id`,
      [project.id, state],
    ),
    db.query(
      `select b.id, p.name as product, b.outcome, b.finished_at from baseline b join product p on p.id = b.product_id
        where b.versions @> $1::jsonb order by b.id`,
      [JSON.stringify([{ project: project.name, state }])],
    ),
  ]);
  return {
    changes: changes.rows.map((c: any) => ({ id: c.id, detectedAt: c.detected_at, role: c.to_state === state ? 'arrival' : 'departure', ...(c.operation ? { operation: c.operation } : {}) })),
    runs: runs.rows.map((r: any) => ({ id: r.id, journey: r.journey, trigger: r.trigger, outcome: r.outcome ?? 'running', startedAt: r.started_at })),
    references: references.rows.map((r: any) => ({ id: r.id, journey: r.journey, createdAt: r.created_at, active: r.active })),
    baselines: baselines.rows.map((b: any) => ({ id: b.id, product: b.product, outcome: b.outcome ?? 'running', finishedAt: b.finished_at })),
  };
}

/** État connu le plus proche d'un état jamais vu, et les fichiers qui les séparent. */
export async function nearestKnown(db: Query, projectId: number, files: StateFile[]) {
  const { rows } = await db.query<StateRow>(
    'select state, algorithm, prefix, files, untracked, repository_commit, first_seen_at from source_state where project_id = $1 order by first_seen_at desc limit 500',
    [projectId],
  );
  let best: { state: string; untracked: string[]; diff: StateDiff } | null = null;
  for (const r of rows) {
    const diff = compareFiles(r.files, files);
    if (!best || diffSize(diff) < diffSize(best.diff)) best = { state: r.state, untracked: r.untracked, diff };
  }
  return best;
}

export type ProjectRef = { id: number; name: string; contract: Contract };

/** Ce que le banc sait de l'état que livre un commit du dépôt d'un projet ; lecture seule. */
export async function commitReading(db: Query, project: ProjectRef, rev: string, repoOverride?: Repository) {
  const repo = repoOverride ?? (await repository.repositoryOf(project.contract.dir));
  if (!repo) return { project: project.name, commit: rev, found: false as const, reason: 'projet sans dépôt Git' };
  const commit = await repository.resolveCommit(repo, rev);
  if (!commit) return { project: project.name, commit: rev, found: false as const, reason: `commit inconnu du dépôt ${repo.root}` };
  const delivered = await commitState(project.contract, repo, commit);
  const row = await stateRow(db, project.id, delivered.state);
  const known = await knowledgeOf(db, project, delivered.state);
  const seen = Boolean(row) || known.runs.length > 0 || known.baselines.length > 0;
  const nearest = seen ? null : await nearestKnown(db, project.id, delivered.files);
  return {
    project: project.name,
    commit,
    found: true as const,
    state: delivered.state,
    algorithm: delivered.algorithm,
    seen,
    ...(row ? { firstSeenAt: row.first_seen_at } : {}),
    ...known,
    ...(nearest
      ? {
          nearest: {
            state: nearest.state,
            ...nearest.diff,
            ...(nearest.untracked.length ? { untracked: nearest.untracked, note: untrackedSeenNote(nearest.untracked, await trackedNow(project.contract.dir)) } : {}),
          },
        }
      : {}),
  };
}

/**
 * Lecture d'un commit du dépôt d'un produit : l'état de chaque projet est lu au commit épinglé (sous-module) ou au
 * même commit (même dépôt) ; les baselines dont tous les états de projets coïncident sont données.
 */
export async function productCommitReading(db: Query, product: { name: string; repository: string }, projects: ProjectRef[], rev: string) {
  const root = await repository.repositoryOf(product.repository);
  if (!root) return { product: product.name, commit: rev, found: false as const, reason: 'dépôt du produit introuvable' };
  const commit = await repository.resolveCommit(root, rev);
  if (!commit) return { product: product.name, commit: rev, found: false as const, reason: `commit inconnu du dépôt ${root.root}` };
  const readings = [];
  for (const p of projects) {
    const repo = await repository.repositoryOf(p.contract.dir);
    if (!repo) {
      readings.push({ project: p.name, found: false as const, reason: 'projet sans dépôt Git' });
      continue;
    }
    if (repo.root === root.root) {
      readings.push(await commitReading(db, p, commit, repo));
      continue;
    }
    const relative = repo.root.startsWith(root.root + '/') ? repo.root.slice(root.root.length + 1) : null;
    const pinned = relative ? await repository.gitlinkAt(root, commit, relative) : null;
    if (!pinned) readings.push({ project: p.name, found: false as const, reason: 'projet ni dans le dépôt du produit ni sous-module épinglé par ce commit' });
    else readings.push(await commitReading(db, p, pinned, repo));
  }
  const states = readings.filter((r): r is Extract<typeof r, { state: string }> => 'state' in r);
  const all = states.length === projects.length;
  let baselines: { id: number; outcome: string }[] = [];
  if (all && states.length) {
    const { rows } = await db.query<{ id: number; outcome: string | null }>(
      `select b.id, b.outcome from baseline b join product p on p.id = b.product_id where p.name = $1 and b.versions @> $2::jsonb order by b.id`,
      [product.name, JSON.stringify(states.map((s) => ({ project: s.project, state: s.state })))],
    );
    baselines = rows.map((r) => ({ id: r.id, outcome: r.outcome ?? 'running' }));
  }
  return { product: product.name, commit, found: true as const, projects: readings, baselines };
}

/** Fichiers d'un état, ou comparaison de deux états d'un projet. */
export async function stateReading(db: Query, project: { id: number; name: string; dir?: string | null }, state: string, against?: string) {
  const row = await stateRow(db, project.id, state);
  if (!row) return null;
  const tracked = row.untracked.length && project.dir ? await trackedNow(project.dir) : null;
  const base = { project: project.name, state: row.state, algorithm: row.algorithm, prefix: row.prefix, firstSeenAt: row.first_seen_at, repositoryCommit: row.repository_commit, ...(row.untracked.length ? { untracked: row.untracked, note: untrackedSeenNote(row.untracked, tracked) } : {}) };
  if (!against) return { ...base, files: row.files.map((f) => ({ path: f.path, mode: f.mode, blob: f.blob })) };
  const other = await stateRow(db, project.id, against);
  if (!other) return { ...base, against: { state: against, found: false } };
  return { ...base, against: { state: other.state, found: true }, ...compareFiles(other.files, row.files) };
}

/**
 * Observation du dépôt d'un projet et état courant de ses sources, sans rien écrire : `headState` dit si le commit
 * courant livre exactement cet état.
 */
export async function repositoryView(contract: Contract): Promise<RepositoryView & { state: string; algorithm: Algorithm; headState?: boolean; untracked?: string[] }> {
  const { repo, layout } = await layoutOf(contract);
  const current = workingState(contract, layout);
  const named = { state: current.state, algorithm: current.algorithm };
  const view = repo ? await repository.observeRepository(contract.dir).catch(() => ({ repository: false }) as const) : ({ repository: false } as const);
  if (!view.repository || !repo) return { ...view, ...named };
  const tracked = await repository.trackedPaths(contract.dir).catch(() => null);
  const untracked = tracked ? current.files.filter((f) => !tracked.has(f.path)).map((f) => f.path) : [];
  const head = view.commit ? await commitState(contract, repo, view.commit).catch(() => null) : null;
  return { ...view, ...named, headState: head?.state === current.state, ...(untracked.length ? { untracked } : {}) };
}
