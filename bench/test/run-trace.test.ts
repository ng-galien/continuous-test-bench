import assert from 'node:assert/strict';
import test from 'node:test';
import { assembleRunTrace, lineRanges, runTraceText, shownAttributes } from '../src/run-trace.ts';
import type { TraceNode } from '../shapes/trace.ts';
import type { StoredSpan } from '../src/trace-read.ts';

const T = 'a'.repeat(32);
const LINKED = 'b'.repeat(32);
const base = 1797183017000000000n;
const at = (msFromStart: number) => base + BigInt(Math.round(msFromStart * 1e6));

function span(p: Partial<StoredSpan> & Pick<StoredSpan, 'spanId' | 'name'>, from: number, to: number): StoredSpan {
  return {
    stepTraceId: T,
    traceId: T,
    parentSpanId: null,
    source: 'server',
    service: null,
    kind: 2,
    startNs: at(from),
    endNs: at(to),
    statusCode: 1,
    statusMessage: '',
    attributes: {},
    events: [],
    links: [],
    resource: {},
    ...p,
  };
}

const spans: StoredSpan[] = [
  span({ spanId: 'step', name: 'Recalculer le budget', source: 'bench', service: 'continuous-test-bench', kind: 1 }, 0, 40),
  span({ spanId: 'client', parentSpanId: 'step', name: 'POST /api/budget/recalculate', source: 'bench', service: 'continuous-test-bench', kind: 3 }, 0, 40),
  span({ spanId: 'front', parentSpanId: 'client', name: 'POST /api/budget/recalculate', service: 'budget-client', attributes: { 'http.route': '/api/budget/recalculate', 'http.request.header.authorization': 'Bearer x' } }, 2, 38),
  span(
    {
      spanId: 'api',
      parentSpanId: 'front',
      name: 'POST /budget/recalculate',
      service: 'budget-api',
      statusCode: 2,
      statusMessage: 'échec du calcul',
      events: [{ name: 'exception', timeNs: String(at(20)), attributes: { 'exception.type': 'QueryError', 'exception.message': 'relation "lab.budget" does not exist' } }],
    },
    5,
    30,
  ),
  span({ spanId: 'sql', parentSpanId: 'api', name: 'SELECT lab.budget', service: 'budget-api', kind: 3, statusCode: 2, attributes: { 'db.query.text': 'select *\n  from lab.budget where id = $1', 'db.query.parameter.0': '42', 'db.postgresql.values': ['42'] } }, 10, 19),
  span({ spanId: 'audit', parentSpanId: 'front', name: 'audit.write', service: 'budget-client', kind: 1 }, 2040, 2045),
  span({ spanId: 'job', traceId: LINKED, name: 'process budget.recalculate', service: 'budget-worker', kind: 5, links: [{ traceId: T, spanId: 'api', attributes: {} }] }, 60, 160),
  span({ spanId: 'job-sql', traceId: LINKED, parentSpanId: 'job', name: 'UPDATE lab.budget', service: 'budget-worker', kind: 3 }, 70, 90),
];

const trace = assembleRunTrace({
  run: 7,
  journey: 'budget-recalcul',
  project: 'budget',
  spans: new Map([[T, spans]]),
  steps: [
    {
      ordinal: 1,
      action: 'POST /api/budget/recalculate',
      outcome: 'failed',
      error: 'statut 500, attendu 200',
      durationMs: 40,
      startedAt: new Date(Number(base / 1_000_000n)),
      traceId: T,
      http: { method: 'POST', path: '/api/budget/recalculate', status: 500, headers: { 'content-type': 'application/json' }, body: { error: 'échec du calcul' }, captured: {} },
      network: [{ method: 'POST', path: '/api/budget/recalculate', status: 500, type: 'fetch', durationMs: 40 }],
      coverage: {
        'budget-api/src/budget.ts': { hash: 'f00dcafe0123456789', side: 'server', lines: [12, 13, 14, 20, 31, 32], functions: [] },
        'budget-client/serveur.ts': { hash: 'beef', side: 'server', lines: [5], functions: [] },
      },
    },
  ],
});

const find = (nodes: TraceNode[], id: string): TraceNode | undefined => {
  for (const n of nodes) {
    if (n.spanId === id) return n;
    const inner = find(n.children, id);
    if (inner) return inner;
  }
  return undefined;
};

test('arbre du pas : services nommés, filiation, durées et décalages', () => {
  const step = trace.steps[0];
  assert.deepEqual(trace.services, ['budget-api', 'budget-client', 'budget-worker', 'continuous-test-bench']);
  assert.equal(trace.spans, 8);
  assert.equal(step.tree.length, 1);
  const root = step.tree[0];
  assert.equal(root.spanId, 'step');
  assert.deepEqual(root.children.map((c) => c.spanId), ['client']);
  const front = find(step.tree, 'front')!;
  assert.equal(front.service, 'budget-client');
  assert.deepEqual(front.children.map((c) => c.spanId), ['api'], 'le span tardif quitte son parent pour la branche après la réponse');
  const api = find(step.tree, 'api')!;
  assert.equal(api.service, 'budget-api');
  assert.equal(api.offsetMs, 5);
  assert.equal(api.durationMs, 25);
});

test('erreur avec le message de son exception ; valeurs SQL et secrets jamais montrés', () => {
  const api = find(trace.steps[0].tree, 'api')!;
  assert.equal(api.status, 'error');
  assert.deepEqual(api.error, { type: 'QueryError', message: 'relation "lab.budget" does not exist' });
  const sql = find(trace.steps[0].tree, 'sql')!;
  assert.equal(sql.error?.message, 'statut en erreur');
  assert.deepEqual(Object.keys(sql.attributes), ['db.query.text']);
  assert.deepEqual(Object.keys(find(trace.steps[0].tree, 'front')!.attributes), ['http.route']);
  assert.deepEqual(shownAttributes({ 'db.statement': 'select $1', 'db.statement.parameters': '[1]', 'db.query.parameters': '1' }), { 'db.statement': 'select $1' });
  assert.equal(trace.errors, 2);
});

test('requête et réponse HTTP du pas rattachées au span client du banc', () => {
  const client = find(trace.steps[0].tree, 'client')!;
  assert.deepEqual(client.http?.request, { method: 'POST', path: '/api/budget/recalculate' });
  assert.equal(client.http?.response.status, 500);
  assert.deepEqual(client.http?.response.body, { error: 'échec du calcul' });
  assert.deepEqual(trace.steps[0].network, []);
});

test('branche après la réponse : span tardif de la même trace et span lié, avec leur délai', () => {
  const after = trace.steps[0].after;
  assert.deepEqual(after.map((n) => n.spanId), ['job', 'audit']);
  const job = after[0];
  assert.equal(job.linked, true);
  assert.equal(job.afterMs, 20);
  assert.deepEqual(job.children.map((c) => c.spanId), ['job-sql']);
  assert.equal(after[1].afterMs, 2000);
  assert.equal(after[1].linked, undefined);
});

test('fichiers exécutés du pas avec version et plages de lignes', () => {
  assert.deepEqual(trace.steps[0].files.map((f) => [f.path, f.version, f.ranges]), [
    ['budget-api/src/budget.ts', 'f00dcafe0123456789', '12-14, 20, 31-32'],
    ['budget-client/serveur.ts', 'beef', '5'],
  ]);
  assert.equal(lineRanges([3, 1, 2, 2, 9]), '1-3, 9');
});

test('texte : arbre indenté service, nom, durée, erreur ; plafond annoncé', () => {
  const text = runTraceText(trace).join('\n');
  assert.match(text, /^Trace du rejeu 7 · budget-recalcul · budget · 8 spans · 4 services/);
  assert.match(text, /\n {6}budget-client {2}POST \/api\/budget\/recalculate {2}36 ms\n/);
  assert.match(text, /budget-api {2}POST \/budget\/recalculate {2}25 ms {2}\[erreur : QueryError : relation "lab.budget" does not exist\]/);
  assert.match(text, /select \* from lab\.budget where id = \$1/);
  assert.doesNotMatch(text, /42/);
  assert.match(text, /\n {2}après la réponse\n {4}budget-worker {2}process budget\.recalculate {2}100 ms · \+20 ms après la réponse · lié\n {6}budget-worker {2}UPDATE lab\.budget/);
  assert.match(text, /budget-api\/src\/budget\.ts @f00dcafe0123 · serveur · lignes 12-14, 20, 31-32/);
  const capped = assembleRunTrace({ run: 7, journey: 'j', project: null, spans: new Map([[T, spans]]), steps: [{ ...trace.steps[0], ordinal: 1, startedAt: new Date(0), http: undefined, network: [], coverage: {}, error: null, outcome: 'done' }], spansPerStepMax: 3 });
  assert.equal(capped.steps[0].omittedSpans, 5);
  assert.match(runTraceText(capped).join('\n'), /5 spans omis au-delà de 3/);
});
