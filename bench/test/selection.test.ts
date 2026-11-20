import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { isScript, servedPath } from '../src/common.ts';
import { journeyTouched, pageWideReach, replaceContract } from '../src/selection.ts';
import { withTimeout } from '../src/replay.ts';
import { ServerCoverage } from '../src/inspector.ts';
import { changedLines, moduleLevelLines } from '../src/sources.ts';
import type { Contract } from '../src/config.ts';

const contract = {
  sources: [
    { dir: 'sample-app', side: 'server', exclude: ['public'] },
    { dir: 'sample-app/public', side: 'browser', urlPrefix: '/static/' },
  ],
} as unknown as Contract;

test('un fichier servi au navigateur a son chemin public, un fichier serveur n en a pas', () => {
  assert.equal(servedPath(contract, 'sample-app/public/style.css'), '/static/style.css');
  assert.equal(servedPath(contract, 'sample-app/server.js'), null);
  assert.ok(isScript('sample-app/public/list.js'));
  assert.ok(!isScript('sample-app/public/style.css'));
});

test('la sélection rapporte les lignes à la version vue par le parcours', () => {
  const seen = ['function a() {', '  return 1;', '}', '', 'function b() {', '  return 2;', '}'].join('\n');
  const coverage = { hash: 'v1', lines: [5, 6, 7], functions: [{ start: 5, end: 7 }] };
  const shifted = 'function x() {\n  return 0;\n}\n\n' + seen.replace('return 2', 'return 3');
  assert.ok(journeyTouched(coverage, { toHash: 'v3', newChanged: [] }, changedLines(seen, shifted)));
  const onlyA = seen.replace('return 1', 'return 9');
  assert.ok(!journeyTouched(coverage, { toHash: 'v2', newChanged: [] }, changedLines(seen, onlyA)));
  assert.ok(journeyTouched(coverage, { toHash: 'v1', newChanged: [6] }, null));
  assert.ok(!journeyTouched(coverage, { toHash: 'v1', newChanged: [2] }, null));
});

test('un délai limite rejette une promesse sans fin', async () => {
  await assert.rejects(withTimeout(new Promise(() => {}), 50), /sans réponse après 50 ms/);
  assert.equal(await withTimeout(Promise.resolve(3), 50), 3);
});

test('le processus observé se termine même quand le banc tient son inspecteur', async () => {
  const child = spawn(process.execPath, ['--inspect=127.0.0.1:0', '-e', "process.on('SIGTERM', () => process.exit(0)); setInterval(() => {}, 1000)"], { stdio: ['ignore', 'ignore', 'pipe'] });
  const address = await new Promise<string>((resolve, reject) => {
    let err = '';
    child.stderr!.on('data', (d) => {
      err += d;
      const m = /ws:\/\/(127\.0\.0\.1:\d+)\//.exec(err);
      if (m) resolve(m[1]);
    });
    setTimeout(() => reject(new Error('inspecteur non ouvert')), 5000);
  });
  const inspector = new ServerCoverage(address);
  await inspector.ensure();
  assert.ok(inspector.connected);
  const exited = new Promise<number | null>((resolve) => child.on('exit', (code) => resolve(code)));
  child.kill('SIGTERM');
  const code = await withTimeout(exited, 3000).catch(() => 'bloqué');
  inspector.close();
  if (code === 'bloqué') child.kill('SIGKILL');
  assert.notEqual(code, 'bloqué');
});

test('témoin : une session de profilage tenue sans détachement bloque la sortie du processus', async () => {
  const child = spawn(process.execPath, ['--inspect=127.0.0.1:0', '-e', "process.on('SIGTERM', () => process.exit(0)); setInterval(() => {}, 1000)"], { stdio: ['ignore', 'ignore', 'pipe'] });
  let err = '';
  const address = await new Promise<string>((resolve) =>
    child.stderr!.on('data', (d) => {
      err += d;
      const m = /ws:\/\/(127\.0\.0\.1:\d+)\//.exec(err);
      if (m) resolve(m[1]);
    }),
  );
  const [target] = (await (await fetch(`http://${address}/json/list`)).json()) as { webSocketDebuggerUrl: string }[];
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((r) => ws.addEventListener('open', r, { once: true }));
  const send = (id: number, method: string) =>
    new Promise((r) => {
      ws.addEventListener('message', (e) => JSON.parse(String(e.data)).id === id && r(null));
      ws.send(JSON.stringify({ id, method, params: method === 'Profiler.startPreciseCoverage' ? { callCount: true, detailed: true } : {} }));
    });
  await send(1, 'Profiler.enable');
  await send(2, 'Profiler.startPreciseCoverage');
  const exited = new Promise((resolve) => child.on('exit', resolve));
  child.kill('SIGTERM');
  const code = await withTimeout(exited, 1500).catch(() => 'bloqué');
  ws.close();
  child.kill('SIGKILL');
  assert.equal(code, 'bloqué');
  assert.match(err, /Waiting for the debugger to disconnect/);
});

const routes = [
  "const { render } = require('../../lib/page');",
  '',
  'function detail(id) {',
  "  return { name: 'book', body: `<h1>${id}</h1>` };",
  '}',
  '',
  'module.exports = {',
  "  routes: { 'GET /books/:id': ({ res, params }) => render(res, detail(params.id)) },",
  "  links: [{ slot: 'book', label: 'Modifier', href: ({ id }) => `/books/${id}/edit` }],",
  "  // commentaire",
  "  scripts: [{ page: 'book', src: 'edit.js' }],",
  '};',
].join('\n');

test('une déclaration de niveau module est distinguée du corps des fonctions', () => {
  assert.deepEqual(moduleLevelLines(routes, [1, 2, 3, 4, 5, 7, 8, 9, 10, 11, 12]), [1, 7, 8, 9, 11]);
  assert.deepEqual(moduleLevelLines(routes, [4]), []);
});

test('un lien, un script ou une feuille ajoutés à une page rejouent les parcours qui la traversent', () => {
  const refs = [
    { name: 'creation', network: [{ path: '/static/style.css' }, { path: '/static/books/detail.js' }] },
    { name: 'recherche', network: [{ path: '/static/style.css' }] },
    { name: 'api', network: [{ path: '/api/x' }] },
  ];
  const server = { path: 'app/features/loans/routes.js', side: 'server' as const, fromHash: 'a', toHash: 'b' };
  assert.equal(pageWideReach({ ...server, newChanged: [11] }, null, routes, refs), 'all');
  assert.equal(pageWideReach({ ...server, newChanged: [4] }, null, routes, refs), null);
  assert.equal(pageWideReach({ ...server, newChanged: [10] }, null, routes, refs), null);
  assert.equal(pageWideReach({ ...server, fromHash: null, newChanged: [1, 2, 3] }, null, routes, refs), 'all');
  assert.equal(pageWideReach({ ...server, toHash: null, newChanged: [] }, null, '', refs), 'all');
  const withoutScripts = routes.replace("  scripts: [{ page: 'book', src: 'edit.js' }],\n", '');
  assert.equal(pageWideReach({ ...server, newChanged: [] }, null, withoutScripts, refs, routes), 'all');
  assert.equal(pageWideReach({ ...server, newChanged: [] }, null, routes.replace('  // commentaire\n', ''), refs, routes), null);
  const css = { path: 'app/public/book-edit/book-edit.css', side: 'browser' as const, fromHash: null, toHash: 'c', newChanged: [1] };
  assert.deepEqual(pageWideReach(css, '/static/book-edit/book-edit.css', '', refs), ['creation', 'recherche']);
  assert.equal(pageWideReach({ ...css, fromHash: 'x' }, '/static/book-edit/book-edit.css', '', refs), null);
  assert.equal(pageWideReach({ ...css, path: 'app/public/loans/loan-status.js' }, '/static/loans/loan-status.js', '', refs), null);
});

test('un contrat relu remplace le contrat en place, pour chaque module qui le tient', () => {
  const held = { name: 'app', sources: [{ dir: 'app', side: 'server' }], extra: 1 } as any;
  const view = { contract: held };
  assert.equal(replaceContract(held, JSON.parse(JSON.stringify(held))), false);
  const next = { name: 'app', sources: [{ dir: 'app', side: 'server' }, { dir: 'app/features/loans/public', side: 'browser', urlPrefix: '/static/loans/' }] } as any;
  assert.equal(replaceContract(held, next), true);
  assert.deepEqual(view.contract, next);
  assert.equal('extra' in view.contract, false);
});
