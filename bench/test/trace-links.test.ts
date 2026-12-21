import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import type http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import pg from 'pg';
import { pgBin } from '../src/cluster.ts';
import { listMigrations } from '../src/db.ts';
import { startOtlpReceiver, type SpanRow } from '../src/otlp.ts';
import { retentionPlan } from '../src/perf.ts';
import { acceptTrackedSpans, isTrackedTrace, trackTrace } from '../src/step-trace.ts';
import { readRunTrace } from '../src/run-trace.ts';
import { readStepTraces } from '../src/trace-read.ts';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctb-trace-links-'));
const data = path.join(dir, 'pg');
const port = 59500 + Math.floor(Math.random() * 400);
const env = { ...process.env, LC_ALL: 'C', LANG: 'C' };
let pool: pg.Pool;
let receiver: http.Server;
let otlpUrl = '';
const received: SpanRow[][] = [];

const q = (sql: string, params: unknown[] = []) => pool.query(sql, params).then((r) => r.rows[0]);

before(async () => {
  const bin = pgBin();
  execFileSync(path.join(bin, 'initdb'), ['-D', data, '-U', 'bench', '--auth=trust', '-E', 'UTF8', '--no-locale'], { stdio: 'ignore', env });
  execFileSync(path.join(bin, 'pg_ctl'), ['start', '-D', data, '-l', path.join(dir, 'log'), '-w', '-s', '-o', `-p ${port} -k ${dir} -c listen_addresses=''`], { stdio: 'ignore', env });
  execFileSync(path.join(bin, 'createdb'), ['-h', dir, '-p', String(port), '-U', 'bench', 'bench'], { stdio: 'ignore', env });
  pool = new pg.Pool({ host: dir, port, user: 'bench', database: 'bench', max: 4 });
  for (const m of listMigrations()) await pool.query(fs.readFileSync(m.file, 'utf8'));
  receiver = startOtlpReceiver(pool, 0, (rows) => received.push(rows), '127.0.0.1', acceptTrackedSpans, isTrackedTrace);
  await new Promise<void>((resolve) => (receiver.listening ? resolve() : receiver.once('listening', () => resolve())));
  otlpUrl = `http://127.0.0.1:${(receiver.address() as AddressInfo).port}/v1/traces`;
});

after(async () => {
  receiver?.close();
  await pool?.end();
  try {
    execFileSync(path.join(pgBin(), 'pg_ctl'), ['stop', '-D', data, '-m', 'immediate', '-s'], { stdio: 'ignore', env });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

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
const fieldBytes = (field: number, d: Buffer) => Buffer.concat([encodeVarint((field << 3) | 2), encodeVarint(d.length), d]);
const fieldString = (field: number, value: string) => fieldBytes(field, Buffer.from(value, 'utf8'));
const fieldVarint = (field: number, value: number) => Buffer.concat([encodeVarint(field << 3), encodeVarint(value)]);
function fieldFixed64(field: number, value: bigint): Buffer {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(value, 0);
  return Buffer.concat([encodeVarint((field << 3) | 1), b]);
}
const kv = (key: string, value: string) => Buffer.concat([fieldString(1, key), fieldBytes(2, fieldString(1, value))]);

type Async = { traceId: string; spanId: string; stepTrace: string; stepSpan: string; childId: string };

const startNs = 1797183017100000000n;
const endNs = 1797183017180000000n;

function jsonPayload(a: Async): Buffer {
  return Buffer.from(
    JSON.stringify({
      resourceSpans: [
        {
          resource: {
            attributes: [
              { key: 'service.name', value: { stringValue: 'budget-worker' } },
              { key: 'service.version', value: { stringValue: '2.4.1' } },
            ],
          },
          scopeSpans: [
            {
              spans: [
                {
                  traceId: a.traceId,
                  spanId: a.spanId,
                  name: 'process budget.recalculate',
                  kind: 5,
                  startTimeUnixNano: String(startNs),
                  endTimeUnixNano: String(endNs),
                  attributes: [{ key: 'messaging.system', value: { stringValue: 'pg-boss' } }],
                  events: [
                    {
                      timeUnixNano: String(startNs + 5000000n),
                      name: 'exception',
                      attributes: [
                        { key: 'exception.type', value: { stringValue: 'QueryError' } },
                        { key: 'exception.message', value: { stringValue: 'relation "lab.budget" does not exist' } },
                      ],
                    },
                  ],
                  links: [{ traceId: a.stepTrace, spanId: a.stepSpan, attributes: [{ key: 'link.kind', value: { stringValue: 'enqueue' } }] }],
                  status: { code: 2, message: 'relation "lab.budget" does not exist' },
                },
                {
                  traceId: a.traceId,
                  spanId: a.childId,
                  parentSpanId: a.spanId,
                  name: 'SELECT lab.budget',
                  kind: 3,
                  startTimeUnixNano: String(startNs + 1000000n),
                  endTimeUnixNano: String(startNs + 4000000n),
                  attributes: [{ key: 'db.query.text', value: { stringValue: 'select * from lab.budget' } }],
                  status: { code: 2 },
                },
              ],
            },
          ],
        },
      ],
    }),
  );
}

function protobufPayload(a: Async): Buffer {
  const id = (hexId: string) => Buffer.from(hexId, 'hex');
  const event = Buffer.concat([fieldFixed64(1, startNs + 5000000n), fieldString(2, 'exception'), fieldBytes(3, kv('exception.type', 'QueryError')), fieldBytes(3, kv('exception.message', 'relation "lab.budget" does not exist'))]);
  const link = Buffer.concat([fieldBytes(1, id(a.stepTrace)), fieldBytes(2, id(a.stepSpan)), fieldBytes(4, kv('link.kind', 'enqueue'))]);
  const status = Buffer.concat([fieldString(2, 'relation "lab.budget" does not exist'), fieldVarint(3, 2)]);
  const root = Buffer.concat([
    fieldBytes(1, id(a.traceId)),
    fieldBytes(2, id(a.spanId)),
    fieldString(5, 'process budget.recalculate'),
    fieldVarint(6, 5),
    fieldFixed64(7, startNs),
    fieldFixed64(8, endNs),
    fieldBytes(9, kv('messaging.system', 'pg-boss')),
    fieldBytes(11, event),
    fieldBytes(13, link),
    fieldBytes(15, status),
  ]);
  const child = Buffer.concat([
    fieldBytes(1, id(a.traceId)),
    fieldBytes(2, id(a.childId)),
    fieldBytes(4, id(a.spanId)),
    fieldString(5, 'SELECT lab.budget'),
    fieldVarint(6, 3),
    fieldFixed64(7, startNs + 1000000n),
    fieldFixed64(8, startNs + 4000000n),
    fieldBytes(9, kv('db.query.text', 'select * from lab.budget')),
    fieldBytes(15, fieldVarint(3, 2)),
  ]);
  const resource = Buffer.concat([fieldBytes(1, kv('service.name', 'budget-worker')), fieldBytes(1, kv('service.version', '2.4.1'))]);
  const scope = Buffer.concat([fieldBytes(2, root), fieldBytes(2, child)]);
  return fieldBytes(1, Buffer.concat([fieldBytes(1, resource), fieldBytes(2, scope)]));
}

async function post(body: Buffer, contentType: string) {
  const res = await fetch(otlpUrl, { method: 'POST', headers: { 'content-type': contentType }, body: new Uint8Array(body) });
  assert.equal(res.status, 200);
}

async function openCaptureWithStep(name: string, stepTrace: string): Promise<number> {
  const project = (await q("insert into project (name, dir, registered_at) values ($1, '/srv/p', now()) returning id", [name])).id;
  await q("insert into ruleset (hash, kind, content) values ('r1', 'rules', '{}') on conflict do nothing");
  const product = (await q("insert into product (name, label, repository, projection) values ($1, $1, '/srv/' || $1, 'bench') returning id", [name])).id;
  await q('insert into product_project (product_id, project_id) values ($1, $2)', [product, project]);
  const unit = (await q("insert into product_unit (product_id, name, label, ci, position) values ($1, $2, $2, true, 0) returning id", [product, name])).id;
  const journey = (await q(`insert into journey (name, title, definition, project_id, unit_id) values ($1, $1, '{"actions": []}', $2, $3) returning id`, [name, project, unit])).id;
  const capture = (await q(`insert into capture (journey_id, journey_name, origin, rules_hash, project_id) values ($1, $2, 'run', 'r1', $3) returning id`, [journey, name, project])).id;
  await q(
    `insert into capture_step (capture_id, ordinal, action, outcome, measures, coverage, trace_id, started_at, duration_ms)
     values ($1, 1, '{"click": "Recalculer"}', 'done', '{}', '{}', $2, now(), 5)`,
    [capture, stepTrace],
  );
  const proposal = (await q("insert into proposal (journey_name, kind, capture_id, proposed_by, reason, definition, status, project_id, unit_id) values ($1, 'reference', $2, 'a', 'r', '{}', 'validated', $3, $4) returning id", [name, capture, project, unit])).id;
  const validation = (await q("insert into validation (proposal_id, decision, validated_by, reason) values ($1, 'validated', 'b', 'ok') returning id", [proposal])).id;
  const reference = (await q('insert into reference (journey_id, capture_id, proposal_id, validation_id, selection_capture_id, project_id) values ($1, $2, $3, $4, $2, $5) returning id', [journey, capture, proposal, validation, project])).id;
  return (await q("insert into run (journey_id, reference_id, capture_id, trigger, project_id) values ($1, $2, $3, 'agent', $4) returning id", [journey, reference, capture, project])).id as number;
}

for (const [format, contentType, encode] of [
  ['JSON', 'application/json', jsonPayload],
  ['protobuf', 'application/x-protobuf', protobufPayload],
] as const) {
  test(`réception ${format} : un span lié à la trace d'un pas, dans une trace neuve, est gardé avec exception, message de statut et lien`, async () => {
    const seed = format === 'JSON' ? 'a' : 'b';
    const a: Async = {
      stepTrace: trackTrace(`${seed}1`.repeat(16)),
      stepSpan: `${seed}2`.repeat(8),
      traceId: `${seed}3`.repeat(16),
      spanId: `${seed}4`.repeat(8),
      childId: `${seed}5`.repeat(8),
    };
    const stranger = `${seed}6`.repeat(16);
    const runId = await openCaptureWithStep(`trace-${format}`, a.stepTrace);
    assert.equal(isTrackedTrace(a.traceId), false);

    await post(encode({ ...a, traceId: stranger, stepTrace: `${seed}7`.repeat(16) }), contentType);
    assert.equal((await q('select count(*)::int as n from span where trace_id = $1', [stranger])).n, 0, 'sans lien vers une trace suivie, rien n\'est gardé');

    await post(encode(a), contentType);
    assert.equal(isTrackedTrace(a.traceId), true, 'la trace du span lié devient suivie');

    const root = await q('select * from span where trace_id = $1 and span_id = $2', [a.traceId, a.spanId]);
    assert.equal(root.service, 'budget-worker');
    assert.equal(root.status_code, 2);
    assert.equal(root.status_message, 'relation "lab.budget" does not exist');
    assert.deepEqual(root.resource, { 'service.name': 'budget-worker', 'service.version': '2.4.1' });
    assert.deepEqual(root.events, [
      {
        name: 'exception',
        timeNs: String(startNs + 5000000n),
        attributes: { 'exception.type': 'QueryError', 'exception.message': 'relation "lab.budget" does not exist' },
      },
    ]);
    assert.deepEqual(root.links, [{ traceId: a.stepTrace, spanId: a.stepSpan, attributes: { 'link.kind': 'enqueue' } }]);
    assert.deepEqual(root.link_trace_ids, [a.stepTrace]);
    const child = await q('select * from span where trace_id = $1 and span_id = $2', [a.traceId, a.childId]);
    assert.equal(child.parent_span_id, a.spanId, 'l\'enfant du span lié, dans le même envoi, est gardé');
    assert.equal(child.status_message, null);

    const traces = await readStepTraces(pool, [a.stepTrace]);
    const spans = traces.get(a.stepTrace) ?? [];
    assert.deepEqual(spans.map((s) => s.spanId).sort(), [a.spanId, a.childId].sort());
    const linked = spans.find((s) => s.spanId === a.spanId);
    assert.equal(linked?.stepTraceId, a.stepTrace);
    assert.equal(linked?.traceId, a.traceId);
    assert.equal(linked?.events[0]?.attributes['exception.message'], 'relation "lab.budget" does not exist');

    const runTrace = await readRunTrace(pool, runId);
    const head = runTrace?.steps[0]?.after[0];
    assert.equal(head?.spanId, a.spanId, 'la lecture du rejeu range le span lié dans la branche après la réponse');
    assert.equal(head?.linked, true);
    assert.equal(head?.error?.message, 'relation "lab.budget" does not exist');
    assert.deepEqual(head?.children.map((c) => c.spanId), [a.childId]);

    const plan = await retentionPlan(pool, 0);
    assert.equal(plan.spans.purged, 0, 'les spans liés à la trace d\'un pas gardé ne sont pas purgés');
  });
}
