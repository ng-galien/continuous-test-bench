import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tokenHash, type Token, type TokenStore } from '../src/api/auth.ts';
import type { ApiDb } from '../src/api/db.ts';
import { routes } from '../src/api/routes.ts';
import { apiServer } from '../src/api/server.ts';
import { isLoopback } from '../src/api/settings.ts';

const tokens: Record<string, Token> = {
  [tokenHash('ctb_all')]: { id: 1, label: 'all', scopes: ['bench:read', 'events:read'], revokedAt: null },
  [tokenHash('ctb_read')]: { id: 2, label: 'read', scopes: ['bench:read'], revokedAt: null },
  [tokenHash('ctb_old')]: { id: 3, label: 'old', scopes: ['bench:read'], revokedAt: new Date() },
};
const store: TokenStore = { byHash: async (hash) => tokens[hash], activeCount: async () => 2 };

/** Base simulée : chaque requête rend aucune ligne, sauf select 1. */
const db = { pool: { query: async (sql: string) => ({ rows: sql === 'select 1' ? [{ '?column?': 1 }] : [] }) }, rulesOf: async () => ({}) } as unknown as ApiDb;

async function withServer(run: (get: (path: string, token?: string, method?: string) => Promise<{ status: number; body: any }>) => Promise<void>) {
  const server = apiServer(routes({ pollMs: 50 }), db, store);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  const get = (path: string, token?: string, method = 'GET') =>
    new Promise<{ status: number; body: any }>((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port, path, method, headers: token ? { authorization: `Bearer ${token}` } : {} }, (res) => {
        let text = '';
        res.on('data', (c) => (text += c));
        res.on('end', () => resolve({ status: res.statusCode!, body: JSON.parse(text) }));
      });
      req.on('error', reject);
      req.end();
    });
  try {
    await run(get);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}

const isError = (body: any, code: string) => body?.error?.code === code && typeof body.error.message === 'string';

test('santé, document OpenAPI et schémas se lisent sans jeton', async () => {
  await withServer(async (get) => {
    assert.deepEqual((await get('/api/v1/health')).body, { status: 'ok', version: 'v1', database: 'reachable' });
    const doc = await get('/api/v1/openapi.json');
    assert.equal(doc.body.openapi, '3.1.0');
    assert.ok(doc.body.paths['/api/v1/projects/{project}/journeys/{name}']);
    assert.equal((await get('/api/v1/schemas/run')).body.type, 'object');
  });
});

test('le jeton est exigé, contrôlé et porte la portée de la route', async () => {
  await withServer(async (get) => {
    let r = await get('/api/v1/runs');
    assert.equal(r.status, 401);
    assert.ok(isError(r.body, 'unauthorized'));
    r = await get('/api/v1/runs', 'ctb_unknown');
    assert.equal(r.status, 401);
    r = await get('/api/v1/runs', 'ctb_old');
    assert.equal(r.status, 401);
    assert.match(r.body.error.message, /révoqué/);
    r = await get('/api/v1/events', 'ctb_read');
    assert.equal(r.status, 403);
    assert.ok(isError(r.body, 'forbidden'));
    r = await get('/api/v1/runs', 'ctb_read');
    assert.equal(r.status, 200);
    assert.deepEqual(r.body, { items: [], next: null });
    assert.equal((await get('/api/v1/events', 'ctb_all')).status, 200);
  });
});

test('toute erreur a la même forme ; ressource absente 404, méthode non servie 405', async () => {
  await withServer(async (get) => {
    const cases: [string, string, number, string][] = [
      ['GET', '/api/v1/runs/42', 404, 'not_found'],
      ['GET', '/api/v1/nowhere', 404, 'not_found'],
      ['GET', '/elsewhere', 404, 'not_found'],
      ['POST', '/api/v1/runs', 405, 'method_not_allowed'],
      ['GET', '/api/v1/runs/abc', 400, 'invalid_parameter'],
      ['GET', '/api/v1/runs?limit=0', 400, 'invalid_parameter'],
      ['GET', '/api/v1/runs?state=nope', 400, 'invalid_parameter'],
      ['GET', '/api/v1/runs?cursor=%%%', 400, 'invalid_cursor'],
      ['GET', '/api/v1/projects/nope', 404, 'not_found'],
      ['GET', '/api/v1/schemas/nope', 404, 'not_found'],
    ];
    for (const [method, path, status, code] of cases) {
      const r = await get(path, 'ctb_all', method);
      assert.equal(r.status, status, path);
      assert.ok(isError(r.body, code), `${path} : ${JSON.stringify(r.body)}`);
    }
  });
});

test('un parcours se désigne par son projet et son nom', async () => {
  await withServer(async (get) => {
    for (const path of ['/api/v1/runs?journey=carnet', '/api/v1/proposals?journey=carnet']) {
      const r = await get(path, 'ctb_all');
      assert.equal(r.status, 400);
      assert.ok(isError(r.body, 'invalid_parameter'));
    }
    assert.equal((await get('/api/v1/runs?project=notes-app&journey=carnet', 'ctb_all')).status, 200);
  });
});

test('adresses qui n\'écoutent que sur la machine', () => {
  for (const host of ['127.0.0.1', '::1', 'localhost', '127.0.0.2']) assert.ok(isLoopback(host), host);
  for (const host of ['0.0.0.0', '::', '192.168.1.10']) assert.ok(!isLoopback(host), host);
});
