import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { commandNames, unknownCommandText, verticalRows } from '../bin/ctb.ts';

test('une commande inconnue est nommée, avec les commandes proches', () => {
  assert.equal(unknownCommandText('serch'), "Commande inconnue : serch. Commandes proches : search. ctb sans argument donne l'aide.");
  assert.match(unknownCommandText('replai'), /Commandes proches : replay/);
  assert.equal(unknownCommandText('zzzzzzzzzz'), "Commande inconnue : zzzzzzzzzz. ctb sans argument donne l'aide.");
});

test('la liste des commandes est celle de l aiguillage', () => {
  const source = fs.readFileSync(new URL('../bin/ctb.ts', import.meta.url), 'utf8');
  const dispatched = new Set([...source.matchAll(/command === '([a-z][a-z-]*)'/g)].map((m) => m[1]).filter((c) => c !== 'help'));
  assert.deepEqual([...commandNames].sort(), [...dispatched].sort());
});

test('ctb sql --lines rend une valeur par ligne, objets en JSON', () => {
  assert.deepEqual(verticalRows([{ id: 1, detail: { a: [1] } }, { id: 2, detail: null }]), [
    '── ligne 1', 'id     : 1', 'detail : {"a":[1]}', '── ligne 2', 'id     : 2', 'detail : null',
  ]);
});

test('restart-bench nomme ce qu il attend et dit, après la relance, l état laissé par un rejeu coupé', async () => {
  const { restartWaitLine, interruptedLine } = await import('../bin/ctb.ts');
  assert.equal(
    restartWaitLine([{ session: 's1', journey: 'photos', agent: 'a', steps: 3 }], [{ id: 10304, journey: 'api-magasin-partage@carole', project: 'token-hub' }]),
    "sessions d'enregistrement : s1 (photos, a, 3 pas) ; rejeux en cours : api-magasin-partage@carole (token-hub, rejeu 10304)",
  );
  const run = { id: 10304, journey: 'api-magasin-partage@carole', project: 'token-hub' };
  assert.equal(interruptedLine({ ...run, restored: null }, false), "rejeu interrompu : api-magasin-partage@carole (token-hub, rejeu 10304) ; état de l'application peut-être modifié ; reprise : ctb app restart token-hub");
  assert.match(interruptedLine({ ...run, restored: [{ outcome: 'done' }] }, false), /remise en état jouée$/);
  assert.match(interruptedLine({ ...run, restored: [{ outcome: 'failed' }] }, false), /reprise : ctb app restart token-hub$/);
  assert.match(interruptedLine({ ...run, restored: null }, true), /application relancée avec le banc$/);
});

test('une application gardée en marche dont l état vit dans le processus est relancée après un rejeu coupé sans remise en état', async () => {
  const { runningApps } = await import('../bin/ctb.ts');
  const app = (name: string, state?: 'process') => ({ name, start: { cwd: '.', command: ['node'], env: {}, ...(state ? { state } : {}) } }) as any;
  const kept = [app('token-hub', 'process'), app('maket'), app('autre', 'process')];
  const cut = [{ project: 'token-hub', dirty: true }, { project: 'maket', dirty: true }, { project: 'autre', dirty: false }];
  assert.deepEqual(runningApps(kept, cut).map((c) => c.name), ['token-hub']);
});

test('ctb app restart --force dit les rejeux et sessions qu il coupe, avec leur reprise', async () => {
  const { appCutLines } = await import('../bin/ctb.ts');
  assert.deepEqual(appCutLines([{ id: 12, journey: 'store-communaute@dora', project: 'token-hub' }], [{ session: 's1', journey: 'nouveau', agent: 'agent-a' }]), [
    'rejeu coupé par la relance : store-communaute@dora (token-hub, rejeu 12) ; son issue ne compte pas ; reprise : ctb replay store-communaute@dora',
    "session coupée par la relance : s1 (nouveau, agent-a) ; l'application a repris son état de départ",
  ]);
});
