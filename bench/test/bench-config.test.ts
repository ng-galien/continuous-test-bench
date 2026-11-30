import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { BenchConfigError, defaultStateDir, isLoopback, loadBenchConfig } from '../src/settings/bench-config.ts';
import { planMigrations, type AppliedMigration, type Migration } from '../src/db.ts';

function packageIn(dir: string, git: boolean): string {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'continuous-test-bench', version: '9.9.9' }));
  if (git) fs.mkdirSync(path.join(dir, '.git'), { recursive: true });
  return dir;
}

const made: string[] = [];
const scratch = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctb-config-'));
  made.push(dir);
  return dir;
};
after(() => {
  for (const dir of made) fs.rmSync(dir, { recursive: true, force: true });
});

test('sans fichier ni variable : valeurs par défaut, dossier d\'état = checkout', () => {
  const pkg = packageIn(scratch(), true);
  const loaded = loadBenchConfig({ env: {}, packageDir: pkg });
  assert.equal(loaded.config.stateDir, pkg);
  assert.deepEqual(loaded.config.ports, { pg: 5470, mcp: 4470, otlp: 4471, screen: 4472 });
  assert.equal(loaded.config.listen, '127.0.0.1');
  assert.equal(loaded.paths.pg, path.join(pkg, '.data', 'pg'));
  assert.equal(loaded.paths.run, path.join(pkg, '.run'));
  assert.ok(Object.values(loaded.origins).every((o) => o === 'défaut'));
  assert.equal(loaded.file, null);
});

test('paquet installé : dossier d\'état de l\'utilisateur', () => {
  const pkg = packageIn(scratch(), false);
  assert.equal(defaultStateDir(pkg, { XDG_STATE_HOME: '/var/state' }), '/var/state/continuous-test-bench');
});

test('le fichier puis la variable : la variable l\'emporte, chaque origine est dite', () => {
  const pkg = packageIn(scratch(), true);
  const file = path.join(pkg, 'ctb.config.json');
  fs.writeFileSync(file, JSON.stringify({ ports: { mcp: 5001, screen: 5002 }, stateDir: 'etat', limits: { stopTimeoutMs: 3000 } }));
  const loaded = loadBenchConfig({ env: { CTB_MCP_PORT: '6001', CTB_OTLP_PORT: '' }, packageDir: pkg });
  assert.equal(loaded.file, file);
  assert.equal(loaded.config.ports.mcp, 6001);
  assert.equal(loaded.origins['ports.mcp'], 'variable CTB_MCP_PORT');
  assert.equal(loaded.config.ports.screen, 5002);
  assert.equal(loaded.origins['ports.screen'], `fichier ${file}`);
  assert.equal(loaded.config.ports.otlp, 4471);
  assert.equal(loaded.origins['ports.otlp'], 'défaut');
  assert.equal(loaded.config.stateDir, path.join(pkg, 'etat'));
  assert.equal(loaded.paths.data, path.join(pkg, 'etat', '.data'));
  assert.equal(loaded.config.limits.stopTimeoutMs, 3000);
});

test('CTB_CONFIG désigne le fichier ; CTB_STATE_DIR déplace le dossier d\'état', () => {
  const pkg = packageIn(scratch(), true);
  const other = path.join(scratch(), 'banc.json');
  fs.writeFileSync(other, JSON.stringify({ ports: { pg: 5480 } }));
  const loaded = loadBenchConfig({ env: { CTB_CONFIG: other, CTB_STATE_DIR: '/tmp/ctb-b' }, packageDir: pkg });
  assert.equal(loaded.config.ports.pg, 5480);
  assert.equal(loaded.config.stateDir, '/tmp/ctb-b');
  assert.equal(loaded.paths.run, '/tmp/ctb-b/.run');
});

function fault(fn: () => unknown): BenchConfigError {
  try {
    fn();
  } catch (error) {
    assert.ok(error instanceof BenchConfigError, String(error));
    return error;
  }
  assert.fail('aucune faute levée');
}

test('valeur fautive : le fichier, la clé, la valeur lue et la valeur admise', () => {
  const pkg = packageIn(scratch(), true);
  const file = path.join(pkg, 'ctb.config.json');
  fs.writeFileSync(file, JSON.stringify({ ports: { mcp: 'abc' } }));
  const e = fault(() => loadBenchConfig({ env: {}, packageDir: pkg }));
  assert.equal(e.source, `fichier ${file}`);
  assert.equal(e.key, 'ports.mcp');
  assert.equal(e.value, 'abc');
  assert.match(e.message, /entier de 1 à 65535/);
  fs.writeFileSync(file, JSON.stringify({ porst: 1 }));
  assert.equal(fault(() => loadBenchConfig({ env: {}, packageDir: pkg })).key, 'porst');
  fs.writeFileSync(file, JSON.stringify({ ports: { web: 1 } }));
  assert.equal(fault(() => loadBenchConfig({ env: {}, packageDir: pkg })).key, 'ports.web');
  fs.writeFileSync(file, '{ pas du json');
  assert.equal(fault(() => loadBenchConfig({ env: {}, packageDir: pkg })).key, '(fichier entier)');
});

test('variable fautive et ports en double', () => {
  const pkg = packageIn(scratch(), true);
  const e = fault(() => loadBenchConfig({ env: { CTB_STOP_TIMEOUT_MS: '10s' }, packageDir: pkg }));
  assert.equal(e.source, 'variable CTB_STOP_TIMEOUT_MS');
  assert.equal(e.key, 'limits.stopTimeoutMs');
  assert.equal(fault(() => loadBenchConfig({ env: { CTB_SCREEN_PORT: '4470' }, packageDir: pkg })).key, 'ports.screen');
  assert.equal(fault(() => loadBenchConfig({ env: { CTB_CONFIG: '/nulle/part.json' }, packageDir: pkg })).key, 'CTB_CONFIG');
});

test('écoute : boucle locale seulement', () => {
  const pkg = packageIn(scratch(), true);
  for (const bad of ['0.0.0.0', '::', '192.168.1.4', '128.0.0.1', 'localhost']) {
    const e = fault(() => loadBenchConfig({ env: { CTB_LISTEN: bad }, packageDir: pkg }));
    assert.equal(e.key, 'listen');
    assert.match(e.message, /boucle locale : 127\.0\.0\.0\/8 ou ::1/);
  }
  assert.equal(loadBenchConfig({ env: { CTB_LISTEN: '127.0.0.2' }, packageDir: pkg }).config.listen, '127.0.0.2');
  assert.ok(isLoopback('::1') && isLoopback('127.255.0.9') && !isLoopback('127.0.0.256'));
});

const m = (version: number, checksum = `c${version}`): Migration => ({ version, name: `${String(version).padStart(4, '0')}-x.sql`, file: `/m/${version}`, checksum });
const a = (version: number, checksum = `c${version}`): AppliedMigration => ({ version, name: `${String(version).padStart(4, '0')}-x.sql`, checksum });

test('migrations : base neuve, base à jour, fichiers déposés plus tard', () => {
  const known = [m(1), m(10), m(20), m(30)];
  assert.deepEqual(planMigrations(known, []).map((x) => x.version), [1, 10, 20, 30]);
  assert.deepEqual(planMigrations(known, known.map((k) => a(k.version))), []);
  assert.deepEqual(planMigrations(known, [a(1), a(10), a(30)]).map((x) => x.version), [20]);
});

test('migrations : base plus récente que le banc, migration changée ou absente', () => {
  assert.throws(() => planMigrations([m(1), m(10)], [a(1), a(10), a(20)]), /schéma 20 ; ce banc connaît le schéma jusqu'à 10/);
  assert.throws(() => planMigrations([m(1), m(10)], [a(1, 'autre')]), /0001-x\.sql a changé/);
  assert.throws(() => planMigrations([m(1), m(10)], [a(1), a(5)]), /0005-x\.sql, appliquée à la base, manque/);
});
