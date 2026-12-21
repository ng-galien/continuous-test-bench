import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { Browsers, describeBrowserAction, handOverToWait, Tab } from '../src/browser.ts';
import { validateAction } from '../src/common.ts';
import { compareStep, type NetworkEntry } from '../src/compare.ts';
import type { Rules } from '../src/config.ts';
import { sourceOfAction } from '../src/playwright-projection.ts';

/**
 * Pas d'attente : une page enregistre la partie 600 ms après un clic (minuterie), puis affiche « Partie enregistrée » et
 * retire « Chargement ». Le pas `wait` rend dès que les critères sont remplis, garde la requête attendue, et nomme le
 * critère manquant à son plafond.
 */
const page = `<!doctype html><html lang="fr"><body><main><h1>2048</h1><button id="go">Jouer</button><button id="now">Jouer vite</button><p id="busy">Chargement</p><p id="out"></p></main><script>
const save = (ms) => () => setTimeout(() => fetch('/api/apps/2048/state?t=' + Date.now()).then((r) => r.json()).then(() => {
  document.getElementById('busy')?.remove();
  document.getElementById('out').textContent = 'Partie enregistrée';
}), ms);
document.getElementById('go').onclick = save(600);
document.getElementById('now').onclick = save(0);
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

const rules: Rules = { version: 1, volatile: [{ name: 'horodatage', pattern: 't=\\d+', measures: ['network'] }], budgets: { requests: { ratio: 10, absolute: 100 }, latencyMs: { ratio: 100, absolute: 100000 }, pageHeight: { ratio: 10, absolute: 10000 } } };
const saveRequest: NetworkEntry = { method: 'GET', path: '/api/apps/2048/state?t=1', status: 200, type: 'fetch', durationMs: 5 };

test('une requête de minuterie que le wait attend lui revient, qu elle arrive au pas précédent, entre les deux ou pendant le wait', async (t) => {
  const waitAction = { wait: { request: { method: 'GET', path: '/api/apps/2048/state', status: 200 }, maxMs: 3000 } };
  for (const arrival of ['au pas précédent', 'entre les deux pas', 'pendant le wait'] as const) {
    const tab = await Tab.open(await browsers.get(false));
    t.after(() => tab.close());
    const contract = { name: 'essai', dir: '/tmp', baseUrl: origin, health: '/', sources: [], coverage: {} } as never;
    const act = (action: object, handedOver: NetworkEntry[] = []) => tab.step({ action: action as never, contract, pool, server: coverage, variables: {}, screenWaitMs: 0, handedOver });
    await act({ goto: '/' });
    const answered = new Promise<void>((resolve) => (saved = resolve));
    const click = await act({ click: { role: 'button', name: arrival === 'au pas précédent' ? 'Jouer vite' : 'Jouer' } });
    const api = (n: NetworkEntry[]) => n.filter((e) => e.path.startsWith('/api/'));
    assert.equal(api(click.measures.network).length, arrival === 'au pas précédent' ? 1 : 0, `${arrival} : ${JSON.stringify(click.measures.network)}`);
    if (arrival === 'entre les deux pas') await answered;
    // Référence : le clic sans requête, le wait avec la requête de la minuterie.
    const { kept, handed } = handOverToWait([], click.measures.network, waitAction, rules, {}, {});
    const clickReference = { ...click.measures, network: [] };
    click.measures.network = kept;
    const waited = await act(waitAction, handed);
    assert.equal(waited.outcome, 'done', `${arrival} : ${waited.error ?? ''}`);
    assert.deepEqual(api(waited.measures.network).map((n) => n.path.split('?')[0]), ['/api/apps/2048/state'], arrival);
    const waitReference = { ...waited.measures, network: [saveRequest] };
    assert.deepEqual(compareStep(clickReference, click.measures, rules, {}, {}).deviations, [], `${arrival} : pas précédent`);
    assert.deepEqual(compareStep(waitReference, waited.measures, rules, {}, {}).deviations, [], `${arrival} : wait`);
  }
});

test('une requête que la référence attend au pas précédent y reste ; seule une requête en plus revient au wait', () => {
  const waitAction = { wait: { request: { method: 'GET', path: '/api/apps/2048/state' } } };
  const other: NetworkEntry = { method: 'GET', path: '/api/apps/2048/scores', status: 200, type: 'fetch', durationMs: 5 };
  assert.deepEqual(handOverToWait([saveRequest], [saveRequest, other], waitAction, rules, {}, {}), { kept: [saveRequest, other], handed: [] });
  const second = { ...saveRequest, path: '/api/apps/2048/state?t=2' };
  assert.deepEqual(handOverToWait([saveRequest], [saveRequest, second], waitAction, rules, {}, {}), { kept: [saveRequest], handed: [second] });
  assert.deepEqual(handOverToWait([], [saveRequest], { click: { role: 'button', name: 'Jouer' } }, rules, {}, {}).handed, [], 'sans wait suivant, rien ne part');
});
