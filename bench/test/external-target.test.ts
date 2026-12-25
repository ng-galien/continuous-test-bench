import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, test, type TestContext } from 'node:test';
import { pathToFileURL } from 'node:url';
import { parseCiArgs, runCi } from '../bin/ci.ts';
import { measuredFromStart, projectStatus, startApp } from '../bin/ctb.ts';
import { baselineSources } from '../src/baseline-sources.ts';
import { loadProject, type Contract, type ContractFile } from '../src/config.ts';
import { relatedJourneys } from '../src/cross-project.ts';
import type { Project } from '../src/project.ts';
import { sha256 } from '../src/projection.ts';
import { checkContract, contractPorts, isExternalTarget, otelServiceName } from '../src/settings/contract.ts';
import { portCollisions } from '../src/settings/ports.ts';

const createdDirs: string[] = [];
const tmpDir = (prefix = 'ctb-ext-') => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  createdDirs.push(dir);
  return dir;
};
after(() => {
  for (const dir of createdDirs) fs.rmSync(dir, { recursive: true, force: true });
});

function writeExternalProject(parent: string, name: string, overrides: Partial<ContractFile> = {}): { dir: string; contractFile: ContractFile } {
  const dir = path.join(parent, name);
  fs.mkdirSync(path.join(dir, 'bench'), { recursive: true });
  const contractFile: ContractFile = {
    name,
    baseUrl: 'http://127.0.0.1:4601',
    health: '/health',
    traces: { protocol: 'otlp-http', propagation: 'w3c-tracecontext', serviceName: 'svc-ext' },
    coverage: {},
    sources: [{ dir: '.', side: 'server', exclude: ['bench'] }],
    rules: 'bench/rules.json',
    invariants: 'bench/invariants.json',
    ...overrides,
  };
  fs.writeFileSync(path.join(dir, 'bench/contract.json'), JSON.stringify(contractFile, null, 2));
  fs.writeFileSync(path.join(dir, 'bench/rules.json'), '{}');
  fs.writeFileSync(path.join(dir, 'bench/invariants.json'), '{}');
  fs.writeFileSync(path.join(dir, 'server.js'), 'export const ok = true;\n');
  return { dir, contractFile };
}

async function startHttpServer(handler: http.RequestListener): Promise<{ server: http.Server; baseUrl: string; port: number; close: () => Promise<void> }> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const close = () => new Promise<void>((resolve) => server.close(() => resolve()));
  return { server, baseUrl: `http://127.0.0.1:${addr.port}`, port: addr.port, close };
}

test('AC-01.1 : contrat externe sans start validé et chargé avec traces.serviceName', () => {
  const root = tmpDir();
  const { dir } = writeExternalProject(root, 'ext-app');
  const checked = checkContract(dir);
  assert.deepEqual(checked.faults, []);
  assert.ok(checked.contract);
  assert.equal(checked.contract.start, undefined);
  assert.equal(checked.contract.traces?.serviceName, 'svc-ext');
  assert.equal(isExternalTarget(checked.contract), true);

  const loaded = loadProject(dir);
  assert.equal(loaded.start, undefined);
  assert.equal(loaded.traces?.serviceName, 'svc-ext');
});

test('AC-01.2 : un contrat avec start conserve sa validation stricte', () => {
  const root = tmpDir();
  const { dir } = writeExternalProject(root, 'managed-app', {
    baseUrl: 'http://127.0.0.1:4602',
    start: { cwd: '.', command: ['node', 'server.js'], env: { APP_PORT: '4699' } },
    coverage: { server: { adapter: 'v8-inspector', address: '127.0.0.1:9242' } },
  });
  const checked = checkContract(dir);
  assert.ok(checked.faults.some((f) => f.key === 'start.env.APP_PORT'));
  assert.ok(checked.faults.some((f) => f.key === 'coverage.server.address' && /sans --inspect/.test(f.message)));
});

test('AC-02.1 : contrat externe enregistre baseUrl et coverage.server.address pour les collisions de ports', () => {
  const root = tmpDir();
  const { dir: extA } = writeExternalProject(root, 'ext-a', {
    baseUrl: 'http://127.0.0.1:4601',
    coverage: { server: { adapter: 'v8-inspector', address: '127.0.0.1:9241' } },
  });
  const checked = checkContract(extA);
  assert.deepEqual(checked.faults, []);
  const ports = contractPorts(checked.contract!, checked.file);
  assert.deepEqual(ports.faults, []);
  assert.deepEqual(ports.uses, [
    { port: 4601, role: 'application', key: 'baseUrl' },
    { port: 9241, role: 'inspecteur', key: 'coverage.server.address' },
  ]);

  const { dir: extB } = writeExternalProject(root, 'ext-b', {
    baseUrl: 'http://127.0.0.1:4605',
    coverage: { server: { adapter: 'v8-inspector', address: '127.0.0.1:9241' } },
  });
  const clashes = portCollisions([extA, extB], { pg: 5470, mcp: 4470, otlp: 4471, screen: 4472, api: 4473 });
  assert.ok(clashes.some((f) => f.file === 'ext-b/bench/contract.json' && f.key === 'coverage.server.address' && /9241/.test(f.message)));

  const benchClash = portCollisions([extA], { pg: 5470, mcp: 4470, otlp: 4471, screen: 4472, api: 4601 });
  assert.ok(benchClash.some((f) => f.key === 'baseUrl' && /4601/.test(f.message)));
});

test('AC-03.1 : startApp sur cible externe vérifie la santé sans lancer ni arrêter le serveur', async (t) => {
  const root = tmpDir();
  let healthCalls = 0;
  const srv = await startHttpServer((req, res) => {
    if (req.url === '/health') {
      healthCalls += 1;
      res.writeHead(200).end('ok');
      return;
    }
    res.writeHead(404).end();
  });
  t.after(() => srv.close());

  const { dir } = writeExternalProject(root, 'ext-live', { baseUrl: srv.baseUrl });
  const contract = loadProject(dir);
  let launchCalled = false;
  await startApp(contract, {
    launch: () => {
      launchCalled = true;
    },
    startTimeoutMs: 2000,
  });
  assert.equal(launchCalled, false);
  assert.ok(healthCalls >= 1);

  await srv.close();
  await assert.rejects(
    startApp(contract, {
      launch: () => {
        launchCalled = true;
      },
      startTimeoutMs: 350,
    }),
    /ext-live \(cible externe\) ne répond pas sur http:\/\/127\.0\.0\.1:\d+\/health/,
  );
  assert.equal(launchCalled, false);
});

test('AC-04.1 : projectStatus distingue cible externe joignable/injoignable et cible gérée', () => {
  const ext: Pick<Contract, 'name' | 'baseUrl' | 'health' | 'start'> = {
    name: 'ext-svc',
    baseUrl: 'http://127.0.0.1:4601',
    health: '/health',
  };
  const up = projectStatus(ext, false, true);
  assert.equal(up.unhealthy, false);
  assert.match(up.line, /externe, en marche/);

  const down = projectStatus(ext, false, false);
  assert.equal(down.unhealthy, true);
  assert.match(down.line, /externe, injoignable \(\/health\)/);

  const managed: Pick<Contract, 'name' | 'baseUrl' | 'health' | 'start'> = {
    name: 'loc-svc',
    baseUrl: 'http://127.0.0.1:4602',
    health: '/health',
    start: { cwd: '.', command: ['node', 'server.js'], env: {} },
  };
  assert.equal(projectStatus(managed, false, false).unhealthy, false);
  assert.match(projectStatus(managed, false, false).line, /arrêté/);
  assert.equal(projectStatus(managed, true, true).unhealthy, false);
  assert.match(projectStatus(managed, true, true).line, /en marche/);
  assert.equal(projectStatus(managed, true, false).unhealthy, true);
});

test('AC-05.1 : otelServiceName et relatedJourneys résolvent le service OTLP sans bloc start', async () => {
  assert.equal(
    otelServiceName({ name: 'a', traces: { protocol: 'otlp-http', propagation: 'w3c', serviceName: 'billing-api' } }),
    'billing-api',
  );
  assert.equal(
    otelServiceName({
      name: 'b',
      traces: { protocol: 'otlp-http', propagation: 'w3c' },
      start: { cwd: '.', command: ['node', 's.js'], env: { OTEL_SERVICE_NAME: 'orders-api' } },
    }),
    'orders-api',
  );
  assert.equal(
    otelServiceName({ name: 'web-app', traces: { protocol: 'otlp-http', propagation: 'w3c' } }),
    'web-app',
  );

  let seenParams: unknown[] | undefined;
  const projects = new Map<string, Project>();
  const changed = {
    id: 1,
    name: 'ext-svc',
    contract: {
      name: 'ext-svc',
      baseUrl: 'http://127.0.0.1:4601',
      health: '/health',
      traces: { protocol: 'otlp-http', propagation: 'w3c', serviceName: 'billing-api' },
    },
    pool: {
      query: async (_sql: string, params: unknown[]) => {
        seenParams = params;
        return { rows: [] };
      },
    },
    shared: { projects },
  } as unknown as Project;
  projects.set('ext-svc', changed);
  projects.set('other', {} as Project);

  const related = await relatedJourneys(changed);
  assert.deepEqual(related, []);
  assert.deepEqual(seenParams, [1, 'http://127.0.0.1:4601', 'billing-api']);
});

test('AC-06.1 : baselineSources atteste les scripts V8 des cibles externes quel que soit leur cwd et refuse un processus sans script du projet', async (t: TestContext) => {
  const root = tmpDir();
  const { dir } = writeExternalProject(root, 'ext-v8', {
    coverage: { server: { adapter: 'v8-inspector', address: '127.0.0.1:9249' } },
  });
  const sourceFile = path.join(dir, 'server.js');
  const source = fs.readFileSync(sourceFile, 'utf8');
  t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 204 }));

  let reportedCwd = dir;
  let reportedScripts = [{ url: pathToFileURL(sourceFile).href, source }];
  const projects = new Map<string, Project>();
  const project = {
    name: 'ext-v8',
    shared: { projects },
    contract: loadProject(dir),
    activitySeq: 0,
    lastDownAt: 0,
    changeRunning: false,
    queuedPaths: [],
    server: {
      connected: true,
      pid: 42,
      generation: 1,
      inspectSources: async () => ({
        generation: 1,
        pid: 42,
        cwd: reportedCwd,
        scripts: reportedScripts,
      }),
    },
  } as unknown as Project;
  projects.set('ext-v8', project);

  const proof = await baselineSources([project]);
  assert.equal(proof.versions[0].project, 'ext-v8');

  // Cible externe sans bloc start : un cwd différent (ex. sidecar/monorepo) reste attesté tant que les scripts du projet concordent.
  reportedCwd = root;
  const proofOtherCwd = await baselineSources([project]);
  assert.equal(proofOtherCwd.versions[0].project, 'ext-v8');

  // Sans aucun script du projet dans le processus, la baseline reste refusée.
  reportedScripts = [];
  await assert.rejects(baselineSources([project]), /aucun script du projet dans le processus attendu/);
});

test('AC-07.1 : parseCiArgs et runCi --external rejouent contre une cible déjà démarrée sans PG ni lcov', async (t) => {
  assert.deepEqual(parseCiArgs(['prod.json']), { external: false, productFile: 'prod.json' });
  assert.deepEqual(parseCiArgs(['--external', 'prod.json']), { external: true, productFile: 'prod.json' });
  assert.deepEqual(parseCiArgs(['prod.json', '--external']), { external: true, productFile: 'prod.json' });
  assert.throws(() => parseCiArgs([]), /Usage/);
  assert.throws(() => parseCiArgs(['--unknown', 'prod.json']), /Usage/);

  let pingStatus = 200;
  const srv = await startHttpServer((req, res) => {
    if (req.url === '/health') return res.writeHead(200).end('ok');
    if (req.url === '/ping') return res.writeHead(pingStatus).end(pingStatus === 200 ? 'pong' : 'err');
    res.writeHead(404).end();
  });
  t.after(() => srv.close());

  const workspace = tmpDir('ctb-ci-ext-');
  const reports = path.join(workspace, 'reports');
  writeExternalProject(workspace, 'ext-app', { baseUrl: srv.baseUrl });

  const projDir = path.join(workspace, 'proj', 'unit');
  fs.mkdirSync(projDir, { recursive: true });
  const hurlText = `# Ping externe\nGET ${srv.baseUrl}/ping\nHTTP 200\n`;
  const hurlFile = path.join(projDir, 'ping.hurl');
  fs.writeFileSync(hurlFile, hurlText);
  const manifest = {
    version: 1,
    product: 'ext-prod',
    units: [
      {
        name: 'unit',
        label: 'Test externe',
        ci: true,
        journeys: [{ journey: 'ping', project: 'ext-app', file: 'unit/ping.hurl', sha256: sha256(hurlText), secrets: [], variables: {} }],
      },
    ],
  };
  fs.writeFileSync(path.join(workspace, 'proj', 'manifest.json'), JSON.stringify(manifest, null, 2));

  const productFile = path.join(workspace, 'product.json');
  fs.writeFileSync(
    productFile,
    JSON.stringify({
      name: 'ext-prod',
      label: 'Produit externe',
      projects: ['ext-app'],
      units: [{ name: 'unit', label: 'Test externe', ci: true }],
      projection: 'proj',
    }),
  );

  // Sans --external, un contrat sans start est refusé clairement.
  await assert.rejects(runCi(productFile, { external: false, rootDir: workspace, reportsDir: reports }), /Contrat sans bloc start/);

  // Avec --external, le parcours Hurl passe contre la cible externe, junit.xml est écrit, lcov.info absent.
  const okRun = await runCi(productFile, { external: true, rootDir: workspace, reportsDir: reports, healthTimeoutMs: 3000 });
  assert.equal(okRun.ok, true);
  assert.equal(okRun.lcovFile, null);
  assert.equal(fs.existsSync(okRun.junitFile), true);
  assert.equal(fs.existsSync(path.join(reports, 'ext-prod', 'lcov.info')), false);
  const junitXml = fs.readFileSync(okRun.junitFile, 'utf8');
  assert.match(junitXml, /failures="0"/);
  assert.match(junitXml, /name="ping"/);

  // Parcours en échec → ok === false et failures="1".
  pingStatus = 500;
  const failRun = await runCi(productFile, { external: true, rootDir: workspace, reportsDir: reports, healthTimeoutMs: 3000 });
  assert.equal(failRun.ok, false);
  assert.match(fs.readFileSync(failRun.junitFile, 'utf8'), /failures="1"/);

  // Cible externe arrêtée → rejet sur health.
  await srv.close();
  await assert.rejects(
    runCi(productFile, { external: true, rootDir: workspace, reportsDir: reports, healthTimeoutMs: 400 }),
    /Application indisponible · ext-app/,
  );
});

test('AC-07.2 : runCi --external résout un dépôt autonome mono-projet sans options.rootDir (git toplevel et fallback hors git)', async (t) => {
  const srv = await startHttpServer((req, res) => {
    if (req.url === '/health') return res.writeHead(200).end('ok');
    if (req.url === '/ping') return res.writeHead(200).end('pong');
    res.writeHead(404).end();
  });
  t.after(() => srv.close());

  // 1) Dépôt git autonome où bench/product.json et bench/contract.json vivent directement à la racine du dépôt.
  const repo = tmpDir('ctb-ci-standalone-git-');
  const reports = tmpDir('ctb-ci-standalone-reports-');
  execFileSync('git', ['init', '-q'], { cwd: repo });
  fs.mkdirSync(path.join(repo, 'bench', 'projected', 'unit'), { recursive: true });
  const contract: ContractFile = {
    name: 'solo-app',
    baseUrl: srv.baseUrl,
    health: '/health',
    traces: { protocol: 'otlp-http', propagation: 'w3c-tracecontext', serviceName: 'solo-app' },
    coverage: {},
    sources: [{ dir: '.', side: 'server', exclude: ['bench'] }],
    rules: 'bench/rules.json',
    invariants: 'bench/invariants.json',
  };
  fs.writeFileSync(path.join(repo, 'bench/contract.json'), JSON.stringify(contract, null, 2));
  fs.writeFileSync(path.join(repo, 'bench/rules.json'), '{}');
  fs.writeFileSync(path.join(repo, 'bench/invariants.json'), '{}');
  fs.writeFileSync(path.join(repo, 'server.js'), 'export const ok = true;\n');

  const hurlText = `# Ping autonome\nGET ${srv.baseUrl}/ping\nHTTP 200\n`;
  fs.writeFileSync(path.join(repo, 'bench/projected/unit/ping.hurl'), hurlText);
  const writeManifest = (project: string) => {
    fs.writeFileSync(
      path.join(repo, 'bench/projected/manifest.json'),
      JSON.stringify({
        version: 1,
        product: 'solo-prod',
        units: [
          {
            name: 'unit',
            label: 'Test autonome',
            ci: true,
            journeys: [{ journey: 'ping', project, file: 'unit/ping.hurl', sha256: sha256(hurlText), secrets: [], variables: {} }],
          },
        ],
      }, null, 2),
    );
  };
  writeManifest('solo-app');

  const productFile = path.join(repo, 'bench/product.json');
  fs.writeFileSync(
    productFile,
    JSON.stringify({
      name: 'solo-prod',
      label: 'Produit autonome',
      projects: ['solo-app'],
      units: [{ name: 'unit', label: 'Test autonome', ci: true }],
      projection: 'bench/projected',
    }),
  );

  // Sans rootDir : résolu par git rev-parse --show-toplevel + contrat directement dans repo/bench/contract.json.
  const okRun = await runCi(productFile, { external: true, reportsDir: reports, healthTimeoutMs: 3000 });
  assert.equal(okRun.ok, true);
  assert.equal(okRun.lcovFile, null);
  assert.match(fs.readFileSync(okRun.junitFile, 'utf8'), /failures="0"/);
  assert.match(fs.readFileSync(okRun.junitFile, 'utf8'), /name="ping"/);

  // Nom de projet incohérent avec le contrat racine → rejet clair.
  writeManifest('wrong-app');
  fs.writeFileSync(
    productFile,
    JSON.stringify({
      name: 'solo-prod',
      label: 'Produit autonome',
      projects: ['wrong-app'],
      units: [{ name: 'unit', label: 'Test autonome', ci: true }],
      projection: 'bench/projected',
    }),
  );
  await assert.rejects(
    runCi(productFile, { external: true, reportsDir: reports, healthTimeoutMs: 3000 }),
    /Contrat de projet invalide · wrong-app/,
  );

  // 2) Dossier hors dépôt git : repli sur path.dirname(path.resolve(productFile)).
  const nonGit = tmpDir('ctb-ci-standalone-nogit-');
  fs.mkdirSync(path.join(nonGit, 'bench'), { recursive: true });
  fs.mkdirSync(path.join(nonGit, 'projected', 'unit'), { recursive: true });
  fs.writeFileSync(path.join(nonGit, 'bench/contract.json'), JSON.stringify(contract, null, 2));
  fs.writeFileSync(path.join(nonGit, 'bench/rules.json'), '{}');
  fs.writeFileSync(path.join(nonGit, 'bench/invariants.json'), '{}');
  fs.writeFileSync(path.join(nonGit, 'server.js'), 'export const ok = true;\n');
  fs.writeFileSync(path.join(nonGit, 'projected/unit/ping.hurl'), hurlText);
  fs.writeFileSync(
    path.join(nonGit, 'projected/manifest.json'),
    JSON.stringify({
      version: 1,
      product: 'nogit-prod',
      units: [
        {
          name: 'unit',
          label: 'Test autonome',
          ci: true,
          journeys: [{ journey: 'ping', project: 'solo-app', file: 'unit/ping.hurl', sha256: sha256(hurlText), secrets: [], variables: {} }],
        },
      ],
    }, null, 2),
  );
  const nonGitProduct = path.join(nonGit, 'product.json');
  fs.writeFileSync(
    nonGitProduct,
    JSON.stringify({
      name: 'nogit-prod',
      label: 'Produit hors git',
      projects: ['solo-app'],
      units: [{ name: 'unit', label: 'Test autonome', ci: true }],
      projection: 'projected',
    }),
  );
  const nonGitRun = await runCi(nonGitProduct, { external: true, reportsDir: reports, healthTimeoutMs: 3000 });
  assert.equal(nonGitRun.ok, true);
});

test('relance du banc : seule une application lancée par lui, mesurée par l inspecteur et qui l attend, redémarre avec lui', () => {
  const server = { server: { adapter: 'v8-inspector', address: '127.0.0.1:9346' } };
  const start = (flag: string) => ({ cwd: '.', command: ['node', flag, 'server.mjs'], env: {} });
  assert.equal(measuredFromStart({ start: start('--inspect-wait=127.0.0.1:9346'), coverage: server } as any), true);
  assert.equal(measuredFromStart({ start: start('--inspect-brk=127.0.0.1:9346'), coverage: server } as any), true);
  assert.equal(measuredFromStart({ start: start('--inspect=127.0.0.1:9346'), coverage: server } as any), false);
  assert.equal(measuredFromStart({ start: start('--inspect-wait=127.0.0.1:9346'), coverage: {} } as any), false);
  assert.equal(measuredFromStart({ coverage: server } as any), false);
});
