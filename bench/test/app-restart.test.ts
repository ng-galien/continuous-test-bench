import { test } from 'node:test';
import assert from 'node:assert/strict';
import { restartApp } from '../bin/ctb.ts';

const contract = (start: unknown) => ({ name: 'maket', baseUrl: 'http://127.0.0.1:4600', health: '/health', start } as any);

test('une application lancée par le banc est arrêtée, relancée avec son contrat relu et attendue', async () => {
  const calls: string[] = [];
  let pid: number | undefined = 101;
  const c = contract({ command: ['node', 'server.js'], cwd: '/srv/maket', env: {} });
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
  assert.deepEqual(calls, ['arrêt app-maket', 'lancement maket']);
  assert.match(said, /^maket relancée \(processus 101 → 202\), répond sur http:\/\/127\.0\.0\.1:4600\/health en \d+ ms$/);
});

test('une cible externe est refusée sans rien arrêter', async () => {
  let touched = false;
  await assert.rejects(
    restartApp(contract(undefined), { stopProcess: async () => void (touched = true), startApp: async () => void (touched = true) }),
    /maket : cible externe, le banc ne la lance pas/,
  );
  assert.equal(touched, false);
});
