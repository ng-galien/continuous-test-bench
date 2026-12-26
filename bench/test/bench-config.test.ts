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
  assert.deepEqual(loaded.config.ports, { pg: 5470, mcp: 4470, otlp: 4471, screen: 4472, api: 4473 });
  assert.equal(loaded.config.listen, '127.0.0.1');
  assert.equal(loaded.paths.pg, path.join(pkg, '.data', 'pg'));
  assert.equal(loaded.paths.run, path.join(pkg, '.run'));
  assert.ok(Object.values(loaded.origins).every((o) => o.startsWith('défaut')));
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
  for (const bad of ['0.0.0.0', '::', '192.0.2.4', '128.0.0.1', 'localhost']) {
    const e = fault(() => loadBenchConfig({ env: { CTB_LISTEN: bad }, packageDir: pkg }));
    assert.equal(e.key, 'listen');
    assert.match(e.message, /boucle locale : 127\.0\.0\.0\/8 ou ::1/);
  }
  assert.equal(loadBenchConfig({ env: { CTB_LISTEN: '127.0.0.2' }, packageDir: pkg }).config.listen, '127.0.0.2');
  assert.ok(isLoopback('::1') && isLoopback('127.255.0.9') && !isLoopback('127.0.0.256'));
});

test('réglages du moteur, des missions et de l\'API : valeurs d\'aujourd\'hui, fichier, variables', () => {
  const pkg = packageIn(scratch(), true);
  const d = loadBenchConfig({ env: {}, packageDir: pkg }).config;
  assert.deepEqual(d.replay, { parallel: 4, runTimeoutMs: 60000, stepTimeoutMs: 20000, restartWaitMs: 60000 });
  assert.deepEqual(d.sessions, { restartWaitMs: 15000, outageRetries: 2, headless: false });
  assert.deepEqual(d.browser, { quietMs: 60, minWaitMs: 40, actionTimeoutAfterCauseMs: 400, screenWaitMs: 5000, renderingWaitMs: 2000 });
  assert.equal(d.limits.sessionCloseIdleMs, 300000);
  assert.equal(d.limits.maxAgentSessions, 8);
  assert.equal(d.limits.maxAgentReplays, 6);
  assert.equal(d.missions.required, false);
  assert.deepEqual(d.api, {
    listen: '127.0.0.1',
    pollMs: 1000,
    database: { host: path.join(pkg, '.data', 'pg'), port: 5470, user: 'bench_reader', name: 'bench', writerUser: 'bench', adminUser: 'bench' },
    uplink: { url: null, tokenEnv: null, scopes: 'bench:read,events:read,sources:read', reconnectMaxMs: 30000 },
  });
  assert.deepEqual(d.jobs, { pollMs: 1000, concurrency: 2 });
  assert.equal(d.reports.publicUrl, 'http://127.0.0.1:4472/');

  fs.writeFileSync(path.join(pkg, 'ctb.config.json'), JSON.stringify({ missions: { required: true }, api: { database: { user: 'lecteur' } }, limits: { sessionCloseIdleMs: 0 } }));
  const loaded = loadBenchConfig({
    env: { CTB_HEADLESS_SESSIONS: '1', CTB_API_PG_PORT: '6000', CTB_PARALLEL_REPLAYS: '2', CTB_API_HOST: '0.0.0.0' },
    packageDir: pkg,
  });
  assert.equal(loaded.config.missions.required, true);
  assert.equal(loaded.config.limits.sessionCloseIdleMs, 0);
  assert.equal(loaded.config.sessions.headless, true);
  assert.equal(loaded.config.replay.parallel, 2);
  assert.equal(loaded.config.api.listen, '0.0.0.0');
  assert.equal(loaded.config.api.database.port, 6000);
  assert.equal(loaded.origins['api.database.port'], 'variable CTB_API_PG_PORT');
  assert.equal(loaded.config.api.database.user, 'lecteur');
  assert.equal(loaded.origins['api.database.host'], 'défaut (base du banc)');
  assert.equal(fault(() => loadBenchConfig({ env: { CTB_MISSION_REQUIRED: 'oui' }, packageDir: pkg })).key, 'missions.required');
  assert.equal(fault(() => loadBenchConfig({ env: { CTB_PARALLEL_REPLAYS: '0' }, packageDir: pkg })).key, 'replay.parallel');
  assert.equal(fault(() => loadBenchConfig({ env: { CTB_API_PORT: '4470' }, packageDir: pkg })).key, 'ports.api');
  assert.equal(fault(() => loadBenchConfig({ env: { CTB_UPLINK_URL: 'http://not-ws.example' }, packageDir: pkg })).key, 'api.uplink.url');
  assert.equal(fault(() => loadBenchConfig({ env: { CTB_UPLINK_SCOPES: 'bench:read,unknown:scope' }, packageDir: pkg })).key, 'api.uplink.scopes');
  fs.writeFileSync(path.join(pkg, 'ctb.config.json'), JSON.stringify({ missions: { required: 'oui' } }));
  assert.equal(fault(() => loadBenchConfig({ env: {}, packageDir: pkg })).key, 'missions.required');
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

test('rôles de l\'API, tâches et adresse publique : variables d\'aujourd\'hui, origine, refus', () => {
  const pkg = packageIn(scratch(), true);
  const loaded = loadBenchConfig({
    env: { CTB_API_PG_WRITER_USER: 'ecrivain', CTB_API_PG_ADMIN_USER: 'admin', CTB_JOB_POLL_MS: '300', CTB_JOB_CONCURRENCY: '3', CTB_PUBLIC_URL: 'https://banc.example/' },
    packageDir: pkg,
  });
  assert.equal(loaded.config.api.database.writerUser, 'ecrivain');
  assert.equal(loaded.config.api.database.adminUser, 'admin');
  assert.deepEqual(loaded.config.jobs, { pollMs: 300, concurrency: 3 });
  assert.equal(loaded.config.reports.publicUrl, 'https://banc.example/');
  assert.equal(loaded.origins['jobs.pollMs'], 'variable CTB_JOB_POLL_MS');
  assert.equal(loadBenchConfig({ env: { CTB_LISTEN: '::1', CTB_SCREEN_PORT: '4600' }, packageDir: pkg }).config.reports.publicUrl, 'http://[::1]:4600/');
  assert.throws(() => loadBenchConfig({ env: { CTB_JOB_POLL_MS: '10' }, packageDir: pkg }), /jobs\.pollMs.*50 millisecondes/);
  assert.throws(() => loadBenchConfig({ env: { CTB_JOB_CONCURRENCY: '0' }, packageDir: pkg }), /jobs\.concurrency/);
});
