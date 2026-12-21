import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classifyContent, classifyLines, loadedAt, type ServerLoaded } from '../src/coverage.ts';
import { hashOf } from '../src/sources.ts';

const server = ['const routes = [];', 'routes.push("/a");', 'function handle() {', '  return 1;', '}', 'export { handle };'].join('\n');

test('un script serveur jamais chargé compte ses lignes non exécutées par un pas comme non attestées', () => {
  const c = classifyContent(server, 'server', [4], false);
  assert.deepEqual(c, { lines: [1, 2, 3, 4, 6], byStep: [3, 4], startupOnly: [], notAttested: [1, 2, 6] });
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
  assert.deepEqual(classifyLines(file, steps, atVersion), { lines: [1, 2, 3, 4, 6], byStep: [3, 4], startupOnly: [1, 2, 6], notAttested: [] });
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
  assert.deepEqual(c.byStep, [5, 6]);
  assert.ok(c.startupOnly.includes(3), 'corps de boot() au démarrage');
  assert.ok(!c.notAttested.includes(3));
  // Sans mesure, règle du niveau module : le corps de boot() reste non attesté.
  assert.ok(classifyContent(boot, 'server', [6], true).notAttested.includes(3));
  // Une autre version chargée ne compte rien au démarrage.
  assert.equal(loadedAt(measured, path, 'autre'), false);
});

test('une fonction compilée avant la couverture précise n atteste aucune de ses lignes, et son changement fait rejouer', async () => {
  const inspector = await import('node:inspector/promises');
  const fs = await import('node:fs');
  const os = await import('node:os');
  const nodePath = await import('node:path');
  const { executedLines } = await import('../src/coverage.ts');
  const { journeyTouched } = await import('../src/selection.ts');
  const source = ['export function deliver(transform) {', '  if (!transform) {', '    const raw = 1;', '    return raw;', '  }', '  return transform(2);', '}', 'export function fresh(x) {', '  if (!x) {', '    return 0;', '  }', '  return x;', '}', ''].join('\n');
  const dir = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'ctb-v8-'));
  const file = nodePath.join(dir, 'delivery.mjs');
  fs.writeFileSync(file, source);
  const session = new inspector.Session();
  session.connect();
  try {
    const m = await import(file);
    m.deliver((x: number) => x); // compilée avant la couverture précise, comme avant la jonction du banc
    await session.post('Profiler.enable');
    await session.post('Profiler.startPreciseCoverage', { callCount: true, detailed: true });
    m.deliver((x: number) => x);
    m.fresh(1);
    const taken = (await session.post('Profiler.takePreciseCoverage')) as { result: { url: string; functions: any[] }[] };
    const script = taken.result.find((s) => s.url.endsWith('/delivery.mjs'))!;
    assert.equal(script.functions.find((f) => f.functionName === 'deliver').isBlockCoverage, false);
    const { lines, functions } = executedLines(source, script.functions);
    // fresh, compilée sous la couverture : ses lignes à la ligne près, branche non prise exclue.
    assert.deepEqual(lines, [8, 9, 12, 13]);
    // deliver, connue seulement par son appel : aucune ligne attestée, la branche morte reste visible.
    assert.deepEqual(functions.map((f) => [f.name, f.start, f.end, f.coarse ?? false]), [['deliver', 1, 7, true], ['fresh', 8, 13, false]]);
    const c = classifyContent(source, 'server', lines, false, 'app/delivery.mjs');
    assert.ok([2, 3, 4, 6].every((l) => c.notAttested.includes(l)));
    assert.ok(c.notAttested.includes(10) && !c.notAttested.includes(9));
    // Un changement dans deliver fait rejouer le parcours qui l'a appelée ; dans la branche morte de fresh, non.
    const cov = { hash: 'h', lines, functions };
    assert.deepEqual(journeyTouched(cov, { toHash: 'h', newChanged: [3] }, null), { line: 3 });
    assert.equal(journeyTouched(cov, { toHash: 'h', newChanged: [10] }, null), null);
  } finally {
    session.disconnect();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('après un return, les lignes de la suite du bloc ne sont pas attestées, même entre deux plages de V8', async () => {
  const inspector = await import('node:inspector/promises');
  const fs = await import('node:fs');
  const os = await import('node:os');
  const nodePath = await import('node:path');
  const { executedLines } = await import('../src/coverage.ts');
  const source = [
    'export function label(x) {',
    '  if (!x) {',
    '    return 2;',
    '  }',
    '  const a = String(x);',
    "  const b = a.length > 3 ? 'long' : 'short';",
    '  const c = a + b;',
    "  const d = c || 'z';",
    '  return d;',
    '}',
    '',
  ].join('\n');
  const dir = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'ctb-v8-'));
  const file = nodePath.join(dir, 'label.mjs');
  fs.writeFileSync(file, source);
  const session = new inspector.Session();
  session.connect();
  try {
    await session.post('Profiler.enable');
    await session.post('Profiler.startPreciseCoverage', { callCount: true, detailed: true });
    const m = await import(file);
    m.label('abcd');
    await session.post('Profiler.takePreciseCoverage');
    m.label('');
    const taken = (await session.post('Profiler.takePreciseCoverage')) as { result: { url: string; functions: any[] }[] };
    const script = taken.result.find((s) => s.url.endsWith('/label.mjs'))!;
    // V8 arrête le compte nul de la suite au début de la branche « short » : la ligne 7 reprendrait le compte de la fonction.
    assert.deepEqual(executedLines(source, script.functions).lines, [1, 2, 3, 4, 10]);
  } finally {
    session.disconnect();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('la note d une mesure sans détail suit le côté : inspecteur joint en retard pour le serveur, document mesuré trop tard pour le navigateur', async () => {
  const { undetailedNote, lateJoinNote, browserUndetailedNote } = await import('../src/coverage.ts');
  const file = (side: 'server' | 'browser', coarse: boolean) => ({ hash: 'h', side, lines: [], functions: [{ name: 'f', start: 1, end: 2, ...(coarse ? { coarse: true } : {}) }] }) as any;
  assert.equal(undetailedNote([{ 'store/browser/player.ts': file('browser', true) }, { 'srv/a.ts': file('server', false) }]), browserUndetailedNote);
  assert.equal(undetailedNote([{ 'srv/a.ts': file('server', true) }]), lateJoinNote);
  assert.equal(undetailedNote([{ 'srv/a.ts': file('server', true), 'web/b.ts': file('browser', true) }]), `${lateJoinNote} ; ${browserUndetailedNote}`);
  assert.equal(undetailedNote([{ 'srv/a.ts': file('server', false) }, null]), null);
});
