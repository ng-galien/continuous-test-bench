import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { Browsers, describeBrowserAction, Tab } from '../src/browser.ts';
import { validateAction } from '../src/common.ts';
import { sourceOfAction } from '../src/playwright-projection.ts';

/**
 * Pas d'attente : une page enregistre la partie 600 ms après un clic (minuterie), puis affiche « Partie enregistrée » et
 * retire « Chargement ». Le pas `wait` rend dès que les critères sont remplis, garde la requête attendue, et nomme le
 * critère manquant à son plafond.
 */
const page = `<!doctype html><html lang="fr"><body><main><h1>2048</h1><button id="go">Jouer</button><p id="busy">Chargement</p><p id="out"></p></main><script>
document.getElementById('go').onclick = () => setTimeout(() => fetch('/api/apps/2048/state?t=' + Date.now()).then((r) => r.json()).then(() => {
  document.getElementById('busy').remove();
  document.getElementById('out').textContent = 'Partie enregistrée';
}), 600);
</script></body></html>`;

let saved: () => void = () => {};
let server: http.Server;
let origin: string;
const browsers = new Browsers();
const pool = { query: async () => ({ rows: [{ n: 0 }] }) } as never;
const coverage = { hold: async () => {}, release: async () => [] } as never;

before(async () => {
  server = http.createServer((req, res) => {
    if (req.url?.startsWith('/api/apps/2048/state')) {
      res.setHeader('content-type', 'application/json');
      res.on('finish', () => setImmediate(saved));
      return res.end('{"score":4}');
    }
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

const wait = { wait: { request: { method: 'GET', path: '/api/apps/2048/state', status: 200 }, visible: { text: 'Partie enregistrée' }, gone: { text: 'Chargement' }, maxMs: 5000 } };

test('la forme wait est validée, décrite et projetée', () => {
  assert.equal(validateAction(wait), true);
  assert.equal(validateAction({ wait: { maxMs: 1000 } }), false);
  assert.equal(validateAction({ wait: { visible: { role: 'button' } } }), false);
  assert.equal(describeBrowserAction(wait as never), 'attendre GET /api/apps/2048/state → 200 et texte « Partie enregistrée » visible et texte « Chargement » disparu (5 s au plus)');
  assert.match(sourceOfAction(wait as never, origin, 'value'), /^Promise\.all\(\[page\.waitForResponse\(.*waitFor\(\{ state: 'visible', timeout: 5000 \}\).*waitFor\(\{ state: 'hidden', timeout: 5000 \}\)\]\)$/);
});

test('un pas wait rend quand la requête de la minuterie est répondue et l état installé ; la requête lui appartient', async (t) => {
  const tab = await Tab.open(await browsers.get(false));
  t.after(() => tab.close());
  const contract = { name: 'essai', dir: '/tmp', baseUrl: origin, health: '/', sources: [], coverage: {} } as never;
  const act = (action: object) => tab.step({ action: action as never, contract, pool, server: coverage, variables: {}, screenWaitMs: 0 });
  await act({ goto: '/' });
  const click = await act({ click: { role: 'button', name: 'Jouer' } });
  assert.equal(click.measures.network.filter((n) => n.path.startsWith('/api/')).length, 0, JSON.stringify(click.measures.network));
  const waited = await act(wait);
  assert.equal(waited.outcome, 'done', waited.error ?? '');
  assert.ok(waited.durationMs < 4000, `pas de ${waited.durationMs} ms`);
  assert.deepEqual(waited.measures.network.map((n) => [n.method, n.path.split('?')[0], n.status]), [['GET', '/api/apps/2048/state', 200]]);
  assert.ok(waited.measures.aria.some((l) => l.includes('Partie enregistrée')));
  const missed = await act({ wait: { visible: { role: 'button', name: 'Rejouer' }, gone: { text: '2048' }, maxMs: 300 } });
  assert.equal(missed.outcome, 'failed');
  assert.match(missed.error ?? '', /^attente non satisfaite après 300 ms : button « Rejouer » visible, texte « 2048 » disparu/);
});

test('un pas wait prend la requête de minuterie finie entre deux pas, pendant que l agent choisit le pas suivant', async (t) => {
  const tab = await Tab.open(await browsers.get(false));
  t.after(() => tab.close());
  const contract = { name: 'essai', dir: '/tmp', baseUrl: origin, health: '/', sources: [], coverage: {} } as never;
  const act = (action: object) => tab.step({ action: action as never, contract, pool, server: coverage, variables: {}, screenWaitMs: 0 });
  await act({ goto: '/' });
  const answered = new Promise<void>((resolve) => (saved = resolve));
  const click = await act({ click: { role: 'button', name: 'Jouer' } });
  assert.equal(click.measures.network.filter((n) => n.path.startsWith('/api/')).length, 0);
  await answered;
  await tab.observe();
  const waited = await act({ wait: { request: { method: 'GET', path: '/api/apps/2048/state', status: 200 }, maxMs: 2000 } });
  assert.equal(waited.outcome, 'done', waited.error ?? '');
  assert.deepEqual(waited.measures.network.map((n) => n.path.split('?')[0]), ['/api/apps/2048/state']);
  const again = await act({ wait: { request: { method: 'GET', path: '/api/apps/2048/state' }, maxMs: 300 } });
  assert.equal(again.outcome, 'failed', 'une requête déjà comptée par un pas ne compte pas deux fois');
});
