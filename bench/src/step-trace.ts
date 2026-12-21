import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type pg from 'pg';
import { fileOf, traceLateMs, type Contract } from './config.ts';
import { executedLines, type ExecutedFunction, type FileCoverage, type StepCoverage, type V8Script } from './coverage.ts';
import { functionIndex, hashOf, innermostFunction, listSources, sourceDirOf, urlToSource } from './sources.ts';
import { executedLinesViaSourceMap, extractSourceMapUrl, serverSourceMap } from './sourcemap.ts';

/** Mesures communes aux pilotes : identifiants de trace, traces reçues du serveur, couverture rapportée aux fichiers. */

export const hex = (bytes: number) => crypto.randomBytes(bytes).toString('hex');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const TRACE_TTL_MS = 10 * 60 * 1000;
const COLLECTOR_TTL_MS = 5 * 60 * 1000;
const trackedTraces = new Map<string, number>();

/**
 * Enregistre un identifiant de trace ouvert par le banc : le récepteur OTLP ne garde que ces traces. La trace reste
 * suivie `ttlMs` au moins ; une trace déjà suivie plus longtemps le reste.
 */
export function trackTrace(traceId: string, ttlMs = TRACE_TTL_MS): string {
  const now = Date.now();
  trackedTraces.set(traceId, Math.max(trackedTraces.get(traceId) ?? 0, now + ttlMs));
  if (trackedTraces.size > 512) {
    for (const [id, exp] of trackedTraces) if (exp <= now) trackedTraces.delete(id);
  }
  return traceId;
}

/**
 * Fin d'un pas : sa trace reste suivie `lateMs` (traces.lateMs, 30 s par défaut) pour les spans tardifs, puis le
 * récepteur la refuse. Rien n'attend ces spans : ni le pas suivant ni la clôture du rejeu.
 */
export function settleTrace(traceId: string, lateMs = traceLateMs()): void {
  trackedTraces.set(traceId, Date.now() + lateMs);
}

/** Vrai si cet identifiant de trace a été ouvert récemment par un pas ou une connexion du banc. */
export function isTrackedTrace(traceId: string): boolean {
  const exp = trackedTraces.get(traceId);
  if (!exp) return false;
  if (exp <= Date.now()) {
    trackedTraces.delete(traceId);
    return false;
  }
  return true;
}

/**
 * Spans d'un envoi OTLP gardés par le récepteur : ceux d'une trace suivie, et ceux dont un lien vise une trace suivie
 * (traitement asynchrone lancé par un pas). La trace d'un span lié devient suivie traces.lateMs : ses autres spans,
 * dans ce même envoi ou dans ce délai, sont gardés aussi.
 */
export function acceptTrackedSpans<T extends { trace_id: string; links?: { traceId: string }[] }>(rows: T[]): T[] {
  for (const row of rows) {
    if (!isTrackedTrace(row.trace_id) && (row.links ?? []).some((l) => isTrackedTrace(l.traceId))) trackTrace(row.trace_id, traceLateMs());
  }
  return rows.filter((row) => isTrackedTrace(row.trace_id));
}

export type RemoteCoverageFile = {
  path: string;
  side?: 'server' | 'browser';
  lines: number[];
  functions?: { name: string; start: number; end: number }[];
};

export type RemoteCoverageEntry = {
  service?: string;
  traceId: string;
  files: RemoteCoverageFile[];
};

const remoteCollectors = new Map<string, number>();
const remoteCoverageBuffer = new Map<string, { exp: number; entries: RemoteCoverageEntry[] }>();
const coverageWaiters = new Map<string, Set<() => void>>();

/** Enregistre qu'un collecteur distant de couverture est actif (au démarrage ou à réception d'un lot). */
export function noteRemoteCoverageCollector(service?: string): void {
  const now = Date.now();
  remoteCollectors.set(service || 'default', now + COLLECTOR_TTL_MS);
  for (const [k, exp] of remoteCollectors) if (exp <= now) remoteCollectors.delete(k);
}

/** Vrai si au moins un collecteur distant de couverture s'est manifesté récemment. */
export function hasRemoteCoverageCollector(service?: string): boolean {
  const now = Date.now();
  for (const [k, exp] of remoteCollectors) if (exp <= now) remoteCollectors.delete(k);
  if (service && remoteCollectors.has(service)) return true;
  return remoteCollectors.size > 0;
}

/** Réinitialise l'état des collecteurs distants (utilisé en test). */
export function resetRemoteCoverageState(): void {
  remoteCollectors.clear();
  remoteCoverageBuffer.clear();
  coverageWaiters.clear();
}

/** Stocke un lot de couverture distante pour un traceId et réveille l'attente du pas correspondant. */
export function recordRemoteCoverage(entry: RemoteCoverageEntry): void {
  const traceId = entry.traceId.toLowerCase();
  const now = Date.now();
  const existing = remoteCoverageBuffer.get(traceId);
  if (existing) {
    existing.exp = now + TRACE_TTL_MS;
    existing.entries.push({ ...entry, traceId });
  } else {
    remoteCoverageBuffer.set(traceId, { exp: now + TRACE_TTL_MS, entries: [{ ...entry, traceId }] });
  }
  if (remoteCoverageBuffer.size > 512) {
    for (const [id, item] of remoteCoverageBuffer) if (item.exp <= now) remoteCoverageBuffer.delete(id);
  }
  for (const wake of coverageWaiters.get(traceId) ?? []) wake();
}

/**
 * Attend l'arrivée de la couverture distante pour un pas (au plus `maxWaitMs`).
 * Revient immédiatement (0 ms) si aucun collecteur distant n'est actif.
 * Dès le premier lot reçu, laisse une courte fenêtre `settleMs` pour d'autres services sur la même trace.
 */
export async function waitForRemoteCoverage(traceId: string, maxWaitMs = 1500, settleMs = 180): Promise<number> {
  if (!hasRemoteCoverageCollector()) return 0;
  const id = traceId.toLowerCase();
  const count = () => remoteCoverageBuffer.get(id)?.entries.length ?? 0;
  if (count() > 0) {
    if (settleMs > 0) await sleep(settleMs);
    return count();
  }
  const deadline = Date.now() + maxWaitMs;
  let wake = () => {};
  const forget = () => {
    const set = coverageWaiters.get(id);
    set?.delete(wake);
    if (set && !set.size) coverageWaiters.delete(id);
  };
  const woken = () =>
    new Promise<void>((resolve) => {
      wake = resolve;
      const set = coverageWaiters.get(id) ?? new Set();
      set.add(resolve);
      coverageWaiters.set(id, set);
    });
  try {
    while (true) {
      const arrival = woken();
      if (count() > 0) {
        if (settleMs > 0) await sleep(Math.min(settleMs, Math.max(0, deadline - Date.now())));
        return count();
      }
      const left = deadline - Date.now();
      if (left <= 0) return count();
      await Promise.race([arrival, sleep(Math.min(left, 200))]);
      forget();
    }
  } finally {
    forget();
  }
}

/** Retire et rend les lots de couverture distante accumulés pour ce traceId. */
export function takeRemoteCoverage(traceId: string): RemoteCoverageEntry[] {
  const id = traceId.toLowerCase();
  const item = remoteCoverageBuffer.get(id);
  if (!item) return [];
  remoteCoverageBuffer.delete(id);
  return item.entries;
}

function normalizeReportedPath(raw: string): string {
  let clean = raw.trim();
  if (clean.startsWith('file://')) {
    try {
      clean = new URL(clean).pathname;
    } catch {
      clean = clean.slice('file://'.length);
    }
  }
  clean = clean.replace(/\\/g, '/').replace(/^\/+/, '').replace(/^\.\//, '');
  if (clean.startsWith('app/')) clean = clean.slice('app/'.length);
  return clean;
}

/** Fusionne deux couvertures de pas (par exemple V8 navigateur + collecteurs distants serveur). */
export function mergeStepCoverage(base: StepCoverage, extra: StepCoverage): StepCoverage {
  const out: StepCoverage = {};
  const mergeFile = (rel: string, item: FileCoverage) => {
    const prev = out[rel];
    if (prev && prev.hash === item.hash) {
      prev.lines = [...new Set([...prev.lines, ...item.lines])].sort((a, b) => a - b);
      const seen = new Set(prev.functions.map((f) => `${f.name}:${f.start}:${f.end}`));
      for (const fn of item.functions) {
        const key = `${fn.name}:${fn.start}:${fn.end}`;
        if (!seen.has(key)) {
          prev.functions.push(fn);
          seen.add(key);
        } else if (fn.coarse) {
          for (const p of prev.functions) if (`${p.name}:${p.start}:${p.end}` === key) p.coarse = true;
        }
      }
      prev.functions.sort((a, b) => a.start - b.start);
    } else {
      out[rel] = { ...item, lines: [...item.lines], functions: item.functions.map((f) => ({ ...f })) };
    }
  };
  for (const [k, v] of Object.entries(base)) mergeFile(k, v);
  for (const [k, v] of Object.entries(extra)) mergeFile(k, v);
  return out;
}

/** Résout des lots de couverture distante en StepCoverage aligné sur source_head / source_blob. */
export async function resolveRemoteCoverage(
  pool: pg.Pool,
  contract: Contract,
  entries: RemoteCoverageEntry[],
): Promise<StepCoverage> {
  if (!entries.length) return {};
  const localSources = listSources(contract);
  const localSet = new Set(localSources);
  const { rows: headRows } = await pool.query<{ path: string; hash: string }>('select path, hash from source_head');
  const headMap = new Map(headRows.map((r) => [r.path, r.hash]));
  const allHeadPaths = [...headMap.keys()];
  const blobCacheLocal = new Map<string, string>();

  const readBlob = async (hash: string): Promise<string | null> => {
    if (blobCacheLocal.has(hash)) return blobCacheLocal.get(hash)!;
    const { rows } = await pool.query<{ content: string }>('select content from source_blob where hash = $1', [hash]);
    if (!rows[0]) return null;
    blobCacheLocal.set(hash, rows[0].content);
    return rows[0].content;
  };

  const resolvePath = (reported: string, service?: string): { path: string; side: 'server' | 'browser'; fromLocal: boolean } | null => {
    const clean = normalizeReportedPath(reported);
    if (!clean) return null;

    // 1. Chemin déjà préfixé par le projet courant ou match exact dans le contrat courant
    const directCandidates = [clean, `${contract.name}/${clean}`];
    if (service && clean.startsWith(`${service}/`)) {
      directCandidates.push(`${contract.name}/${clean.slice(service.length + 1)}`);
    }
    for (const candidate of directCandidates) {
      const dir = sourceDirOf(contract, candidate);
      if (dir && (localSet.has(candidate) || headMap.has(candidate))) {
        return { path: candidate, side: dir.side, fromLocal: localSet.has(candidate) };
      }
    }

    // 2. Suffixe unique dans les sources locales du contrat courant (ex: "demo/budget/service/BudgetService.java" ou "serveur.mjs")
    const localSuffix = localSources.filter((p) => p === clean || p.endsWith('/' + clean));
    if (localSuffix.length === 1) {
      const p = localSuffix[0];
      return { path: p, side: sourceDirOf(contract, p)?.side ?? 'server', fromLocal: true };
    }

    // 3. Correspondance dans source_head (couverture cross-service, ex: budget-client -> budget-api)
    const headCandidates = service ? [`${service}/${clean}`, clean] : [clean];
    for (const candidate of headCandidates) {
      if (headMap.has(candidate)) return { path: candidate, side: 'server', fromLocal: false };
    }
    const suffixMatches = allHeadPaths.filter((p) => p.endsWith('/' + clean));
    if (suffixMatches.length === 1) {
      return { path: suffixMatches[0], side: 'server', fromLocal: false };
    }
    if (service && suffixMatches.length > 1) {
      const byService = suffixMatches.filter((p) => p.startsWith(service + '/'));
      if (byService.length === 1) return { path: byService[0], side: 'server', fromLocal: false };
    }
    // Dernier recours : si le chemin inclut un préfixe de sous-dossier conteneur (ex: "budget/serveur.mjs" alors que le projet est "budget-client/serveur.mjs")
    const slash = clean.indexOf('/');
    if (slash > 0) {
      const tail = clean.slice(slash + 1);
      const localTail = localSources.filter((p) => p.endsWith('/' + tail));
      if (localTail.length === 1) return { path: localTail[0], side: sourceDirOf(contract, localTail[0])?.side ?? 'server', fromLocal: true };
      const headTail = allHeadPaths.filter((p) => (service ? p.startsWith(service + '/') : true) && p.endsWith('/' + tail));
      if (headTail.length === 1) return { path: headTail[0], side: 'server', fromLocal: false };
    }
    return null;
  };

  let out: StepCoverage = {};
  for (const entry of entries) {
    for (const file of entry.files || []) {
      const resolved = resolvePath(file.path, entry.service);
      if (!resolved) continue;
      let content: string | null = null;
      let hash: string | null = headMap.get(resolved.path) ?? null;
      if (hash) {
        content = await readBlob(hash);
      }
      if (content === null && resolved.fromLocal) {
        const abs = fileOf(contract, resolved.path);
        if (fs.existsSync(abs)) {
          content = fs.readFileSync(abs, 'utf8');
          hash = await storeBlob(pool, resolved.path, content);
        }
      }
      if (content === null || !hash) continue;
      const maxLine = content.split('\n').length;
      const lines = [...new Set((file.lines || []).filter((l) => Number.isInteger(l) && l >= 1 && l <= maxLine))].sort((a, b) => a - b);
      if (!lines.length && !file.functions?.length) continue;

      let functions = (file.functions || []).filter((f) => f && typeof f.name === 'string' && Number.isInteger(f.start) && Number.isInteger(f.end));
      if (!functions.length && lines.length) {
        const index = functionIndex(content, resolved.path);
        const hitFns = new Map<string, { name: string; start: number; end: number }>();
        for (const l of lines) {
          const fn = innermostFunction(index, l);
          if (fn) hitFns.set(`${fn.name}:${fn.start}:${fn.end}`, fn);
        }
        functions = [...hitFns.values()].sort((a, b) => a.start - b.start);
      }
      out = mergeStepCoverage(out, {
        [resolved.path]: {
          hash,
          side: file.side ?? resolved.side,
          lines,
          functions,
        },
      });
    }
  }
  return out;
}

const spanWaiters = new Map<string, Set<() => void>>();

/** Traces du serveur enregistrées : réveille l'attente des pas qui les portent. */
export function spansStored(rows: { trace_id: string; source: string }[]): void {
  for (const id of new Set(rows.filter((r) => r.source === 'server').map((r) => r.trace_id))) for (const wake of spanWaiters.get(id) ?? []) wake();
}

/** Plafond d'attente des traces serveur : 200 ms en loopback local, 2 000 ms sur cible distante. */
export function defaultSpanWaitMs(baseUrl?: string): number {
  if (!baseUrl) return 2000;
  try {
    const host = new URL(baseUrl).hostname;
    return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]' ? 200 : 2000;
  } catch {
    return 2000;
  }
}

/** Attend les requêtes reçues par le serveur sous cette trace, au plus `timeoutMs` ; rend leur nombre. */
export async function waitForServerSpans(pool: pg.Pool, traceId: string, expected: number, timeoutMs = 2000): Promise<number> {
  if (!expected) return 0;
  const deadline = Date.now() + timeoutMs;
  let wake = () => {};
  const forget = () => {
    const set = spanWaiters.get(traceId);
    set?.delete(wake);
    if (set && !set.size) spanWaiters.delete(traceId);
  };
  const woken = () =>
    new Promise<void>((resolve) => {
      wake = resolve;
      const set = spanWaiters.get(traceId) ?? new Set();
      set.add(resolve);
      spanWaiters.set(traceId, set);
    });
  try {
    while (true) {
      const arrival = woken();
      const { rows } = await pool.query("select count(*)::int as n from span where trace_id = $1 and source = 'server' and kind = 2", [traceId]);
      const n: number = rows[0].n;
      const left = deadline - Date.now();
      if (n >= expected || left <= 0) return n;
      await Promise.race([arrival, sleep(Math.min(left, 50))]);
      forget();
    }
  } finally {
    forget();
  }
}

const blobCache = new Set<string>();

/** Safe UTF-8 text for Postgres `text` column (`source_blob.content`), which rejects NUL bytes (`0x00`, SQLSTATE 22021). */
function safeSourceText(content: string): string {
  if (!content.includes('\u0000')) return content;
  return `[binary content, ${Buffer.byteLength(content, 'utf8')} bytes]`;
}

export async function storeBlob(pool: pg.Pool, relPath: string, content: string): Promise<string> {
  const hash = hashOf(content);
  if (!blobCache.has(hash)) {
    await pool.query('insert into source_blob (hash, path, content) values ($1, $2, $3) on conflict do nothing', [
      hash,
      relPath,
      safeSourceText(content),
    ]);
    blobCache.add(hash);
  }
  return hash;
}

/** Script du navigateur servi par l'application sans carte de sources : ses lignes ne se rattachent à aucun fichier. */
export type UnmappedBrowserScript = { url: string; reason: string; at: string };

export const unmappedBrowserReason = 'sans carte de sources, lignes non rattachables';

/** Scripts du navigateur non rattachables vus par les pas, par projet et par adresse sans requête ; un script rattaché plus tard en sort. */
const unmappedBrowser = new Map<string, Map<string, UnmappedBrowserScript>>();

/** Scripts du navigateur non rattachables d'un projet, vus depuis le démarrage du banc. */
export function unmappedBrowserScripts(project: string): UnmappedBrowserScript[] {
  return [...(unmappedBrowser.get(project)?.values() ?? [])].sort((a, b) => a.url.localeCompare(b.url));
}

/** Note ou retire un script du navigateur non rattachable. */
export function noteBrowserScript(project: string, url: string, reason: string | null) {
  const key = url.split('?')[0];
  let known = unmappedBrowser.get(project);
  if (!reason) {
    known?.delete(key);
    return;
  }
  if (!known) unmappedBrowser.set(project, (known = new Map()));
  known.set(key, { url: key, reason, at: new Date().toISOString() });
}

/** Script du navigateur servi par l'application elle-même, hors dépendances. */
/**
 * Morceau produit par le bundler lui-même, sans source du projet : il commence par le nom d'un module virtuel
 * (préfixe \0 de Rollup, Rolldown et Vite, écrit tel quel ou en caractère nul, par exemple `// \0rolldown/runtime.js`). Il n'a rien à rattacher.
 */
export function bundlerGenerated(source: string | undefined): boolean {
  return /^\s*\/\/ (?:\\0|\0)\S+\s*\n/.test(source ?? '');
}

export function ownBrowserScript(contract: Pick<Contract, 'baseUrl'>, url: string): boolean {
  try {
    return new URL(url).origin === new URL(contract.baseUrl).origin && !url.includes('/node_modules/');
  } catch {
    return false;
  }
}

export async function mapCoverage(pool: pg.Pool, contract: Contract, scripts: (V8Script & { source?: string; sourceMap?: string })[]): Promise<StepCoverage> {
  const coverage: StepCoverage = {};
  /** Fichier dont la version retenue est celle du disque : un module rechargé (adresse ?v=N) l'emporte sur l'ancien. */
  const onDisk = new Set<string>();
  const recordFile = async (relPath: string, side: 'server' | 'browser', content: string, lines: number[], functions: ExecutedFunction[], current = false) => {
    if (!lines.length && !functions.length) return;
    const hash = await storeBlob(pool, relPath, content);
    const previous = coverage[relPath];
    if (previous && previous.hash === hash) {
      previous.lines = [...new Set([...previous.lines, ...lines])].sort((a, b) => a - b);
      coverage[relPath] = mergeStepCoverage({ [relPath]: previous }, { [relPath]: { hash, side, lines: [], functions } })[relPath];
    } else if (!previous || (current && !onDisk.has(relPath)) || (!onDisk.has(relPath) && lines.length > previous.lines.length)) {
      coverage[relPath] = { hash, side, lines, functions };
      if (current) onDisk.add(relPath);
    }
  };
  for (const script of scripts) {
    const source = urlToSource(contract, script.url);
    if (source) {
      const file = fileOf(contract, source.path);
      if (script.source === undefined && !fs.existsSync(file)) continue;
      const disk = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : undefined;
      // Module transpilé au chargement (tsx, esbuild, retrait des types) : ses lignes se lisent par sa carte de sources.
      const map = script.source !== undefined && script.source !== disk ? serverSourceMap(script.source, script.url) : null;
      if (map) {
        const mapped = executedLinesViaSourceMap(script.source!, script.functions, map, contract, source.side, script.url);
        for (const [relPath, entry] of mapped) await recordFile(relPath, source.side, entry.content, entry.lines, entry.functions, true);
        // Le texte transpilé n'est jamais la couverture du fichier : sans rattachement, readServerLoaded en dit la raison.
        continue;
      }
      const content = script.source ?? disk!;
      const { lines, functions } = executedLines(content, script.functions);
      await recordFile(source.path, source.side, content, lines, functions, content === disk);
      continue;
    }
    if (script.source && script.sourceMap) {
      const mapped = executedLinesViaSourceMap(script.source, script.functions, script.sourceMap, contract);
      for (const [relPath, entry] of mapped) {
        await recordFile(relPath, 'browser', entry.content, entry.lines, entry.functions);
      }
      noteBrowserScript(contract.name, script.url, null);
    } else if (contract.sources.some((d) => d.side === 'browser') && ownBrowserScript(contract, script.url)) {
      const declared = script.source ? extractSourceMapUrl(script.source) : null;
      noteBrowserScript(contract.name, script.url, !declared && bundlerGenerated(script.source) ? null : declared ?`carte de sources illisible (${declared.startsWith('data:') ? 'en ligne' : declared}), lignes non rattachables` : unmappedBrowserReason);
    }
  }
  return coverage;
}
