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

function externalFixture(t: TestContext, options: { name?: string; healthStatus?: number | Error; start?: ContractFile['start']; coverage?: ContractFile['coverage'] } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctb-baseline-ext-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const name = options.name ?? 'java-api';
  const spec: ContractFile = {
    name,
    baseUrl: 'http://127.0.0.1:8899',
    health: '/actuator/health',
    ...(options.start ? { start: options.start } : {}),
    traces: { protocol: 'otlp-http-json', propagation: 'w3c-traceparent', serviceName: name },
    coverage: options.coverage ?? {},
    sources: [{ dir: 'src', side: 'server' }],
    rules: 'bench/rules.json',
    invariants: 'bench/invariants.json',
  };
  fs.mkdirSync(path.join(dir, 'bench'));
  fs.mkdirSync(path.join(dir, 'src'));
  fs.writeFileSync(path.join(dir, 'bench/contract.json'), JSON.stringify(spec));
  fs.writeFileSync(path.join(dir, 'bench/rules.json'), '{}');
  fs.writeFileSync(path.join(dir, 'bench/invariants.json'), '{}');
  const sourceFile = path.join(dir, 'src/App.java');
  fs.writeFileSync(sourceFile, 'class App { static int v = 1; }\n');

  let currentHealth: number | Error = options.healthStatus ?? 200;
  let inspectCalled = false;
  const projects = new Map<string, Project>();
  const project = {
    name,
    shared: { projects },
    contract: loadProject(dir),
    activitySeq: 0,
    lastDownAt: 0,
    changeRunning: false,
    queuedPaths: [],
    server: {
      connected: false,
      pid: undefined,
      generation: 0,
      inspectSources: async () => {
        inspectCalled = true;
        throw new Error('inspecteur non connecté');
      },
    },
  } as unknown as Project;
  projects.set(project.name, project);
  return {
    dir,
    project,
    sourceFile,
    setHealth: (status: number | Error) => {
      currentHealth = status;
    },
    getHealth: () => currentHealth,
    inspectCalled: () => inspectCalled,
  };
}

test('cible externe sans coverage.server (polyglotte) : baseline attestée par état des sources quand /health répond 2xx/3xx', async (t) => {
  const ext = externalFixture(t, { name: 'java-api', healthStatus: 200 });
  const calls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (input: string | URL) => {
    calls.push(String(input));
    const h = ext.getHealth();
    if (h instanceof Error) throw h;
    return new Response(null, { status: h });
  });

  const proof = await baselineSources([ext.project]);
  assert.equal(ext.inspectCalled(), false);
  assert.equal(calls[0], 'http://127.0.0.1:8899/actuator/health');
  assert.equal(proof.changed(), null);
  assert.equal(proof.versions[0].project, 'java-api');
  assert.equal(proof.versions[0].pid, null);
  assert.equal(proof.versions[0].generation, null);
  assert.ok(proof.versions[0].fingerprint.length > 0);
  assert.ok(proof.versions[0].state.length > 0);
  assert.equal(proof.sourceStates[0].project, 'java-api');
  assert.equal(proof.sourceStates[0].state, proof.versions[0].state);

  // HTTP 3xx (ex. redirection sur la sonde) reste joignable
  ext.setHealth(302);
  await proof.verify(true);

  // Modification d'une source sur disque détectée à la vérification
  fs.writeFileSync(ext.sourceFile, 'class App { static int v = 2; }\n');
  await assert.rejects(proof.verify(), /sources modifiées pendant la baseline/);
});

test('cible externe sans coverage.server : refus clair quand application externe injoignable', async (t) => {
  const ext = externalFixture(t, { name: 'flutter-web', healthStatus: 503 });
  t.mock.method(globalThis, 'fetch', async () => {
    const h = ext.getHealth();
    if (h instanceof Error) throw h;
    return new Response(null, { status: h });
  });

  await assert.rejects(baselineSources([ext.project]), /Baseline refusée · flutter-web : application externe injoignable/);

  ext.setHealth(new Error('ECONNREFUSED'));
  await assert.rejects(baselineSources([ext.project]), /Baseline refusée · flutter-web : application externe injoignable/);

  // Joignable au départ puis coupée pendant la baseline → refus à verify()
  ext.setHealth(200);
  const proof = await baselineSources([ext.project]);
  ext.setHealth(502);
  await assert.rejects(proof.verify(), /Baseline refusée · flutter-web : application externe injoignable/);
});

test('produit polyglotte : cible Node gérée (V8) et cible externe sans coverage.server cohabitent dans une même baseline', async (t) => {
  const v8 = fixture(t);
  const ext = externalFixture(t, { name: 'java-api', healthStatus: 200 });
  const sharedProjects = new Map<string, Project>([
    [v8.project.name, v8.project],
    [ext.project.name, ext.project],
  ]);
  (v8.project as any).shared = { projects: sharedProjects };
  (ext.project as any).shared = { projects: sharedProjects };

  t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 200 }));

  const proof = await baselineSources([v8.project, ext.project]);
  assert.equal(proof.versions.length, 2);
  assert.equal(proof.versions[0].project, 'fixture');
  assert.equal(proof.versions[0].pid, 11);
  assert.equal(proof.versions[1].project, 'java-api');
  assert.equal(proof.versions[1].pid, null);
  await proof.verify(true);
});

test('cible avec start ou coverage.server conserve l attestation stricte V8', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 200 }));

  // Cible gérée (avec start) sans coverage.server → toujours refusée sans inspecteur V8
  const managedNoV8 = externalFixture(t, {
    name: 'managed-no-v8',
    start: { cwd: '.', command: ['node', 'server.js'], env: {} },
    coverage: {},
  });
  await assert.rejects(baselineSources([managedNoV8.project]), /version servie non attestable sans inspecteur V8/);

  // Cible externe AVEC coverage.server (v8-inspector) → inspecteur V8 toujours exigé
  const extWithV8 = externalFixture(t, {
    name: 'ext-with-v8',
    coverage: { server: { adapter: 'v8-inspector', address: '127.0.0.1:9249' } },
  });
  await assert.rejects(baselineSources([extWithV8.project]), /version servie non attestable \(inspecteur non connecté\)/);
  assert.equal(extWithV8.inspectCalled(), true);
});

test('baselineSources : une cible externe V8 lancée depuis un répertoire parent atteste ses scripts par empreinte', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctb-ext-v8-cwd-'));
  const sub = path.join(dir, 'service');
  fs.mkdirSync(path.join(sub, 'bench'), { recursive: true });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const scriptContent = 'export const port = 4891;\n';
  const scriptFile = path.join(sub, 'serveur.mjs');
  fs.writeFileSync(scriptFile, scriptContent);
  fs.writeFileSync(path.join(sub, 'bench', 'rules.json'), '{}');
  fs.writeFileSync(path.join(sub, 'bench', 'invariants.json'), '{}');
  fs.writeFileSync(path.join(sub, 'bench', 'contract.json'), JSON.stringify({
    version: 1,
    name: 'ext-v8-parent-cwd',
    baseUrl: 'http://127.0.0.1:1',
    health: '/',
    traces: { protocol: 'otlp-http-json', propagation: 'w3c-traceparent', serviceName: 'ext-v8-parent-cwd' },
    coverage: { server: { adapter: 'v8-inspector', address: '127.0.0.1:9291' } },
    sources: [{ dir: '.', side: 'server', extensions: ['.mjs'], exclude: ['bench'] }],
    rules: 'bench/rules.json',
    invariants: 'bench/invariants.json',
  }, null, 2));
  const contract = loadProject(sub);
  const shared = { projects: new Map<string, Project>() };
  const project = {
    name: contract.name,
    contract,
    shared,
    changeRunning: false,
    queuedPaths: [] as string[],
    activitySeq: 1,
    lastDownAt: 0,
    server: {
      connected: true,
      pid: 4242,
      generation: 1,
      async inspectSources(accept: (url: string) => boolean) {
        const url = `file://${scriptFile}`;
        return {
          pid: 4242,
          generation: 1,
          cwd: dir, // parent monorepo directory, different from contract.dir (sub)
          scripts: accept(url) ? [{ url, source: scriptContent }] : [],
        };
      },
    },
  } as unknown as Project;
  shared.projects.set(project.name, project);

  const baseline = await baselineSources([project]);
  assert.equal(baseline.versions[0]?.pid, 4242);
  assert.equal(baseline.versions[0]?.generation, 1);
  await baseline.verify(false);
});

function inlineMapDataUri(map: Record<string, unknown>, encoding: 'base64' | 'utf8' = 'base64'): string {
  const json = JSON.stringify(map);
  return encoding === 'base64'
    ? `data:application/json;base64,${Buffer.from(json, 'utf8').toString('base64')}`
    : `data:application/json;charset=utf-8,${encodeURIComponent(json)}`;
}

test('baselineSources : atteste les scripts TypeScript transpilés (tsx) via source map inline et rejette toute divergence', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctb-baseline-ts-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const spec: ContractFile = {
    name: 'ts-app',
    baseUrl: 'http://127.0.0.1:8889',
    health: '/health',
    start: { cwd: '.', command: ['node', '--import', 'tsx', '--inspect=127.0.0.1:9231', 'src/server.ts'], env: {} },
    traces: { protocol: 'otlp-http-json', propagation: 'w3c-traceparent' },
    coverage: { server: { adapter: 'v8-inspector', address: '127.0.0.1:9231' } },
    sources: [{ dir: 'src', side: 'server', extensions: ['.ts'] }],
    rules: 'bench/rules.json',
    invariants: 'bench/invariants.json',
  };
  fs.mkdirSync(path.join(dir, 'bench'));
  fs.mkdirSync(path.join(dir, 'src'));
  fs.writeFileSync(path.join(dir, 'bench/contract.json'), JSON.stringify(spec));
  fs.writeFileSync(path.join(dir, 'bench/rules.json'), '{}');
  fs.writeFileSync(path.join(dir, 'bench/invariants.json'), '{}');

  const serverFile = path.join(dir, 'src/server.ts');
  const typesFile = path.join(dir, 'src/types.ts');
  const serverSource = 'export function greet(name: string): string {\n  return `bonjour ${name}`;\n}\n';
  const typesSource = 'export interface WireEvent {\n  type: "ping";\n}\nexport type EventList = WireEvent[];\n';
  fs.writeFileSync(serverFile, serverSource);
  fs.writeFileSync(typesFile, typesSource);

  t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 204 }));

  const validTranspiled = `export function greet(name){return \`bonjour \${name}\`}\n//# sourceMappingURL=${inlineMapDataUri({
    version: 3,
    mappings: 'AAAA',
    names: [],
    sources: [serverFile],
    sourcesContent: [serverSource],
  })}`;
  const emptyTypeOnlyTranspiled = `\n//# sourceMappingURL=${inlineMapDataUri({
    version: 3,
    mappings: '',
    names: [],
    ignoreList: [],
    sources: [],
    sourcesContent: [],
  })}`;

  let servedScripts = [
    { url: pathToFileURL(serverFile).href, source: validTranspiled },
    { url: pathToFileURL(typesFile).href, source: emptyTypeOnlyTranspiled },
  ];

  const projects = new Map<string, Project>();
  const project = {
    name: spec.name,
    shared: { projects },
    contract: loadProject(dir),
    activitySeq: 0,
    lastDownAt: 0,
    changeRunning: false,
    queuedPaths: [],
    server: {
      connected: true,
      pid: 77,
      generation: 1,
      inspectSources: async () => ({ generation: 1, pid: 77, cwd: dir, scripts: servedScripts }),
    },
  } as unknown as Project;
  projects.set(project.name, project);

  // Cas nominal : TS transpilé avec sourcesContent + module type-only vide attestés.
  const proof = await baselineSources([project]);
  assert.equal(proof.versions[0]?.project, 'ts-app');
  await proof.verify(true);

  // Encodage URI non-base64 également accepté.
  servedScripts = [
    {
      url: pathToFileURL(serverFile).href,
      source: `export function greet(name){return \`bonjour \${name}\`}\n//# sourceMappingURL=${inlineMapDataUri({
        version: 3,
        mappings: 'AAAA',
        sources: ['src/server.ts'],
        sourcesContent: [serverSource],
      }, 'utf8')}`,
    },
  ];
  await baselineSources([project]);

  // Fichier .ts modifié sur disque alors que le processus sert encore l'ancienne version → refusé.
  servedScripts = [{ url: pathToFileURL(serverFile).href, source: validTranspiled }];
  fs.writeFileSync(serverFile, 'export function greet(name: string): string {\n  return `salut ${name}`;\n}\n');
  await assert.rejects(baselineSources([project]), /le processus sert une autre version de ts-app\/src\/server\.ts/);
  fs.writeFileSync(serverFile, serverSource);

  // Fichier type-only modifié sur disque avec du code exécutable alors que V8 sert le module vide → refusé.
  servedScripts = [
    { url: pathToFileURL(serverFile).href, source: validTranspiled },
    { url: pathToFileURL(typesFile).href, source: emptyTypeOnlyTranspiled },
  ];
  fs.writeFileSync(typesFile, typesSource + 'export const added = 1;\n');
  await assert.rejects(baselineSources([project]), /le processus sert une autre version de ts-app\/src\/types\.ts/);
  fs.writeFileSync(typesFile, typesSource);

  // Source map sans sourcesContent (null) → refusé (pas de contournement silencieux).
  servedScripts = [
    {
      url: pathToFileURL(serverFile).href,
      source: `export function greet(name){return \`bonjour \${name}\`}\n//# sourceMappingURL=${inlineMapDataUri({
        version: 3,
        mappings: 'AAAA',
        sources: [serverFile],
        sourcesContent: [null],
      })}`,
    },
  ];
  await assert.rejects(baselineSources([project]), /le processus sert une autre version de ts-app\/src\/server\.ts/);

  // Source map pointant vers un autre fichier → refusé même si sourcesContent coïncide.
  servedScripts = [
    {
      url: pathToFileURL(serverFile).href,
      source: `export function greet(name){return \`bonjour \${name}\`}\n//# sourceMappingURL=${inlineMapDataUri({
        version: 3,
        mappings: 'AAAA',
        sources: ['src/other.ts'],
        sourcesContent: [serverSource],
      })}`,
    },
  ];
  await assert.rejects(baselineSources([project]), /le processus sert une autre version de ts-app\/src\/server\.ts/);
});

test('baselineSources : navigateur bundlé sans urlPrefix accepté avec intégrité disque et santé ; urlPrefix reste vérifié par HTTP', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctb-baseline-browser-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const spec: ContractFile = {
    name: 'web-app',
    baseUrl: 'http://127.0.0.1:8890',
    health: '/health',
    start: { cwd: '.', command: ['node', '--inspect=127.0.0.1:9232', 'server.js'], env: {} },
    traces: { protocol: 'otlp-http-json', propagation: 'w3c-traceparent' },
    coverage: { server: { adapter: 'v8-inspector', address: '127.0.0.1:9232' }, browser: { adapter: 'chromium-v8' } },
    sources: [
      { dir: 'server', side: 'server', extensions: ['.js'] },
      { dir: 'client/src', side: 'browser', extensions: ['.ts', '.tsx', '.css'] },
      { dir: 'public', side: 'browser', extensions: ['.js'], urlPrefix: '/static/' },
    ],
    rules: 'bench/rules.json',
    invariants: 'bench/invariants.json',
  };
  fs.mkdirSync(path.join(dir, 'bench'));
  fs.mkdirSync(path.join(dir, 'server'));
  fs.mkdirSync(path.join(dir, 'client/src'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'public'));
  fs.writeFileSync(path.join(dir, 'bench/contract.json'), JSON.stringify(spec));
  fs.writeFileSync(path.join(dir, 'bench/rules.json'), '{}');
  fs.writeFileSync(path.join(dir, 'bench/invariants.json'), '{}');

  const serverFile = path.join(dir, 'server/index.js');
  const serverCode = 'export const ok = true;\n';
  const bundledFile = path.join(dir, 'client/src/App.tsx');
  const bundledCode = 'export const App = () => null;\n';
  const unbundledFile = path.join(dir, 'public/widget.js');
  const unbundledCode = 'window.widget = 1;\n';
  fs.writeFileSync(serverFile, serverCode);
  fs.writeFileSync(bundledFile, bundledCode);
  fs.writeFileSync(unbundledFile, unbundledCode);

  const fetchedUrls: string[] = [];
  let healthStatus = 204;
  let servedWidget = unbundledCode;
  t.mock.method(globalThis, 'fetch', async (input: string | URL) => {
    const url = String(input);
    fetchedUrls.push(url);
    if (url.endsWith('/health')) return new Response(null, { status: healthStatus });
    if (url.endsWith('/static/widget.js')) return new Response(servedWidget, { status: 200 });
    return new Response(null, { status: 404 });
  });

  const projects = new Map<string, Project>();
  const project = {
    name: spec.name,
    shared: { projects },
    contract: loadProject(dir),
    activitySeq: 0,
    lastDownAt: 0,
    changeRunning: false,
    queuedPaths: [],
    server: {
      connected: true,
      pid: 88,
      generation: 1,
      inspectSources: async () => ({
        generation: 1,
        pid: 88,
        cwd: dir,
        scripts: [{ url: pathToFileURL(serverFile).href, source: serverCode }],
      }),
    },
  } as unknown as Project;
  projects.set(project.name, project);

  // Bundled client/src/App.tsx (sans urlPrefix) ne bloque pas ; /health et /static/widget.js sont bien vérifiés.
  const proof = await baselineSources([project]);
  assert.ok(fetchedUrls.some((u) => u.endsWith('/health')));
  assert.ok(fetchedUrls.some((u) => u.endsWith('/static/widget.js')));
  assert.ok(!fetchedUrls.some((u) => u.includes('App.tsx')));

  // Toute modification disque d'un fichier navigateur bundlé reste détectée par assertUnchanged().
  fs.writeFileSync(bundledFile, 'export const App = () => "changed";\n');
  await assert.rejects(proof.verify(), /sources modifiées pendant la baseline/);
  fs.writeFileSync(bundledFile, bundledCode);

  // Fichier navigateur AVEC urlPrefix servi avec un autre contenu → toujours refusé.
  servedWidget = 'window.widget = 2;\n';
  await assert.rejects(baselineSources([project]), /l’application sert une autre version de web-app\/public\/widget\.js/);
  servedWidget = unbundledCode;

  // Application injoignable → toujours refusée même avec des sources navigateur bundlées.
  healthStatus = 503;
  await assert.rejects(baselineSources([project]), /application injoignable/);
});
