import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import type pg from 'pg';
import { Browsers, Tab } from '../src/browser.ts';
import { pageScriptsOf, type Contract } from '../src/config.ts';
import { parseDisplayConfig } from '../src/display/config.ts';
import type { StepOptions } from '../src/driver.ts';
import { clockScript } from '../src/page-clock.ts';
import { contractSchema } from '../src/settings/contract.ts';

/** Horloge tenue par le banc : une course qui affiche des messages à des instants précis, éprouvée comme un parcours. */

const page = `<!doctype html><html lang="fr"><head><style>.pop{display:none}.pop.on{display:block}</style></head><body><main>
<button id="go">Départ</button><button id="push">Pousser</button><p id="time">0</p><p id="far">0</p><div id="pop" class="pop"></div></main><script>
const at = (id) => document.getElementById(id);
let racing = false, last = 0, time = 0, far = 0, pushing = false, hideAt = 0;
const say = (text) => { at('pop').textContent = text; at('pop').className = 'pop on'; hideAt = performance.now() + 3000; };
at('go').onclick = () => { racing = true; setTimeout(() => say('Partez'), 500); };
at('push').onpointerdown = () => { pushing = true; };
addEventListener('pointerup', () => { pushing = false; });
const tick = (now) => {
  requestAnimationFrame(tick);
  const dt = (now - last) / 1000;
  last = now;
  if (hideAt && performance.now() > hideAt) { at('pop').textContent = ''; at('pop').className = 'pop'; hideAt = 0; }
  if (!racing) return;
  time += dt;
  const before = far;
  far += dt * (pushing ? 30 : 10);
  if (before < 40 && far >= 40) say('Porte manquée');
  at('time').textContent = time.toFixed(3);
  at('far').textContent = far.toFixed(3);
};
requestAnimationFrame(tick);
</script></body></html>`;

let server: http.Server;
let origin: string;
const browsers = new Browsers();
const pool = { query: async () => ({ rows: [{ n: 0 }] }) } as unknown as pg.Pool;
const coverage = { hold: async () => {}, release: async () => [] } as unknown as StepOptions['server'];

const zones = { version: 1, widths: [390, 1100], heights: { touch: 800, pointer: 800 }, touchBelow: 600, transientSelectors: ['#pop'], rules: {}, exceptions: [] };
const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'ctb-horloge-'));
const zonesFile = path.join(folder, 'display.json');

before(async () => {
  fs.writeFileSync(zonesFile, JSON.stringify(zones));
  server = http.createServer((_req, res) => {
    res.setHeader('content-type', 'text/html; charset=utf-8');
    res.end(page);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const address = server.address();
  origin = `http://127.0.0.1:${address && typeof address === 'object' ? address.port : 0}`;
});

after(async () => {
  await browsers.close();
  server.close();
  fs.rmSync(folder, { recursive: true, force: true });
});

const display = (measure?: 'apart') => parseDisplayConfig({ ...zones, ...(measure ? { measure } : {}) });

const actions: StepOptions['action'][] = [
  { goto: '/' },
  { click: { role: 'button', name: 'Départ' } },
  { hold: { role: 'button', name: 'Pousser', ms: 1500 } },
  { wait: { visible: { text: '5' }, maxMs: 4000 } },
];

/** Joue le parcours, l'affichage mesuré à chaque pas ; `played` : durées de page d'une exécution précédente. */
async function play(measure: 'apart' | undefined, played: (number | undefined)[] = []) {
  const contract = { name: 'essai', dir: '/nulle-part', baseUrl: origin, health: '/', display: zonesFile, sources: [], coverage: {}, browser: { clock: 'stepped', gpu: true } } as unknown as Contract;
  const tab = await Tab.open(await browsers.get(false), [], pageScriptsOf(contract));
  const steps = [];
  const config = display(measure);
  try {
    for (const [i, action] of actions.entries()) {
      const step = await tab.step({ action, contract, pool, server: coverage, variables: {}, screenWaitMs: 3000, playedMs: played[i] });
      assert.equal(step.error, null);
      const before = await tab.page.locator('#time').innerText();
      const result = await tab.display(config);
      assert.equal(result.error, undefined);
      assert.deepEqual(result.findings.filter((f) => f.rule === 'display-measure'), []);
      assert.equal(await tab.page.locator('#time').innerText(), before, 'la page a avancé pendant la mesure');
      steps.push({ text: step.measures.text, transient: step.measures.transient, playedMs: step.measures.playedMs });
    }
  } finally {
    await tab.close();
  }
  return steps;
}

test('le contrat accepte browser.clock stepped seulement ; sans lui, aucun script d horloge', () => {
  assert.equal(contractSchema.shape.browser.safeParse({ clock: 'stepped' }).success, true);
  assert.equal(contractSchema.shape.browser.safeParse({ clock: true }).success, false);
  assert.deepEqual(pageScriptsOf({ dir: '/', browser: {} }), []);
  assert.deepEqual(pageScriptsOf({ dir: '/', browser: { clock: 'stepped' } }), [clockScript]);
});

test('page immobile pendant la mesure, et deux exécutions rendent le même écran au millième', async () => {
  const recorded = await play(undefined);
  assert.ok((recorded[2]?.playedMs ?? 0) >= 1500, JSON.stringify(recorded[2]));
  assert.ok(recorded.some((s) => s.transient?.includes('Porte manquée')), JSON.stringify(recorded));
  assert.deepEqual(await play(undefined, recorded.map((s) => s.playedMs)), recorded);
});

test('la page de mesure à part joue le même temps que la page du parcours', async () => {
  const [last] = (await play('apart')).slice(-1);
  assert.ok(last?.text.length);
});

test('minuteries, date et boucles d attente suivent l horloge tenue', async () => {
  const tab = await Tab.open(await browsers.get(false), [], [clockScript]);
  try {
    await tab.page.goto(origin + '/');
    const seen = await tab.page.evaluate(async () => {
      const order: string[] = [];
      setTimeout(() => order.push('200'), 200);
      setTimeout(() => {
        order.push('50');
        void Promise.resolve().then(() => order.push('promesse'));
      }, 50);
      setTimeout(() => order.push('50 bis'), 50);
      const each = setInterval(() => order.push('répété'), 90);
      clearTimeout(setTimeout(() => order.push('annulé'), 10));
      const from = performance.now();
      while (performance.now() < from + 5);
      const day = Date.now();
      const idle = [...order];
      await window.__ctbClock!.advance(13);
      clearInterval(each);
      return { order, idle, date: new Date() instanceof Date && typeof Date() === 'string', elapsed: Date.now() - day };
    });
    assert.deepEqual(seen.idle, []);
    assert.deepEqual(seen.order, ['50', 'promesse', '50 bis', 'répété', 'répété', '200']);
    assert.equal(seen.date, true);
    assert.ok(seen.elapsed >= 200 && seen.elapsed <= 225, String(seen.elapsed));
  } finally {
    await tab.close();
  }
});
