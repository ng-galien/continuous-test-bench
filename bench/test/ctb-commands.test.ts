import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { commandNames, concurrencyArgs, journeyViewText, unknownCommandText, verticalRows } from '../bin/ctb.ts';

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
    restartWaitLine([{ session: 's1', journey: 'photos', agent: 'a', steps: 3 }], [{ id: 10304, journey: 'api-catalogue-partage@carole', project: 'boutique' }]),
    "sessions d'enregistrement : s1 (photos, a, 3 pas) ; rejeux en cours : api-catalogue-partage@carole (boutique, rejeu 10304)",
  );
  const run = { id: 10304, journey: 'api-catalogue-partage@carole', project: 'boutique' };
  assert.equal(interruptedLine({ ...run, restored: null }, false), "rejeu interrompu : api-catalogue-partage@carole (boutique, rejeu 10304) ; état de l'application peut-être modifié ; reprise : ctb app restart boutique");
  assert.match(interruptedLine({ ...run, restored: [{ outcome: 'done' }] }, false), /remise en état jouée$/);
  assert.match(interruptedLine({ ...run, restored: [{ outcome: 'failed' }] }, false), /reprise : ctb app restart boutique$/);
  assert.match(interruptedLine({ ...run, restored: null }, true), /application relancée avec le banc$/);
});

test('une application gardée en marche dont l état vit dans le processus est relancée après un rejeu coupé sans remise en état', async () => {
  const { runningApps } = await import('../bin/ctb.ts');
  const app = (name: string, state?: 'process') => ({ name, start: { cwd: '.', command: ['node'], env: {}, ...(state ? { state } : {}) } }) as any;
  const kept = [app('boutique', 'process'), app('atelier'), app('autre', 'process')];
  const cut = [{ project: 'boutique', dirty: true }, { project: 'atelier', dirty: true }, { project: 'autre', dirty: false }];
  assert.deepEqual(runningApps(kept, cut).map((c) => c.name), ['boutique']);
});

test('ctb app restart --force dit les rejeux et sessions qu il coupe, avec leur reprise', async () => {
  const { appCutLines } = await import('../bin/ctb.ts');
  assert.deepEqual(appCutLines([{ id: 12, journey: 'panier-groupe@dora', project: 'boutique' }], [{ session: 's1', journey: 'nouveau', agent: 'agent-a' }]), [
    'rejeu coupé par la relance : panier-groupe@dora (boutique, rejeu 12) ; son issue ne compte pas ; reprise : ctb replay panier-groupe@dora',
    "session coupée par la relance : s1 (nouveau, agent-a) ; l'application a repris son état de départ",
  ]);
});

test('ctb journey rend la description, les pas avec leur libellé, la remise en état, la concurrence et le dernier rejeu propre', () => {
  const reading = { nature: 'nominal' as const, intent: 'Pour noter, Bob met cinq étoiles.', walkthrough: [
    { ordinal: 1, label: 'Ouvrir', action: 'aller à /', screen: null },
    { ordinal: 2, label: null, action: 'Partager (POST /api/share)', account: 'dora', screen: null },
    { ordinal: 3, label: 'Remettre', action: 'cliquer sur button « Remettre »', screen: null },
  ] };
  assert.deepEqual(journeyViewText({ name: 'noter@bob', project: 'boutique', title: 'Noter', reading, restoreFrom: 3, concurrency: 'groupe notes', lastClean: { run: 12, at: '2026-12-21 20:03:07' } }), [
    'noter@bob · boutique · parcours nominal',
    '  Pour noter, Bob met cinq étoiles.',
    '  1. Ouvrir (aller à /)',
    '  2. Partager (POST /api/share) · compte dora',
    '  3. Remettre (cliquer sur button « Remettre ») · remise en état',
    '  concurrence : groupe notes',
    '  dernier rejeu propre : 12, 2026-12-21 20:03:07',
  ]);
  assert.equal(journeyViewText({ name: 'n', project: 'boutique', title: 'Titre', reading: { ...reading, nature: 'other', intent: null, walkthrough: [] }, restoreFrom: null, concurrency: 'parallèle', lastClean: null }).at(-1), '  aucun rejeu propre de la référence active');
  assert.ok(commandNames.includes('journey'));
});

test('ctb concurrency : options dans n importe quel ordre, --by obligatoire pour écrire, option inconnue nommée', () => {
  const a = concurrencyArgs(['--by', 'eve', '--group', 'notes', 'noter@bob', '--project', 'boutique']);
  assert.deepEqual([a.journey, a.values.group, a.values.by, a.values.project], ['noter@bob', 'notes', 'eve', 'boutique']);
  assert.equal(concurrencyArgs(['--json', 'noter@bob']).journey, 'noter@bob');
  assert.throws(() => concurrencyArgs(['noter@bob', '--exclusive']), /^Error: --by "<nom>" obligatoire pour changer la concurrence/);
  assert.throws(() => concurrencyArgs(['noter@bob', '--exclusive', '--by', ' ']), /--by "<nom>" obligatoire/);
  assert.throws(() => concurrencyArgs(['noter@bob', '--groupe', 'notes']), /^Error: Option inconnue : --groupe\. Usage : ctb concurrency/);
  assert.throws(() => concurrencyArgs(['--exclusive', '--parallel', 'x', '--by', 'e']), /Une seule de --exclusive, --group, --parallel/);
  assert.throws(() => concurrencyArgs(['--by', 'e']), /Parcours manquant/);
});

test('restart-bench nomme les commandes ouvertes restées sur le code d avant', async () => {
  const { commandOf, oldCodeLine } = await import('../bin/ctb.ts');
  const dir = '/opt/banc';
  assert.equal(commandOf(`/usr/bin/node ${dir}/dist/bin/ctb.js mcp --project catalogue`, dir), 'mcp');
  assert.equal(commandOf(`/usr/bin/node ${dir}/bench/bin/ctb.ts replay chercher`, dir), 'replay');
  assert.equal(commandOf(`/usr/bin/node ${dir}/dist/bin/ctb.js screen`, dir), null, 'l écran est relancé');
  assert.equal(commandOf(`/usr/bin/node ${dir}/dist/src/daemon.js`, dir), null);
  assert.equal(commandOf('/usr/bin/node /ailleurs/dist/bin/ctb.js mcp', dir), null);
  assert.equal(oldCodeLine([]), '');
});
