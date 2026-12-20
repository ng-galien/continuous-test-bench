import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { BenchError } from './common.ts';
import type { Role } from './missions.ts';
import { loadWorkspaceIgnore, type IgnoreRuleGroup, type WorkspaceIgnore } from './workspace-ignore.ts';
import { maxWorkspaceBytes } from './workspace-proxy.ts';
import { shellQuote, type ShellExecResult } from './workspace-shell.ts';
import { normalizeWorkspacePath } from './workspace-tx.ts';
import { chmodReadOnlyRecursive, chmodWritableRecursive } from './workspace-views.ts';

/**
 * Client de synchronisation locale<->distante et proxy shell distant pour le workspace POSIX distribué :
 * - `attachWorkspace` (`ctb ws attach`) : matérialise un vrai dossier POSIX local depuis `GET /ws/snapshot`,
 *   verrouille le dossier en lecture seule OS (`chmod -R a-w`) pour un relecteur ou `--read-only`,
 *   et synchronise en temps réel (< 100 ms) les deltas locaux (`POST /ws/apply`) et distants (`GET /ws/snapshot`)
 *   avec suppression d'écho SHA-256 pour le coder détenteur de la transaction active.
 * - `runRemoteShell` (`ctb ws sh`) : exécute une commande shell réelle à distance via `POST /ws/exec`.
 */

const sha256Hex = (buf: Buffer) => crypto.createHash('sha256').update(buf).digest('hex');

export type RemoteSnapshotFile = {
  path: string;
  mode: '100644' | '100755';
  sha256: string;
  size: number;
  tracked?: boolean;
  contentBase64?: string;
};

export type RemoteSnapshot = {
  project: string;
  role: Role;
  readOnly: boolean;
  state: string;
  ignoreRules?: IgnoreRuleGroup[];
  files: RemoteSnapshotFile[];
};

export type SyncDelta =
  | { op: 'upsert'; path: string; contentBase64: string; mode: '100644' | '100755' }
  | { op: 'delete'; path: string };

export type RemoteApplyResult = {
  tx: number;
  project: string;
  beforeState: string;
  state: string;
  applied: { op: 'upsert' | 'delete'; path: string; sha256?: string; mode?: '100644' | '100755'; size?: number }[];
};

export type AttachOptions = {
  project: string;
  url: string;
  token: string;
  dir: string;
  state?: string;
  readOnly?: boolean;
  once?: boolean;
  pollMs?: number;
  onSync?: (info: { direction: 'push' | 'pull'; count: number; state: string }) => void;
  onError?: (error: Error) => void;
};

export type AttachHandle = {
  dir: string;
  project: string;
  role: Role;
  readOnly: boolean;
  state: string;
  fileCount: number;
  getState(): string;
  syncNow(): Promise<{ pushed: number; pulled: number; state: string }>;
  stop(): Promise<void>;
};

export type RemoteShellOptions = {
  project: string;
  url: string;
  token: string;
  command: string;
  args?: string[];
  cwd?: string;
  state?: string;
  timeoutMs?: number;
};

/** Normalise l'adresse de base de l'API CTB (`http://host:4473` ou `http://host:4473/api/v1` -> `.../api/v1`). */
export function normalizeApiBaseUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim().replace(/\/+$/, '');
  if (!/^https?:\/\//i.test(trimmed)) {
    throw new BenchError(`Adresse HTTP CTB attendue (http:// ou https://) : ${rawUrl}.`);
  }
  return trimmed.endsWith('/api/v1') ? trimmed : `${trimmed}/api/v1`;
}

async function apiJson<T>(url: string, token: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(url, {
    ...init,
    headers: {
      authorization: `Bearer ${token.trim()}`,
      ...(init.body ? { 'content-type': 'application/json' } : {}),
      ...(init.headers ?? {}),
    },
  });
  const text = await res.text();
  let parsed: any = null;
  if (text) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = null;
    }
  }
  if (!res.ok) {
    const msg = parsed?.error?.message ?? (text || `HTTP ${res.status}`);
    throw new BenchError(`CTB API (${res.status}) : ${msg}`);
  }
  return parsed as T;
}

export async function fetchWorkspaceSnapshot(options: {
  url: string;
  project: string;
  token: string;
  state?: string;
  manifestOnly?: boolean;
}): Promise<RemoteSnapshot> {
  const base = normalizeApiBaseUrl(options.url);
  const qs = new URLSearchParams();
  if (options.state?.trim()) qs.set('state', options.state.trim());
  if (options.manifestOnly) qs.set('manifestOnly', '1');
  const query = qs.toString() ? `?${qs.toString()}` : '';
  const endpoint = `${base}/projects/${encodeURIComponent(options.project)}/ws/snapshot${query}`;
  return apiJson<RemoteSnapshot>(endpoint, options.token, { method: 'GET' });
}

export async function applyWorkspaceDeltas(options: {
  url: string;
  project: string;
  token: string;
  changes: SyncDelta[];
}): Promise<RemoteApplyResult> {
  const base = normalizeApiBaseUrl(options.url);
  const endpoint = `${base}/projects/${encodeURIComponent(options.project)}/ws/apply`;
  return apiJson<RemoteApplyResult>(endpoint, options.token, {
    method: 'POST',
    body: JSON.stringify({ changes: options.changes }),
  });
}

export async function updateRemoteScope(options: {
  url: string;
  project: string;
  token: string;
  scope?: string[];
  remove?: string[];
  tx?: number;
}) {
  const base = normalizeApiBaseUrl(options.url);
  const endpoint = `${base}/projects/${encodeURIComponent(options.project)}/ws/scope`;
  return apiJson<Record<string, unknown>>(endpoint, options.token, {
    method: 'POST',
    body: JSON.stringify({
      ...(options.scope?.length ? { scope: options.scope } : {}),
      ...(options.remove?.length ? { remove: options.remove } : {}),
      ...(options.tx !== undefined ? { tx: options.tx } : {}),
    }),
  });
}

export async function syncRemoteBranch(options: {
  url: string;
  project: string;
  token: string;
  remote?: string;
  sourceBranch?: string;
  branch?: string;
}) {
  const base = normalizeApiBaseUrl(options.url);
  const endpoint = `${base}/projects/${encodeURIComponent(options.project)}/ws/sync`;
  return apiJson<Record<string, unknown>>(endpoint, options.token, {
    method: 'POST',
    body: JSON.stringify({
      ...(options.remote ? { remote: options.remote } : {}),
      ...(options.sourceBranch ? { sourceBranch: options.sourceBranch } : {}),
      ...(options.branch ? { branch: options.branch } : {}),
    }),
  });
}

export async function runRemoteShell(options: RemoteShellOptions): Promise<ShellExecResult> {
  const base = normalizeApiBaseUrl(options.url);
  const endpoint = `${base}/projects/${encodeURIComponent(options.project)}/ws/exec`;
  return apiJson<ShellExecResult>(endpoint, options.token, {
    method: 'POST',
    body: JSON.stringify({
      command: options.command,
      ...(options.args !== undefined ? { args: options.args } : {}),
      ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
      ...(options.state !== undefined ? { state: options.state } : {}),
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    }),
  });
}

/** Reconstruit une commande shell à partir des arguments CLI après `--`. */
export function joinCliShellArgs(tokens: readonly string[]): string {
  if (!tokens.length) throw new BenchError('Commande shell attendue après --.');
  if (tokens.length === 1) return tokens[0]!;
  return tokens.map(shellQuote).join(' ');
}

function detectLocalSecretsRel(localDir: string): string | null {
  const contractFile = path.join(localDir, 'bench', 'contract.json');
  if (!fs.existsSync(contractFile)) return null;
  try {
    const raw = JSON.parse(fs.readFileSync(contractFile, 'utf8')) as { secrets?: unknown };
    if (typeof raw.secrets !== 'string' || !raw.secrets.trim()) return null;
    const norm = path.posix.normalize(raw.secrets.trim().replaceAll('\\', '/'));
    if (norm.startsWith('..') || path.isAbsolute(norm)) return null;
    return norm;
  } catch {
    return null;
  }
}

type LocalFileEntry = {
  buf: Buffer;
  sha256: string;
  mode: '100644' | '100755';
  size: number;
};

function buildLocalIgnore(
  localDir: string,
  extraRules: readonly IgnoreRuleGroup[],
  trackedPaths: ReadonlySet<string>,
): WorkspaceIgnore {
  return loadWorkspaceIgnore(localDir, {
    secretsRel: detectLocalSecretsRel(localDir),
    extraRules,
    trackedPaths,
  });
}

function scanLocalWorkspace(localDir: string, ignore: WorkspaceIgnore): Map<string, LocalFileEntry> {
  const out = new Map<string, LocalFileEntry>();
  if (!fs.existsSync(localDir)) return out;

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
      const full = path.join(absDir, d.name);
      if (d.isDirectory()) {
        if (ignore.shouldSkipDir(rel)) continue;
        walk(full, rel);
      } else if (d.isFile()) {
        let norm: string;
        try {
          norm = normalizeWorkspacePath(rel);
        } catch {
          continue;
        }
        if (ignore.isIgnored(norm, false)) continue;
        try {
          const st = fs.lstatSync(full);
          if (!st.isFile() || st.isSymbolicLink() || st.size > maxWorkspaceBytes) continue;
          const buf = fs.readFileSync(full);
          const mode: '100644' | '100755' = (st.mode & 0o111) !== 0 ? '100755' : '100644';
          out.set(norm, { buf, sha256: sha256Hex(buf), mode, size: buf.length });
        } catch {
          continue;
        }
      }
    }
  };
  walk(localDir, '');
  return out;
}

function pruneEmptyDirs(localDir: string, ignore: WorkspaceIgnore, relDir = ''): void {
  const absDir = relDir ? path.join(localDir, relDir) : localDir;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(absDir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const d of entries) {
    if (d.name === '.git' || d.isSymbolicLink() || !d.isDirectory()) continue;
    const childRel = relDir ? `${relDir}/${d.name}` : d.name;
    // Préserve les dossiers ignorés (ex. `target/`, `.venv/`) pour ne jamais détruire un répertoire d'outillage local.
    if (ignore.shouldSkipDir(childRel)) continue;
    pruneEmptyDirs(localDir, ignore, childRel);
    const childAbs = path.join(absDir, d.name);
    try {
      if (fs.readdirSync(childAbs).length === 0) fs.rmdirSync(childAbs);
    } catch {}
  }
}

function writeMaterializedFile(localDir: string, rel: string, buf: Buffer, mode: '100644' | '100755'): void {
  const norm = normalizeWorkspacePath(rel);
  const abs = path.join(localDir, norm);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, buf);
  fs.chmodSync(abs, mode === '100755' ? 0o755 : 0o644);
}

/**
 * Attache un dossier POSIX local au workspace CTB distant :
 * - Télécharge l'instantané initial (`GET /ws/snapshot`) et le matérialise dans `options.dir`.
 * - En mode lecture seule (`reviewer` ou `readOnly: true` ou `--state`) : verrouille `options.dir` au niveau OS (`chmod -R a-w`).
 * - En mode écriture (`coder` détenteur actif, sans `once`) : surveille les changements locaux (< 100 ms) -> `POST /ws/apply`
 *   et rapatrie les deltas distants -> local avec suppression d'écho SHA-256.
 */
export async function attachWorkspace(options: AttachOptions): Promise<AttachHandle> {
  const localDir = path.resolve(options.dir);
  const snapshot = await fetchWorkspaceSnapshot({
    url: options.url,
    project: options.project,
    token: options.token,
    state: options.state,
  });

  if (fs.existsSync(localDir)) {
    chmodWritableRecursive(localDir);
  }
  fs.mkdirSync(localDir, { recursive: true });

  const known = new Map<string, { sha256: string; mode: '100644' | '100755' }>();
  const expectedPaths = new Set<string>();
  let extraIgnoreRules: IgnoreRuleGroup[] = snapshot.ignoreRules ?? [];
  let trackedPaths = new Set<string>();

  for (const file of snapshot.files) {
    let norm: string;
    try {
      norm = normalizeWorkspacePath(file.path);
    } catch {
      continue;
    }
    const buf = Buffer.from(file.contentBase64 ?? '', 'base64');
    writeMaterializedFile(localDir, norm, buf, file.mode);
    known.set(norm, { sha256: sha256Hex(buf), mode: file.mode });
    expectedPaths.add(norm);
    if (file.tracked) trackedPaths.add(norm);
  }

  let currentIgnore = buildLocalIgnore(localDir, extraIgnoreRules, trackedPaths);

  // Supprime les fichiers obsolètes présents localement qui ne figurent pas dans l'instantané initial,
  // tout en préservant les artefacts locaux ignorés par les règles d'exclusion du projet.
  const preExisting = scanLocalWorkspace(localDir, currentIgnore);
  for (const rel of preExisting.keys()) {
    if (!expectedPaths.has(rel)) {
      fs.rmSync(path.join(localDir, rel), { force: true });
    }
  }
  pruneEmptyDirs(localDir, currentIgnore);

  const effectiveReadOnly = Boolean(options.readOnly || snapshot.readOnly);
  let currentState = snapshot.state;

  if (effectiveReadOnly) {
    chmodReadOnlyRecursive(localDir);
    return {
      dir: localDir,
      project: snapshot.project,
      role: snapshot.role,
      readOnly: true,
      state: currentState,
      fileCount: known.size,
      getState: () => currentState,
      syncNow: async () => ({ pushed: 0, pulled: 0, state: currentState }),
      stop: async () => {},
    };
  }

  let stopped = false;
  let inFlight: Promise<{ pushed: number; pulled: number; state: string }> | null = null;
  let timer: NodeJS.Timeout | null = null;
  let watcher: fs.FSWatcher | null = null;
  let lastErrorMsg: string | null = null;
  let backoffMs = 0;
  let backoffUntil = 0;
  let lastFailedSig: string | null = null;

  const runTick = async (force = false): Promise<{ pushed: number; pulled: number; state: string }> => {
    if (stopped) return { pushed: 0, pulled: 0, state: currentState };

    // Recharge les règles `.gitignore` locales à chaque tick pour refléter immédiatement toute édition à chaud.
    currentIgnore = buildLocalIgnore(localDir, extraIgnoreRules, trackedPaths);

    // 1. Local -> Remote : détecte créations, modifications et suppressions locales par SHA-256 + mode.
    const localFiles = scanLocalWorkspace(localDir, currentIgnore);
    const outgoing: SyncDelta[] = [];
    const outgoingMeta = new Map<string, { sha256: string; mode: '100644' | '100755' } | null>();
    const newlyIgnoredKnown: string[] = [];

    for (const [rel, entry] of localFiles) {
      const prev = known.get(rel);
      if (!prev || prev.sha256 !== entry.sha256 || prev.mode !== entry.mode) {
        outgoing.push({ op: 'upsert', path: rel, contentBase64: entry.buf.toString('base64'), mode: entry.mode });
        outgoingMeta.set(rel, { sha256: entry.sha256, mode: entry.mode });
      }
    }
    for (const rel of known.keys()) {
      if (!localFiles.has(rel)) {
        // Si un fichier non suivi précédemment synchronisé vient d'être ignoré suite à une édition à chaud de `.gitignore`,
        // on le retire de `known` sans envoyer de `delete` ni toucher à l'artefact local.
        const abs = path.join(localDir, rel);
        if (!trackedPaths.has(rel) && currentIgnore.isIgnored(rel, false) && fs.existsSync(abs)) {
          newlyIgnoredKnown.push(rel);
          continue;
        }
        outgoing.push({ op: 'delete', path: rel });
        outgoingMeta.set(rel, null);
      }
    }
    for (const rel of newlyIgnoredKnown) {
      known.delete(rel);
    }

    if (outgoing.length > 0) {
      const sig = outgoing.map((c) => `${c.op}:${c.path}:${c.op === 'upsert' ? outgoingMeta.get(c.path)?.sha256 ?? '' : ''}`).join('|');
      if (!force && lastFailedSig === sig && Date.now() < backoffUntil) {
        return { pushed: 0, pulled: 0, state: currentState };
      }
      try {
        const applied = await applyWorkspaceDeltas({
          url: options.url,
          project: options.project,
          token: options.token,
          changes: outgoing,
        });
        // Suppression d'écho SHA-256 : enregistre immédiatement l'empreinte poussée.
        for (const [rel, meta] of outgoingMeta) {
          if (meta === null) known.delete(rel);
          else known.set(rel, meta);
        }
        lastErrorMsg = null;
        lastFailedSig = null;
        backoffMs = 0;
        backoffUntil = 0;
        currentState = applied.state;
        options.onSync?.({ direction: 'push', count: outgoing.length, state: currentState });
        return { pushed: outgoing.length, pulled: 0, state: currentState };
      } catch (err) {
        lastFailedSig = sig;
        backoffMs = backoffMs ? Math.min(backoffMs * 2, 5000) : 250;
        backoffUntil = Date.now() + backoffMs;
        throw err;
      }
    }

    // 2. Remote -> Local : vérifie le manifeste distant et rapatrie les fichiers modifiés sur le pod (ex. via `ctb ws sh`).
    const manifest = await fetchWorkspaceSnapshot({
      url: options.url,
      project: options.project,
      token: options.token,
      manifestOnly: true,
    });
    if (manifest.ignoreRules) extraIgnoreRules = manifest.ignoreRules;
    const manifestTracked = new Set<string>();
    for (const f of manifest.files) {
      if (f.tracked) {
        try {
          manifestTracked.add(normalizeWorkspacePath(f.path));
        } catch {}
      }
    }
    trackedPaths = manifestTracked;

    const remoteMap = new Map(manifest.files.map((f) => [f.path, f]));
    let remoteDiffers = false;
    for (const [rel, rf] of remoteMap) {
      const prev = known.get(rel);
      if (!prev || prev.sha256 !== rf.sha256 || prev.mode !== rf.mode) {
        remoteDiffers = true;
        break;
      }
    }
    if (!remoteDiffers) {
      for (const rel of known.keys()) {
        if (!remoteMap.has(rel)) {
          remoteDiffers = true;
          break;
        }
      }
    }
    if (!remoteDiffers) {
      currentIgnore = buildLocalIgnore(localDir, extraIgnoreRules, trackedPaths);
      currentState = manifest.state;
      return { pushed: 0, pulled: 0, state: currentState };
    }

    const full = await fetchWorkspaceSnapshot({
      url: options.url,
      project: options.project,
      token: options.token,
    });
    if (full.ignoreRules) extraIgnoreRules = full.ignoreRules;
    const fullTracked = new Set<string>();
    for (const f of full.files) {
      if (f.tracked) {
        try {
          fullTracked.add(normalizeWorkspacePath(f.path));
        } catch {}
      }
    }
    trackedPaths = fullTracked;

    // Re-scanne le disque local juste avant écriture pour ne pas écraser une édition locale concurrente.
    const prePullIgnore = buildLocalIgnore(localDir, extraIgnoreRules, trackedPaths);
    const freshLocal = scanLocalWorkspace(localDir, prePullIgnore);
    const fullMap = new Map(full.files.map((f) => [f.path, f]));
    let pulled = 0;

    for (const [rel, rf] of fullMap) {
      let norm: string;
      try {
        norm = normalizeWorkspacePath(rel);
      } catch {
        continue;
      }
      const prev = known.get(norm);
      const localNow = freshLocal.get(norm);
      const locallyModified =
        (localNow && (!prev || localNow.sha256 !== prev.sha256 || localNow.mode !== prev.mode)) ||
        (!localNow && Boolean(prev));
      if (locallyModified) continue;
      if (!prev || prev.sha256 !== rf.sha256 || prev.mode !== rf.mode) {
        const buf = Buffer.from(rf.contentBase64 ?? '', 'base64');
        writeMaterializedFile(localDir, norm, buf, rf.mode);
        known.set(norm, { sha256: sha256Hex(buf), mode: rf.mode });
        pulled++;
      }
    }

    // Recalcule les règles après éventuelle réception d'un `.gitignore` mis à jour depuis le Pod.
    currentIgnore = buildLocalIgnore(localDir, extraIgnoreRules, trackedPaths);

    for (const rel of [...known.keys()]) {
      if (fullMap.has(rel)) continue;
      const prev = known.get(rel);
      const localNow = freshLocal.get(rel);
      const locallyModified = Boolean(localNow && prev && (localNow.sha256 !== prev.sha256 || localNow.mode !== prev.mode));
      if (locallyModified) continue;
      // Si un `.gitignore` mis à jour à distance vient d'ignorer cet artefact non suivi, on préserve le fichier sur disque local.
      if (!trackedPaths.has(rel) && currentIgnore.isIgnored(rel, false)) {
        known.delete(rel);
        continue;
      }
      fs.rmSync(path.join(localDir, rel), { force: true });
      known.delete(rel);
      pulled++;
    }
    if (pulled > 0) {
      pruneEmptyDirs(localDir, currentIgnore);
      options.onSync?.({ direction: 'pull', count: pulled, state: full.state });
    }
    currentState = full.state;
    return { pushed: 0, pulled, state: currentState };
  };

  const scheduleTick = (force = false): Promise<{ pushed: number; pulled: number; state: string }> => {
    const run = runTick(force).finally(() => {
      if (inFlight === run) inFlight = null;
    });
    inFlight = run;
    return run;
  };

  const syncNow = async (): Promise<{ pushed: number; pulled: number; state: string }> => {
    if (inFlight) {
      await inFlight.catch(() => {});
    }
    return scheduleTick(true);
  };

  const triggerSync = () => {
    if (stopped || inFlight) return;
    void scheduleTick(false).catch((err) => {
      const e = err instanceof Error ? err : new Error(String(err));
      if (e.message !== lastErrorMsg) {
        lastErrorMsg = e.message;
        options.onError?.(e);
      }
    });
  };

  if (!options.once) {
    const pollMs = Math.max(25, options.pollMs ?? 60);
    timer = setInterval(triggerSync, pollMs);
    timer.unref?.();
    try {
      watcher = fs.watch(localDir, { recursive: true }, (_event, filename) => {
        if (typeof filename === 'string' && currentIgnore.shouldSkipWatchPath(filename)) {
          return;
        }
        triggerSync();
      });
      watcher.on('error', () => {});
    } catch {
      // Sur les systèmes sans fs.watch récursif, l'intervalle rapide (< 100 ms) prend le relais.
    }
  }

  return {
    dir: localDir,
    project: snapshot.project,
    role: snapshot.role,
    readOnly: false,
    state: currentState,
    fileCount: known.size,
    getState: () => currentState,
    syncNow,
    stop: async () => {
      stopped = true;
      if (timer) {
        clearInterval(timer);
        timer = null;
      }
      if (watcher) {
        watcher.close();
        watcher = null;
      }
      if (inFlight) {
        await inFlight.catch(() => {});
      }
    },
  };
}
