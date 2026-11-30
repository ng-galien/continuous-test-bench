import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { pathToFileURL } from 'node:url';
import { baselineSources } from '../src/baseline-sources.ts';
import { loadProject, type ContractFile } from '../src/config.ts';
import type { Project } from '../src/project.ts';

function fixture(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctb-baseline-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const spec: ContractFile = {
    name: 'fixture',
    baseUrl: 'http://127.0.0.1:8888',
    health: '/health',
    start: { cwd: '.', command: ['node', '--inspect=127.0.0.1:9229', 'server.js'], env: {} },
    traces: { protocol: 'otlp-http-json', propagation: 'w3c-traceparent' },
    coverage: { server: { adapter: 'v8-inspector', address: '127.0.0.1:9229' } },
    sources: [{ dir: '.', side: 'server', exclude: ['bench'] }],
    rules: 'bench/rules.json',
    invariants: 'bench/invariants.json',
  };
  fs.mkdirSync(path.join(dir, 'bench'));
  fs.writeFileSync(path.join(dir, 'bench/contract.json'), JSON.stringify(spec));
  fs.writeFileSync(path.join(dir, 'bench/rules.json'), '{}');
  fs.writeFileSync(path.join(dir, 'bench/invariants.json'), '{}');
  const sourceFile = path.join(dir, 'server.js');
  const source = 'export const version = 1;\n';
  fs.writeFileSync(sourceFile, source);
  t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 204 }));
  const projects = new Map<string, Project>();
  const project = {
    name: spec.name, shared: { projects }, contract: loadProject(dir), activitySeq: 0, lastDownAt: 0,
    changeRunning: false, queuedPaths: [],
    server: {
      connected: true, pid: 11, generation: 1,
      inspectSources: async () => ({ generation: 1, pid: 11, cwd: dir, scripts: [{ url: pathToFileURL(sourceFile).href, source }] }),
    },
  } as unknown as Project;
  projects.set(project.name, project);
  return { project, sourceFile, source };
}

test('une baseline rejette un script servi qui diffère du fichier courant', async (t) => {
  const { project, sourceFile } = fixture(t);
  fs.writeFileSync(sourceFile, 'export const version = 2;\n');
  await assert.rejects(baselineSources([project]), /le processus sert une autre version de fixture\/server.js/);
});

test('une baseline conserve une seule version même si une écriture est annulée entre deux rejeux', async (t) => {
  const { project, sourceFile, source } = fixture(t);
  const proof = await baselineSources([project]);
  assert.equal(proof.changed(), null);
  assert.equal(proof.versions[0].project, 'fixture');
  await proof.verify();
  fs.writeFileSync(sourceFile, 'export const version = 2;\n');
  fs.writeFileSync(sourceFile + '.tmp', source);
  fs.renameSync(sourceFile + '.tmp', sourceFile);
  assert.equal(fs.readFileSync(sourceFile, 'utf8'), source);
  await assert.rejects(proof.verify(), /sources modifiées pendant la baseline/);
});
