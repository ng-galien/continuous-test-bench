import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Browsers, describeBrowserAction, Tab, type BrowserAction } from '../src/browser.ts';
import { validateAction } from '../src/common.ts';
import { checkInvariants } from '../src/compare.ts';
import { drawsOnGpu, type Contract } from '../src/config.ts';
import { parseDisplayConfig } from '../src/display/config.ts';
import { unreachableIn } from '../src/replay.ts';
import type { ServerCoverage } from '../src/inspector.ts';

/** Conditions d'un parcours : geste au point d'une carte, réponses doublées et date de sa seule page, signal « scène prête ». */

const html = `<!doctype html><html lang="fr"><body><main><h1>Carte</h1>
<canvas id="carte" style="width:600px;height:400px;display:block"></canvas><button style="position:absolute;left:500px;top:100px">Zoom</button>
<p id="clic"></p><p id="donnee"></p><p id="jour"></p><p id="attente">Chargement</p></main><script>
const carte = document.getElementById('carte'); let depuis;
const part = (e) => { const b = carte.getBoundingClientRect(); return [(e.clientX - b.x) / b.width, (e.clientY - b.y) / b.height].map((v) => v.toFixed(2)).join(' '); };
carte.onmousedown = (e) => { depuis = part(e); };
carte.onmouseup = (e) => { document.getElementById('clic').textContent = 'de ' + depuis + ' à ' + part(e); };
fetch('/stock').then((r) => r.ok ? r.json() : Promise.reject(r.status)).then((m) => 'reste ' + m.h, (e) => 'panne ' + e).then((t) => { document.getElementById('donnee').textContent = t; });
document.getElementById('jour').textContent = new Date().toISOString().slice(0, 10) + ' ' + (Date.now() - new Date().getTime() < 50);
new EventSource('/flux');
setTimeout(() => document.getElementById('attente').remove(), 900);
</script></body></html>`;

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctb-conditions-'));
const browsers = new Browsers();
const pool = { query: async () => ({ rows: [{ n: 0 }] }) } as never;
const coverage = { hold: async () => {}, release: async () => [] } as unknown as ServerCoverage;
const asked: string[] = [];
let server: http.Server;
let contract: Contract;

before(async () => {
  server = http.createServer((request, response) => {
    asked.push(request.url ?? '');
    if (request.url === '/stock') return response.setHeader('content-type', 'application/json').end('{"h":1}');
    if (request.url === '/casse') return response.writeHead(503).end();
    if (request.url === '/flux') return response.writeHead(200, { 'content-type': 'text/event-stream' }).write(': ouvert\n\n');
    return response.setHeader('content-type', 'text/html; charset=utf-8').end(html);
  });
  await new Promise<void>((ready) => server.listen(0, '127.0.0.1', ready));
  const { port } = server.address() as { port: number };
  fs.writeFileSync(path.join(dir, 'doubles.json'), JSON.stringify({ version: 1, doubles: { 'stock en panne': { description: 'service de stock coupé', responses: [{ url: '/stock$', status: 503 }] }, 'réseau coupé': { description: 'stock injoignable', responses: [{ url: '/stock$', failure: 'refused' }] }, rupture: { description: 'stock presque vide', responses: [{ url: '/stock$', json: { h: 9 } }] } } }));
  contract = { name: 'essai', dir, baseUrl: `http://127.0.0.1:${port}`, health: '/', sources: [], coverage: {}, browser: { doubles: 'doubles.json' }, site: { pageDelayMs: 1000, ready: { gone: ['#attente'], maxMs: 5000 } } } as unknown as Contract;
});

after(async () => {
  await browsers.close();
  server.closeAllConnections();
  server.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('les gestes sont validés et décrits', () => {
  assert.equal(validateAction({ pointer: { at: [0.5, 0.25] } }), true);
  assert.equal(validateAction({ pointer: { at: [1.5, 0] } }), false);
  assert.equal(validateAction({ double: null }), true);
  assert.equal(validateAction({ date: '2026-07-14T10:00:00+02:00' }), true);
  assert.equal(validateAction({ date: 'demain' }), false);
  assert.equal(describeBrowserAction({ pointer: { at: [0.5, 0.25], to: [0.1, 0.2], on: { role: 'region', name: 'Carte' } } }), 'glisser de 50 % × 25 % à 10 % × 20 % de region « Carte »');
});

test('un site externe dessine sur la carte graphique sans le demander, et peut y renoncer', () => {
  assert.equal(drawsOnGpu(contract), true);
  assert.equal(drawsOnGpu({ site: {}, browser: { gpu: false } }), false);
  assert.equal(drawsOnGpu({}), false);
});

test('réponses doublées, date, geste sur la carte et scène prête', async () => {
  const tab = await Tab.open(await browsers.get(false));
  const step = (action: BrowserAction) => tab.step({ action, contract, pool, server: coverage, screenWaitMs: 0 });
  try {
    await step({ date: '2026-07-14T10:00:00+02:00' });
    await step({ double: 'stock en panne' });
    const opened = await step({ goto: '/' });
    assert.equal(opened.outcome, 'done', opened.error ?? '');
    assert.ok(opened.measures.text.includes('panne 503'), opened.measures.text.join('|'));
    assert.ok(opened.measures.text.includes('2026-07-14 true'));
    assert.ok(!opened.measures.text.includes('Chargement'), 'le pas attend que le témoin parte');
    assert.ok(!asked.includes('/stock'), 'le service réel ne reçoit rien');
    assert.ok(opened.durationMs < 4500, `le flux ouvert ne retient pas le pas : ${opened.durationMs} ms`);
    const click = await step({ pointer: { at: [0.25, 0.5] } });
    assert.ok(click.measures.text.includes('de 0.25 0.50 à 0.25 0.50'), click.measures.text.join('|'));
    const drag = await step({ pointer: { at: [0.25, 0.5], to: [0.5, 0.75] } });
    assert.ok(drag.measures.text.includes('de 0.25 0.50 à 0.50 0.75'), drag.measures.text.join('|'));
    assert.match((await step({ pointer: { at: [0.85, 0.08] } })).error ?? '', /recouvert : button « Zoom »/);
    assert.match((await step({ double: 'inconnu' })).error ?? '', /non déclarées ; jeux de doubles.json : stock en panne, réseau coupé, rupture/);
    await step({ double: 'rupture' });
    assert.ok((await step({ reload: true })).measures.text.includes('reste 9'));
    await step({ double: null });
    assert.ok((await step({ reload: true })).measures.text.includes('reste 1'));
    assert.ok(asked.includes('/stock'));
  } finally {
    await tab.close();
  }
});

test('un parcours se joue à son format, que la mesure d’affichage lui rend', async () => {
  assert.equal(validateAction({ viewport: { width: 390, height: 844, touch: true } }), true);
  assert.equal(validateAction({ viewport: { width: 100, height: 844 } }), false);
  assert.equal(describeBrowserAction({ viewport: { width: 844, height: 390, touch: true } }), "passer à l'écran 844 × 390, au doigt");
  const tab = await Tab.open(await browsers.get(false));
  const step = (action: BrowserAction) => tab.step({ action, contract, pool, server: coverage, screenWaitMs: 0 });
  const format = () => tab.page.evaluate(() => [innerWidth, innerHeight, matchMedia('(pointer: coarse)').matches]);
  try {
    assert.equal((await step({ viewport: { width: 390, height: 844, touch: true } })).outcome, 'done');
    await step({ goto: '/' });
    assert.deepEqual(await format(), [390, 844, true]);
    const { widths, error } = await tab.display(parseDisplayConfig({ version: 1, widths: [390, 1440], heights: { touch: 844, pointer: 900 }, touchBelow: 1024 }));
    assert.equal(error, undefined);
    assert.deepEqual(widths.map(({ width, touch }) => [width, touch]).sort(), [[1440, false], [390, true]]);
    assert.deepEqual(await format(), [390, 844, true]);
    assert.equal((await tab.shot()).width, 390);
    await step({ viewport: { width: 1440, height: 900 } });
    assert.deepEqual(await format(), [1440, 900, false]);
  } finally {
    await tab.close();
  }
});

test('une panne simulée n’est pas un échec du site ; une vraie panne au même pas le reste', async () => {
  const limits = { version: 1, consoleErrors: { max: 0 }, failedRequests: { minStatus: 400 }, requestsPerStep: { max: 100 }, latencyPerStepMs: { max: 60000 } } as const;
  const tab = await Tab.open(await browsers.get(false));
  const step = (action: BrowserAction) => tab.step({ action, contract, pool, server: coverage, screenWaitMs: 0 });
  try {
    for (const [double, shown] of [['stock en panne', 'panne 503'], ['réseau coupé', /^panne /]] as const) {
      await step({ double });
      const { measures, error } = await step({ goto: '/' });
      assert.ok(measures.text.some((line) => (typeof shown === 'string' ? line === shown : shown.test(line))), measures.text.join('|'));
      assert.equal(measures.network.find(({ path }) => path === '/stock')?.doubled, true);
      assert.deepEqual(checkInvariants(measures, limits), []);
      assert.equal(unreachableIn(measures, error), null);
    }
    await tab.page.evaluate(() => void setTimeout(() => void fetch('/casse'), 50));
    const broken = await step({ wait: { request: { method: 'GET', path: '/casse' } } });
    assert.deepEqual(checkInvariants(broken.measures, limits).map(({ kind, observed }) => [kind, observed]), [['failed-request', ['GET /casse → 503']]]);
  } finally {
    await tab.close();
  }
});
