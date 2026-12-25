import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appRestartPhase, appsNotReady } from '../src/state.ts';

test('ctb status --wait-ready attend une application en redémarrage même si sa route de santé répond encore, et la nomme', () => {
  const since = new Date(2026, 11, 21, 18, 5, 43).toISOString();
  assert.deepEqual(
    appsNotReady([
      { project: 'atelier', phase: 'au repos', app: { reachable: true } },
      { project: 'boutique', phase: appRestartPhase, since, app: { reachable: true } },
      { project: 'guichet', phase: 'au repos', app: { reachable: false } },
    ]),
    ["boutique : redémarrage de l'application en cours depuis 18:05:43", 'guichet : application injoignable pour le banc'],
  );
  assert.deepEqual(appsNotReady([]), []);
});

test('une santé qui répond en erreur est une construction cassée : publiée avec son texte, nommée par --wait-ready, réparée dès qu elle répond', async () => {
  const http = await import('node:http');
  const { brokenText, appDownError, monitorApp, waitRepaired } = await import('../src/replay.ts');
  assert.equal(brokenText(500, 'Boutique hot reload error\n\nbrowser build failed:\n  x.ts:3 Unexpected token\n'), 'HTTP 500 · Boutique hot reload error · browser build failed: · x.ts:3 Unexpected token');
  assert.equal(brokenText(503, ''), 'HTTP 503');
  assert.deepEqual(appsNotReady([{ project: 'boutique', app: { reachable: false, broken: 'HTTP 503 · browser build failed' } }]), ['boutique : application en construction cassée : HTTP 503 · browser build failed']);

  let failure: string | null = 'browser build failed: x.ts:3';
  const server = http.createServer((_req, res) => {
    if (failure) {
      res.statusCode = 503;
      return res.end(failure);
    }
    res.end('{"ok":true}');
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  try {
    const events: string[] = [];
    let published = 0;
    const b = {
      id: 1,
      contract: { baseUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}`, health: '/health' },
      app: { reachable: true, since: new Date() },
      lastDownAt: 0,
      downWaiters: [() => events.push('pas coupé')],
      server: { connected: true },
      shared: { publish: async () => void published++ },
      pool: { query: async (_sql: string, values: unknown[]) => void events.push(String(values[0])) },
    } as any;
    await monitorApp(b);
    assert.deepEqual(b.app.broken, 'HTTP 503 · browser build failed: x.ts:3');
    assert.equal(b.app.reachable, false);
    assert.deepEqual(events, ['pas coupé', 'app-broken']);
    assert.equal(appDownError(b, 'au début du rejeu'), 'application en construction cassée au début du rejeu : HTTP 503 · browser build failed: x.ts:3');
    assert.equal(await waitRepaired(b, 600), false);
    setTimeout(() => (failure = null), 300);
    assert.equal(await waitRepaired(b, 5000), true);
    assert.equal(b.app.broken, undefined);
    assert.deepEqual(events.slice(2), ['app-reachable']);
    assert.ok(published >= 2);
  } finally {
    server.close();
  }
});
