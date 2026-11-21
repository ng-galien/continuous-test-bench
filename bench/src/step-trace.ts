import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type pg from 'pg';
import { root, type Contract } from './config.ts';
import { executedLines, type StepCoverage, type V8Script } from './coverage.ts';
import { hashOf, urlToSource } from './sources.ts';

/** Mesures communes aux pilotes : identifiants de trace, traces reçues du serveur, couverture rapportée aux fichiers. */

export const hex = (bytes: number) => crypto.randomBytes(bytes).toString('hex');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function waitForServerSpans(pool: pg.Pool, traceId: string, expected: number): Promise<number> {
  if (!expected) return 0;
  const deadline = Date.now() + 2000;
  let n = 0;
  while (Date.now() < deadline) {
    const { rows } = await pool.query("select count(*)::int as n from span where trace_id = $1 and source = 'server' and kind = 2", [traceId]);
    n = rows[0].n;
    if (n >= expected) return n;
    await sleep(50);
  }
  return n;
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
    const file = path.join(root, source.path);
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
