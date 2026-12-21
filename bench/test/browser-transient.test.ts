import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type pg from 'pg';
import { Browsers, Tab } from '../src/browser.ts';
import { compareStep } from '../src/compare.ts';
import type { Contract, Rules } from '../src/config.ts';
import { parseDisplayConfig } from '../src/display/config.ts';
import { displayMeasureRule } from '../src/display/sweep.ts';
import type { ServerCoverage } from '../src/inspector.ts';

/**
 * Notification qui se retire seule (display.json transientSelectors) : son texte est relevé dès son apparition, la zone
 * est hors de l'arbre et du texte comparés, et le pas attend qu'elle parte avant la mesure d'affichage.
 */

const page = `<!doctype html><html lang="fr"><head><meta name="viewport" content="width=device-width"><style>
body{margin:0;font:16px sans-serif} main{padding:16px} button{min-height:44px;min-width:44px}
#toasts{position:fixed;top:8px;right:8px}
</style></head><body><main><h1>Notes</h1><button id="create">Créer une note</button><button id="stay">Notification qui reste</button><p id="clock">Medium 00:00</p></main>
<script>
function toast(text, ms) {
  let region = document.getElementById('toasts');
  if (!region) { region = document.createElement('div'); region.id = 'toasts'; region.setAttribute('role', 'region'); region.setAttribute('aria-label', 'Notifications'); document.body.appendChild(region); }
  const t = document.createElement('div');
  t.setAttribute('role', 'status');
  const span = document.createElement('span');
  t.appendChild(span);
  const close = document.createElement('button');
  close.setAttribute('aria-label', 'Fermer');
  close.innerHTML = '<svg aria-hidden="true" width="14" height="14"></svg>';
  t.appendChild(close);
  region.appendChild(t);
  // Le texte arrive après l'insertion, comme dans un rendu en deux temps.
  setTimeout(() => { span.textContent = text; }, 20);
  if (ms) setTimeout(() => { t.remove(); if (!region.childElementCount) region.remove(); }, ms);
}
document.getElementById('create').addEventListener('click', () => toast('Note créée', 600));
document.getElementById('stay').addEventListener('click', () => toast('Erreur durable', 0));
let n = 0;
if (location.search === '?clock') setInterval(() => { n++; document.getElementById('clock').textContent = 'Medium 00:' + String(n).padStart(2, '0'); }, 50);
</script></body></html>`;

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctb-transient-'));
const displayFile = path.join(dir, 'display.json');
const displayRaw = { version: 1, widths: [390, 1100], heights: { touch: 844, pointer: 800 }, touchBelow: 768, transientSelectors: ['#toasts'], transientWaitMs: 3000 };
fs.writeFileSync(displayFile, JSON.stringify(displayRaw));
const display = parseDisplayConfig(displayRaw);

let server: http.Server;
let contract: Contract;
const browsers = new Browsers();
let tab: Tab;
const pool = { query: async () => ({ rows: [{ n: 0 }] }) } as unknown as pg.Pool;
const coverage = { hold: async () => {}, release: async () => [] } as unknown as ServerCoverage;

before(async () => {
  server = http.createServer((_req, res) => {
    res.setHeader('content-type', 'text/html; charset=utf-8');
    res.end(page);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  contract = { name: 'essai', dir, baseUrl: origin, health: '/', sources: [], coverage: {}, display: displayFile } as unknown as Contract;
  tab = await Tab.open(await browsers.get(false));
});

after(async () => {
  await tab.close();
  await browsers.close();
  server.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

const step = (action: object) => tab.step({ action: action as never, contract, pool, server: coverage, variables: {} });

async function createNote() {
  await step({ goto: '/' });
  const created = await step({ click: { role: 'button', name: 'Créer une note' } });
  const measured = await tab.display(display);
  return { created, measured };
}

test('le texte de la notification est relevé, la zone est hors de l arbre comparé et partie avant la mesure, deux rejeux identiques', async () => {
  const first = await createNote();
  const second = await createNote();
  for (const { created, measured } of [first, second]) {
    assert.deepEqual(created.measures.transient, ['Note créée']);
    assert.ok(!created.measures.aria.some((l) => /Notifications|Note créée|Fermer/.test(l)), created.measures.aria.join('\n'));
    assert.ok(!created.measures.text.includes('Note créée'), created.measures.text.join('\n'));
    const settle = created.measures.settle!;
    assert.ok((settle.transientMs ?? 0) > 0 && !settle.transientCapped, JSON.stringify(settle));
    assert.equal(await tab.page.locator('#toasts').count(), 0);
    assert.deepEqual(measured.findings.filter((f) => f.rule === displayMeasureRule), []);
  }
  assert.deepEqual(first.created.measures.aria, second.created.measures.aria);
  assert.deepEqual(first.created.measures.text, second.created.measures.text);
  const rules: Rules = { version: 1, volatile: [], budgets: { requests: {}, latencyMs: {}, pageHeight: {} } as Rules['budgets'] };
  const same = compareStep(first.created.measures, second.created.measures, rules, {}, {});
  assert.deepEqual(same.deviations.filter((d) => ['aria', 'text', 'transient'].includes(d.measure)), []);
  const missing = compareStep(first.created.measures, { ...second.created.measures, transient: [] }, rules, {}, {});
  assert.deepEqual(missing.deviations.filter((d) => d.measure === 'transient').map((d) => d.kind), ['removed']);
});

test('une notification qui ne part pas arrête l attente à son plafond, dit dans le pas', async () => {
  await step({ goto: '/' });
  const stayed = await step({ click: { role: 'button', name: 'Notification qui reste' } });
  assert.deepEqual(stayed.measures.transient, ['Erreur durable']);
  assert.equal(stayed.measures.settle?.transientCapped, true);
  assert.ok((stayed.measures.settle?.transientMs ?? 0) >= 3000, JSON.stringify(stayed.measures.settle));
});

test('la vérification de la mesure d affichage applique les règles volatiles du projet', async () => {
  await tab.page.goto(`${contract.baseUrl}/?clock`);
  const config = parseDisplayConfig({ version: 1, widths: [390, 1100], heights: { touch: 844, pointer: 800 }, touchBelow: 768 });
  const rules: Rules = { version: 1, volatile: [{ name: 'game-clock', pattern: '\\d\\d:\\d\\d', measures: ['aria', 'text'] }], budgets: { requests: {}, latencyMs: {}, pageHeight: {} } as Rules['budgets'] };
  const withRules = await tab.display(config, rules);
  assert.deepEqual(withRules.findings.filter((f) => f.rule === displayMeasureRule), []);
  // Témoin : sans la règle, le chronomètre change l'arbre pendant la mesure.
  const without = await tab.display(config);
  assert.equal(without.findings.filter((f) => f.rule === displayMeasureRule).length, 1);
});

test('à part, la notification rejouée par la page de mesure est masquée pendant la mesure, sans attendre qu elle parte', async () => {
  const apart = await Tab.open(await browsers.get(false));
  try {
    const on = (action: object) => apart.step({ action: action as never, contract, pool, server: coverage, variables: {} });
    await on({ goto: '/' });
    await on({ click: { role: 'button', name: 'Notification qui reste' } });
    const measured = await apart.display(parseDisplayConfig({ ...displayRaw, measure: 'apart' }));
    assert.deepEqual(measured.findings.filter((f) => f.rule === displayMeasureRule), []);
    assert.ok(measured.apart, 'mesure faite à part');
    // La notification ne part jamais : attendue sur la page de mesure, elle aurait retenu la mesure jusqu'à son plafond (3 s).
    assert.ok(measured.durationMs < 3000, `mesure à part de ${measured.durationMs} ms`);
  } finally {
    await apart.close();
  }
});
