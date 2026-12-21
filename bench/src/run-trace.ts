import type pg from 'pg';
import type { HttpExchange, NetworkEntry } from './compare.ts';
import type { StepCoverage } from './coverage.ts';
import { describeAction } from './driver.ts';
import { readStepTraces, type StoredSpan } from './trace-read.ts';

/**
 * Trace d'un rejeu : pour chaque pas, l'arbre de ses spans de toutes les sources et de tous les services, la requête et
 * la réponse du pas rattachées à leur span, la branche « après la réponse » (spans commencés après la fin du pas, ou
 * rattachés par un lien) et les fichiers exécutés par le pas.
 */

/** Plafond des spans lus par pas : au-delà, la sortie dit combien sont omis. */
export const traceSpansPerStepMax = 5000;

export type TraceError = { message: string; type?: string };

export type TraceHttp = {
  request: { method: string; path: string };
  response: { status: number; headers?: Record<string, string>; body?: unknown; failure?: string; durationMs?: number };
};

export type TraceNode = {
  traceId: string;
  spanId: string;
  service: string;
  source: StoredSpan['source'];
  name: string;
  kind: number | null;
  /** Début par rapport au début du pas. */
  offsetMs: number;
  durationMs: number;
  status: 'ok' | 'error' | 'unset';
  error?: TraceError;
  /** Exceptions enregistrées par le span, même sans statut d'erreur. */
  exceptions: TraceError[];
  attributes: Record<string, unknown>;
  http?: TraceHttp;
  /** Tête de la branche « après la réponse » : délai entre la fin du pas et le début du span. */
  afterMs?: number;
  /** Tête de branche rattachée à la trace du pas par un lien, et non par sa filiation. */
  linked?: true;
  children: TraceNode[];
};

/** Clé des versions des fichiers déclarés par les spans, dans les mesures d'un pas : chemin enregistré → empreinte. */
export const declaredKey = 'declaredFiles';

export type TraceFile = { path: string; version: string; side: 'server' | 'browser'; lines: number[]; ranges: string };

export type TraceStep = {
  step: number;
  action: string;
  outcome: 'done' | 'failed';
  error?: string;
  durationMs: number;
  traceId: string | null;
  services: string[];
  spans: number;
  /** Spans de la trace au-delà du plafond, non montrés. */
  omittedSpans?: number;
  tree: TraceNode[];
  after: TraceNode[];
  /** Requêtes du pas sans span correspondant. */
  network: NetworkEntry[];
  files: TraceFile[];
  /** Fichiers nommés par les spans du pas (`code.file.path`) hors des fichiers exécutés, à leur version du rejeu. */
  declared?: TraceFile[];
};

export type RunTrace = {
  run: number;
  journey: string;
  project: string | null;
  spans: number;
  services: string[];
  errors: number;
  steps: TraceStep[];
};

export type TraceStepInput = {
  ordinal: number;
  action: string;
  outcome: string;
  error: string | null;
  durationMs: number;
  startedAt: Date;
  traceId: string | null;
  http?: HttpExchange;
  network: NetworkEntry[];
  coverage: StepCoverage;
  /** Versions des fichiers déclarés par les spans : chemin enregistré → empreinte. */
  declaredVersions?: Record<string, string>;
};

export type RunTraceInput = {
  run: number;
  journey: string;
  project: string | null;
  steps: TraceStepInput[];
  spans: Map<string, StoredSpan[]>;
  spansPerStepMax?: number;
};

const sensitive = /(?:secret|token|password|passwd|apikey|api_key|authorization|cookie|credential)/i;
/** Attributs qui portent des valeurs de paramètres SQL : jamais montrés, seul le texte paramétré l'est. */
const sqlValues = /^db\.(?:query\.parameter\.|operation\.parameter\.|statement\.param|postgresql\.values|query\.parameters?$|values?$)|^db\..*\.(?:parameters?|values|bind(?:ings)?)$/i;

/** Attributs montrés d'un span : ni secret, ni valeur de paramètre SQL. */
export function shownAttributes(attributes: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(attributes).filter(([k]) => !sensitive.test(k) && !sqlValues.test(k)));
}

const ms = (ns: bigint) => Math.round(Number(ns) / 1e5) / 10;

/** Plages de lignes : 3-7, 12, 20-21. */
export function lineRanges(lines: number[]): string {
  const sorted = [...new Set(lines)].sort((a, b) => a - b);
  const out: string[] = [];
  for (let i = 0; i < sorted.length; ) {
    let j = i;
    while (j + 1 < sorted.length && sorted[j + 1] === sorted[j] + 1) j++;
    out.push(i === j ? `${sorted[i]}` : `${sorted[i]}-${sorted[j]}`);
    i = j + 1;
  }
  return out.join(', ');
}

const serviceOf = (s: StoredSpan) => s.service ?? (s.source === 'browser' ? 'chromium' : s.source === 'bench' ? 'continuous-test-bench' : 'service sans nom');

function exceptionsOf(s: StoredSpan): TraceError[] {
  return s.events
    .filter((e) => e.name === 'exception')
    .map((e) => {
      const type = typeof e.attributes['exception.type'] === 'string' ? e.attributes['exception.type'] : undefined;
      const message = typeof e.attributes['exception.message'] === 'string' ? e.attributes['exception.message'] : (type ?? 'exception');
      return { message, ...(type ? { type } : {}) };
    });
}

function errorOf(s: StoredSpan, exceptions: TraceError[]): TraceError | undefined {
  if (s.statusCode !== 2) return undefined;
  if (exceptions.length) return exceptions[0];
  if (s.statusMessage) return { message: s.statusMessage };
  const attr = s.attributes.error;
  if (typeof attr === 'string' && attr) return { message: attr };
  const type = s.attributes['error.type'];
  return { message: typeof type === 'string' && type ? type : 'statut en erreur' };
}

/** Assemble l'arbre de la trace d'un pas. Fonction pure. */
export function stepTrace(step: TraceStepInput, all: StoredSpan[], max = traceSpansPerStepMax): TraceStep {
  const spans = [...all].sort((a, b) => (a.startNs < b.startNs ? -1 : a.startNs > b.startNs ? 1 : 0)).slice(0, max);
  const own = step.traceId;
  const root = spans.find((s) => s.traceId === own && s.source === 'bench' && s.parentSpanId === null);
  const startNs = root?.startNs ?? BigInt(step.startedAt.getTime()) * 1_000_000n;
  const endNs = root?.endNs ?? startNs + BigInt(step.durationMs) * 1_000_000n;
  const key = (traceId: string, spanId: string) => `${traceId}/${spanId}`;
  const nodes = new Map<string, TraceNode>();
  const network = [...step.network];
  const isAfter = (s: StoredSpan) => s.traceId !== own || s.startNs > endNs;
  for (const s of spans) {
    const exceptions = exceptionsOf(s);
    const error = errorOf(s, exceptions);
    nodes.set(key(s.traceId, s.spanId), {
      traceId: s.traceId,
      spanId: s.spanId,
      service: serviceOf(s),
      source: s.source,
      name: s.name,
      kind: s.kind,
      offsetMs: ms(s.startNs - startNs),
      durationMs: s.endNs > s.startNs ? ms(s.endNs - s.startNs) : 0,
      status: s.statusCode === 2 ? 'error' : s.statusCode === 1 ? 'ok' : 'unset',
      ...(error ? { error } : {}),
      exceptions,
      attributes: s === root ? {} : shownAttributes(s.attributes),
      children: [],
    });
  }
  // Requête et réponse du pas : l'échange HTTP sur le span client du banc, chaque requête du navigateur sur son span.
  for (const s of spans) {
    const node = nodes.get(key(s.traceId, s.spanId))!;
    if (step.http && s.source === 'bench' && s.kind === 3 && s.traceId === own) {
      const x = step.http;
      const entry = network.findIndex((n) => n.method === x.method);
      const sent = entry >= 0 ? network.splice(entry, 1)[0] : undefined;
      node.http = {
        request: { method: x.method, path: x.path },
        response: { status: x.status, headers: x.headers, body: x.body, ...(sent?.failure ? { failure: sent.failure } : {}), ...(sent ? { durationMs: sent.durationMs } : {}) },
      };
    } else if (s.source === 'browser') {
      const entry = network.findIndex((n) => `${n.method} ${n.path}` === s.name);
      if (entry >= 0) {
        const n = network.splice(entry, 1)[0];
        node.http = { request: { method: n.method, path: n.path }, response: { status: n.status, durationMs: n.durationMs, ...(n.failure ? { failure: n.failure } : {}) } };
      }
    }
  }
  const tree: TraceNode[] = [];
  const after: TraceNode[] = [];
  for (const s of spans) {
    const node = nodes.get(key(s.traceId, s.spanId))!;
    const parentSpan = s.parentSpanId ? spans.find((p) => p.traceId === s.traceId && p.spanId === s.parentSpanId) : undefined;
    const parent = parentSpan ? nodes.get(key(parentSpan.traceId, parentSpan.spanId)) : undefined;
    const startsAfter = isAfter(s) && !(parentSpan && isAfter(parentSpan));
    if (startsAfter) {
      node.afterMs = ms(s.startNs - endNs);
      if (s.traceId !== own) node.linked = true;
      after.push(node);
    }
    else if (parent) parent.children.push(node);
    else if (root && s !== root && s.traceId === own) nodes.get(key(root.traceId, root.spanId))!.children.push(node);
    else tree.push(node);
  }
  const declared: TraceFile[] = Object.entries(step.declaredVersions ?? {})
    .filter(([path]) => !step.coverage[path])
    .map(([path, version]) => ({ path, version, side: 'server' as const, lines: [], ranges: '' }))
    .sort((a, b) => a.path.localeCompare(b.path));
  const files = Object.entries(step.coverage)
    .map(([path, c]) => ({ path, version: c.hash, side: c.side, lines: [...c.lines].sort((a, b) => a - b), ranges: lineRanges(c.lines) }))
    .sort((a, b) => a.path.localeCompare(b.path));
  return {
    step: step.ordinal,
    action: step.action,
    outcome: step.outcome === 'failed' ? 'failed' : 'done',
    ...(step.error ? { error: step.error } : {}),
    durationMs: step.durationMs,
    traceId: own,
    services: [...new Set(spans.map(serviceOf))].sort(),
    spans: spans.length,
    ...(all.length > spans.length ? { omittedSpans: all.length - spans.length } : {}),
    tree,
    after,
    network,
    files,
    ...(declared.length ? { declared } : {}),
  };
}

/** Assemble la trace entière d'un rejeu à partir de ses pas et des spans lus par trace de pas. Fonction pure. */
export function assembleRunTrace(input: RunTraceInput): RunTrace {
  const steps = input.steps.map((s) => stepTrace(s, s.traceId ? (input.spans.get(s.traceId) ?? []) : [], input.spansPerStepMax));
  const count = (nodes: TraceNode[]): number => nodes.reduce((n, x) => n + (x.status === 'error' ? 1 : 0) + count(x.children), 0);
  return {
    run: input.run,
    journey: input.journey,
    project: input.project,
    spans: steps.reduce((n, s) => n + s.spans, 0),
    services: [...new Set(steps.flatMap((s) => s.services))].sort(),
    errors: steps.reduce((n, s) => n + count(s.tree) + count(s.after), 0),
    steps,
  };
}

type StepRow = {
  ordinal: number;
  action: Record<string, unknown>;
  outcome: string;
  error: string | null;
  duration_ms: number;
  started_at: Date;
  trace_id: string | null;
  http: HttpExchange | null;
  network: NetworkEntry[] | null;
  coverage: StepCoverage | null;
  declared: Record<string, string> | null;
};

/** Trace d'un rejeu lue en base ; undefined pour un rejeu inconnu. */
export async function readRunTrace(pool: Pick<pg.Pool, 'query'>, runId: number): Promise<RunTrace | undefined> {
  const { rows: runs } = await pool.query<{ capture_id: number | null; journey: string; project: string | null }>(
    `select r.capture_id, j.name as journey, coalesce(jp.name, x.name) as project
       from run r join journey j on j.id = r.journey_id left join project jp on jp.id = j.project_id left join project x on x.id = r.project_id
      where r.id = $1`,
    [runId],
  );
  const run = runs[0];
  if (!run) return undefined;
  const { rows } =
    run.capture_id === null
      ? { rows: [] as StepRow[] }
      : await pool.query<StepRow>(
          `select ordinal, action, outcome, error, duration_ms, started_at, trace_id, measures->'http' as http, measures->'network' as network, coverage,
                  measures->'${declaredKey}' as declared
             from capture_step where capture_id = $1 and ordinal > 0 order by ordinal`,
          [run.capture_id],
        );
  const spans = await readStepTraces(pool, rows.flatMap((r) => (r.trace_id ? [r.trace_id] : [])));
  return assembleRunTrace({
    run: runId,
    journey: run.journey,
    project: run.project,
    spans,
    steps: rows.map((r) => ({
      ordinal: r.ordinal,
      action: describeAction(r.action as Parameters<typeof describeAction>[0]),
      outcome: r.outcome,
      error: r.error,
      durationMs: r.duration_ms,
      startedAt: r.started_at,
      traceId: r.trace_id,
      ...(r.http ? { http: r.http } : {}),
      network: Array.isArray(r.network) ? r.network : [],
      coverage: r.coverage ?? {},
      ...(r.declared ? { declaredVersions: r.declared } : {}),
    })),
  });
}

const shownStatement = (attributes: Record<string, unknown>): string | undefined => {
  const text = attributes['db.query.text'] ?? attributes['db.statement'];
  return typeof text === 'string' && text.trim() ? text.replace(/\s+/g, ' ').trim() : undefined;
};

function nodeLines(node: TraceNode, depth: number, out: string[]): void {
  const pad = '  '.repeat(depth);
  const when = node.afterMs !== undefined ? ` · +${node.afterMs} ms après la réponse` : '';
  const via = node.linked ? ' · lié' : '';
  out.push(`${pad}${node.service}  ${node.name}  ${node.durationMs} ms${when}${via}${node.error ? `  [erreur : ${node.error.type ? `${node.error.type} : ` : ''}${node.error.message}]` : ''}`);
  const statement = shownStatement(node.attributes);
  if (statement) out.push(`${pad}    ${statement}`);
  if (node.http) {
    const r = node.http.response;
    out.push(`${pad}    ${node.http.request.method} ${node.http.request.path} → ${r.failure ? r.failure : r.status}`);
  }
  for (const e of node.exceptions) if (e !== node.error && !(node.error && e.message === node.error.message)) out.push(`${pad}    exception : ${e.type ? `${e.type} : ` : ''}${e.message}`);
  for (const child of node.children) nodeLines(child, depth + 1, out);
}

/** Texte de la trace d'un rejeu pour ctb run --trace : arbre indenté par pas, branche après la réponse, fichiers et lignes. */
export function runTraceText(t: RunTrace): string[] {
  const lines = [`Trace du rejeu ${t.run} · ${t.journey}${t.project ? ` · ${t.project}` : ''} · ${t.spans} spans · ${t.services.length} services (${t.services.join(', ')})${t.errors ? ` · ${t.errors} en erreur` : ''}`];
  for (const s of t.steps) {
    lines.push(`Pas ${s.step} · ${s.action} · ${s.outcome === 'failed' ? 'ÉCHEC' : 'fait'} · ${s.durationMs} ms${s.traceId ? ` · trace ${s.traceId}` : ' · sans trace'}`);
    if (s.error) lines.push(`  ${s.error}`);
    if (s.omittedSpans) lines.push(`  ${s.omittedSpans} spans omis au-delà de ${s.spans}`);
    for (const n of s.tree) nodeLines(n, 1, lines);
    if (s.after.length) {
      lines.push('  après la réponse');
      for (const n of s.after) nodeLines(n, 2, lines);
    }
    for (const n of s.network) lines.push(`  requête sans span : ${n.method} ${n.path} → ${n.failure ?? n.status}`);
    if (s.files.length) {
      lines.push('  fichiers exécutés');
      for (const f of s.files) lines.push(`    ${f.path} @${f.version.slice(0, 12)} · ${f.side === 'server' ? 'serveur' : 'navigateur'} · lignes ${f.ranges}`);
    }
  }
  return lines;
}
