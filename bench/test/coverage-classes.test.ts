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

test('un chargement mesuré compte au démarrage le corps d une fonction d amorçage et laisse non attesté ce qu il n a pas exécuté', () => {
  const boot = ['const routes = [];', 'function boot() {', '  routes.push("/a");', '}', 'function handle() {', '  return 1;', '}', 'boot();'].join('\n');
  const version = hashOf(boot);
  const path = 'app/boot.js';
  const measured: ServerLoaded = { generation: 2, pid: 11, scripts: { [path]: version }, startup: { [path]: [1, 2, 3, 4, 8] } };
  assert.deepEqual(loadedAt(measured, path, version), { startup: [1, 2, 3, 4, 8] });
  const c = classifyLines({ path, side: 'server', version, content: boot }, [{ [path]: { hash: version, side: 'server', lines: [6], functions: [] } }], measured);
  assert.deepEqual(c.byStep, [6]);
  assert.ok(c.startupOnly.includes(3), 'corps de boot() au démarrage');
  assert.ok(c.notAttested.includes(5) && !c.notAttested.includes(3));
  // Sans mesure, règle du niveau module : le corps de boot() reste non attesté.
  assert.ok(classifyContent(boot, 'server', [6], true).notAttested.includes(3));
  // Une autre version chargée ne compte rien au démarrage.
  assert.equal(loadedAt(measured, path, 'autre'), false);
});
