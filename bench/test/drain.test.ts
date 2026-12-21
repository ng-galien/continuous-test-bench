import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { draining, endDrain, startDrain, waitWhileDraining } from '../src/drain.ts';

test('une relance annoncée retient les nouveaux rejeux tant que sa commande vit, jusqu à sa fin ou l arrêt du banc', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctb-drain-'));
  const file = path.join(dir, 'bench-drain.json');
  try {
    assert.equal(draining(file), false);
    startDrain(process.pid, file);
    assert.equal(draining(file), true);
    let released = false;
    const waiting = waitWhileDraining(() => undefined, file).then(() => (released = true));
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(released, false);
    endDrain(file);
    await waiting;
    // Commande morte : l'annonce ne retient rien.
    startDrain(2 ** 22 + 12345, file);
    assert.equal(draining(file), false);
    // Banc qui s'arrête : l'attente cesse.
    startDrain(process.pid, file);
    await waitWhileDraining(() => 'banc arrêté', file);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('la relance d une application n annonce que pour son projet', async () => {
  const { appDrainFile } = await import('../src/drain.ts');
  assert.notEqual(appDrainFile('token-hub'), appDrainFile('maket'));
  assert.match(path.basename(appDrainFile('token-hub')), /^app-drain-token-hub\.json$/);
});
