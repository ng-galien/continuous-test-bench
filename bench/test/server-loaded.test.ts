import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Bench, readServerLoaded } from '../src/engine.ts';
import { hashOf } from '../src/sources.ts';

const contract: any = {
  name: 'app',
  dir: '/srv/app',
  baseUrl: 'http://127.0.0.1:3000',
  sources: [
    { dir: 'app/server', side: 'server' },
    { dir: 'app/public', side: 'browser', urlPrefix: '/' },
  ],
};

function inspector(scripts: { url: string; source: string }[]) {
  const server = {
    connected: true,
    generation: 1,
    parsed: new Map(scripts.map((s) => [s.url, 0])),
    calls: 0,
    async inspectSources(wanted: (url: string) => boolean) {
      server.calls++;
      return { generation: server.generation, pid: 42, scripts: scripts.filter((s) => wanted(s.url)) };
    },
  };
  return server;
}

test('les scripts serveur chargés sont publiés avec leur chemin et l empreinte de leur source', async () => {
  const server = inspector([
    { url: 'file:///srv/app/server/main.js', source: 'const a = 1;' },
    { url: 'node:internal/x', source: 'interne' },
    { url: 'file:///srv/other/x.js', source: 'ailleurs' },
  ]);
  assert.deepEqual(await readServerLoaded(server, contract), { generation: 1, pid: 42, scripts: { 'app/server/main.js': hashOf('const a = 1;') } });
});

test('la publication de l état porte serverLoaded et la relit quand la génération ou les scripts changent', async () => {
  const writes: any[] = [];
  const pool: any = { query: async (_sql: string, params: unknown[]) => (writes.push(params), { rows: [] }) };
  const bench = new Bench(pool, pool);
  const server = inspector([{ url: 'file:///srv/app/server/main.js', source: 'v1' }]);
  const p: any = { name: 'app', contract, server };
  assert.equal(await bench.refreshServerLoaded(p), true);
  assert.equal(await bench.refreshServerLoaded(p), false);
  assert.equal(server.calls, 1);
  server.parsed.set('file:///srv/app/server/late.js', 0);
  assert.equal(await bench.refreshServerLoaded(p), false, 'même valeur, lue de nouveau');
  assert.equal(server.calls, 2);
  server.generation = 2;
  assert.equal(await bench.refreshServerLoaded(p), true);
  assert.deepEqual(bench.serverLoaded.get('app')?.value, { generation: 2, pid: 42, scripts: { 'app/server/main.js': hashOf('v1') } });
  server.connected = false;
  assert.equal(await bench.refreshServerLoaded(p), true);
  assert.equal(bench.serverLoaded.get('app')?.value, null);

  server.connected = true;
  server.generation = 3;
  await bench.refreshServerLoaded(p);
  bench.projects.set('app', { name: 'app', status: { phase: 'au repos', since: new Date() }, active: new Map(), sessions: new Map(), app: { reachable: true, since: new Date() }, contract, server: { pid: 42 }, appFailure: null } as any);
  await bench.publish();
  const projects = JSON.parse(writes.at(-1)[8]);
  assert.deepEqual(projects[0].serverLoaded, { generation: 3, pid: 42, scripts: { 'app/server/main.js': hashOf('v1') } });
});

test('le chargement mesuré est publié pour les scripts chargés à la même source, et pris quand l application répond', async () => {
  const main = 'function boot() {\n  return 1;\n}\nboot();\n';
  const server: any = inspector([{ url: 'file:///srv/app/server/main.js', source: main }]);
  server.startup = new Map([
    ['file:///srv/app/server/main.js', { source: main, lines: [1, 2, 4] }],
    ['file:///srv/app/server/old.js', { source: 'autre', lines: [1] }],
  ]);
  assert.deepEqual((await readServerLoaded(server, contract)).startup, { 'app/server/main.js': [1, 2, 4] });
  server.startup = null;
  assert.equal((await readServerLoaded(server, contract)).startup, undefined);

  const bench = new Bench({ query: async () => ({ rows: [] }) } as any, {} as any);
  let settled = 0;
  server.startupPending = true;
  server.settleStartup = async () => {
    settled++;
    server.startupPending = false;
    server.startup = new Map([['file:///srv/app/server/main.js', { source: main, lines: [1, 2, 4] }]]);
  };
  await bench.refreshServerLoaded({ name: 'app', contract, app: { reachable: false }, server });
  assert.equal(settled, 0);
  assert.equal(bench.serverLoaded.get('app')?.value?.startup, undefined);
  assert.equal(await bench.refreshServerLoaded({ name: 'app', contract, app: { reachable: true }, server }), true);
  assert.equal(settled, 1);
  assert.deepEqual(bench.serverLoaded.get('app')?.value?.startup, { 'app/server/main.js': [1, 2, 4] });
});
