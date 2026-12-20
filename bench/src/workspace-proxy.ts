import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createTwoFilesPatch } from 'diff';
import { BenchError } from './common.ts';
import type { Contract } from './config.ts';
import * as repository from './repository.ts';
import { commitWorkspaceState, layoutOf, stateRow, type StateFile, type StateRow } from './states.ts';
import {
  activeTxForProject,
  assertNotProjectSecret,
  captureTxMutation,
  normalizeWorkspacePath,
  requireWritableTx,
  assertTxPath,
  secretsRelPath,
  type TxCaller,
  type TxProject,
} from './workspace-tx.ts';
import { loadWorkspaceIgnore } from './workspace-ignore.ts';
import { defaultShellTimeoutMs, maxShellOutputBytes, maxShellTimeoutMs, wsShellExec } from './workspace-shell.ts';

/**
 * Proxy de workspace et de commandes pour les agents :
 * - Lectures MVCC cohérentes sur états nommés immuables (ws_list, ws_read, ws_grep, ws_diff) ;
 * - Écritures réservées au détenteur de la transaction active (ws_write, ws_edit, ws_delete) ;
 * - Proxy shell réel `/bin/sh -c` (ws_exec) : RW + capture d'état pour le coder détenteur, vue OS `:ro` pour le reviewer.
 */

export const maxWorkspaceBytes = 4 * 1024 * 1024;
export const maxExecOutputBytes = maxShellOutputBytes;
export const defaultExecTimeoutMs = defaultShellTimeoutMs;
export const maxExecTimeoutMs = maxShellTimeoutMs;

const sha256Hex = (data: Buffer | string) => crypto.createHash('sha256').update(data).digest('hex');

function normalizeOptionalPrefix(raw?: string | null): string | null {
  if (raw === undefined || raw === null) return null;
  const trimmed = raw.trim().replace(/\/+$/, '');
  if (!trimmed || trimmed === '.') return null;
  return normalizeWorkspacePath(trimmed);
}

function decodeUtf8Text(buf: Buffer, label: string): string {
  if (buf.length > maxWorkspaceBytes) {
    throw new BenchError(`${label} : fichier au-delà de ${maxWorkspaceBytes} octets.`);
  }
  if (buf.includes(0)) {
    throw new BenchError(`${label} : fichier binaire non lisible en texte.`);
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buf);
  } catch {
    throw new BenchError(`${label} : contenu non UTF-8 (fichier binaire).`);
  }
}

/** Vérifie chaque segment depuis la racine du projet : refuse tout lien symbolique, sortie du dossier et fichier de secrets. */
export function inspectSafePath(
  contract: Pick<Contract, 'dir' | 'secrets'>,
  rel: string,
): { abs: string; stat: fs.Stats | null; realRoot: string } {
  assertNotProjectSecret(contract, rel);
  const realRoot = fs.realpathSync(contract.dir);
  const segments = rel.split('/');
  let current = realRoot;
  for (let i = 0; i < segments.length; i++) {
    current = path.join(current, segments[i]!);
    let st: fs.Stats;
    try {
      st = fs.lstatSync(current);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
        return { abs: path.join(realRoot, rel), stat: null, realRoot };
      }
      throw error;
    }
    if (st.isSymbolicLink()) throw new BenchError(`Lien symbolique interdit : ${rel}.`);
    const isLast = i === segments.length - 1;
    if (!isLast && !st.isDirectory()) throw new BenchError(`Chemin invalide : ${rel}.`);
    if (isLast) {
      const parentReal = fs.realpathSync(path.dirname(current));
      if (parentReal !== realRoot && !parentReal.startsWith(realRoot + path.sep)) {
        throw new BenchError(`Chemin hors du dossier du projet : ${rel}.`);
      }
      assertNotProjectSecret(contract, rel, st);
      return { abs: current, stat: st, realRoot };
    }
  }
  return { abs: path.join(realRoot, rel), stat: null, realRoot };
}

function readWorkingTextFile(contract: Pick<Contract, 'dir' | 'secrets'>, rel: string): { content: string; bytes: number; version: string } | null {
  const { abs, stat } = inspectSafePath(contract, rel);
  if (!stat) return null;
  if (!stat.isFile()) throw new BenchError(`Fichier ordinaire attendu : ${rel}.`);
  if (stat.size > maxWorkspaceBytes) throw new BenchError(`${rel} : fichier au-delà de ${maxWorkspaceBytes} octets.`);
  const buf = fs.readFileSync(abs);
  const content = decodeUtf8Text(buf, rel);
  return { content, bytes: buf.length, version: sha256Hex(buf) };
}

function stripStatePrefix(repoPath: string, prefix: string): string | null {
  if (!prefix) return repoPath;
  if (!repoPath.startsWith(prefix + '/')) return null;
  return repoPath.slice(prefix.length + 1);
}

type StateFileEntry = { rel: string; file: StateFile };

async function loadStateRow(project: TxProject, state: string): Promise<StateRow> {
  const clean = state.trim();
  if (!/^[0-9a-f]{7,64}$/i.test(clean)) throw new BenchError(`Empreinte d'état invalide : ${state}.`);
  const row = await stateRow(project.pool, project.id, clean);
  if (!row) throw new BenchError(`État inconnu du projet ${project.name} : ${state}.`);
  return row;
}

function stateEntries(contract: Pick<Contract, 'dir' | 'secrets'>, row: StateRow): StateFileEntry[] {
  const secRel = secretsRelPath(contract);
  const entries: StateFileEntry[] = [];
  for (const file of row.files) {
    if (file.mode === '120000') continue;
    const rel = stripStatePrefix(file.path, row.prefix);
    if (!rel) continue;
    let norm: string;
    try {
      norm = normalizeWorkspacePath(rel);
    } catch {
      continue;
    }
    if (secRel && norm.toLowerCase() === secRel.toLowerCase()) continue;
    entries.push({ rel: norm, file });
  }
  entries.sort((a, b) => a.rel.localeCompare(b.rel));
  return entries;
}

/** Lit les octets bruts immuables d'un fichier dans un état nommé S (via blob Git de refs/ctb/states, repli source_blob). */
async function readStateFileRaw(
  project: TxProject,
  repo: repository.Repository | null,
  entry: StateFileEntry,
): Promise<{ raw: Buffer; blob: string }> {
  if (entry.file.mode === '120000') throw new BenchError(`Lien symbolique interdit : ${entry.rel}.`);
  if (repo) {
    const raw = await repository.readObject(repo, entry.file.blob);
    if (raw !== null) {
      if (raw.length > maxWorkspaceBytes) throw new BenchError(`${entry.rel} : fichier au-delà de ${maxWorkspaceBytes} octets.`);
      return { raw, blob: entry.file.blob };
    }
  }
  if (entry.file.version) {
    const { rows } = await project.pool.query<{ content: string }>('select content from source_blob where hash = $1', [entry.file.version]);
    if (rows[0]) {
      const raw = Buffer.from(rows[0].content, 'utf8');
      return { raw, blob: entry.file.blob };
    }
  }
  throw new BenchError(`Contenu introuvable pour ${entry.rel} (blob ${entry.file.blob.slice(0, 12)}).`);
}

/** Lit le contenu texte immuable d'un fichier dans un état nommé S (via blob Git de refs/ctb/states, repli source_blob). */
async function readStateFileContent(
  project: TxProject,
  repo: repository.Repository | null,
  entry: StateFileEntry,
): Promise<{ content: string; bytes: number; blob: string }> {
  const { raw, blob } = await readStateFileRaw(project, repo, entry);
  const content = decodeUtf8Text(raw, `${entry.rel}@${blob.slice(0, 12)}`);
  return { content, bytes: raw.length, blob };
}

/** Liste les fichiers du dossier de travail courant en respectant `.gitignore` (Git et hors Git), hors `.git`, symlinks et secrets. */
export async function listWorkingFiles(contract: Pick<Contract, 'dir' | 'secrets'>, prefix: string | null): Promise<{ path: string; size: number }[]> {
  const secRel = secretsRelPath(contract);
  const repo = await repository.repositoryOf(contract.dir);
  const items: { path: string; size: number }[] = [];

  if (repo) {
    const raw = await repository.git(contract.dir, ['ls-files', '--full-name', '--cached', '--others', '--exclude-standard', '-z', '--', '.']).catch(() => null);
    if (raw !== null) {
      const paths = [...new Set(raw.split('\0').filter(Boolean))];
      for (const p of paths) {
        const stripped = stripStatePrefix(p, repo.prefix) ?? p;
        let norm: string;
        try {
          norm = normalizeWorkspacePath(stripped);
        } catch {
          continue;
        }
        if (secRel && norm.toLowerCase() === secRel.toLowerCase()) continue;
        if (prefix && norm !== prefix && !norm.startsWith(prefix + '/')) continue;
        try {
          const { stat } = inspectSafePath(contract, norm);
          if (!stat || !stat.isFile() || stat.size > maxWorkspaceBytes) continue;
          items.push({ path: norm, size: stat.size });
        } catch {
          continue;
        }
      }
      items.sort((a, b) => a.path.localeCompare(b.path));
      return items;
    }
  }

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
      if (d.name === '.git' || d.isSymbolicLink()) continue;
      const rel = relDir ? `${relDir}/${d.name}` : d.name;
      if (d.isDirectory()) {
        if (ignore.shouldSkipDir(rel)) continue;
        walk(path.join(absDir, d.name), rel);
      } else if (d.isFile()) {
        if (ignore.isIgnored(rel, false)) continue;
        if (prefix && rel !== prefix && !rel.startsWith(prefix + '/')) continue;
        try {
          const { stat } = inspectSafePath(contract, rel);
          if (stat && stat.isFile() && stat.size <= maxWorkspaceBytes) items.push({ path: rel, size: stat.size });
        } catch {
          continue;
        }
      }
    }
  };
  walk(realRoot, '');
  items.sort((a, b) => a.path.localeCompare(b.path));
  return items;
}

/** Liste les fichiers d'un état nommé immuable S (MVCC) ou du workspace courant. */
export async function wsList(project: TxProject, input: { prefix?: string; state?: string } = {}) {
  const prefix = normalizeOptionalPrefix(input.prefix);
  if (input.state?.trim()) {
    const row = await loadStateRow(project, input.state);
    const items = stateEntries(project.contract, row)
      .filter((e) => !prefix || e.rel === prefix || e.rel.startsWith(prefix + '/'))
      .map((e) => ({ path: e.rel, mode: e.file.mode, blob: e.file.blob }));
    return { project: project.name, origin: 'state' as const, state: row.state, items };
  }
  const items = await listWorkingFiles(project.contract, prefix);
  return { project: project.name, origin: 'working' as const, state: null, items };
}

function sliceLines(content: string, startLine?: number, endLine?: number): { content: string; totalLines: number; startLine: number; endLine: number } {
  const lines = content.split('\n');
  const totalLines = lines.length;
  if (startLine === undefined && endLine === undefined) {
    return { content, totalLines, startLine: 1, endLine: totalLines };
  }
  const start = startLine ?? 1;
  const end = endLine ?? totalLines;
  if (!Number.isInteger(start) || start < 1) throw new BenchError('startLine : entier >= 1 attendu.');
  if (!Number.isInteger(end) || end < start) throw new BenchError('endLine : entier >= startLine attendu.');
  const sliced = lines.slice(start - 1, Math.min(end, totalLines)).join('\n');
  return { content: sliced, totalLines, startLine: start, endLine: Math.min(end, totalLines) };
}

/** Lit un fichier depuis un état nommé immuable S (MVCC) ou depuis le workspace courant (UTF-8 ou base64 pour les binaires). */
export async function wsRead(
  project: TxProject,
  input: { path: string; state?: string; startLine?: number; endLine?: number; encoding?: 'utf8' | 'base64' },
) {
  const rel = normalizeWorkspacePath(input.path);
  assertNotProjectSecret(project.contract, rel);
  const encoding = input.encoding ?? 'utf8';

  if (input.state?.trim()) {
    const row = await loadStateRow(project, input.state);
    const entries = stateEntries(project.contract, row);
    const found = entries.find((e) => e.rel === rel);
    if (!found) throw new BenchError(`Fichier ${rel} absent de l'état ${row.state.slice(0, 12)}.`);
    const repo = await repository.repositoryOf(project.contract.dir);
    if (encoding === 'base64') {
      const { raw, blob } = await readStateFileRaw(project, repo, found);
      const b64 = raw.toString('base64');
      return {
        project: project.name,
        path: rel,
        origin: 'state' as const,
        state: row.state,
        blob,
        bytes: raw.length,
        encoding: 'base64' as const,
        content: b64,
        contentBase64: b64,
      };
    }
    const loaded = await readStateFileContent(project, repo, found);
    const sliced = sliceLines(loaded.content, input.startLine, input.endLine);
    return {
      project: project.name,
      path: rel,
      origin: 'state' as const,
      state: row.state,
      blob: loaded.blob,
      bytes: loaded.bytes,
      ...sliced,
    };
  }

  if (encoding === 'base64') {
    const { abs, stat } = inspectSafePath(project.contract, rel);
    if (!stat) throw new BenchError(`Fichier introuvable dans ${project.name} : ${rel}.`);
    if (!stat.isFile()) throw new BenchError(`Fichier ordinaire attendu : ${rel}.`);
    if (stat.size > maxWorkspaceBytes) throw new BenchError(`${rel} : fichier au-delà de ${maxWorkspaceBytes} octets.`);
    const buf = fs.readFileSync(abs);
    const b64 = buf.toString('base64');
    return {
      project: project.name,
      path: rel,
      origin: 'working' as const,
      state: null,
      version: sha256Hex(buf),
      bytes: buf.length,
      encoding: 'base64' as const,
      content: b64,
      contentBase64: b64,
    };
  }

  const file = readWorkingTextFile(project.contract, rel);
  if (!file) throw new BenchError(`Fichier introuvable dans ${project.name} : ${rel}.`);
  const sliced = sliceLines(file.content, input.startLine, input.endLine);
  return {
    project: project.name,
    path: rel,
    origin: 'working' as const,
    state: null,
    version: file.version,
    bytes: file.bytes,
    ...sliced,
  };
}

/** Recherche un motif texte ou RegExp dans un état nommé immuable S (MVCC) ou dans le workspace courant. */
export async function wsGrep(
  project: TxProject,
  input: { pattern: string; prefix?: string; state?: string; caseSensitive?: boolean; maxMatches?: number },
) {
  if (typeof input.pattern !== 'string' || !input.pattern) throw new BenchError('ws_grep : pattern obligatoire.');
  const prefix = normalizeOptionalPrefix(input.prefix);
  const maxMatches = Math.min(Math.max(input.maxMatches ?? 100, 1), 500);
  let regex: RegExp;
  try {
    regex = new RegExp(input.pattern, input.caseSensitive === false ? 'i' : '');
  } catch (error) {
    throw new BenchError(`ws_grep : motif invalide (${(error as Error).message}).`);
  }

  const matches: { path: string; line: number; text: string }[] = [];
  let truncated = false;

  if (input.state?.trim()) {
    const row = await loadStateRow(project, input.state);
    const repo = await repository.repositoryOf(project.contract.dir);
    const entries = stateEntries(project.contract, row).filter((e) => !prefix || e.rel === prefix || e.rel.startsWith(prefix + '/'));
    for (const entry of entries) {
      if (matches.length >= maxMatches) {
        truncated = true;
        break;
      }
      let content: string;
      try {
        content = (await readStateFileContent(project, repo, entry)).content;
      } catch {
        continue;
      }
      const lines = content.split('\n');
      for (let i = 0; i < lines.length; i++) {
        if (regex.test(lines[i]!)) {
          matches.push({ path: entry.rel, line: i + 1, text: lines[i]! });
          if (matches.length >= maxMatches) {
            truncated = true;
            break;
          }
        }
      }
    }
    return { project: project.name, origin: 'state' as const, state: row.state, pattern: input.pattern, matches, truncated };
  }

  const files = await listWorkingFiles(project.contract, prefix);
  for (const f of files) {
    if (matches.length >= maxMatches) {
      truncated = true;
      break;
    }
    let content: string;
    try {
      const loaded = readWorkingTextFile(project.contract, f.path);
      if (!loaded) continue;
      content = loaded.content;
    } catch {
      continue;
    }
    const lines = content.split('\n');
    for (let i = 0; i < lines.length; i++) {
      if (regex.test(lines[i]!)) {
        matches.push({ path: f.path, line: i + 1, text: lines[i]! });
        if (matches.length >= maxMatches) {
          truncated = true;
          break;
        }
      }
    }
  }
  return { project: project.name, origin: 'working' as const, state: null, pattern: input.pattern, matches, truncated };
}

type FileSnapshot = { content: string | null; binary: boolean; hash: string; blob: string | null };

function snapshotFromRaw(raw: Buffer, blob: string | null): FileSnapshot {
  const hash = sha256Hex(raw);
  if (raw.includes(0)) return { content: null, binary: true, hash, blob };
  try {
    return { content: new TextDecoder('utf-8', { fatal: true }).decode(raw), binary: false, hash, blob };
  } catch {
    return { content: null, binary: true, hash, blob };
  }
}

async function loadStateMap(project: TxProject, state: string, filterPath: string | null): Promise<{ state: string; map: Map<string, FileSnapshot> }> {
  const row = await loadStateRow(project, state);
  const repo = await repository.repositoryOf(project.contract.dir);
  const entries = stateEntries(project.contract, row).filter((e) => !filterPath || e.rel === filterPath || e.rel.startsWith(filterPath + '/'));
  const map = new Map<string, FileSnapshot>();
  for (const e of entries) {
    const { raw, blob } = await readStateFileRaw(project, repo, e);
    map.set(e.rel, snapshotFromRaw(raw, blob));
  }
  return { state: row.state, map };
}

async function loadWorkingMap(project: TxProject, filterPath: string | null): Promise<Map<string, FileSnapshot>> {
  const map = new Map<string, FileSnapshot>();
  if (filterPath) {
    const { abs, stat } = inspectSafePath(project.contract, filterPath);
    if (stat?.isFile() && stat.size <= maxWorkspaceBytes) {
      map.set(filterPath, snapshotFromRaw(fs.readFileSync(abs), null));
      return map;
    }
  }
  const files = await listWorkingFiles(project.contract, filterPath);
  for (const f of files) {
    try {
      const { abs, stat } = inspectSafePath(project.contract, f.path);
      if (stat?.isFile() && stat.size <= maxWorkspaceBytes) {
        map.set(f.path, snapshotFromRaw(fs.readFileSync(abs), null));
      }
    } catch {
      continue;
    }
  }
  return map;
}

/** Compare deux états nommés (S0 -> S1, MVCC) ou un état nommé contre le workspace courant. */
export async function wsDiff(
  project: TxProject,
  input: { fromState?: string; toState?: string; path?: string } = {},
) {
  const filterPath = normalizeOptionalPrefix(input.path);
  if (filterPath) assertNotProjectSecret(project.contract, filterPath);

  let fromStateId: string | null = input.fromState?.trim() || null;
  if (!fromStateId) {
    const active = await activeTxForProject(project.pool, project.id).catch(() => undefined);
    if (active) {
      fromStateId = active.baseState;
    } else {
      const { repo } = await layoutOf(project.contract);
      if (repo) {
        const view = await repository.observeRepository(project.contract.dir).catch(() => null);
        if (view?.repository && view.commit) {
          const head = await commitWorkspaceState(project.contract, repo, view.commit).catch(() => null);
          if (head) fromStateId = head.state;
        }
      }
    }
  }
  if (!fromStateId) throw new BenchError('ws_diff : aucun état de départ connu (donnez fromState).');

  const before = await loadStateMap(project, fromStateId, filterPath);
  let toStateId: string | null = null;
  let afterMap: Map<string, FileSnapshot>;
  if (input.toState?.trim()) {
    const after = await loadStateMap(project, input.toState, filterPath);
    toStateId = after.state;
    afterMap = after.map;
  } else {
    afterMap = await loadWorkingMap(project, filterPath);
  }

  const allPaths = [...new Set([...before.map.keys(), ...afterMap.keys()])].sort();
  const files: { path: string; status: 'added' | 'removed' | 'modified'; binary?: boolean; patch: string }[] = [];
  for (const p of allPaths) {
    const a = before.map.get(p);
    const b = afterMap.get(p);
    if (a && b && a.hash === b.hash) continue;
    const status = !a ? 'added' : !b ? 'removed' : 'modified';
    const isBinary = Boolean(a?.binary || b?.binary);
    const patch = isBinary
      ? `Binary files a/${p} and b/${p} differ\n`
      : createTwoFilesPatch(`a/${p}`, `b/${p}`, a?.content ?? '', b?.content ?? '', before.state.slice(0, 12), toStateId ? toStateId.slice(0, 12) : 'working');
    files.push({ path: p, status, ...(isBinary ? { binary: true } : {}), patch });
  }

  return {
    project: project.name,
    fromState: before.state,
    toState: toStateId,
    changed: files.length > 0,
    summary: {
      added: files.filter((f) => f.status === 'added').map((f) => f.path),
      removed: files.filter((f) => f.status === 'removed').map((f) => f.path),
      modified: files.filter((f) => f.status === 'modified').map((f) => f.path),
    },
    files,
  };
}

/** Écrit un fichier complet dans le workspace (texte UTF-8 ou binaire base64, mode 100644/100755 ; réservé au détenteur de la transaction active). */
export async function wsWrite(
  project: TxProject,
  caller: TxCaller,
  input: { path: string; content: string; createDirs?: boolean; encoding?: 'utf8' | 'base64'; mode?: '100644' | '100755' },
) {
  const tx = await requireWritableTx(project, caller, 'ws_write');
  const rel = normalizeWorkspacePath(input.path);
  assertTxPath(project.contract, tx, rel, 'ws_write');
  if (typeof input.content !== 'string') throw new BenchError('ws_write : content attendu.');
  const encoding = input.encoding ?? 'utf8';
  const buf = encoding === 'base64' ? Buffer.from(input.content, 'base64') : Buffer.from(input.content, 'utf8');
  if (buf.length > maxWorkspaceBytes) throw new BenchError(`ws_write : contenu au-delà de ${maxWorkspaceBytes} octets.`);
  if (encoding === 'utf8' && buf.includes(0)) throw new BenchError('ws_write : contenu binaire interdit en utf8 (passez encoding: "base64").');

  const { abs, stat, realRoot } = inspectSafePath(project.contract, rel);
  if (stat && !stat.isFile()) throw new BenchError(`ws_write : ${rel} existe et n'est pas un fichier ordinaire.`);
  const parent = path.dirname(abs);
  if (!fs.existsSync(parent)) {
    if (input.createDirs === false) throw new BenchError(`ws_write : dossier parent inexistant pour ${rel}.`);
    fs.mkdirSync(parent, { recursive: true });
  }
  const realParent = fs.realpathSync(parent);
  if (realParent !== realRoot && !realParent.startsWith(realRoot + path.sep)) {
    throw new BenchError(`ws_write : chemin hors du dossier du projet : ${rel}.`);
  }

  fs.writeFileSync(abs, buf);
  const mode: '100644' | '100755' | undefined = input.mode;
  if (mode === '100755' || mode === '100644') {
    fs.chmodSync(abs, mode === '100755' ? 0o755 : 0o644);
  }
  const { beforeState, after } = await captureTxMutation(project, tx, caller, 'write', {
    path: rel,
    bytes: buf.length,
    created: !stat,
    ...(encoding === 'base64' ? { binary: true } : {}),
    ...(mode ? { mode } : {}),
  });
  return {
    tx: tx.id,
    project: project.name,
    path: rel,
    created: !stat,
    bytes: buf.length,
    ...(mode ? { mode } : {}),
    beforeState,
    state: after.state,
    untracked: after.untracked,
  };
}

/** Applique un remplacement ciblé dans un fichier existant (réservé au détenteur de la transaction active). */
export async function wsEdit(
  project: TxProject,
  caller: TxCaller,
  input: { path: string; oldText: string; newText: string; replaceAll?: boolean },
) {
  const tx = await requireWritableTx(project, caller, 'ws_edit');
  const rel = normalizeWorkspacePath(input.path);
  assertTxPath(project.contract, tx, rel, 'ws_edit');
  if (typeof input.oldText !== 'string' || !input.oldText.length) throw new BenchError('ws_edit : oldText non vide attendu.');
  if (typeof input.newText !== 'string') throw new BenchError('ws_edit : newText texte attendu.');

  const { abs, stat } = inspectSafePath(project.contract, rel);
  if (!stat) throw new BenchError(`ws_edit : fichier introuvable : ${rel}.`);
  if (!stat.isFile()) throw new BenchError(`ws_edit : fichier ordinaire attendu : ${rel}.`);
  const existing = decodeUtf8Text(fs.readFileSync(abs), rel);

  const parts = existing.split(input.oldText);
  const count = parts.length - 1;
  if (count === 0) throw new BenchError(`ws_edit : oldText introuvable dans ${rel}.`);
  if (count > 1 && !input.replaceAll) {
    throw new BenchError(`ws_edit : oldText correspond à ${count} endroits dans ${rel} ; précisez le contexte ou passez replaceAll: true.`);
  }
  const updated = input.replaceAll ? parts.join(input.newText) : existing.replace(input.oldText, input.newText);
  const buf = Buffer.from(updated, 'utf8');
  if (buf.length > maxWorkspaceBytes) throw new BenchError(`ws_edit : fichier résultant au-delà de ${maxWorkspaceBytes} octets.`);

  fs.writeFileSync(abs, buf);
  const { beforeState, after } = await captureTxMutation(project, tx, caller, 'edit', {
    path: rel,
    replacements: input.replaceAll ? count : 1,
    bytes: buf.length,
  });
  return {
    tx: tx.id,
    project: project.name,
    path: rel,
    replacements: input.replaceAll ? count : 1,
    bytes: buf.length,
    beforeState,
    state: after.state,
    untracked: after.untracked,
  };
}

function collectNestedFiles(absDir: string, relDir: string, out: string[]): void {
  for (const d of fs.readdirSync(absDir, { withFileTypes: true })) {
    const rel = `${relDir}/${d.name}`;
    const full = path.join(absDir, d.name);
    if (d.isSymbolicLink()) throw new BenchError(`Lien symbolique interdit : ${rel}.`);
    if (d.isDirectory()) collectNestedFiles(full, rel, out);
    else if (d.isFile()) out.push(rel);
  }
}

/** Supprime un fichier ordinaire (ou un dossier avec `recursive: true`) du workspace (réservé au détenteur de la transaction active). */
export async function wsDelete(project: TxProject, caller: TxCaller, input: { path: string; recursive?: boolean }) {
  const tx = await requireWritableTx(project, caller, 'ws_delete');
  const rel = normalizeWorkspacePath(input.path);
  assertTxPath(project.contract, tx, rel, 'ws_delete');
  const { abs, stat } = inspectSafePath(project.contract, rel);
  if (!stat) throw new BenchError(`ws_delete : fichier ou dossier introuvable : ${rel}.`);

  if (stat.isDirectory()) {
    if (!input.recursive) {
      throw new BenchError(`ws_delete : ${rel} est un dossier (passez recursive: true pour le supprimer).`);
    }
    const nested: string[] = [];
    collectNestedFiles(abs, rel, nested);
    for (const child of nested) {
      assertNotProjectSecret(project.contract, child);
      assertTxPath(project.contract, tx, child, 'ws_delete');
    }
    fs.rmSync(abs, { recursive: true, force: false });
    const { beforeState, after } = await captureTxMutation(project, tx, caller, 'delete', { path: rel, recursive: true, count: nested.length });
    return {
      tx: tx.id,
      project: project.name,
      path: rel,
      recursive: true,
      removedFiles: nested.length,
      beforeState,
      state: after.state,
      untracked: after.untracked,
    };
  }

  if (!stat.isFile()) throw new BenchError(`ws_delete : seul un fichier ordinaire ou un dossier peut être supprimé (${rel}).`);
  fs.unlinkSync(abs);
  const { beforeState, after } = await captureTxMutation(project, tx, caller, 'delete', { path: rel });
  return {
    tx: tx.id,
    project: project.name,
    path: rel,
    beforeState,
    state: after.state,
    untracked: after.untracked,
  };
}

/** Déplace ou renomme un fichier ou un dossier dans le workspace (réservé au détenteur de la transaction active). */
export async function wsMove(
  project: TxProject,
  caller: TxCaller,
  input: { from: string; to: string; overwrite?: boolean },
) {
  const tx = await requireWritableTx(project, caller, 'ws_move');
  const fromRel = normalizeWorkspacePath(input.from);
  const toRel = normalizeWorkspacePath(input.to);
  if (fromRel === toRel) throw new BenchError(`ws_move : source et destination identiques (${fromRel}).`);
  if (toRel.startsWith(fromRel + '/')) throw new BenchError(`ws_move : impossible de déplacer ${fromRel} dans lui-même (${toRel}).`);

  assertTxPath(project.contract, tx, fromRel, 'ws_move');
  assertTxPath(project.contract, tx, toRel, 'ws_move');

  const src = inspectSafePath(project.contract, fromRel);
  if (!src.stat) throw new BenchError(`ws_move : source introuvable : ${fromRel}.`);
  if (!src.stat.isFile() && !src.stat.isDirectory()) throw new BenchError(`ws_move : fichier ou dossier attendu : ${fromRel}.`);

  if (src.stat.isDirectory()) {
    const nested: string[] = [];
    collectNestedFiles(src.abs, fromRel, nested);
    for (const child of nested) {
      assertNotProjectSecret(project.contract, child);
      assertTxPath(project.contract, tx, child, 'ws_move');
      const mapped = `${toRel}/${child.slice(fromRel.length + 1)}`;
      assertNotProjectSecret(project.contract, mapped);
      assertTxPath(project.contract, tx, mapped, 'ws_move');
    }
  }

  const dst = inspectSafePath(project.contract, toRel);
  if (dst.stat) {
    if (!input.overwrite) throw new BenchError(`ws_move : la destination existe déjà : ${toRel} (passez overwrite: true pour remplacer).`);
    if (dst.stat.isDirectory() !== src.stat.isDirectory()) {
      throw new BenchError(`ws_move : impossible de remplacer ${dst.stat.isDirectory() ? 'un dossier' : 'un fichier'} par ${src.stat.isDirectory() ? 'un dossier' : 'un fichier'}.`);
    }
    if (dst.stat.isDirectory()) fs.rmSync(dst.abs, { recursive: true, force: false });
    else fs.unlinkSync(dst.abs);
  }

  const parent = path.dirname(dst.abs);
  if (!fs.existsSync(parent)) fs.mkdirSync(parent, { recursive: true });
  const realParent = fs.realpathSync(parent);
  if (realParent !== dst.realRoot && !realParent.startsWith(dst.realRoot + path.sep)) {
    throw new BenchError(`ws_move : destination hors du dossier du projet : ${toRel}.`);
  }

  fs.renameSync(src.abs, dst.abs);
  const { beforeState, after } = await captureTxMutation(project, tx, caller, 'move', { from: fromRel, to: toRel, directory: src.stat.isDirectory() });
  return {
    tx: tx.id,
    project: project.name,
    from: fromRel,
    to: toRel,
    directory: src.stat.isDirectory(),
    beforeState,
    state: after.state,
    untracked: after.untracked,
  };
}

/** Crée un dossier dans le workspace (réservé au détenteur de la transaction active). */
export async function wsMkdir(project: TxProject, caller: TxCaller, input: { path: string; recursive?: boolean }) {
  const tx = await requireWritableTx(project, caller, 'ws_mkdir');
  const rel = normalizeWorkspacePath(input.path);
  assertTxPath(project.contract, tx, rel, 'ws_mkdir');
  const { abs, stat, realRoot } = inspectSafePath(project.contract, rel);
  if (stat && !stat.isDirectory()) throw new BenchError(`ws_mkdir : ${rel} existe déjà et n'est pas un dossier.`);
  const created = !stat;
  if (!stat) {
    fs.mkdirSync(abs, { recursive: input.recursive !== false });
    const realTarget = fs.realpathSync(abs);
    if (realTarget !== realRoot && !realTarget.startsWith(realRoot + path.sep)) {
      throw new BenchError(`ws_mkdir : chemin hors du dossier du projet : ${rel}.`);
    }
  }
  const { beforeState, after } = await captureTxMutation(project, tx, caller, 'mkdir', { path: rel, created });
  return {
    tx: tx.id,
    project: project.name,
    path: rel,
    created,
    beforeState,
    state: after.state,
  };
}

/** Exécute une commande shell réelle (`/bin/sh -c`) proxifiée : RW + capture d'état pour le coder, vue OS `:ro` pour le reviewer. */
export async function wsExec(
  project: TxProject,
  caller: TxCaller,
  input: { command: string; args?: string[]; cwd?: string; state?: string; timeoutMs?: number },
) {
  const res = await wsShellExec(project, caller, input);
  return {
    ...res,
    mutated: res.beforeState !== null && res.state !== res.beforeState,
  };
}
