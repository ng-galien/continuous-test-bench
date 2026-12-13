import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type pg from 'pg';
import { fileOf, type Contract } from './config.ts';
import { executedLines, type StepCoverage, type V8Script } from './coverage.ts';
import { hashOf, urlToSource } from './sources.ts';

/** Mesures communes aux pilotes : identifiants de trace, traces reçues du serveur, couverture rapportée aux fichiers. */

export const hex = (bytes: number) => crypto.randomBytes(bytes).toString('hex');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const TRACE_TTL_MS = 10 * 60 * 1000;
const trackedTraces = new Map<string, number>();

/** Enregistre un identifiant de trace ouvert par le banc : le récepteur OTLP ne garde que ces traces. */
export function trackTrace(traceId: string): string {
  const now = Date.now();
  trackedTraces.set(traceId, now + TRACE_TTL_MS);
  if (trackedTraces.size > 512) {
    for (const [id, exp] of trackedTraces) if (exp <= now) trackedTraces.delete(id);
  }
  return traceId;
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

const spanWaiters = new Map<string, Set<() => void>>();

/** Traces du serveur enregistrées : réveille l'attente des pas qui les portent. */
export function spansStored(rows: { trace_id: string; source: string }[]): void {
  for (const id of new Set(rows.filter((r) => r.source === 'server').map((r) => r.trace_id))) for (const wake of spanWaiters.get(id) ?? []) wake();
}

/** Attend les requêtes reçues par le serveur sous cette trace, au plus 2 s ; rend leur nombre. */
export async function waitForServerSpans(pool: pg.Pool, traceId: string, expected: number): Promise<number> {
  if (!expected) return 0;
  const deadline = Date.now() + 2000;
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
      await Promise.race([arrival, sleep(Math.min(left, 250))]);
      forget();
    }
  } finally {
    forget();
  }
}

const blobCache = new Set<string>();

export async function storeBlob(pool: pg.Pool, relPath: string, content: string): Promise<string> {
  const hash = hashOf(content);
  if (!blobCache.has(hash)) {
    await pool.query('insert into source_blob (hash, path, content) values ($1, $2, $3) on conflict do nothing', [hash, relPath, content]);
    blobCache.add(hash);
  }
  return hash;
}

export async function mapCoverage(pool: pg.Pool, contract: Contract, scripts: (V8Script & { source?: string })[]): Promise<StepCoverage> {
  const coverage: StepCoverage = {};
  for (const script of scripts) {
    const source = urlToSource(contract, script.url);
    if (!source) continue;
    const file = fileOf(contract, source.path);
    if (script.source === undefined && !fs.existsSync(file)) continue;
    const content = script.source ?? fs.readFileSync(file, 'utf8');
    const { lines, functions } = executedLines(content, script.functions);
    if (!lines.length && !functions.length) continue;
    const hash = await storeBlob(pool, source.path, content);
    const previous = coverage[source.path];
    if (previous && previous.hash === hash) {
      previous.lines = [...new Set([...previous.lines, ...lines])].sort((a, b) => a - b);
      previous.functions = [...previous.functions, ...functions.filter((f) => !previous.functions.some((p) => p.name === f.name && p.start === f.start))];
    } else {
      coverage[source.path] = { hash, side: source.side, lines, functions };
    }
  }
  return coverage;
}
