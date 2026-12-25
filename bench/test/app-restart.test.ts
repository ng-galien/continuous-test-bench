import { test } from 'node:test';
import assert from 'node:assert/strict';
import { awaitingInspector, restartApp, startApp } from '../bin/ctb.ts';

const contract = (start: unknown) => ({ name: 'atelier', baseUrl: 'http://127.0.0.1:4600', health: '/health', start } as any);

test('une application lancée par le banc est arrêtée, relancée avec son contrat relu et attendue', async () => {
  const calls: string[] = [];
  let pid: number | undefined = 101;
  const c = contract({ command: ['node', 'server.js'], cwd: '/srv/atelier', env: {} });
  const said = await restartApp(c, {
    alive: () => pid,
    stopProcess: async (name) => {
      calls.push(`arrêt ${name}`);
      pid = undefined;
    },
    startApp: async (given) => {
      calls.push(`lancement ${given.name}`);
      assert.equal(given, c);
      pid = 202;
    },
  });
  assert.deepEqual(calls, ['arrêt app-atelier', 'lancement atelier']);
  assert.match(said, /^atelier relancée \(processus 101 → 202\), répond sur http:\/\/127\.0\.0\.1:4600\/health en \d+ ms$/);
});

test('une cible externe est refusée sans rien arrêter', async () => {
  let touched = false;
  await assert.rejects(
    restartApp(contract(undefined), { stopProcess: async () => void (touched = true), startApp: async () => void (touched = true) }),
    /atelier : cible externe, le banc ne la lance pas/,
  );
  assert.equal(touched, false);
});

test('une application relancée qui attend toujours l inspecteur est nommée ainsi, pas « ne répond pas »', async () => {
  const waiting = 'Debugger listening on ws://127.0.0.1:9346/b3dbac96\nFor help, see: https://nodejs.org/learn/getting-started/debugging\n';
  assert.equal(awaitingInspector(waiting), true);
  assert.equal(awaitingInspector(`${waiting}Debugger attached.\nboutique listening\n`), false);
  assert.equal(awaitingInspector('Error: listen EADDRINUSE\n'), false);
  const c = { ...contract({ command: ['node', '--inspect-wait=127.0.0.1:9346', 'server.js'], cwd: '/srv/atelier', env: {} }), coverage: { server: { address: '127.0.0.1:9346' } } };
  const deps = { alive: () => 1, waitFor: async () => false, startTimeoutMs: 1000 };
  await assert.rejects(startApp(c, { ...deps, logSince: () => waiting }), /^Error: atelier en attente de l'inspecteur, le banc ne s'est pas joint en 1 s : voir .*app-atelier\.log/);
  await assert.rejects(startApp(c, { ...deps, logSince: () => 'Error: listen EADDRINUSE\n' }), /^Error: atelier ne répond pas : voir /);
});
