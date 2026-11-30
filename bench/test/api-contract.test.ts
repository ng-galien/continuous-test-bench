import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { appState, phaseCode, runState } from '../src/api/codes.ts';
import { decodeCursor, encodeCursor, pageOf } from '../src/api/pagination.ts';
import { openApiDocument } from '../src/api/openapi.ts';
import { apiVersion, routes } from '../src/api/routes.ts';
import { ApiError } from '../src/api/errors.ts';

const require = createRequire(import.meta.url);
const Ajv2020 = require('ajv/dist/2020').default;

test('les états du banc deviennent des codes stables', () => {
  assert.equal(phaseCode('au repos'), 'idle');
  assert.equal(phaseCode('changement détecté'), 'change-detected');
  assert.equal(phaseCode('redémarrage de l\'application'), 'app-restarting');
  assert.equal(phaseCode('rejeu de notes-carnet demandé par un agent'), 'replaying');
  assert.equal(phaseCode('démarrage'), 'other');
  assert.equal(runState(null), 'running');
  assert.equal(runState('clean'), 'clean');
  assert.equal(runState('interrupted'), 'interrupted');
  assert.equal(appState(true), 'reachable');
  assert.equal(appState(false), 'unreachable');
});

test('curseur opaque : aller-retour, refus d\'un curseur illisible', () => {
  assert.equal(decodeCursor(encodeCursor(42), 'number'), 42);
  assert.equal(decodeCursor(encodeCursor('notes-app'), 'string'), 'notes-app');
  assert.equal(decodeCursor(null, 'number'), null);
  assert.throws(() => decodeCursor('pas-un-curseur', 'number'), (e: ApiError) => e.code === 'invalid_cursor');
  assert.throws(() => decodeCursor(encodeCursor('x'), 'number'), (e: ApiError) => e.code === 'invalid_cursor');
});

test('suivre next parcourt toute la collection sans doublon ni manque', () => {
  const all = Array.from({ length: 23 }, (_, i) => ({ id: 100 - i }));
  const seen: number[] = [];
  let cursor: string | null = null;
  do {
    const before: number | null = decodeCursor(cursor, 'number');
    const rows: { id: number }[] = all.filter((r) => before === null || r.id < before).slice(0, 6);
    const page: { items: number[]; next: string | null } = pageOf(rows, 5, (r) => r.id, (r) => r.id);
    seen.push(...page.items);
    cursor = page.next;
  } while (cursor);
  assert.deepEqual(seen, all.map((r) => r.id));
});

test('le document OpenAPI décrit chaque route et ses schémas valides', () => {
  const list = routes({ pollMs: 1000 });
  const doc = openApiDocument(list, apiVersion) as any;
  assert.equal(doc.openapi, '3.1.0');
  for (const r of list) assert.ok(doc.paths['/api/v1' + r.path]?.[r.method.toLowerCase()], r.path);
  const ajv = new Ajv2020({ strict: false });
  ajv.addFormat('date-time', true);
  ajv.addSchema({ $id: 'http://api/', components: doc.components });
  for (const name of Object.keys(doc.components.schemas)) assert.ok(ajv.getSchema(`http://api/#/components/schemas/${name}`), name);
  const run = ajv.getSchema('http://api/#/components/schemas/run');
  const sample = {
    id: 1, journey: { project: 'notes-app', name: 'notes-carnet' }, project: 'notes-app', state: 'clean', trigger: 'change', requestedBy: null,
    change: 3, reference: 2, sourceState: null, error: null, startedAt: '2026-11-30T05:00:00.000Z', finishedAt: null, deviationCount: 0, displayDefectCount: 0,
    links: { self: '/api/v1/runs/1', report: '/api/v1/runs/1/report' },
  };
  assert.ok(run(sample));
  assert.ok(!run({ ...sample, state: 'propre' }));
  assert.ok(!run({ ...sample, journey: 'notes-carnet' }));
  for (const [path, item] of Object.entries(doc.paths) as [string, any][]) {
    const ok = item.get?.responses?.[200]?.content?.['application/json']?.schema;
    if (ok?.$ref) assert.ok(doc.components.schemas[ok.$ref.split('/').pop()], path);
  }
});
