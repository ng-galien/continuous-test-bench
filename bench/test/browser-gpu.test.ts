import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type pg from 'pg';
import { Browsers, Tab } from '../src/browser.ts';
import type { Contract } from '../src/config.ts';
import { parseDisplayConfig } from '../src/display/config.ts';
import type { StepOptions } from '../src/driver.ts';
import { contractSchema } from '../src/settings/contract.ts';

/** Projet aux pages dessinées sur la carte graphique : navigateur à part, page animée sans fin pilotable et mesurée. */

const page = `<!doctype html><html lang="fr"><body><main><button id="go">Départ</button><p id="time">00:00.00</p><canvas width="64" height="64"></canvas></main><script>
const paint = document.querySelector('canvas').getContext('2d');
const draw = (now) => {
  paint.fillStyle = 'hsl(' + (now % 360) + ' 80% 50%)';
  paint.fillRect(0, 0, 64, 64);
  document.getElementById('time').textContent = '00:' + (now / 1000).toFixed(2).padStart(5, '0');
  requestAnimationFrame(draw);
};
requestAnimationFrame(draw);
document.getElementById('go').onclick = () => { document.getElementById('go').textContent = 'En course'; };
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
  const address = server.address();
  origin = `http://127.0.0.1:${address && typeof address === 'object' ? address.port : 0}`;
});

after(async () => {
  await browsers.close();
  server.close();
});

test('le contrat accepte browser.gpu sans script initial et refuse une valeur qui n est pas un booléen', () => {
  const gpuOf = (gpu: unknown) => contractSchema.shape.browser.safeParse({ gpu });
  assert.equal(gpuOf(true).success, true);
  assert.equal(gpuOf('oui').success, false);
});

test('un navigateur par usage : celui de la carte graphique est à part, et deux demandes simultanées le partagent', async () => {
  const [gpu, again, ordinary] = await Promise.all([browsers.get(false, true), browsers.get(false, true), browsers.get(false)]);
  assert.equal(gpu, again);
  assert.notEqual(gpu, ordinary);
});

test('une page animée sans fin se clique et se mesure malgré son chronomètre, couverture relevée', async () => {
  const pool = { query: async () => ({ rows: [{ n: 0 }] }) } as unknown as pg.Pool;
  const coverage = { hold: async () => {}, release: async () => [] } as unknown as StepOptions['server'];
  const contract = { name: 'essai', dir: '/nulle-part', baseUrl: origin, health: '/', sources: [], coverage: {}, browser: { gpu: true } } as unknown as Contract;
  const tab = await Tab.open(await browsers.get(false, true));
  const step = (action: StepOptions['action']) => tab.step({ action, contract, pool, server: coverage, variables: {}, screenWaitMs: 20000 });
  try {
    await step({ goto: '/' });
    const started = Date.now();
    const clicked = await step({ click: { role: 'button', name: 'Départ' } });
    assert.equal(clicked.error, null);
    assert.ok(Date.now() - started < 15000, `${Date.now() - started} ms`);
    assert.ok(clicked.measures.text.includes('En course'), clicked.measures.text.join(' | '));
    const display = await tab.display(parseDisplayConfig({ version: 1, widths: [390, 1100], heights: { touch: 800, pointer: 800 }, touchBelow: 600, rules: {}, exceptions: [] }));
    assert.equal(display.error, undefined);
    assert.equal(display.apart, undefined);
    // Le pas a déjà relevé sa couverture : une image de plus fait rejouer le script de la page.
    await tab.page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
    const taken: { result: { url: string }[] } = await tab.cdp.send('Profiler.takePreciseCoverage');
    assert.ok(taken.result.some((script) => script.url.startsWith(origin)), 'aucun script mesuré');
  } finally {
    await tab.close();
  }
});
