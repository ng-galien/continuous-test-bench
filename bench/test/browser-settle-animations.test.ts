import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { Browsers, Tab } from '../src/browser.ts';
import { parseDisplayConfig } from '../src/display/config.ts';

/**
 * Relevé d'un pas après les animations : un panneau qui s'ouvre en 300 ms (dans la page et dans une racine d'ombre)
 * est relevé à sa taille finale, sur la page du parcours, sur la page de mesure à part et à chaque largeur ; un
 * indicateur qui tourne sans fin ne fait pas attendre le plafond.
 */
const page = `<!doctype html><html lang="fr"><head><style>
body { margin: 0; font: 16px sans-serif; }
button, input { font: inherit; min-height: 44px; min-width: 44px; }
main { display: flex; flex-wrap: wrap; gap: 8px; }
#panel { width: 0; overflow: hidden; white-space: nowrap; transition: width 300ms ease-out; display: flex; flex-direction: column; gap: 4px; }
body.open #panel { width: 306px; }
@media (max-width: 500px) { body.open #panel { width: 150px; } }
.spin { width: 12px; height: 12px; border: 2px solid #444; animation: spin 1s linear infinite; }
@keyframes spin { to { transform: rotate(360deg); } }
</style></head><body><main><button id="open">Collections</button><div class="spin" aria-hidden="true"></div>
<aside id="panel" aria-label="Collections"><input aria-label="Search collections" placeholder="Search collections…"><button>New collection</button><span>ctb-col-essai</span></aside>
<div id="host"></div></main><script>
const root = document.getElementById('host').attachShadow({ mode: 'open' });
root.innerHTML = '<style>.s { width: 0; overflow: hidden; transition: width 300ms ease-out; } .s.on { width: 100px; }</style><div class="s">Ombre</div>';
document.getElementById('open').onclick = () => requestAnimationFrame(() => {
  document.body.classList.add('open');
  root.querySelector('.s').classList.add('on');
});
</script></body></html>`;

let server: http.Server;
let origin: string;
const browsers = new Browsers();
const pool = { query: async () => ({ rows: [{ n: 0 }] }) } as any;
const coverage = { hold: async () => {}, release: async () => [] } as any;
const contract = () => ({ name: 'essai', dir: '/nulle-part', baseUrl: origin, health: '/', sources: [], coverage: {} }) as any;
const base = { version: 1, heights: { touch: 800, pointer: 800 }, touchBelow: 600, rules: {}, exceptions: [] };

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

const open = async (t: { after: (fn: () => Promise<void>) => void }) => {
  const tab = await Tab.open(await browsers.get(false));
  t.after(() => tab.close());
  await tab.step({ action: { goto: '/' }, contract: contract(), pool, server: coverage, variables: {}, screenWaitMs: 0 });
  return tab;
};
const clickCollections = (tab: Tab) => tab.step({ action: { click: { role: 'button', name: 'Collections' } }, contract: contract(), pool, server: coverage, variables: {}, screenWaitMs: 0 });
const widths = (tab: Tab) =>
  tab.surface().evaluate(() => ({ panel: document.getElementById('panel')!.getBoundingClientRect().width, shadow: document.getElementById('host')!.shadowRoot!.querySelector('.s')!.getBoundingClientRect().width }), undefined);

test('le pas qui ouvre un panneau animé est relevé à sa taille finale, racine d ombre comprise, sans attendre l indicateur infini', async (t) => {
  const tab = await open(t);
  const step = await clickCollections(tab);
  assert.equal(step.error, null);
  assert.deepEqual(await widths(tab), { panel: 306, shadow: 100 });
  assert.equal(step.measures.settle!.capped, false, JSON.stringify(step.measures.settle));
  assert.ok(step.measures.settle!.renderingMs >= 150, JSON.stringify(step.measures.settle));
  assert.ok(step.durationMs < 1500, `pas de ${step.durationMs} ms`);
});

test('à part, la page de mesure est relevée une fois le panneau ouvert : aucun défaut, attente comptée', async (t) => {
  const tab = await open(t);
  await clickCollections(tab);
  const res = await tab.display(parseDisplayConfig({ ...base, widths: [1100], measure: 'apart' }));
  assert.deepEqual(res.findings.map((f) => `${f.rule} ${f.label} ${f.value}`), []);
  assert.equal(res.settle!.capped, false);
  // La page de mesure vient de rejouer le clic : son panneau s'ouvrait encore.
  assert.ok(res.settle!.renderingMs >= 150, JSON.stringify(res.settle));
});

test('chaque largeur est relevée une fois ses transitions finies ; l indicateur infini ne fait pas attendre', async (t) => {
  const tab = await open(t);
  const idle = await tab.display(parseDisplayConfig({ ...base, widths: [1100] }));
  assert.equal(idle.settle!.capped, false);
  assert.ok(idle.settle!.renderingMs < 300, JSON.stringify(idle.settle));
  await clickCollections(tab);
  const res = await tab.display(parseDisplayConfig({ ...base, widths: [390, 1100] }));
  assert.deepEqual(res.findings.map((f) => `${f.rule} ${f.width} ${f.label} ${f.value}`), []);
  assert.equal(res.settle!.capped, false);
  // 306 → 150 px à 390 px, puis 150 → 306 px au retour : deux transitions de 300 ms attendues.
  assert.ok(res.settle!.renderingMs >= 450, JSON.stringify(res.settle));
  assert.deepEqual(await widths(tab), { panel: 306, shadow: 100 });
});
