import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { isScript, servedPath } from '../src/common.ts';
import { journeyTouched } from '../src/selection.ts';
import { withTimeout } from '../src/replay.ts';
import { ServerCoverage } from '../src/inspector.ts';
import { changedLines } from '../src/sources.ts';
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
