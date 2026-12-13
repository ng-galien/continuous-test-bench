import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { loadProject } from '../../config.ts';
import * as repository from '../../repository.ts';
import { languageOf } from '../../source-provider.ts';
import { stateRow } from '../../states.ts';
import type { ApiDb } from '../db.ts';
import { ApiError, invalidParameter, notFound } from '../errors.ts';

/** Taille maximale d'un fichier texte servi par le fournisseur de sources (1 Mio). */
export const maxSourceBytes = 1024 * 1024;

export type SourceListEntry = {
  path: string;
  language: string;
  origin: 'repository' | 'database';
  version: string | null;
};

export type SourceReadResult = {
  project: string;
  path: string;
  language: string;
  origin: 'repository' | 'database' | 'state';
  state?: string;
  version: string;
  content: string;
  bytes: number;
  observedAt: string;
};

export type SourceComparisonStatus = 'added' | 'modified' | 'deleted' | 'unchanged';

export type SourceComparison = {
  id: string;
  label: string;
  status: SourceComparisonStatus;
  before: string | null;
  after: string | null;
  beforeVersion?: string | null;
  afterVersion?: string | null;
  beforeMode?: string | null;
  afterMode?: string | null;
};

export type SourceDiffResult = {
  project: string;
  path: string;
  mode: 'git' | 'versions' | 'database' | 'states';
  changed: boolean;
  unmerged: boolean;
  comparisons: SourceComparison[];
  observedAt: string;
};

type RegisteredProject = { id: number; name: string; dir: string | null };

const sha256Hex = (data: Buffer | string) => crypto.createHash('sha256').update(data).digest('hex');
const versionPattern = /^[a-f0-9]{12,64}$/i;
const statePattern = /^[a-f0-9]{7,64}$/i;

async function registered(db: ApiDb, name: string): Promise<RegisteredProject> {
  const { rows } = await db.pool.query<RegisteredProject>('select id, name, dir from project where name = $1', [name]);
  if (!rows[0]) throw notFound(`Projet inconnu : ${name}.`);
  return rows[0];
}

/** Normalise un chemin relatif au projet et refuse toute traversée, chemin absolu, octet nul ou segment .git. */
export function normalizeSourcePath(raw: string | null | undefined): string {
  if (typeof raw !== 'string' || !raw.trim()) throw invalidParameter('path : chemin relatif attendu.');
  if (raw.includes('\0') || raw.includes('\\')) throw invalidParameter('path : caractères interdits dans le chemin.');
  const trimmed = raw.trim();
  if (trimmed.startsWith('/')) throw invalidParameter('path : chemin relatif au projet attendu.');
  const segments = trimmed.split('/');
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..') throw invalidParameter(`path : chemin hors dossier interdit (${trimmed}).`);
    if (seg.toLowerCase() === '.git') throw new ApiError('forbidden', 'Accès aux métadonnées .git interdit.');
  }
  return segments.join('/');
}

/** Chemin relatif du fichier de secrets déclaré dans bench/contract.json (ou null sans secrets). */
function declaredSecretsPath(dir: string): string | null {
  try {
    const contract = loadProject(dir);
    if (!contract.secrets) return null;
    return path.relative(contract.dir, contract.secrets).split(path.sep).join('/');
  } catch {
    try {
      const file = path.join(dir, 'bench', 'contract.json');
      if (!fs.existsSync(file)) return null;
      const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as { secrets?: unknown };
      if (typeof raw.secrets !== 'string' || !raw.secrets.trim()) return null;
      const norm = path.posix.normalize(raw.secrets.trim().replaceAll('\\', '/'));
      if (norm.startsWith('..') || path.isAbsolute(norm)) return null;
      return norm;
    } catch {
      return null;
    }
  }
}

function matchesSecretsPath(rel: string, secretsRel: string | null): boolean {
  return Boolean(secretsRel && rel.toLowerCase() === secretsRel.toLowerCase());
}

function secretsInode(dir: string, secretsRel: string | null): { dev: number; ino: number } | null {
  if (!secretsRel) return null;
  try {
    const st = fs.lstatSync(path.join(fs.realpathSync(dir), secretsRel));
    return { dev: st.dev, ino: st.ino };
  } catch {
    return null;
  }
}

function assertNotSecrets(dir: string | null, rel: string) {
  if (!dir) return;
  const secretsRel = declaredSecretsPath(dir);
  if (matchesSecretsPath(rel, secretsRel)) {
    throw new ApiError('forbidden', 'Accès au fichier de secrets du projet interdit.');
  }
}

function decodeUtf8Text(buf: Buffer, label: string): string {
  if (buf.length > maxSourceBytes) throw new ApiError('payload_too_large', `${label} : fichier au-delà de ${maxSourceBytes} octets.`);
  if (buf.includes(0)) throw invalidParameter(`${label} : fichier binaire non lisible en texte.`);
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buf);
  } catch {
    throw invalidParameter(`${label} : contenu non UTF-8 (fichier binaire).`);
  }
}

/**
 * Vérifie chaque segment du chemin depuis rootDir pour refuser tout lien symbolique et toute sortie de rootDir.
 * Retourne le chemin absolu et le stat (ou null si le fichier final n'existe pas).
 */
function inspectSafeFile(rootDir: string, rel: string): { abs: string; stat: fs.Stats | null } {
  const realRoot = fs.realpathSync(rootDir);
  const segments = rel.split('/');
  let current = realRoot;
  for (let i = 0; i < segments.length; i++) {
    current = path.join(current, segments[i]!);
    let st: fs.Stats;
    try {
      st = fs.lstatSync(current);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
        if (i === segments.length - 1) return { abs: current, stat: null };
        return { abs: path.join(realRoot, rel), stat: null };
      }
      throw error;
    }
    if (st.isSymbolicLink()) throw new ApiError('forbidden', `Lien symbolique interdit : ${rel}.`);
    const isLast = i === segments.length - 1;
    if (!isLast && !st.isDirectory()) throw invalidParameter(`Chemin invalide : ${rel}.`);
    if (isLast) {
      const parentReal = fs.realpathSync(path.dirname(current));
      if (parentReal !== realRoot && !parentReal.startsWith(realRoot + path.sep)) {
        throw new ApiError('forbidden', `Chemin hors du dossier du projet : ${rel}.`);
      }
      return { abs: current, stat: st };
    }
  }
  return { abs: path.join(realRoot, rel), stat: null };
}

function readWorkingFile(rootDir: string, rel: string): { content: string; mode: string; bytes: number } | null {
  const { abs, stat } = inspectSafeFile(rootDir, rel);
  if (!stat) return null;
  if (!stat.isFile()) throw invalidParameter(`Fichier ordinaire attendu : ${rel}.`);
  const secId = secretsInode(rootDir, declaredSecretsPath(rootDir));
  if (secId && stat.dev === secId.dev && stat.ino === secId.ino) {
    throw new ApiError('forbidden', 'Accès au fichier de secrets du projet interdit.');
  }
  if (stat.size > maxSourceBytes) throw new ApiError('payload_too_large', `${rel} : fichier au-delà de ${maxSourceBytes} octets.`);
  const buf = fs.readFileSync(abs);
  const content = decodeUtf8Text(buf, rel);
  const mode = (stat.mode & 0o111) !== 0 ? '100755' : '100644';
  return { content, mode, bytes: buf.length };
}

function runGit(cwd: string, args: string[]): { ok: boolean; stdout: Buffer; stderr: string; code?: string } {
  try {
    const stdout = execFileSync('git', args, {
      cwd,
      env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
      maxBuffer: maxSourceBytes + 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { ok: true, stdout, stderr: '' };
  } catch (error) {
    const e = error as { stdout?: Buffer; stderr?: Buffer; message?: string; code?: string };
    return { ok: false, stdout: e.stdout ?? Buffer.alloc(0), stderr: e.stderr?.toString('utf8') ?? e.message ?? '', code: e.code };
  }
}

const repoInfoCache = new Map<string, { toplevel: string; prefix: string } | null>();

function gitRepoInfo(dir: string): { toplevel: string; prefix: string } | null {
  const cached = repoInfoCache.get(dir);
  if (cached !== undefined) {
    if (cached === null || fs.existsSync(cached.toplevel)) return cached;
    repoInfoCache.delete(dir);
  }
  const top = runGit(dir, ['rev-parse', '--show-toplevel']);
  if (!top.ok) {
    repoInfoCache.set(dir, null);
    return null;
  }
  const pref = runGit(dir, ['rev-parse', '--show-prefix']);
  const info = {
    toplevel: top.stdout.toString('utf8').trim(),
    prefix: pref.ok ? pref.stdout.toString('utf8').trim() : '',
  };
  repoInfoCache.set(dir, info);
  return info;
}

function assertRegularGitMode(mode: string | null, rel: string): void {
  if (!mode) return;
  if (mode === '120000') throw new ApiError('forbidden', `Lien symbolique interdit : ${rel}.`);
  if (mode !== '100644' && mode !== '100755') throw invalidParameter(`Fichier ordinaire attendu : ${rel} (mode Git ${mode}).`);
}

function gitBlob(dir: string, spec: string, label: string): string | null {
  const sizeRes = runGit(dir, ['cat-file', '-s', spec]);
  if (sizeRes.ok) {
    const size = Number(sizeRes.stdout.toString('utf8').trim());
    if (Number.isFinite(size) && size > maxSourceBytes) {
      throw new ApiError('payload_too_large', `${label} : fichier au-delà de ${maxSourceBytes} octets.`);
    }
  }
  const res = runGit(dir, ['show', spec]);
  if (!res.ok) {
    if (res.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
      throw new ApiError('payload_too_large', `${label} : fichier au-delà de ${maxSourceBytes} octets.`);
    }
    return null;
  }
  return decodeUtf8Text(res.stdout, label);
}

function gitHeadMode(dir: string, rel: string): string | null {
  const res = runGit(dir, ['ls-tree', 'HEAD', '--', rel]);
  if (!res.ok) return null;
  const line = res.stdout.toString('utf8').trim().split('\n')[0];
  if (!line) return null;
  const mode = line.split(/\s+/)[0];
  return mode && /^\d{6}$/.test(mode) ? mode : null;
}

function gitIndexInfo(dir: string, rel: string): { mode: string | null; unmerged: boolean } {
  const res = runGit(dir, ['ls-files', '--stage', '--', rel]);
  if (!res.ok) return { mode: null, unmerged: false };
  const lines = res.stdout.toString('utf8').trim().split('\n').filter(Boolean);
  if (!lines.length) return { mode: null, unmerged: false };
  const stages = lines.map((l) => {
    const parts = l.split(/\s+/);
    return { mode: parts[0] ?? null, stage: Number(parts[2] ?? '0') };
  });
  const unmerged = stages.some((s) => s.stage > 0);
  const normal = stages.find((s) => s.stage === 0) ?? stages[0];
  return { mode: normal?.mode ?? null, unmerged };
}

function comparisonStatus(before: string | null, after: string | null): SourceComparisonStatus {
  if (before === null && after === null) return 'unchanged';
  if (before === null) return 'added';
  if (after === null) return 'deleted';
  return before === after ? 'unchanged' : 'modified';
}

async function readFromDatabase(db: ApiDb, project: string, rel: string, version?: string): Promise<{ version: string; content: string } | null> {
  if (version) {
    const { rows } = await db.pool.query<{ hash: string; content: string }>('select hash, content from source_blob where hash = $1', [version]);
    return rows[0] ? { version: rows[0].hash, content: rows[0].content } : null;
  }
  const dbPath = `${project}/${rel}`;
  const { rows } = await db.pool.query<{ hash: string; content: string }>(
    'select b.hash, b.content from source_head h join source_blob b on b.hash = h.hash where h.path = $1',
    [dbPath],
  );
  return rows[0] ? { version: rows[0].hash, content: rows[0].content } : null;
}

/** Liste les fichiers accessibles d'un projet inscrit (dépôt Git en lecture seule, ou source_head en repli). */
export async function listProjectSources(db: ApiDb, project: string, prefix?: string | null): Promise<{ project: string; origin: 'repository' | 'database'; items: SourceListEntry[] }> {
  const p = await registered(db, project);
  const cleanPrefix = prefix?.trim() ? normalizeSourcePath(prefix.trim().replace(/\/+$/, '')) : null;
  const secretsRel = p.dir ? declaredSecretsPath(p.dir) : null;

  const { rows: heads } = await db.pool.query<{ path: string; hash: string }>('select path, hash from source_head where path like $1 order by path', [`${project}/%`]);
  const headVersions = new Map<string, string>();
  for (const r of heads) headVersions.set(r.path.slice(project.length + 1), r.hash);

  if (p.dir && fs.existsSync(p.dir)) {
    const secId = secretsInode(p.dir, secretsRel);
    const repo = gitRepoInfo(p.dir);
    if (repo) {
      const listed = runGit(p.dir, ['ls-files', '--cached', '--others', '--exclude-standard', '-z']);
      if (listed.ok) {
        const rawPaths = listed.stdout.toString('utf8').split('\0').filter(Boolean);
        const items: SourceListEntry[] = [];
        for (const raw of rawPaths) {
          let norm: string;
          try {
            norm = normalizeSourcePath(raw);
          } catch {
            continue;
          }
          if (matchesSecretsPath(norm, secretsRel)) continue;
          if (cleanPrefix && norm !== cleanPrefix && !norm.startsWith(cleanPrefix + '/')) continue;
          try {
            const { stat } = inspectSafeFile(p.dir, norm);
            if (!stat || !stat.isFile() || stat.size > maxSourceBytes) continue;
            if (secId && stat.dev === secId.dev && stat.ino === secId.ino) continue;
          } catch {
            continue;
          }
          items.push({
            path: norm,
            language: languageOf(norm),
            origin: 'repository',
            version: headVersions.get(norm) ?? null,
          });
        }
        items.sort((a, b) => a.path.localeCompare(b.path));
        return { project, origin: 'repository', items };
      }
    }
  }

  const items: SourceListEntry[] = [];
  for (const [rel, hash] of headVersions) {
    if (matchesSecretsPath(rel, secretsRel)) continue;
    if (cleanPrefix && rel !== cleanPrefix && !rel.startsWith(cleanPrefix + '/')) continue;
    items.push({ path: rel, language: languageOf(rel), origin: 'database', version: hash });
  }
  items.sort((a, b) => a.path.localeCompare(b.path));
  return { project, origin: 'database', items };
}

async function readFromNamedState(
  db: ApiDb,
  p: RegisteredProject,
  rel: string,
  rawState: string,
): Promise<{ state: string; blob: string; content: string; bytes: number } | null> {
  if (!statePattern.test(rawState)) throw invalidParameter(`state : empreinte hexadécimale attendue (${rawState}).`);
  const row = await stateRow(db.pool, p.id, rawState);
  if (!row) throw notFound(`État inconnu pour ${p.name} : ${rawState}.`);
  const expectedPath = row.prefix ? `${row.prefix}/${rel}` : rel;
  const entry = row.files.find((f) => f.path === expectedPath);
  if (!entry) return null;
  if (entry.mode === '120000') throw new ApiError('forbidden', `Lien symbolique interdit : ${rel}.`);
  if (p.dir && fs.existsSync(p.dir)) {
    const repo = await repository.repositoryOf(p.dir);
    if (repo) {
      const raw = await repository.readObject(repo, entry.blob);
      if (raw !== null) {
        const content = decodeUtf8Text(raw, `${rel}@${row.state.slice(0, 12)}`);
        return { state: row.state, blob: entry.blob, content, bytes: raw.length };
      }
    }
  }
  if (entry.version) {
    const dbEntry = await readFromDatabase(db, p.name, rel, entry.version);
    if (dbEntry) {
      const buf = Buffer.from(dbEntry.content, 'utf8');
      const content = decodeUtf8Text(buf, `${rel}@${row.state.slice(0, 12)}`);
      return { state: row.state, blob: entry.blob, content, bytes: buf.length };
    }
  }
  throw notFound(`Contenu introuvable pour ${p.name}/${rel} dans l'état ${row.state}.`);
}

/** Lit le contenu texte d'un fichier du projet (état nommé immuable, courant sur disque, ou version CTB dans source_blob). */
export async function readProjectSource(
  db: ApiDb,
  project: string,
  rawPath: string | null | undefined,
  version?: string | null,
  state?: string | null,
): Promise<SourceReadResult> {
  const p = await registered(db, project);
  const rel = normalizeSourcePath(rawPath);
  assertNotSecrets(p.dir, rel);

  const cleanVersion = version?.trim() || null;
  const cleanState = state?.trim() || null;
  if (cleanVersion && cleanState) throw invalidParameter('Donnez version ou state, pas les deux.');

  if (cleanState) {
    const found = await readFromNamedState(db, p, rel, cleanState);
    if (!found) throw notFound(`Fichier absent de l'état ${cleanState} pour ${project} : ${rel}.`);
    return {
      project,
      path: rel,
      language: languageOf(rel),
      origin: 'state',
      state: found.state,
      version: found.blob,
      content: found.content,
      bytes: found.bytes,
      observedAt: new Date().toISOString(),
    };
  }

  if (cleanVersion) {
    if (!versionPattern.test(cleanVersion)) throw invalidParameter(`version : empreinte hexadécimale attendue (${cleanVersion}).`);
    const found = await readFromDatabase(db, project, rel, cleanVersion);
    if (!found) throw notFound(`Version inconnue pour ${project}/${rel} : ${cleanVersion}.`);
    const buf = Buffer.from(found.content, 'utf8');
    decodeUtf8Text(buf, rel);
    return {
      project,
      path: rel,
      language: languageOf(rel),
      origin: 'database',
      version: found.version,
      content: found.content,
      bytes: buf.length,
      observedAt: new Date().toISOString(),
    };
  }

  if (p.dir && fs.existsSync(p.dir)) {
    const file = readWorkingFile(p.dir, rel);
    if (file) {
      return {
        project,
        path: rel,
        language: languageOf(rel),
        origin: 'repository',
        version: sha256Hex(file.content),
        content: file.content,
        bytes: file.bytes,
        observedAt: new Date().toISOString(),
      };
    }
  }

  const fallback = await readFromDatabase(db, project, rel);
  if (fallback) {
    const buf = Buffer.from(fallback.content, 'utf8');
    decodeUtf8Text(buf, rel);
    return {
      project,
      path: rel,
      language: languageOf(rel),
      origin: 'database',
      version: fallback.version,
      content: fallback.content,
      bytes: buf.length,
      observedAt: new Date().toISOString(),
    };
  }

  throw notFound(`Fichier introuvable dans ${project} : ${rel}.`);
}

/** Calcule les comparaisons avant/après d'un fichier : états nommés CTB, staged/unstaged Git, ou entre deux versions CTB. */
export async function diffProjectSource(
  db: ApiDb,
  project: string,
  rawPath: string | null | undefined,
  options: { from?: string | null; to?: string | null; fromState?: string | null; toState?: string | null } = {},
): Promise<SourceDiffResult> {
  const p = await registered(db, project);
  const rel = normalizeSourcePath(rawPath);
  assertNotSecrets(p.dir, rel);
  const observedAt = new Date().toISOString();

  const from = options.from?.trim() || null;
  const to = options.to?.trim() || null;
  const fromState = options.fromState?.trim() || null;
  const toState = options.toState?.trim() || null;
  if ((from || to) && (fromState || toState)) {
    throw invalidParameter('Ne mêlez pas from/to (versions) et fromState/toState (états nommés).');
  }
  if (fromState || toState) {
    if (!fromState) throw invalidParameter('fromState : état nommé de départ requis quand toState est fourni.');
    const beforeStateRow = await stateRow(db.pool, p.id, fromState);
    if (!beforeStateRow) throw notFound(`État de départ inconnu pour ${project} : ${fromState}.`);
    const beforeEntry = await readFromNamedState(db, p, rel, beforeStateRow.state);
    let afterContent: string | null = null;
    let afterVersion: string | null = null;
    let afterLabel = 'courant';
    if (toState) {
      const afterStateRow = await stateRow(db.pool, p.id, toState);
      if (!afterStateRow) throw notFound(`État cible inconnu pour ${project} : ${toState}.`);
      const afterEntry = await readFromNamedState(db, p, rel, afterStateRow.state);
      afterContent = afterEntry?.content ?? null;
      afterVersion = afterEntry?.blob ?? null;
      afterLabel = afterStateRow.state.slice(0, 12);
    } else if (p.dir && fs.existsSync(p.dir)) {
      const working = readWorkingFile(p.dir, rel);
      afterContent = working?.content ?? null;
      afterVersion = working ? sha256Hex(working.content) : null;
    } else {
      const fallback = await readFromDatabase(db, project, rel);
      afterContent = fallback?.content ?? null;
      afterVersion = fallback?.version ?? null;
    }
    if (beforeEntry === null && afterContent === null) {
      throw notFound(`Fichier introuvable dans ${project} : ${rel}.`);
    }
    const beforeContent = beforeEntry?.content ?? null;
    const status = comparisonStatus(beforeContent, afterContent);
    return {
      project,
      path: rel,
      mode: 'states',
      changed: status !== 'unchanged',
      unmerged: false,
      comparisons: [
        {
          id: 'states',
          label: `${beforeStateRow.state.slice(0, 12)} → ${afterLabel}`,
          status,
          before: beforeContent,
          after: afterContent,
          beforeVersion: beforeEntry?.blob ?? null,
          afterVersion,
        },
      ],
      observedAt,
    };
  }
  if (from || to) {
    if (!from) throw invalidParameter('from : empreinte de départ requise quand to est fourni.');
    if (!versionPattern.test(from)) throw invalidParameter(`from : empreinte hexadécimale attendue (${from}).`);
    const beforeEntry = await readFromDatabase(db, project, rel, from);
    if (!beforeEntry) throw notFound(`Version de départ inconnue pour ${project}/${rel} : ${from}.`);
    decodeUtf8Text(Buffer.from(beforeEntry.content, 'utf8'), `${rel} (${from})`);
    let afterContent: string | null;
    let afterVersion: string | null;
    if (to) {
      if (!versionPattern.test(to)) throw invalidParameter(`to : empreinte hexadécimale attendue (${to}).`);
      const afterEntry = await readFromDatabase(db, project, rel, to);
      if (!afterEntry) throw notFound(`Version cible inconnue pour ${project}/${rel} : ${to}.`);
      decodeUtf8Text(Buffer.from(afterEntry.content, 'utf8'), `${rel} (${to})`);
      afterContent = afterEntry.content;
      afterVersion = afterEntry.version;
    } else {
      const current = await readProjectSource(db, project, rel);
      afterContent = current.content;
      afterVersion = current.version;
    }
    const status = comparisonStatus(beforeEntry.content, afterContent);
    return {
      project,
      path: rel,
      mode: 'versions',
      changed: status !== 'unchanged',
      unmerged: false,
      comparisons: [
        {
          id: 'versions',
          label: `${from.slice(0, 12)} → ${afterVersion ? afterVersion.slice(0, 12) : 'courant'}`,
          status,
          before: beforeEntry.content,
          after: afterContent,
          beforeVersion: beforeEntry.version,
          afterVersion,
        },
      ],
      observedAt,
    };
  }

  if (p.dir && fs.existsSync(p.dir)) {
    const working = readWorkingFile(p.dir, rel);
    const repo = gitRepoInfo(p.dir);
    if (repo) {
      if (working) {
        const statusRes = runGit(p.dir, ['status', '--porcelain=v1', '-z', '--', rel]);
        if (statusRes.ok && statusRes.stdout.length === 0) {
          return {
            project,
            path: rel,
            mode: 'git',
            changed: false,
            unmerged: false,
            comparisons: [],
            observedAt,
          };
        }
      }
      const gitPath = repo.prefix ? `${repo.prefix}${rel}` : rel;
      const headMode = gitHeadMode(p.dir, rel);
      const { mode: indexMode, unmerged } = gitIndexInfo(p.dir, rel);
      assertRegularGitMode(headMode, rel);
      assertRegularGitMode(indexMode, rel);
      const headText = headMode ? gitBlob(p.dir, `HEAD:${gitPath}`, `${rel} (HEAD)`) : null;
      const indexText = indexMode && !unmerged ? gitBlob(p.dir, `:${gitPath}`, `${rel} (index)`) : null;
      const workText = working?.content ?? null;
      const workMode = working?.mode ?? null;

      if (headText === null && indexText === null && workText === null && !unmerged) {
        throw notFound(`Fichier introuvable dans ${project} : ${rel}.`);
      }

      const comparisons: SourceComparison[] = [];
      if (!unmerged && (headText !== indexText || headMode !== indexMode)) {
        comparisons.push({
          id: 'staged',
          label: 'Indexé (HEAD → index)',
          status: comparisonStatus(headText, indexText),
          before: headText,
          after: indexText,
          beforeMode: headMode,
          afterMode: indexMode,
        });
      }
      if (!unmerged && (indexText !== workText || indexMode !== workMode)) {
        comparisons.push({
          id: 'unstaged',
          label: 'Espace de travail (index → fichier)',
          status: comparisonStatus(indexText, workText),
          before: indexText,
          after: workText,
          beforeMode: indexMode,
          afterMode: workMode,
        });
      }
      return {
        project,
        path: rel,
        mode: 'git',
        changed: comparisons.length > 0 || unmerged,
        unmerged,
        comparisons,
        observedAt,
      };
    }

    const headDb = await readFromDatabase(db, project, rel);
    if (!working && !headDb) throw notFound(`Fichier introuvable dans ${project} : ${rel}.`);
    if (headDb) decodeUtf8Text(Buffer.from(headDb.content, 'utf8'), rel);
    const before = headDb?.content ?? null;
    const after = working?.content ?? null;
    const status = comparisonStatus(before, after);
    return {
      project,
      path: rel,
      mode: 'database',
      changed: status !== 'unchanged',
      unmerged: false,
      comparisons:
        status === 'unchanged'
          ? []
          : [{ id: 'working', label: 'Base du banc → fichier courant', status, before, after, beforeVersion: headDb?.version ?? null, afterVersion: after !== null ? sha256Hex(after) : null }],
      observedAt,
    };
  }

  const headDb = await readFromDatabase(db, project, rel);
  if (!headDb) throw notFound(`Fichier introuvable dans ${project} : ${rel}.`);
  decodeUtf8Text(Buffer.from(headDb.content, 'utf8'), rel);
  return { project, path: rel, mode: 'database', changed: false, unmerged: false, comparisons: [], observedAt };
}
