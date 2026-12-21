import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { Browsers, Tab } from '../src/browser.ts';

/**
 * Stabilisation d'un pas : une requête lancée par une tâche que la page joue après le clic, page occupée, est attendue
 * avec sa réponse ; un volet qui sort par une transition n'est pas mesuré à mi-course.
 */

const page = `<!doctype html><html lang="fr"><head><style>
.sheet { transition: transform 0.6s ease, visibility 0s linear 0.6s; }
body.open .sheet { transition: transform 0.6s ease, visibility 0s linear 0s; }
body:not(.open) .sheet { visibility: hidden; transform: translateY(100%); }
</style></head><body class="open"><main><button id="share">Partager</button><button id="close">Fermer</button></main>
<div class="sheet" id="sheet" role="dialog" aria-label="Spectateurs"><strong>Aucun spectateur</strong></div><div id="live"></div><script>
document.getElementById('share').onclick = () => setTimeout(() => {
  const t = Date.now(); while (Date.now() - t < 150);
  fetch('/api/live', { method: 'POST' }).then((r) => r.json()).then(() => { document.getElementById('live').textContent = 'En direct'; });
}, 0);
document.getElementById('close').onclick = () => { document.body.classList.remove('open'); document.getElementById('sheet').setAttribute('aria-hidden', 'true'); };
</script></body></html>`;

/** Cadres d'une autre origine que Chromium ne peint pas : l'un sous le bas de la page, l'autre caché. */
const framed = `<!doctype html><html lang="fr"><body><main><button>Valider</button><div style="height:3000px"></div>
<iframe title="Bas" sandbox="allow-scripts" srcdoc="<button>Dans le bas</button>"></iframe>
<iframe title="Caché" style="display:none" sandbox="allow-scripts" srcdoc="<button>Caché</button>"></iframe></main></body></html>`;

let server: http.Server;
let origin: string;
const browsers = new Browsers();
let tab: Tab;
const pool = { query: async () => ({ rows: [{ n: 0 }] }) } as any;
const coverage = { hold: async () => {}, release: async () => [] } as any;
const contract = () => ({ name: 'essai', dir: '/nulle-part', baseUrl: origin, health: '/', sources: [], coverage: {} }) as any;

before(async () => {
  server = http.createServer((req, res) => {
    if (req.url === '/') {
      res.setHeader('content-type', 'text/html; charset=utf-8');
      return res.end(page);
    }
    if (req.url === '/cadres') {
      res.setHeader('content-type', 'text/html; charset=utf-8');
      return res.end(framed);
    }
    setTimeout(() => {
      res.setHeader('content-type', 'application/json');
      res.end('{}');
    }, 200);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  tab = await Tab.open(await browsers.get(false));
});

after(async () => {
  await tab.close();
  await browsers.close();
  server.close();
});

const click = (name: string) => tab.step({ action: { click: { role: 'button', name } }, contract: contract(), pool, server: coverage, variables: {}, screenWaitMs: 0 });

test('une requête lancée par une tâche différée de la page occupée est attendue, et l écran mesuré après sa réponse', async () => {
  await tab.step({ action: { goto: '/' }, contract: contract(), pool, server: coverage, variables: {}, screenWaitMs: 0 });
  const step = await click('Partager');
  assert.deepEqual(step.measures.network.map((n) => `${n.method} ${n.path} ${n.status}`), ['POST /api/live 200']);
  assert.ok(step.measures.text.includes('En direct'), step.measures.text.join(' | '));
});

test('un volet qui sort par une transition est mesuré une fois sorti, dans l arbre comme dans le texte', async () => {
  await tab.step({ action: { goto: '/' }, contract: contract(), pool, server: coverage, variables: {}, screenWaitMs: 0 });
  const step = await click('Fermer');
  assert.ok(!step.measures.aria.some((l) => l.includes('dialog')), step.measures.aria.join('\n'));
  assert.ok(!step.measures.text.includes('Aucun spectateur'), step.measures.text.join(' | '));  // La transition de sortie est comptée dans l'attente de rendu du pas.
  assert.ok(step.measures.settle!.renderingMs > 0, JSON.stringify(step.measures.settle));
});

test('un cadre que Chromium ne peint pas ne retient pas le pas jusqu au plafond d attente', async () => {
  await tab.step({ action: { goto: '/cadres' }, contract: contract(), pool, server: coverage, variables: {}, screenWaitMs: 0 });
  const step = await click('Valider');
  assert.equal(step.error, null);
  assert.ok(step.durationMs < 1000, `pas de ${step.durationMs} ms`);
  assert.equal(step.measures.settle!.capped, false);
});
