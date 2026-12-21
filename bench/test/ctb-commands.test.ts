import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { commandNames, unknownCommandText } from '../bin/ctb.ts';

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
