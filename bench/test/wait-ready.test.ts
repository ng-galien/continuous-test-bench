import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appRestartPhase, appsNotReady } from '../src/state.ts';

test('ctb status --wait-ready attend une application en redémarrage même si sa route de santé répond encore, et la nomme', () => {
  const since = new Date(2026, 11, 21, 18, 5, 43).toISOString();
  assert.deepEqual(
    appsNotReady([
      { project: 'maket', phase: 'au repos', app: { reachable: true } },
      { project: 'token-hub', phase: appRestartPhase, since, app: { reachable: true } },
      { project: 'hall', phase: 'au repos', app: { reachable: false } },
    ]),
    ["token-hub : redémarrage de l'application en cours depuis 18:05:43", 'hall : application injoignable pour le banc'],
  );
  assert.deepEqual(appsNotReady([]), []);
});
