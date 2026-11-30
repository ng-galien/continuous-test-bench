import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classifyContent, classifyLines, loadedAt, type ServerLoaded } from '../src/coverage.ts';
import { hashOf } from '../src/sources.ts';

const server = ['const routes = [];', 'routes.push("/a");', 'function handle() {', '  return 1;', '}', 'export { handle };'].join('\n');

test('un script serveur jamais chargé compte ses lignes non exécutées par un pas comme non attestées', () => {
  const c = classifyContent(server, 'server', [4], false);
  assert.deepEqual(c, { lines: [1, 2, 3, 4, 6], byStep: [4], startupOnly: [], notAttested: [1, 2, 3, 6] });
});

test('un script serveur chargé à sa version compte son niveau module au démarrage, le corps de fonction non exécuté reste non attesté', () => {
  const c = classifyContent(server, 'server', [], true);
  assert.deepEqual(c, { lines: [1, 2, 3, 4, 6], byStep: [], startupOnly: [1, 2, 6], notAttested: [3, 4] });
});

test('le niveau module d un script du navigateur n est jamais compté au démarrage', () => {
  assert.deepEqual(classifyContent(server, 'browser', [], true).startupOnly, []);
});

test('classifyLines ne prend que les pas de la version du fichier et la version chargée', () => {
  const version = hashOf(server);
  const path = 'app/server.js';
  const steps = [{ [path]: { hash: version, side: 'server' as const, lines: [4], functions: [] } }, { [path]: { hash: 'autre', side: 'server' as const, lines: [1], functions: [] } }];
  const atVersion: ServerLoaded = { generation: 1, pid: 10, scripts: { [path]: version } };
  const other: ServerLoaded = { generation: 1, pid: 10, scripts: { [path]: 'ancienne' } };
  const file = { path, side: 'server' as const, version, content: server };
  assert.deepEqual(classifyLines(file, steps, atVersion), { lines: [1, 2, 3, 4, 6], byStep: [4], startupOnly: [1, 2, 6], notAttested: [3] });
  assert.deepEqual(classifyLines(file, steps, other).startupOnly, []);
  assert.equal(loadedAt(null, path, version), false);
});
