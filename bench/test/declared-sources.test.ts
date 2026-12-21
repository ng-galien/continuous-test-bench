import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { declaredSource, recordDeclaredSources } from '../src/declared-sources.ts';
import { insertSpans } from '../src/otlp.ts';
import { readRunTrace } from '../src/run-trace.ts';
import { BenchSourceProvider } from '../src/source-provider.ts';
import { startBenchDb } from './support/bench-db.ts';

/** Projet sur disque : sources serveur sous store/, un fichier hors sources, un lien vers l'extérieur du dépôt. */
function projectOnDisk(t: { after: (fn: () => void) => void }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctb-declared-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, 'token-hub');
  fs.mkdirSync(path.join(dir, 'store/lib/mcp'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'notes'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'store/lib/mcp/tools-artifacts.ts'), 'export function publish() {\n  return 1;\n}\n');
  fs.writeFileSync(path.join(dir, 'store/lib/mcp/scope.ts'), 'export const scope = 1;\n');
  fs.writeFileSync(path.join(dir, 'notes/todo.ts'), 'hors des sources\n');
  fs.writeFileSync(path.join(root, 'secret.ts'), 'hors du dépôt\n');
  fs.symlinkSync(path.join(root, 'secret.ts'), path.join(dir, 'store/lib/mcp/escape.ts'));
  const contract = { name: 'token-hub', dir, start: { cwd: '.', command: ['node'], env: {} }, sources: [{ dir: 'token-hub/store', side: 'server' }] } as any;
  return { dir, contract };
}

test('un fichier nommé par un span se ramène à sa source enregistrée, jamais hors du dépôt ni des sources', (t) => {
  const { dir, contract } = projectOnDisk(t);
  assert.equal(declaredSource(contract, 'store/lib/mcp/tools-artifacts.ts'), 'token-hub/store/lib/mcp/tools-artifacts.ts');
  assert.equal(declaredSource(contract, './store/lib/mcp/scope.ts'), 'token-hub/store/lib/mcp/scope.ts');
  assert.equal(declaredSource(contract, path.join(dir, 'store/lib/mcp/scope.ts')), 'token-hub/store/lib/mcp/scope.ts');
  assert.equal(declaredSource(contract, '../secret.ts'), null);
  assert.equal(declaredSource(contract, '/etc/hosts'), null);
  assert.equal(declaredSource(contract, 'notes/todo.ts'), null);
  assert.equal(declaredSource(contract, 'store/lib/mcp/escape.ts'), null, 'lien vers l extérieur du dépôt');
  assert.equal(declaredSource(contract, 'store/lib/mcp/absent.ts'), null);
});

test('à chaque rejeu, la version des fichiers nommés par les spans hors des fichiers exécutés est gardée et servie à cette version', async (t) => {
  const { dir, contract } = projectOnDisk(t);
  const db = await startBenchDb('ctb-declared-db-');
  t.after(() => db.close());
  const project = await db.seed.project('token-hub', dir);
  const { journey, reference } = await db.seed.activeJourney('agent-publication', project);
  const capture = await db.seed.capture(journey, 'agent-publication', project, { origin: 'run' });
  const executed = { 'token-hub/store/lib/mcp/scope.ts': { hash: 'aaaa', side: 'server', lines: [1], functions: [] } };
  await db.seed.step(capture, 1, { trace: 'trace-1', coverage: executed });
  await db.seed.step(capture, 2, { trace: 'trace-2' });
  const run = await db.seed.run(journey, reference, capture, project);
  const span = (trace: string, id: string, file: string) => ({
    trace_id: trace, span_id: id, parent_span_id: null, source: 'server', service: 'token-hub', name: 'tools/call', kind: 2,
    start_ns: '1', end_ns: '2', status_code: 1, attributes: { 'code.file.path': file, 'code.line.number': 2 },
  });
  await insertSpans(db.pool, [
    span('trace-1', 'a1', 'store/lib/mcp/tools-artifacts.ts'),
    span('trace-1', 'a2', 'store/lib/mcp/scope.ts'),
    span('trace-1', 'a3', '../secret.ts'),
    span('trace-2', 'b1', 'notes/todo.ts'),
  ] as any);

  assert.equal(await recordDeclaredSources(db.pool, contract, capture), 1);
  const { rows } = await db.pool.query<{ ordinal: number; declared: Record<string, string> | null }>(
    "select ordinal, measures->'declaredFiles' as declared from capture_step where capture_id = $1 order by ordinal",
    [capture],
  );
  const version = rows[0].declared?.['token-hub/store/lib/mcp/tools-artifacts.ts'];
  assert.ok(version, 'version gardée pour le fichier déclaré');
  assert.deepEqual(Object.keys(rows[0].declared!), ['token-hub/store/lib/mcp/tools-artifacts.ts'], 'fichier exécuté et fichier hors dépôt écartés');
  assert.equal(rows[1].declared, null);

  // Le fichier change ensuite : la trace du rejeu garde la version du rejeu, et la route la sert.
  fs.writeFileSync(path.join(dir, 'store/lib/mcp/tools-artifacts.ts'), 'export function publish() {\n  return 2;\n}\n');
  const trace = await readRunTrace(db.pool, run);
  assert.deepEqual(trace!.steps[0].declared, [{ path: 'token-hub/store/lib/mcp/tools-artifacts.ts', version, side: 'server', lines: [], ranges: '' }]);
  assert.equal(trace!.steps[1].declared, undefined);
  const sources = new BenchSourceProvider(db.pool, contract);
  assert.equal((await sources.read('token-hub/store/lib/mcp/tools-artifacts.ts', version))?.content, 'export function publish() {\n  return 1;\n}\n');
  // Sans version gardée (rejeu antérieur au relevé) : la version actuelle du dépôt, jamais un fichier hors des sources.
  assert.equal((await sources.read('token-hub/store/lib/mcp/tools-artifacts.ts'))?.content, 'export function publish() {\n  return 2;\n}\n');
  assert.equal(await sources.read('token-hub/store/lib/mcp/escape.ts'), null);
  assert.equal(await sources.read('token-hub/notes/todo.ts'), null);
});
