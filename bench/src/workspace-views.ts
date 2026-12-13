import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type pg from 'pg';
import { BenchError } from './common.ts';
import { stateDir } from './config.ts';
import * as missions from './missions.ts';
import * as repository from './repository.ts';
import { stateRow, type StateRow } from './states.ts';
import { activeTxForProject, normalizeWorkspacePath, secretsRelPath, type TxProject } from './workspace-tx.ts';

/**
 * Vues d'état immuables matérialisées en lecture seule au niveau OS (chmod -R a-w)
 * sans aucun git worktree : construites par `git archive` depuis `refs/ctb/states/<projet>`
 * (repli `cat-file`/`source_blob`), purgées des secrets et de `.git`, et nettoyées
 * automatiquement quand la mission détentrice s'achève, s'arrête ou expire.
 */

export type WorkspaceView = {
  viewId: string;
  project: string;
  state: string;
  path: string;
  missionId: number | null;
  createdAt: string;
};

const activeViews = new Map<string, WorkspaceView>();

/** Dossier racine des vues immuables (sous CTB stateDir par défaut). */
export function viewsRootDir(baseDir?: string): string {
  return baseDir ? path.resolve(baseDir) : path.join(stateDir, 'views');
}

/** Verrouille récursivement un dossier et ses fichiers en lecture seule au niveau OS (équivalent `chmod -R a-w`). */
export function chmodReadOnlyRecursive(rootDir: string): void {
  if (!fs.existsSync(rootDir)) return;
  const dirs: string[] = [];
  const walk = (dir: string) => {
    dirs.push(dir);
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const d of entries) {
      const full = path.join(dir, d.name);
      if (d.isSymbolicLink()) continue;
      if (d.isDirectory()) {
        walk(full);
      } else if (d.isFile()) {
        const st = fs.lstatSync(full);
        fs.chmodSync(full, st.mode & ~0o222);
      }
    }
  };
  walk(rootDir);
  for (let i = dirs.length - 1; i >= 0; i--) {
    const dir = dirs[i]!;
    const st = fs.lstatSync(dir);
    fs.chmodSync(dir, st.mode & ~0o222);
  }
}

/** Restaure les droits d'écriture propriétaire (équivalent `chmod -R u+w`) avant suppression ou rafraîchissement. */
export function chmodWritableRecursive(rootDir: string): void {
  if (!fs.existsSync(rootDir)) return;
  const walk = (dir: string) => {
    try {
      const st = fs.lstatSync(dir);
      if (st.isSymbolicLink()) return;
      if (st.isDirectory()) {
        fs.chmodSync(dir, st.mode | 0o700);
        for (const d of fs.readdirSync(dir, { withFileTypes: true })) {
          const full = path.join(dir, d.name);
          if (d.isSymbolicLink()) continue;
          if (d.isDirectory()) walk(full);
          else if (d.isFile()) {
            const fst = fs.lstatSync(full);
            fs.chmodSync(full, fst.mode | 0o200);
          }
        }
      } else if (st.isFile()) {
        fs.chmodSync(dir, st.mode | 0o200);
      }
    } catch {
      // Meilleur effort : un chemin absent ou déjà nettoyé n'empêche pas la purge.
    }
  };
  walk(rootDir);
}

/** Supprime proprement un dossier potentiellement verrouillé en lecture seule. */
export function removeReadOnlyDir(rootDir: string): void {
  if (!fs.existsSync(rootDir)) return;
  chmodWritableRecursive(rootDir);
  fs.rmSync(rootDir, { recursive: true, force: true });
}

function stripPrefix(repoPath: string, prefix: string): string | null {
  if (!prefix) return repoPath;
  if (!repoPath.startsWith(prefix + '/')) return null;
  return repoPath.slice(prefix.length + 1);
}

/** Extrait un arbre Git dans `destDir` par `git archive --format=tar | tar -xf -`, sans aucun git worktree. */
async function extractGitArchive(repoRoot: string, spec: string, destDir: string): Promise<void> {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) if (!k.startsWith('GIT_')) env[k] = v;
  env.GIT_OPTIONAL_LOCKS = '0';
  env.GIT_TERMINAL_PROMPT = '0';
  env.LC_ALL = 'C';

  await new Promise<void>((resolve, reject) => {
    const gitProc = spawn('git', ['-C', repoRoot, 'archive', '--format=tar', spec], {
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const tarProc = spawn('tar', ['-xf', '-', '-C', destDir], {
      env,
      stdio: ['pipe', 'ignore', 'pipe'],
    });

    let gitErr = '';
    let tarErr = '';
    let settled = false;
    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      gitProc.kill('SIGKILL');
      tarProc.kill('SIGKILL');
      reject(err);
    };

    gitProc.stderr.on('data', (d: Buffer) => { gitErr += d.toString('utf8'); });
    tarProc.stderr.on('data', (d: Buffer) => { tarErr += d.toString('utf8'); });

    gitProc.stdout.pipe(tarProc.stdin);
    tarProc.stdin.on('error', () => {});

    gitProc.on('error', (err) => fail(new Error(`git archive : ${err.message}`)));
    tarProc.on('error', (err) => fail(new Error(`tar : ${err.message}`)));

    let gitCode: number | null = null;
    let tarCode: number | null = null;
    const checkDone = () => {
      if (settled || gitCode === null || tarCode === null) return;
      settled = true;
      if (gitCode !== 0) reject(new Error(`git archive (${gitCode}) : ${gitErr.trim() || 'échec'}`));
      else if (tarCode !== 0) reject(new Error(`tar (${tarCode}) : ${tarErr.trim() || 'échec'}`));
      else resolve();
    };

    gitProc.on('close', (code) => { gitCode = code ?? 1; checkDone(); });
    tarProc.on('close', (code) => { tarCode = code ?? 1; checkDone(); });
  });
}

/** Supprime `.git`, tout lien symbolique et le fichier de secrets éventuellement présents dans une vue matérialisée. */
function sanitizeMaterializedView(viewDir: string, secretsRel: string | null): void {
  const walk = (absDir: string, relDir: string) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(absDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const d of entries) {
      const full = path.join(absDir, d.name);
      const rel = relDir ? `${relDir}/${d.name}` : d.name;
      if (d.name.toLowerCase() === '.git' || d.isSymbolicLink()) {
        fs.rmSync(full, { recursive: true, force: true });
        continue;
      }
      if (secretsRel && rel.toLowerCase() === secretsRel.toLowerCase()) {
        fs.rmSync(full, { recursive: true, force: true });
        continue;
      }
      if (d.isDirectory()) walk(full, rel);
    }
  };
  walk(viewDir, '');
}

async function materializeFromBlobs(
  project: TxProject,
  repo: repository.Repository | null,
  row: StateRow,
  viewDir: string,
  secretsRel: string | null,
): Promise<void> {
  for (const file of row.files) {
    if (file.mode === '120000') continue;
    const rel = stripPrefix(file.path, row.prefix);
    if (!rel) continue;
    let norm: string;
    try {
      norm = normalizeWorkspacePath(rel);
    } catch {
      continue;
    }
    if (secretsRel && norm.toLowerCase() === secretsRel.toLowerCase()) continue;

    let buf: Buffer | null = null;
    if (repo) {
      buf = await repository.readObject(repo, file.blob);
    }
    if (buf === null && file.version) {
      const { rows } = await project.pool.query<{ content: string }>('select content from source_blob where hash = $1', [file.version]);
      if (rows[0]) buf = Buffer.from(rows[0].content, 'utf8');
    }
    if (buf === null) continue;

    const dest = path.join(viewDir, norm);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, buf);
    fs.chmodSync(dest, file.mode === '100755' ? 0o755 : 0o644);
  }
}

/**
 * Matérialise un état nommé immuable `S` dans un dossier propre verrouillé en lecture seule au niveau OS (`chmod -R a-w`).
 * Utilise `git archive` depuis `refs/ctb/states/<projet>` (zéro git worktree) et exclut `contract.secrets` et `.git`.
 */
export async function viewOpen(
  project: TxProject,
  input: { state: string; missionId?: number | null; baseDir?: string },
): Promise<WorkspaceView> {
  const cleanState = input.state?.trim();
  if (!cleanState || !/^[0-9a-f]{7,64}$/i.test(cleanState)) {
    throw new BenchError(`view_open : empreinte d'état invalide (${input.state}).`);
  }
  const row = await stateRow(project.pool, project.id, cleanState);
  if (!row) throw new BenchError(`view_open : état inconnu du projet ${project.name} : ${cleanState}.`);

  const shortId = crypto.randomBytes(6).toString('hex');
  const viewId = `${row.state.slice(0, 12)}-${shortId}`;
  const viewDir = path.join(viewsRootDir(input.baseDir), project.name, viewId);
  fs.mkdirSync(viewDir, { recursive: true });

  const secretsRel = secretsRelPath(project.contract);
  const repo = await repository.repositoryOf(project.contract.dir);

  try {
    let archived = false;
    if (repo) {
      // Préfère le commit archivé dans refs/ctb/states/<projet>, sinon l'objet arbre S directement.
      const candidates: string[] = [];
      if (row.repository_commit) candidates.push(row.repository_commit);
      candidates.push(row.state);

      for (const ref of candidates) {
        const spec = row.prefix ? `${ref}:${row.prefix}` : ref;
        const exists = await repository.git(repo.root, ['rev-parse', '-q', '--verify', `${spec}^{tree}`]).then((s) => Boolean(s.trim()), () => false);
        if (!exists) continue;
        await extractGitArchive(repo.root, spec, viewDir);
        archived = true;
        break;
      }
    }
    if (!archived) {
      await materializeFromBlobs(project, repo, row, viewDir, secretsRel);
    }

    // Copie en lecture seule les fichiers de test (ex. test/*.test.js) hors contract.sources pour que `ws_exec` puisse exécuter la suite de tests.
    const active = await activeTxForProject(project.pool, project.id).catch(() => undefined);
    if (active && (row.state === active.candidateState || row.state === active.currentState)) {
      const testDirs = ['test', 'tests', '__tests__'];
      const copyTests = (relDir: string) => {
        const absDir = path.join(project.contract.dir, relDir);
        if (!fs.existsSync(absDir) || !fs.statSync(absDir).isDirectory()) return;
        for (const d of fs.readdirSync(absDir, { withFileTypes: true })) {
          if (d.name.startsWith('.') || d.name === 'node_modules' || d.isSymbolicLink()) continue;
          const rel = `${relDir}/${d.name}`;
          if (secretsRel && rel.toLowerCase() === secretsRel.toLowerCase()) continue;
          const src = path.join(project.contract.dir, rel);
          const dest = path.join(viewDir, rel);
          if (d.isDirectory()) {
            copyTests(rel);
          } else if (d.isFile() && !fs.existsSync(dest)) {
            fs.mkdirSync(path.dirname(dest), { recursive: true });
            fs.copyFileSync(src, dest);
          }
        }
      };
      for (const td of testDirs) copyTests(td);
      const pkg = path.join(project.contract.dir, 'package.json');
      const destPkg = path.join(viewDir, 'package.json');
      if (fs.existsSync(pkg) && !fs.existsSync(destPkg)) fs.copyFileSync(pkg, destPkg);
    }

    sanitizeMaterializedView(viewDir, secretsRel);
    chmodReadOnlyRecursive(viewDir);
  } catch (error) {
    removeReadOnlyDir(viewDir);
    throw error;
  }

  const view: WorkspaceView = {
    viewId,
    project: project.name,
    state: row.state,
    path: viewDir,
    missionId: input.missionId ?? null,
    createdAt: new Date().toISOString(),
  };
  activeViews.set(viewId, view);
  return view;
}

/** Ferme une vue immuable : restaure `u+w` avant `rm -rf` et la retire du registre. */
export async function viewClose(viewId: string): Promise<{ viewId: string; closed: boolean }> {
  const existing = activeViews.get(viewId);
  if (!existing) return { viewId, closed: false };
  activeViews.delete(viewId);
  removeReadOnlyDir(existing.path);
  return { viewId, closed: true };
}

/** Liste les vues immuables actuellement ouvertes dans ce processus. */
export function listActiveViews(): WorkspaceView[] {
  return [...activeViews.values()];
}

/** Ferme toutes les vues immuables ouvertes pour une mission donnée. */
export async function closeMissionViews(missionId: number): Promise<string[]> {
  const closed: string[] = [];
  for (const view of [...activeViews.values()]) {
    if (view.missionId !== missionId) continue;
    await viewClose(view.viewId);
    closed.push(view.viewId);
  }
  return closed;
}

/** Nettoie les vues immuables appartenant aux missions terminées, arrêtées ou expirées (appelé par `keep()`). */
export async function cleanupMissionViews(pool: pg.Pool): Promise<string[]> {
  const missionIds = [...new Set([...activeViews.values()].map((v) => v.missionId).filter((id): id is number => id !== null))];
  if (!missionIds.length) return [];
  const finished = await missions.finishedAmong(pool, missionIds).catch(() => []);
  const closed: string[] = [];
  for (const id of finished) {
    closed.push(...(await closeMissionViews(id)));
  }
  return closed;
}

export const view_open = viewOpen;
export const view_close = viewClose;
