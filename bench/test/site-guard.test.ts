import assert from 'node:assert/strict';
import http from 'node:http';
import { after, before, test } from 'node:test';
import { Browsers, Tab } from '../src/browser.ts';
import { compareStep, checkInvariants, type Measures } from '../src/compare.ts';
import { initScriptsOf, type Contract, type Rules } from '../src/config.ts';
import { withoutLiving } from '../src/living.ts';
import { markVisit, visitWaitMs } from '../src/site/pace.ts';
import { refusalOf, sitePolicy } from '../src/site/policy.ts';
import { allowsPath, openRobots, parseRobots } from '../src/site/robots.ts';

const page = `<!doctype html><html lang="fr"><title>Essai</title><body><h1>Essai</h1>
<button id="write">Écrire</button><button id="like">Aimer</button><a href="/prive/x">Privé</a><a href="/libre" target="_blank">Libre</a>
<form action="/envoi"><input name="q" aria-label="Recherche"><button>Envoyer</button></form><p id="out"></p><script>
const post = (path) => () => fetch(path, { method: 'POST' }).then((r) => out.textContent = 'reçu ' + r.status, () => out.textContent = 'refusé');
document.getElementById('write').onclick = post('/api/avis');
document.getElementById('like').onclick = post('/api/aime');
</script></body></html>`;

let server: http.Server;
let origin = '';
const received: string[] = [];
const agents = new Set<string>();
const traced: string[] = [];
const browsers = new Browsers();
const pool = { query: async () => ({ rows: [{ n: 0 }] }) } as never;
const coverage = { hold: async () => {}, release: async () => [] } as never;

before(async () => {
  server = http.createServer((req, res) => {
    received.push(`${req.method} ${req.url}`);
    agents.add(req.headers['user-agent'] ?? '');
    if (req.headers.traceparent) traced.push(req.url ?? '');
    if (req.url === '/robots.txt') return res.end('User-agent: *\nDisallow: /prive\n');
    res.setHeader('content-type', 'text/html; charset=utf-8');
    res.end(page);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  origin = `http://127.0.0.1:${address.port}`;
});

after(async () => {
  await browsers.close();
  server.close();
});

const contractOf = (): Contract => ({ name: 'essai', dir: '/tmp', file: 'bench/contract.json', baseUrl: origin, health: '/robots.txt', coverage: {}, sources: [], site: { pageDelayMs: 1000, allowWrites: [{ method: 'POST', path: '/api/aime' }] }, rules: '', invariants: '' });

test('robots.txt : consignes de tous, règle la plus longue, plans du site', () => {
  const robots = parseRobots('User-agent: autre\nDisallow: /\n\nUser-agent: *\nDisallow: /prive\nAllow: /prive/ouvert$\nSitemap: https://site.test/plan.xml');
  assert.equal(allowsPath(robots, '/prive/x'), false);
  assert.equal(allowsPath(robots, '/prive/ouvert'), true);
  assert.equal(allowsPath(robots, '/'), true);
  assert.deepEqual(robots.sitemaps, ['https://site.test/plan.xml']);
});

test('vers le site, seules les lectures et les écritures admises au contrat partent', () => {
  const policy = sitePolicy('https://site.test', { allowWrites: [{ method: 'POST', path: '/api/aime' }] }, openRobots);
  const asked = { url: 'https://site.test/api/avis', document: false, form: false };
  assert.equal(refusalOf({ ...asked, method: 'GET' }, policy), null);
  for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) assert.match(refusalOf({ ...asked, method }, policy) ?? '', /écriture refusée/);
  assert.equal(refusalOf({ ...asked, method: 'POST', url: 'https://site.test/api/aime' }, policy), null);
  assert.match(refusalOf({ ...asked, method: 'GET', document: true, form: true }, policy) ?? '', /formulaire/);
});

test('deux pages d’une même origine sont écartées du délai du contrat', () => {
  markVisit('https://rythme.test', 1000);
  assert.equal(visitWaitMs('https://rythme.test', 2000, 1500), 1500);
  assert.equal(visitWaitMs('https://rythme.test', 2000, 3000), 0);
  assert.equal(visitWaitMs('https://autre.test', 2000, 1500), 0);
});

test('dans la page : écriture, formulaire et page fermée par robots.txt n’atteignent jamais le site', async () => {
  const contract = contractOf();
  const tab = await Tab.open(await browsers.get(false), [], initScriptsOf(contract));
  const step = (action: Parameters<Tab['step']>[0]['action']) => tab.step({ action, contract, pool, server: coverage, screenWaitMs: 0 });
  try {
    const first = await step({ goto: '/' });
    assert.equal(first.outcome, 'done', first.error ?? '');
    assert.equal(typeof first.measures.vitals?.cls, 'number');
    const write = await step({ click: { role: 'button', name: 'Écrire' } });
    assert.match(write.warnings?.join() ?? '', /écriture refusée : POST \/api\/avis/);
    assert.ok(write.measures.text.some((line) => line.includes('refusé')));
    const like = await step({ click: { role: 'button', name: 'Aimer' } });
    assert.ok(like.measures.text.some((line) => line.includes('reçu 200')));
    const popup = await step({ click: { role: 'link', name: 'Libre' } });
    const form = await step({ click: { role: 'button', name: 'Envoyer' } });
    // La fermeture peut n'être connue qu'au pas suivant.
    assert.match([...(popup.warnings ?? []), ...(form.warnings ?? [])].join(), /fenêtre refermée/);
    await step({ goto: '/' });
    await step({ click: { role: 'link', name: 'Privé' } });
  } finally {
    await tab.close();
  }
  assert.deepEqual(received.filter((line) => /avis|envoi|prive/.test(line)), []);
  assert.ok(received.includes('POST /api/aime'));
  assert.deepEqual(traced, []);
  assert.match([...agents].join(), /Chrome/);
});

const rules: Rules = {
  version: 1,
  volatile: [
    { name: 'repères', pattern: 'button "Repère', measures: ['aria'], whole: true },
    { name: 'tuiles', pattern: '^/tuiles/', measures: ['network'], whole: true },
  ],
  budgets: { requests: { ratio: 0, absolute: 0 }, latencyMs: { ratio: 9, absolute: 9000 }, pageHeight: { ratio: 1, absolute: 100 } },
};
const measures = (over: Partial<Measures>): Measures => ({ url: '/', aria: [], text: [], pageHeight: 800, network: [], console: [], durationMs: 5, ...over });
const request = (path: string, status = 200) => ({ method: 'GET', path, status, type: 'image', durationMs: 1 });

test('une règle whole écarte la ligne et ses descendants, la requête, et le dit', () => {
  assert.deepEqual(withoutLiving(['- main:', '  - button "Repère A":', '    - img', '  - text: fin'], 'aria', rules).kept, ['- main:', '  - text: fin']);
  const reference = measures({ aria: ['- main:', '  - button "Repère A"'], network: [request('/tuiles/1')] });
  const observed = measures({ aria: ['- main:'], network: [request('/tuiles/2', 404), request('/tuiles/3')] });
  const compared = compareStep(reference, observed, rules, {}, {});
  assert.deepEqual(compared.deviations, []);
  assert.deepEqual(compared.volatileIgnored.map((v) => v.rules[0]), ['repères']);
});

test('une requête en échec hors d’une règle reste une faute', () => {
  const invariants = { version: 1, consoleErrors: { max: 0 }, failedRequests: { minStatus: 400 }, requestsPerStep: { max: 9 }, latencyPerStepMs: { max: 9000 } };
  assert.deepEqual(checkInvariants(measures({ network: [request('/image', 404)] }), invariants).map((b) => b.kind), ['failed-request']);
  assert.deepEqual(checkInvariants(measures({ network: [{ ...request('/tuiles/1', 404), living: true }] }), invariants), []);
});
