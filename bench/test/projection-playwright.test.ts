import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import type pg from 'pg';
import { browserProjection } from '../bin/browser-projection-runtime.ts';
import { loadProject, type ContractFile } from '../src/config.ts';
import { projectBrowser, sourceOfAction } from '../src/playwright-projection.ts';

function contract(t: TestContext, login: unknown[]) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctb-playwright-'));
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
    secrets: 'bench/secrets.json',
    accounts: 'bench/accounts.json',
  };
  fs.mkdirSync(path.join(dir, 'bench'));
  fs.writeFileSync(path.join(dir, 'bench/contract.json'), JSON.stringify(spec));
  fs.writeFileSync(path.join(dir, 'bench/rules.json'), JSON.stringify({ version: 1, volatile: [], budgets: { requests: { ratio: 0, absolute: 0 }, latencyMs: { ratio: 0, absolute: 0 }, pageHeight: { ratio: 0, absolute: 0 } } }));
  fs.writeFileSync(path.join(dir, 'bench/invariants.json'), JSON.stringify({ version: 1, consoleErrors: { max: 0 }, failedRequests: { minStatus: 400 }, requestsPerStep: { max: 50 }, latencyPerStepMs: { max: 5000 } }));
  fs.writeFileSync(path.join(dir, 'bench/secrets.json'), JSON.stringify({ mot_de_passe: 'valeur-secrete' }));
  fs.writeFileSync(path.join(dir, 'bench/accounts.json'), JSON.stringify({ nav: { browser: login } }));
  fs.writeFileSync(path.join(dir, 'server.js'), '');
  return loadProject(dir);
}

const measures = { url: 'http://127.0.0.1:8888/notes', aria: ['- heading "Notes"'], text: ['Notes'], console: [], network: [] };

function database(steps: unknown[]) {
  return {
    async query(sql: string) {
      if (sql.includes('c.variables')) return { rows: [{ variables: { carnet: 'carnet-1' }, spec: { carnet: { kind: 'unique', prefix: 'carnet' } }, account: 'nav' }] };
      return { rows: steps.map((action, index) => ({ ordinal: index + 1, action, measures })) };
    },
  } as unknown as pg.PoolClient;
}

const login = [
  { goto: '/connexion' },
  { fill: { label: 'Mot de passe', value: '{{ mot_de_passe }}' } },
  { click: { role: 'button', name: 'Se connecter' } },
];

test('la connexion reçoit les secrets déclarés, les pas du parcours tapent leur texte', async (t) => {
  const steps = [{ goto: '/notes' }, { fill: { label: 'Note', value: '{{mot_de_passe}} ${carnet}' } }];
  const projected = await projectBrowser(database(steps), { name: 'voir@nav', reference: 1 }, contract(t, login));
  assert.deepEqual(projected.secrets, ['mot_de_passe']);
  assert.match(projected.text, /fill\(runner\.secret\("\{\{ mot_de_passe \}\}"\)\)/);
  assert.match(projected.text, /fill\(runner\.value\("\{\{mot_de_passe\}\} \$\{carnet\}"\)\)/);
  assert.doesNotMatch(projected.text, /valeur-secrete/);
});

test('un secret absent du fichier des secrets du projet refuse la projection en le nommant', async (t) => {
  const steps = [{ goto: '/notes' }];
  const bad = [{ goto: '/connexion' }, { fill: { label: 'Mot de passe', value: '{{inconnu}}' } }];
  await assert.rejects(projectBrowser(database(steps), { name: 'voir@nav', reference: 1 }, contract(t, bad)), /Secret non déclaré · inconnu/);
});

test('le runtime projeté remplace les variables dans un pas et les secrets dans la connexion seulement', async (t) => {
  const page = { on() {}, async route() {} } as never;
  const runner = await browserProjection(page, {} as never, { variables: { carnet: { kind: 'unique', prefix: 'carnet' } }, rules: [] });
  process.env.CTB_SECRET_mot_de_passe = 'valeur-ci';
  t.after(() => { delete process.env.CTB_SECRET_mot_de_passe; });
  assert.equal(runner.value('{{mot_de_passe}}'), '{{mot_de_passe}}');
  assert.match(runner.value('${carnet}'), /^carnet-[0-9a-f]{12}$/);
  assert.equal(runner.value('${absente}'), '${absente}');
  assert.equal(runner.secret('{{ mot_de_passe }}'), 'valeur-ci');
  assert.equal(runner.secret('${carnet}'), '${carnet}');
  assert.throws(() => runner.secret('{{autre}}'), /Secret requis · autre/);
});

function fakePage(snapshot: () => { url: string; aria: string; text: string }) {
  const listeners = new Map<string, ((...args: any[]) => void)[]>();
  const emit = (event: string, ...args: any[]) => {
    for (const listener of listeners.get(event) ?? []) listener(...args);
  };
  const page = {
    on(event: string, listener: (...args: any[]) => void) {
      const list = listeners.get(event) ?? [];
      list.push(listener);
      listeners.set(event, list);
    },
    async route() {},
    async waitForLoadState() {},
    url: () => snapshot().url,
    locator: () => ({
      ariaSnapshot: async () => snapshot().aria,
      innerText: async () => snapshot().text,
    }),
    mainFrame: () => ({ locator: page.locator }),
    frames: () => [],
  };
  return { page: page as never, emit };
}

test('le runtime projeté attend qu’un rendu client différé atteigne l’écran attendu', async () => {
  let state = { url: 'http://127.0.0.1:4460/demo.html', aria: '- text: label / price-labels', text: 'label / price-labels' };
  const { page, emit } = fakePage(() => state);
  const runner = await browserProjection(page, {} as never, { variables: {}, rules: [], screenWaitMs: 1500 });
  const req = { url: () => 'http://127.0.0.1:4460/assets/font.woff2', method: () => 'GET' };

  await runner.step(
    4,
    async () => {
      setTimeout(() => {
        emit('request', req);
        setTimeout(() => {
          emit('response', { request: () => req, status: () => 200 });
          emit('requestfinished', req);
          state = { url: 'http://127.0.0.1:4460/demo.html', aria: '- text: price-labels', text: 'price-labels' };
        }, 40);
      }, 120);
    },
    {
      url: 'http://127.0.0.1:4460/demo.html',
      aria: ['- text: price-labels'],
      text: ['price-labels'],
      network: ['GET /assets/font.woff2 → 200'],
    },
  );
  assert.equal(runner.visited(1), 'http://127.0.0.1:4460/demo.html');
});

test('le runtime projeté échoue après le délai d’attente sans exposer le contenu de la page', async () => {
  const { page } = fakePage(() => ({
    url: 'http://127.0.0.1:4460/demo.html',
    aria: '- text: contenu-confidentiel-inattendu',
    text: 'contenu-confidentiel-inattendu',
  }));
  const runner = await browserProjection(page, {} as never, { variables: {}, rules: [], screenWaitMs: 250 });

  await assert.rejects(
    runner.step(
      2,
      async () => {},
      {
        url: 'http://127.0.0.1:4460/demo.html',
        aria: ['- text: attendu'],
        text: ['attendu'],
        network: [],
      },
    ),
    (error: Error) => {
      assert.equal(error.message, 'Pas 2 · Arbre d’accessibilité différent.');
      assert.doesNotMatch(error.message, /contenu-confidentiel-inattendu/);
      return true;
    },
  );
});

function contractWithAccounts(t: TestContext, accounts: Record<string, unknown>, files: Record<string, string> = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctb-playwright-hurl-'));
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
    secrets: 'bench/secrets.json',
    accounts: 'bench/accounts.json',
  };
  fs.mkdirSync(path.join(dir, 'bench'));
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  }
  fs.writeFileSync(path.join(dir, 'bench/contract.json'), JSON.stringify(spec));
  fs.writeFileSync(path.join(dir, 'bench/rules.json'), JSON.stringify({ version: 1, volatile: [], budgets: { requests: { ratio: 0, absolute: 0 }, latencyMs: { ratio: 0, absolute: 0 }, pageHeight: { ratio: 0, absolute: 0 } } }));
  fs.writeFileSync(path.join(dir, 'bench/invariants.json'), JSON.stringify({ version: 1, consoleErrors: { max: 0 }, failedRequests: { minStatus: 400 }, requestsPerStep: { max: 50 }, latencyPerStepMs: { max: 5000 } }));
  fs.writeFileSync(path.join(dir, 'bench/secrets.json'), JSON.stringify({ mot_de_passe: 'valeur-secrete' }));
  fs.writeFileSync(path.join(dir, 'bench/accounts.json'), JSON.stringify(accounts));
  fs.writeFileSync(path.join(dir, 'server.js'), '');
  return loadProject(dir);
}

test('un compte Hurl est projeté dans runner.login via page.request.fetch sans exposer le secret', async (t) => {
  const hurl = [
    '# Connexion',
    'POST http://127.0.0.1:8888/login',
    'Content-Type: application/json',
    '{"password":"{{ mot_de_passe }}"}',
    'HTTP 200',
    '',
  ].join('\n');
  const proj = contractWithAccounts(t, { nav: { hurl: 'bench/accounts/nav.hurl' } }, { 'bench/accounts/nav.hurl': hurl });
  const projected = await projectBrowser(database([{ goto: '/notes' }]), { name: 'voir@nav', reference: 1 }, proj);
  assert.deepEqual(projected.secrets, ['mot_de_passe']);
  assert.match(projected.text, /await runner\.login\(async \(page\) => \{/);
  assert.match(projected.text, /page\.request\.fetch\(/);
  assert.match(projected.text, /status\(\) !== 200/);
  assert.match(projected.text, /runner\.secret\("\{\\"password\\":\\"\{\{mot_de_passe\}\}\\"\}"\)/);
  assert.doesNotMatch(projected.text, /valeur-secrete/);
});

test('un compte Hurl avec secret non déclaré refuse la projection en le nommant', async (t) => {
  const hurl = [
    '# Connexion',
    'POST http://127.0.0.1:8888/login',
    'Content-Type: application/json',
    '{"password":"{{inconnu}}"}',
    'HTTP 200',
    '',
  ].join('\n');
  const proj = contractWithAccounts(t, { nav: { hurl: 'bench/accounts/nav.hurl' } }, { 'bench/accounts/nav.hurl': hurl });
  await assert.rejects(projectBrowser(database([{ goto: '/notes' }]), { name: 'voir@nav', reference: 1 }, proj), /Secret non déclaré · inconnu/);
});

test('un compte sans connexion navigateur ni Hurl reste refusé', async (t) => {
  const proj = contractWithAccounts(t, { nav: { token: '{{mot_de_passe}}' } });
  await assert.rejects(projectBrowser(database([{ goto: '/notes' }]), { name: 'voir@nav', reference: 1 }, proj), /Compte sans connexion navigateur/);
});

test('un pas upload est projeté : setInputFiles sur le champ nommé, ou setFiles sur le sélecteur ouvert par le bouton, contenu écrit dans la spécification', async (t) => {
  const project = contract(t, login);
  fs.mkdirSync(path.join(project.dir, 'bench/fixtures'));
  fs.writeFileSync(path.join(project.dir, 'bench/fixtures/photo.png'), 'PNG!');
  const byLabel = { upload: { files: ['fixtures/photo.png'], label: 'Upload images' } };
  const byButton = { upload: { files: ['fixtures/photo.png'], role: 'button', name: 'Importer' } };
  const projected = await projectBrowser(database([{ goto: '/notes' }, byLabel, byButton]), { name: 'voir@nav', reference: 1 }, project);
  assert.match(projected.text, /getByLabel\(runner\.value\("Upload images"\), \{ exact: true \}\)\)\.then\(\(target\) => target\.setInputFiles\(\[\{ name: "photo\.png", mimeType: "image\/png", buffer: Buffer\.from\("UE5HIQ==", 'base64'\) \}\]\)\)/);
  assert.match(projected.text, /waitForEvent\('filechooser'\); await target\.click\(\); await \(await chooser\)\.setFiles\(/);

  // Le geste projeté, joué sur une page simulée : fichier posé dans le champ, ou dans le sélecteur ouvert par le clic.
  const files = [{ name: 'photo.png', mimeType: 'image/png', buffer: Buffer.from('PNG!') }];
  const seen: unknown[] = [];
  const target = { setInputFiles: async (f: unknown) => seen.push(['input', f]), click: async () => seen.push('click') };
  const root = { getByLabel: () => target, getByRole: () => target };
  const page = { waitForEvent: async () => ({ setFiles: async (f: unknown) => seen.push(['chooser', f]) }) };
  const runner = { value: (x: string) => x, inFrames: async (_p: unknown, find: (r: typeof root) => unknown) => find(root) };
  const run = (action: unknown) => new Function('page', 'runner', 'return ' + sourceOfAction(action as never, 'http://h', 'value', files))(page, runner);
  await run(byLabel);
  await run(byButton);
  assert.deepEqual(seen, [['input', files], 'click', ['chooser', files]]);

  const missing = { upload: { files: ['fixtures/absent.png'], label: 'Upload images' } };
  await assert.rejects(projectBrowser(database([{ goto: '/notes' }, missing]), { name: 'voir@nav', reference: 1 }, project), /Dépôt de fichier · fichier bench\/fixtures\/absent\.png absent/);
});
