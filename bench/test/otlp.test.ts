import assert from 'node:assert/strict';
import test from 'node:test';
import zlib from 'node:zlib';
import { formatStepSpans, readJourneySteps } from '../src/api/resources/journeys.ts';
import type { ApiDb } from '../src/api/db.ts';
import { parseOtlpTraces } from '../src/otlp.ts';
import { loadBenchConfig } from '../src/settings/bench-config.ts';
import { isTrackedTrace, trackTrace } from '../src/step-trace.ts';

function encodeVarint(v: bigint | number): Buffer {
  let n = BigInt.asUintN(64, BigInt(v));
  const bytes: number[] = [];
  do {
    let b = Number(n & 0x7fn);
    n >>= 7n;
    if (n !== 0n) b |= 0x80;
    bytes.push(b);
  } while (n !== 0n);
  return Buffer.from(bytes);
}

function fieldBytes(field: number, data: Buffer): Buffer {
  return Buffer.concat([encodeVarint((field << 3) | 2), encodeVarint(data.length), data]);
}

function fieldString(field: number, value: string): Buffer {
  return fieldBytes(field, Buffer.from(value, 'utf8'));
}

function fieldVarint(field: number, value: bigint | number): Buffer {
  return Buffer.concat([encodeVarint((field << 3) | 0), encodeVarint(value)]);
}

function fieldFixed64(field: number, value: bigint): Buffer {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(value, 0);
  return Buffer.concat([encodeVarint((field << 3) | 1), b]);
}

function fieldDouble(field: number, value: number): Buffer {
  const b = Buffer.alloc(8);
  b.writeDoubleLE(value, 0);
  return Buffer.concat([encodeVarint((field << 3) | 1), b]);
}

function kv(key: string, anyValue: Buffer): Buffer {
  return Buffer.concat([fieldString(1, key), fieldBytes(2, anyValue)]);
}

function buildSampleOtlpProtobuf(): Buffer {
  const traceId = '0123456789abcdef0123456789abcdef';
  const parentSpanId = '1111222233334444';
  const spanId = 'aaaa5555bbbb6666';
  const startNs = 1797183017123456789n;
  const endNs = 1797183017138456789n;

  const span = Buffer.concat([
    fieldBytes(1, Buffer.from(traceId, 'hex')),
    fieldBytes(2, Buffer.from(spanId, 'hex')),
    fieldBytes(4, Buffer.from(parentSpanId, 'hex')),
    fieldString(5, 'GET /api/budget'),
    fieldVarint(6, 2),
    fieldFixed64(7, startNs),
    fieldFixed64(8, endNs),
    fieldBytes(9, kv('http.request.method', fieldString(1, 'GET'))),
    fieldBytes(9, kv('http.response.status_code', fieldVarint(3, 200))),
    fieldBytes(9, kv('budget.delta', fieldVarint(3, -1740))),
    fieldBytes(9, kv('db.cached', fieldVarint(2, 1))),
    fieldBytes(9, kv('score', fieldDouble(4, 99.5))),
    fieldBytes(15, Buffer.concat([fieldString(2, 'ok'), fieldVarint(3, 1)])),
  ]);

  const resource = Buffer.concat([fieldBytes(1, kv('service.name', fieldString(1, 'budget-api')))]);
  const scopeSpans = Buffer.concat([fieldBytes(2, span)]);
  const resourceSpans = Buffer.concat([fieldBytes(1, resource), fieldBytes(2, scopeSpans)]);
  return fieldBytes(1, resourceSpans);
}

test('parseOtlpTraces décode un envoi OTLP/HTTP JSON', () => {
  const payload = Buffer.from(
    JSON.stringify({
      resourceSpans: [
        {
          resource: { attributes: [{ key: 'service.name', value: { stringValue: 'budget-api' } }] },
          scopeSpans: [
            {
              spans: [
                {
                  traceId: '0123456789abcdef0123456789abcdef',
                  spanId: 'aaaa5555bbbb6666',
                  parentSpanId: '1111222233334444',
                  name: 'GET /api/budget',
                  kind: 2,
                  startTimeUnixNano: '1797183017123456789',
                  endTimeUnixNano: '1797183017138456789',
                  status: { code: 1 },
                  attributes: [
                    { key: 'http.response.status_code', value: { intValue: '200' } },
                    { key: 'db.cached', value: { boolValue: true } },
                  ],
                },
              ],
            },
          ],
        },
      ],
    }),
  );
  const { rows, protobuf } = parseOtlpTraces(payload, 'application/json');
  assert.equal(protobuf, false);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].service, 'budget-api');
  assert.equal(rows[0].trace_id, '0123456789abcdef0123456789abcdef');
  assert.equal(rows[0].span_id, 'aaaa5555bbbb6666');
  assert.equal(rows[0].parent_span_id, '1111222233334444');
  assert.equal(rows[0].kind, 2);
  assert.equal(rows[0].status_code, 1);
  assert.deepEqual(rows[0].attributes, { 'http.response.status_code': 200, 'db.cached': true });
});

test('parseOtlpTraces décode un envoi OTLP/HTTP protobuf et gzip', () => {
  const raw = buildSampleOtlpProtobuf();
  for (const [buf, encoding] of [
    [raw, undefined],
    [zlib.gzipSync(raw), 'gzip'],
  ] as const) {
    const { rows, protobuf } = parseOtlpTraces(buf, 'application/x-protobuf', encoding);
    assert.equal(protobuf, true);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].source, 'server');
    assert.equal(rows[0].service, 'budget-api');
    assert.equal(rows[0].trace_id, '0123456789abcdef0123456789abcdef');
    assert.equal(rows[0].span_id, 'aaaa5555bbbb6666');
    assert.equal(rows[0].parent_span_id, '1111222233334444');
    assert.equal(rows[0].name, 'GET /api/budget');
    assert.equal(rows[0].kind, 2);
    assert.equal(rows[0].start_ns, '1797183017123456789');
    assert.equal(rows[0].end_ns, '1797183017138456789');
    assert.equal(rows[0].status_code, 1);
    assert.deepEqual(rows[0].attributes, {
      'http.request.method': 'GET',
      'http.response.status_code': 200,
      'budget.delta': -1740,
      'db.cached': true,
      score: 99.5,
    });
  }
});

test('otlp.listen hérite de listen par défaut et accepte CTB_OTLP_HOST=0.0.0.0', () => {
  const def = loadBenchConfig({ env: {} });
  assert.equal(def.config.otlp.listen, '127.0.0.1');
  const exposed = loadBenchConfig({ env: { CTB_OTLP_HOST: '0.0.0.0' } });
  assert.equal(exposed.config.otlp.listen, '0.0.0.0');
  assert.equal(exposed.config.listen, '127.0.0.1');
});

test('trackTrace / isTrackedTrace filtre les traces hors banc', () => {
  const known = 'abcdef0123456789abcdef0123456789';
  const unknown = '00000000000000000000000000000001';
  assert.equal(isTrackedTrace(unknown), false);
  trackTrace(known);
  assert.equal(isTrackedTrace(known), true);
  assert.equal(isTrackedTrace(unknown), false);
});

test('formatStepSpans calcule offsetMs, durationMs et tronque les attributs retenus', () => {
  const longSql = `SELECT id, libelle FROM lab.categorie WHERE ${'a = 1 AND '.repeat(220)}b = 2`;
  const formatted = formatStepSpans([
    {
      span_id: 'sp-root',
      parent_span_id: null,
      service: 'budget-client',
      name: 'GET /api/budget',
      kind: 2,
      start_ns: '1797183017100000000',
      end_ns: '1797183017118500000',
      status_code: 1,
      attributes: {
        'http.route': '/api/budget',
        'http.response.status_code': 200,
        'internal.secret': 'do-not-expose',
      },
    },
    {
      span_id: 'sp-db',
      parent_span_id: 'sp-root',
      service: 'budget-api',
      name: 'SELECT lab.categorie',
      kind: 3,
      start_ns: '1797183017105200000',
      end_ns: '1797183017107600000',
      status_code: 2,
      attributes: {
        'db.statement': longSql,
        'error.type': 'QueryError',
      },
    },
    {
      span_id: 'sp-bare',
      parent_span_id: 'sp-root',
      service: null,
      name: 'serialize',
      kind: 1,
      start_ns: '1797183017110000000',
      end_ns: '1797183017110400000',
      status_code: 0,
      attributes: { 'internal.password': 'secret-value' },
    },
  ]);

  assert.equal(formatted.length, 3);
  assert.equal(formatted[0].offsetMs, 0);
  assert.equal(formatted[0].durationMs, 18.5);
  assert.deepEqual(formatted[0].attributes, { 'http.route': '/api/budget', 'http.response.status_code': 200 });

  assert.equal(formatted[1].offsetMs, 5.2);
  assert.equal(formatted[1].durationMs, 2.4);
  assert.equal(formatted[1].statusCode, 2);
  assert.equal(formatted[1].attributes?.['error.type'], 'QueryError');
  const stmt = String(formatted[1].attributes?.['db.statement'] ?? '');
  assert.equal(stmt.length, 2000);
  assert.ok(stmt.endsWith('…'));

  assert.equal(formatted[2].offsetMs, 10);
  assert.equal(formatted[2].durationMs, 0.4);
  assert.equal('attributes' in formatted[2], false);
});

test('readJourneySteps expose les spans serveur sur les pas navigateur et HTTP, et omet spans si vide', async () => {
  const makeDb = (stepRows: any[], spanRows: any[], isHttp: boolean): ApiDb => {
    const query = async (sql: string) => {
      if (sql.includes('from project where')) return { rows: [{ id: 1 }] };
      if (sql.includes('from journey where')) {
        return {
          rows: [
            {
              id: 10,
              name: isHttp ? 'api-budget' : 'ui-budget',
              title: 'Budget',
              nature: 'nominal',
              intent: null,
              account: null,
              step_labels: ['Charger le budget', 'Pas sans trace'],
              definition: { actions: [isHttp ? { request: { method: 'GET', path: '/api/budget' } } : { goto: '/budget' }] },
            },
          ],
        };
      }
      if (sql.includes('from run where')) {
        return {
          rows: [
            {
              id: 42,
              capture_id: 99,
              trigger: 'manual',
              requested_by: 'test',
              change_id: null,
              outcome: 'clean',
              error: null,
              started_at: new Date('2026-12-13T10:00:00Z'),
              finished_at: new Date('2026-12-13T10:00:01Z'),
            },
          ],
        };
      }
      if (sql.includes('from capture_step s')) return { rows: stepRows };
      if (sql.includes('with recursive reach')) {
        return { rows: spanRows.map((r) => ({ step_trace: r.trace_id, source: 'server', status_message: null, events: [], links: [], resource: {}, ...r })) };
      }
      if (sql.includes('from step_screen')) return { rows: [] };
      if (sql.includes('select variables from capture')) return { rows: [{ variables: {} }] };
      return { rows: [] };
    };
    return {
      pool: { query } as any,
      rulesOf: async () => ({ version: 1, volatile: [], budgets: {} as any }),
    };
  };

  const sampleSpans = [
    {
      trace_id: 'trace-1',
      span_id: 's1',
      parent_span_id: null,
      service: 'budget-client',
      name: 'GET /budget',
      kind: 2,
      start_ns: '1000000000000',
      end_ns: '1000025000000',
      status_code: 1,
      attributes: { 'http.route': '/budget' },
    },
    {
      trace_id: 'trace-1',
      span_id: 's2',
      parent_span_id: 's1',
      service: 'budget-api',
      name: 'GET /api/budget',
      kind: 2,
      start_ns: '1000004000000',
      end_ns: '1000020000000',
      status_code: 1,
      attributes: { 'http.route': '/api/budget' },
    },
  ];

  // Browser journey: step 1 has spans, step 2 has none
  const browserRes = await readJourneySteps(
    makeDb(
      [
        { ordinal: 1, action: { goto: '/budget' }, outcome: 'ok', error: null, measures: { url: '/budget', network: [] }, duration_ms: 30, display: null, trace_id: 'trace-1', deviations: [] },
        { ordinal: 2, action: { click: { role: 'button', name: 'OK' } }, outcome: 'ok', error: null, measures: { url: '/budget', network: [] }, duration_ms: 10, display: null, trace_id: 'trace-2', deviations: [] },
      ],
      sampleSpans,
      false,
    ),
    'budget',
    'ui-budget',
  );
  assert.equal(browserRes.steps.length, 2);
  assert.equal(browserRes.steps[0].spans?.length, 2);
  assert.equal(browserRes.steps[0].spans?.[0].service, 'budget-client');
  assert.equal(browserRes.steps[0].spans?.[1].parentSpanId, 's1');
  assert.equal(browserRes.steps[0].spans?.[1].offsetMs, 4);
  assert.equal('spans' in browserRes.steps[1], false);

  // HTTP journey: step 1 has spans
  const httpRes = await readJourneySteps(
    makeDb(
      [
        {
          ordinal: 1,
          action: { request: { method: 'GET', path: '/api/budget' } },
          outcome: 'ok',
          error: null,
          measures: { http: { status: 200, headers: {}, body: [] } },
          duration_ms: 25,
          display: null,
          trace_id: 'trace-1',
          deviations: [],
        },
      ],
      sampleSpans,
      true,
    ),
    'budget',
    'api-budget',
  );
  assert.equal(httpRes.steps.length, 1);
  assert.equal(httpRes.steps[0].spans?.length, 2);
});
