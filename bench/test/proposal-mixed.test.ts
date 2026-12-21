import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startBenchDb } from './support/bench-db.ts';
import { proposalView } from '../src/proposals.ts';

const rules = { version: 1, volatile: [], budgets: { requests: { ratio: 10, absolute: 10 }, latencyMs: { ratio: 1000, absolute: 100000 }, pageHeight: { ratio: 1, absolute: 1000 } } };

test('la lecture d une proposition de navigateur avec un pas wait et un pas HTTP sous un compte se rend, sans texte Hurl', async () => {
  const db = await startBenchDb();
  try {
    const { seed } = db;
    const project = await seed.project('essai');
    const journey = await seed.journey('jeu-fin', project);
    const capture = await seed.capture(journey, 'jeu-fin', project);
    const page = (path: string) => ({ url: `http://h${path}`, aria: ['- main'], text: [], console: [], network: [], durationMs: 5, pageHeight: 800 });
    await seed.step(capture, 1, { action: { goto: '/play' }, measures: page('/play') });
    const as = { as: 'admin', alias: 'Partie à un coup de la fin', request: { method: 'PUT', path: '/api/state', json: { score: 1 } }, status: 200, asserts: [] };
    await seed.step(capture, 2, { action: as, measures: { ...page('/play'), http: { status: 200, headers: {}, body: { ok: true } } } });
    await seed.step(capture, 3, { action: { wait: { request: { method: 'PUT', path: '/api/apps/2048/state', status: 200 }, maxMs: 8000 } }, measures: { ...page('/play'), network: [{ method: 'PUT', path: '/api/apps/2048/state', status: 200, type: 'fetch', durationMs: 4 }] } });
    const { rows } = await db.pool.query(
      "insert into proposal (journey_name, kind, capture_id, proposed_by, reason, definition, status, project_id) values ('jeu-fin', 'reference', $1, 'agent', 'essai', '{}', 'pending', $2) returning id",
      [capture, project],
    );
    const b = { id: project, name: 'essai', pool: db.pool, rules, contract: { name: 'essai', baseUrl: 'http://h', dir: '/tmp' }, shared: {} } as never;
    const view: any = await proposalView(b, rows[0].id);
    assert.equal(view.text, undefined);
    assert.equal(view.steps.length, 3);
  } finally {
    await db.close();
  }
});
