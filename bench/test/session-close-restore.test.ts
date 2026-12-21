import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { closeSession, sessionPlace } from '../src/sessions.ts';
import { restorePlan, writesOf } from '../src/restore.ts';
import { Live } from '../src/live.ts';

const post = (path: string) => ({ method: 'POST', path, status: 201, type: 'fetch', durationMs: 3 });

test('restorePlan : les derniers pas propres quand ils sont les gestes actifs, sinon les gestes de la référence active', () => {
  const active = { from: 3, actions: [{ goto: '/clean' }, { click: { role: 'button', name: 'Vider' } }] as any[] };
  const played = [{ goto: '/a' }, { click: { role: 'button', name: 'Créer' } }, ...active.actions] as any[];
  assert.deepEqual(restorePlan(played, 4, active), { own: true, steps: [] });
  assert.deepEqual(restorePlan(played, 1, active).steps.map((s) => s.step), [3, 4]);
  assert.deepEqual(restorePlan(played.slice(0, 2), 2, active), { own: false, steps: active.actions.map((action, i) => ({ step: 3 + i, action })) });
  assert.deepEqual(restorePlan(played, 4, { from: 0, actions: [] }), { own: false, steps: [] });
  assert.deepEqual(writesOf({ action: { request: { method: 'delete', path: '/api/x' } } as any }), ['DELETE /api/x']);
  assert.deepEqual(writesOf({ action: { request: { method: 'GET', path: '/api/x' } } as any }), []);
  assert.deepEqual(writesOf({ action: { click: {} } as any, measures: { network: [post('/api/p?x=1'), { ...post('/api/q'), failure: 'net::ERR' }, { ...post('/api/r'), method: 'GET' }] } }), ['POST /api/p → 201']);
});

async function bench(definition: unknown) {
  const server = http.createServer((_req, res) => res.end('ok'));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const events: { kind: unknown; detail: any }[] = [];
  const pool = {
    query: async (sql: string, params: unknown[] = []) => {
      if (sql.startsWith('select definition from journey')) return { rows: definition ? [{ definition }] : [] };
      if (sql.startsWith('insert into loop_event')) events.push({ kind: params[0], detail: params[6] });
      return { rows: [] };
    },
  };
  const played: unknown[] = [];
  const tab = {
    kind: 'browser',
    frames: () => null,
    close: async () => {},
    step: async (o: { action: unknown }) => {
      played.push(o.action);
      return { action: o.action, outcome: 'done', error: null, measures: { url: `${baseUrl}/x`, network: [] }, coverage: {}, traceId: 't', startedAt: new Date(), durationMs: 1, warnings: [] };
    },
  };
  const s: any = {
    id: 's1', agent: 'a', mission: null, journey: 'pub', account: null, title: 'T', variables: {}, values: { pub: 'pub-1a2b' }, generated: {}, captureId: 9,
    tab, kind: 'browser', steps: [{ action: { click: { role: 'button', name: 'Publier' } }, measures: { url: `${baseUrl}/x`, network: [post('/api/publications')] } }],
    startedAt: new Date(), lastActionAt: null,
  };
  const b: any = { id: 1, name: 'p', pool, sessions: new Map([['s1', s]]), shared: { publish: async () => {} }, live: new Live(), server: { ensure: async () => {} }, contract: { dir: '/nonexistent', baseUrl, health: '/health' }, rules: {}, queuedPaths: [], carriedPaths: [] };
  return { b, s, played, events, done: () => new Promise<void>((r) => server.close(() => r())) };
}

test('une session fermée sans proposition après une écriture joue la remise en état active avec ses valeurs', async () => {
  const definition = { name: 'pub', title: 'T', variables: {}, actions: [{ goto: '/a' }, { click: { role: 'button', name: 'Publier' } }, { click: { role: 'button', name: 'Supprimer ${pub}' } }], restore: 1 };
  const x = await bench(definition);
  try {
    const closed: any = await closeSession(x.b, 's1', 'inactive', 400000);
    assert.deepEqual(x.played, [{ click: { role: 'button', name: 'Supprimer pub-1a2b' } }]);
    assert.deepEqual(closed.restored, [{ step: 3, outcome: 'done' }]);
    assert.match(closed.restoreNote, /Remise en état de la référence active jouée \(pas 3 à 3/);
    assert.deepEqual(x.events.find((e) => e.kind === 'session-closed')!.detail.restored, [{ step: 3, outcome: 'done' }]);
  } finally {
    await x.done();
  }
});

test('sans remise en état, la fermeture nomme les écritures laissées ; sans écriture, rien n’est joué', async () => {
  const x = await bench({ name: 'pub', title: 'T', variables: {}, actions: [{ goto: '/a' }] });
  try {
    const closed: any = await closeSession(x.b, 's1');
    assert.deepEqual(closed.notUndone, ['POST /api/publications → 201']);
    assert.match(closed.restoreNote, /sans remise en état active/);
    assert.deepEqual(x.played, []);
  } finally {
    await x.done();
  }
  const y = await bench({ name: 'pub', title: 'T', variables: {}, actions: [{ goto: '/a' }, { goto: '/b' }], restore: 1 });
  try {
    y.s.steps[0].measures.network = [];
    const closed: any = await closeSession(y.b, 's1');
    assert.deepEqual(closed, { closed: 's1' });
    assert.deepEqual(y.played, []);
  } finally {
    await y.done();
  }
});

test('une session de parcours sous un compte prend la place de ce compte : attente bornée puis refus nommé', async () => {
  const { locksOf } = await import('../src/concurrency.ts');
  const b = {};
  const release = await locksOf(b).take({ exclusive: false, group: null, account: 'carole' }, 'rejeu de autre@carole');
  assert.deepEqual(sessionPlace(undefined, 'carole'), { exclusive: false, group: null, account: 'carole' });
  assert.deepEqual(sessionPlace({ exclusive: false, state_group: 'langue' }, null), { exclusive: false, group: 'langue', account: null });
  await assert.rejects(locksOf(b).take(sessionPlace(undefined, 'carole'), 'session s2 (pub@carole, a)', 50), /session s2 \(pub@carole, a\) : place de concurrence \(parallèle, compte carole\) non libérée en 1 s, tenue par rejeu de autre@carole/);
  const other = await locksOf(b).take(sessionPlace(undefined, 'bob'), 'session s3 (pub@bob, a)', 50);
  other();
  release();
});
