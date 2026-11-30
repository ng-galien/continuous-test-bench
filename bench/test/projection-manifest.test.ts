import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { BenchError } from '../src/common.ts';
import { browserRuntimeFile, readManifest, replaceProjection, sha256, verifiedProjection, type ProjectedJourney, type ProjectionManifest } from '../src/projection.ts';

function tempDir(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctb-projection-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const hurl = '# Généré par le banc. Ne pas modifier à la main.\n\nGET http://127.0.0.1:1/\nHTTP 200\n';
const spec = '// Généré par le banc.\n';
const runtime = 'export const browserOptions = {};\n';

function manifest(version: 1 | 2 | 3, baseline?: number): ProjectionManifest {
  const journeys: ProjectedJourney[] = [{ journey: 'lire', project: 'app', file: 'u/lire.hurl', sha256: sha256(hurl), secrets: [], variables: {} }];
  if (version >= 2) journeys.push({ journey: 'voir@nav', project: 'app', file: 'u/voir@nav.spec.ts', sha256: sha256(spec), secrets: ['pw'], variables: {} });
  return {
    version, ...(baseline ? { baseline } : {}), product: 'prod',
    ...(version >= 2 ? { browserRuntime: sha256(runtime) } : {}),
    units: [{ name: 'u', label: 'Unité de test', ci: true, journeys }],
  };
}

function files(version: number) {
  const map = new Map([['u/lire.hurl', hurl]]);
  if (version >= 2) map.set('u/voir@nav.spec.ts', spec).set(browserRuntimeFile, runtime);
  return map;
}

function write(dir: string, data: ProjectionManifest) {
  for (const [file, text] of files(data.version)) {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), text);
  }
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(data));
}

test('une baseline écrit un manifeste version 3 avec son numéro et des tests navigateur', (t) => {
  const dir = path.join(tempDir(t), 'ci');
  replaceProjection(dir, manifest(3, 42), files(3));
  const read = readManifest(dir);
  assert.equal(read.version, 3);
  assert.equal(read.baseline, 42);
  assert.deepEqual(verifiedProjection(dir, 'prod').map((item) => item.journey), ['lire', 'voir@nav']);
});

test('un manifeste version 4 porte l état des sources de chaque projet ; sans états il est refusé', (t) => {
  const states = [{ project: 'app', state: 'a'.repeat(40), algorithm: 'sha1' as const, prefix: '', files: [{ path: 'server.js', mode: '100644' as const, blob: 'b'.repeat(40) }], untracked: ['server.js'] }];
  const dir = path.join(tempDir(t), 'ci');
  replaceProjection(dir, { ...manifest(3, 7), version: 4, states }, files(3));
  const read = readManifest(dir);
  assert.equal(read.version, 4);
  assert.deepEqual(read.states, states);
  const bad = path.join(tempDir(t), 'ci');
  fs.mkdirSync(bad);
  write(bad, { ...manifest(3, 7), version: 4 });
  assert.throws(() => readManifest(bad), /États des projets requis/);
});

test('les manifestes versions 1 et 2 restent lus et vérifiés', (t) => {
  for (const version of [1, 2] as const) {
    const dir = path.join(tempDir(t), 'ci');
    fs.mkdirSync(dir);
    write(dir, manifest(version));
    assert.equal(verifiedProjection(dir, 'prod').length, version);
  }
});

test('un manifeste version 3 sans numéro de baseline est refusé', (t) => {
  const dir = path.join(tempDir(t), 'ci');
  fs.mkdirSync(dir);
  write(dir, manifest(3));
  assert.throws(() => readManifest(dir), /Numéro de baseline requis/);
});

test('un dossier sans manifeste le dit en nommant le dossier', (t) => {
  const dir = tempDir(t);
  assert.throws(() => readManifest(dir), (error: Error) => error instanceof BenchError && error.message === `Manifeste de baseline absent : ${dir}.`);
});

test('une baseline ne remplace pas un dossier non vide sans manifeste', (t) => {
  const dir = path.join(tempDir(t), 'ci');
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'garde.txt'), 'à garder');
  assert.throws(() => replaceProjection(dir, manifest(3, 1), files(3)),
    (error: Error) => error instanceof BenchError && error.message === `Dossier de projection non vide sans manifeste : ${dir}.`);
  assert.deepEqual(fs.readdirSync(dir), ['garde.txt']);
  assert.deepEqual(fs.readdirSync(path.dirname(dir)), ['ci']);
});

test('une baseline ne remplace pas le dossier d’un autre produit et le nomme', (t) => {
  const dir = path.join(tempDir(t), 'ci');
  fs.mkdirSync(dir);
  write(dir, { ...manifest(2), product: 'autre' });
  assert.throws(() => replaceProjection(dir, manifest(3, 1), files(3)),
    (error: Error) => error instanceof BenchError && error.message.includes('produit autre'));
  assert.equal(readManifest(dir).product, 'autre');
});

test('une nouvelle baseline remplace la projection du même produit', (t) => {
  const dir = path.join(tempDir(t), 'ci');
  fs.mkdirSync(dir);
  write(dir, manifest(2));
  replaceProjection(dir, manifest(3, 7), files(3));
  assert.equal(readManifest(dir).baseline, 7);
});
