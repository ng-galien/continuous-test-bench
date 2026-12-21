import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, test, type TestContext } from 'node:test';
import type pg from 'pg';
import { browserProjection } from '../bin/browser-projection-runtime.ts';
import { Browsers, browserLogin, type Tab } from '../src/browser.ts';
import { initScriptsOf, loadProject, type ContractFile } from '../src/config.ts';
import { openRunner } from '../src/driver.ts';
import { projectBrowser } from '../src/playwright-projection.ts';
import { chooseJourneys } from '../src/selection.ts';
import { checkContract } from '../src/settings/contract.ts';
import { listSources, sourceDirOf } from '../src/sources.ts';

/** Doublure d'une interface absente du navigateur de test, posée par le projet : la page la lit au chargement. */
const double = 'window.InterfaceDeTest = class { parle() { return "doublure"; } };';
const page = `<!doctype html><html lang="fr"><body><main><h1 id="out">?</h1></main><script>
const I = window.InterfaceDeTest;
document.getElementById('out').textContent = I ? new I().parle() : 'absente';
document.cookie = 'interface=' + (I ? 'presente' : 'absente') + '; path=/';
</script></body></html>`;

let server: http.Server;
let origin: string;
const browsers = new Browsers();

before(async () => {
  server = http.createServer((_req, res) => {
    res.setHeader('content-type', 'text/html; charset=utf-8');
    res.end(page);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});

after(async () => {
  await browsers.close();
  server.close();
});

function project(t: TestContext, edit: (c: any) => void = () => {}, files: Record<string, string> = { 'bench/doublure.js': double }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctb-init-scripts-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const spec: ContractFile & { browser?: unknown } = {
    name: 'fixture',
    baseUrl: 'http://127.0.0.1:8888',
    health: '/health',
    traces: { protocol: 'otlp-http-json', propagation: 'w3c-traceparent' },
    coverage: { browser: { adapter: 'chromium-v8' } },
    sources: [{ dir: '.', side: 'browser' }],
    browser: { initScripts: ['bench/doublure.js'] },
    rules: 'bench/rules.json',
    invariants: 'bench/invariants.json',
  };
  edit(spec);
  fs.mkdirSync(path.join(dir, 'bench'));
  for (const [rel, content] of Object.entries(files)) fs.writeFileSync(path.join(dir, rel), content);
  fs.writeFileSync(path.join(dir, 'app.js'), 'console.log(1);\n');
  fs.writeFileSync(path.join(dir, 'bench/contract.json'), JSON.stringify(spec));
  fs.writeFileSync(path.join(dir, 'bench/rules.json'), JSON.stringify({ version: 1, volatile: [], budgets: { requests: { ratio: 0, absolute: 0 }, latencyMs: { ratio: 0, absolute: 0 }, pageHeight: { ratio: 0, absolute: 0 } } }));
  fs.writeFileSync(path.join(dir, 'bench/invariants.json'), JSON.stringify({ version: 1, consoleErrors: { max: 0 }, failedRequests: { minStatus: 400 }, requestsPerStep: { max: 50 }, latencyPerStepMs: { max: 5000 } }));
  return dir;
}

test('le contrat refuse un script initial absent, hors du projet, non JavaScript ou une entrée qui n est pas une liste', (t) => {
  assert.deepEqual(checkContract(project(t)).faults, []);
  const cases: [(c: any) => void, string, RegExp][] = [
    [(c) => (c.browser.initScripts = ['bench/absent.js']), 'browser.initScripts[0]', /fichier absent : bench\/absent\.js/],
    [(c) => (c.browser.initScripts = ['../ailleurs.js']), 'browser.initScripts[0]', /hors du dossier du projet/],
    [(c) => (c.browser.initScripts = ['bench/rules.json']), 'browser.initScripts[0]', /fichier JavaScript/],
    [(c) => (c.browser.initScripts = 'bench/doublure.js'), 'browser.initScripts', /./],
    [(c) => (c.browser = { scripts: [] }), 'browser', /./],
  ];
  for (const [edit, key, message] of cases) {
    const found = checkContract(project(t, edit)).faults;
    assert.ok(found.some((f) => f.key.startsWith(key) && message.test(f.message)), `${key} : ${JSON.stringify(found)}`);
    assert.throws(() => loadProject(project(t, edit)), /Contrat fautif/);
  }
});

test('un script initial n est jamais une source mesurée, même dans un dossier de sources', (t) => {
  const contract = loadProject(project(t));
  assert.equal(sourceDirOf(contract, 'fixture/bench/doublure.js'), undefined);
  assert.ok(sourceDirOf(contract, 'fixture/app.js'));
  assert.ok(!listSources(contract).includes('fixture/bench/doublure.js'));
});

test('un changement d un script initial fait rejouer les parcours de navigateur, pas les parcours HTTP', (t) => {
  const contract = loadProject(project(t));
  const file = { path: 'fixture/bench/doublure.js', side: 'browser' as const, fromHash: 'a', toHash: 'b', newChanged: [1], functions: [] };
  const steps = [
    { name: 'dicter', ordinal: 1, coverage: {}, network: [] },
    { name: 'api', ordinal: 1, coverage: {}, network: [], http: true },
  ];
  const out = chooseJourneys(contract, [file], steps, () => '');
  assert.deepEqual(out.selected.map((s) => s.journey), ['dicter']);
  assert.match(out.selected[0].why, /script initial du navigateur fixture\/bench\/doublure\.js changé/);
  assert.deepEqual(out.unlinked, []);
});

test('enregistrement et rejeu : la page lit l interface posée par le script initial, absente sans lui', async (t) => {
  const contract = loadProject(project(t));
  const read = async (tab: Tab) => {
    await tab.page.goto(origin + '/');
    return tab.page.locator('#out').innerText();
  };
  const withScript = (await openRunner('browser', browsers, false, [], initScriptsOf(contract))) as Tab;
  const without = (await openRunner('browser', browsers, false)) as Tab;
  try {
    assert.equal(await read(withScript), 'doublure');
    assert.equal(await read(without), 'absente');
  } finally {
    await withScript.close();
    await without.close();
  }
  const login = await browserLogin(await browsers.get(false), origin, [{ goto: '/' }], ['/'], '0'.repeat(32), 5000, initScriptsOf(contract));
  assert.equal(login.cookies.find((c) => c.name === 'interface')?.value, 'presente');
});

const measures = { url: 'http://127.0.0.1:8888/', aria: ['- heading "doublure"'], text: ['doublure'], console: [], network: [] };
const database = {
  async query(sql: string) {
    if (sql.includes('c.variables')) return { rows: [{ variables: {}, spec: {}, account: null }] };
    return { rows: [{ ordinal: 1, action: { goto: '/' }, measures }] };
  },
} as unknown as pg.PoolClient;

test('la projection Playwright installe les mêmes scripts initiaux que le banc', async (t) => {
  const contract = loadProject(project(t));
  const projected = await projectBrowser(database, { name: 'dicter', reference: 1 }, contract);
  assert.ok(projected.text.includes(JSON.stringify(double)), projected.text);
  const settings = JSON.parse(/browserProjection\(page, browser, (.*)\);/.exec(projected.text)![1]);
  assert.deepEqual(settings.initScripts, [double]);

  const browser = await browsers.get(false);
  const context = await browser.newContext();
  try {
    const p = await context.newPage();
    const runner = await browserProjection(p, browser, { ...settings, screenWaitMs: 500 });
    await runner.step(1, () => p.goto(origin + '/'), { url: origin + '/', aria: ['- main:', '  - heading "doublure" [level=1]'], text: ['doublure'], network: ['GET / → 200'] });
  } finally {
    await context.close();
  }
});

test('sans script initial, la projection reste inchangée', async (t) => {
  const contract = loadProject(project(t, (c) => delete c.browser));
  const projected = await projectBrowser(database, { name: 'dicter', reference: 1 }, contract);
  assert.doesNotMatch(projected.text, /initScripts/);
});
