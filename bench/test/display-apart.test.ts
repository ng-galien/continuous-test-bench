import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import type { Duplex } from 'node:stream';
import { ariaDifference, Browsers, Tab, type BrowserAction } from '../src/browser.ts';
import { parseDisplayConfig } from '../src/display/config.ts';

/**
 * Application qui change d'état sous 960 px sans le restaurer (panneau remis sur Documents, écrit en localStorage),
 * crée un document par POST et reçoit le nombre de documents par WebSocket. `/?keep` garde son panneau à toute largeur.
 */
const page = `<!doctype html><html lang="fr"><body><main><h1>App</h1><p id="count">0 document</p>
<nav><button id="d">Documents</button><button id="x">Exchanges</button><button id="c">Créer</button></nav>
<aside id="p"></aside><ul id="l"></ul></main><script>
const keep = location.search === '?keep';
let panel = localStorage.getItem('panel') || 'Documents';
const mq = matchMedia('(max-width: 959px)');
const render = () => { const a = document.getElementById('p'); a.setAttribute('aria-label', panel); a.innerHTML = panel === 'Exchanges' ? '<button>Write a message</button>' : '<p>docs</p>'; document.querySelector('nav').hidden = mq.matches; };
const set = (p) => { panel = p; localStorage.setItem('panel', p); render(); };
mq.addEventListener('change', () => { if (mq.matches && !keep) set('Documents'); else render(); });
addEventListener('storage', (e) => { if (e.key === 'panel') { panel = e.newValue; render(); } });
const list = async () => { const j = await (await fetch('/api/docs')).json(); document.getElementById('l').innerHTML = j.map((d) => '<li>' + d + '</li>').join(''); };
const ws = new WebSocket('ws://' + location.host + '/ws');
ws.addEventListener('open', () => ws.send('hello'));
ws.addEventListener('message', (e) => { document.getElementById('count').textContent = e.data + ' document'; });
document.getElementById('d').onclick = () => set('Documents');
document.getElementById('x').onclick = () => set('Exchanges');
document.getElementById('c').onclick = async () => { await fetch('/api/docs', { method: 'POST' }); await list(); };
render(); list();
</script></body></html>`;

const frame = (text: string) => Buffer.concat([Buffer.from([0x81, Buffer.byteLength(text)]), Buffer.from(text)]);

let server: http.Server;
let origin: string;
const sockets: Duplex[] = [];
const browsers = new Browsers();
let docs: string[] = [];
let posts = 0;
let framesFromPages = 0;

const pool = { query: async () => ({ rows: [{ n: 0 }] }) } as any;
const coverage = { hold: async () => {}, release: async () => [] } as any;
const contract = () => ({ name: 'essai', dir: '/nulle-part', baseUrl: origin, health: '/', sources: [], coverage: {} }) as any;
const base = { version: 1, heights: { touch: 800, pointer: 800 }, touchBelow: 600, rules: {}, exceptions: [] };
const threeWidths = { ...base, widths: [390, 768, 1280] };

before(async () => {
  server = http.createServer((req, res) => {
    if (req.url === '/' || req.url === '/?keep') {
      res.setHeader('content-type', 'text/html; charset=utf-8');
      return res.end(page);
    }
    res.setHeader('content-type', 'application/json');
    if (req.method === 'POST') {
      posts++;
      docs.push(`doc${docs.length}`);
      for (const s of sockets) s.write(frame(String(docs.length)));
      return res.end(JSON.stringify({ id: docs.at(-1) }));
    }
    res.end(JSON.stringify(docs));
  });
  server.on('upgrade', (req, socket) => {
    sockets.push(socket);
    const accept = crypto.createHash('sha1').update(`${req.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    socket.on('data', () => framesFromPages++);
    socket.on('error', () => {});
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});

after(async () => {
  await browsers.close();
  for (const s of sockets) s.destroy();
  server.close();
});

const open = async (t: { after: (fn: () => Promise<void>) => void }) => {
  docs = [];
  posts = 0;
  framesFromPages = 0;
  const tab = await Tab.open(await browsers.get(false));
  t.after(() => tab.close());
  return tab;
};
const act = async (tab: Tab, action: BrowserAction) => {
  const step = await tab.step({ action, contract: contract(), pool, server: coverage, variables: {} });
  assert.equal(step.error, null, JSON.stringify(action));
  return step;
};
const click = (name: string): BrowserAction => ({ click: { role: 'button', name } });
const panel = async (tab: Tab) => (await tab.measure()).aria.find((l) => l.includes('complementary'))?.trim();

test('par défaut, une mesure qui fait perdre son état à la page du parcours est un défaut display-measure qui demande la mesure à part', async (t) => {
  const tab = await open(t);
  await act(tab, { goto: '/' });
  await act(tab, click('Exchanges'));
  const res = await tab.display(parseDisplayConfig(threeWidths));
  const measure = res.findings.filter((f) => f.rule === 'display-measure');
  assert.equal(measure.length, 1, JSON.stringify(res.findings));
  assert.match(measure[0]!.value, /disparu : .*complementary "Exchanges"/);
  assert.match(measure[0]!.expected, /"measure": "apart"/);
  // Le pas de la mesure où l'état a changé : la première largeur mesurée, 390 px sous 960 px, que le défaut porte.
  assert.match(measure[0]!.detail ?? '', /^état changé à la largeur 390 px tactile \(pas 1 sur 3 de la mesure\) : .*états ARIA/);
  assert.equal(measure[0]!.width, 390);
  assert.ok(res.error);
});

test('à part, la page du parcours garde son état, une écriture n est pas rejouée et les trames reçues sont rendues à la page de mesure', async (t) => {
  const tab = await open(t);
  const config = parseDisplayConfig({ ...threeWidths, measure: 'apart' });
  await act(tab, { goto: '/' });
  await act(tab, click('Exchanges'));
  let res = await tab.display(config);
  assert.deepEqual(res.findings.filter((f) => f.rule === 'display-measure'), []);
  assert.deepEqual(res.widths.map((w) => `${w.width} ${w.touch}`), ['390 true', '768 false', '1280 false']);
  assert.equal(await panel(tab), '- complementary "Exchanges":');
  await act(tab, click('Créer'));
  res = await tab.display(config);
  assert.deepEqual(res.findings.filter((f) => f.rule === 'display-measure'), []);
  await act(tab, click('Créer'));
  res = await tab.display(config);
  // Deux POST et deux documents : la page de mesure, reconstruite à chaque pas depuis le premier, n'en a envoyé aucun.
  assert.deepEqual(res.findings.filter((f) => f.rule === 'display-measure'), []);
  assert.equal(posts, 2);
  assert.deepEqual(docs, ['doc0', 'doc1']);
  // Le « hello » de la page du parcours seulement : les trames de la page de mesure ne partent pas.
  assert.equal(framesFromPages, 1);
  const shown = (await tab.measure()).text;
  assert.ok(shown.includes('2 document'), shown.join(' | '));
  await act(tab, click('Write a message'));
});

test('une page de mesure changée par la mesure est reconstruite pendant le pas suivant : la mesure suivante ne rejoue que ce pas', async (t) => {
  const tab = await open(t);
  const config = parseDisplayConfig({ ...threeWidths, measure: 'apart' });
  await act(tab, { goto: '/' });
  await act(tab, click('Exchanges'));
  const first = await tab.display(config);
  assert.deepEqual(first.findings.filter((f) => f.rule === 'display-measure'), []);
  assert.deepEqual({ opened: first.apart!.opened, replayed: first.apart!.replayed }, { opened: 1, replayed: 2 });
  for (const name of ['Documents', 'Exchanges', 'Documents']) {
    await act(tab, click(name));
    const res = await tab.display(config);
    assert.deepEqual(res.findings.filter((f) => f.rule === 'display-measure'), [], name);
    // La mesure a remis le panneau de la page de mesure sur Documents ; la page reconstruite pendant le pas l'attendait.
    assert.deepEqual({ opened: res.apart!.opened, replayed: res.apart!.replayed }, { opened: 0, replayed: 1 }, name);
  }
  assert.equal(posts, 0);
  assert.equal(framesFromPages, 1);
});

test('l écart de deux arbres d accessibilité nomme les lignes propres à chacun', () => {
  assert.equal(ariaDifference(['- a', '- b'], ['- a', '- b'], 'avant', 'après'), '');
  assert.equal(ariaDifference(['- a', '- complementary "Exchanges"'], ['- a', '- complementary "Documents"'], 'disparu', 'apparu'), 'disparu : - complementary "Exchanges" · apparu : - complementary "Documents"');
  assert.equal(ariaDifference(['- a', '- b'], ['- b', '- a'], 'disparu', 'apparu'), 'mêmes éléments dans un autre ordre');
});

test('le pas où l état change : une largeur, le retour à la largeur de départ, ou aucun', async () => {
  const { firstChange } = await import('../src/browser.ts');
  const start: [string, string, string, string, string] = ['/a', 'T', 'body', 'button#m:false', ''];
  const at = (width: number, step: number, restored?: true) => ({ width, touch: false, step, of: 2, ...(restored ? { restored } : {}) });
  assert.equal(firstChange(start, [{ at: at(768, 1), print: start }, { at: at(1100, 0, true), print: ['/a', 'T', 'body', 'button#m:true', ''] }])?.text, 'état changé au retour à la largeur de départ 1100 px : états ARIA');
  assert.equal(firstChange(start, [{ at: at(768, 1), print: ['/b', 'T', 'body', 'button#m:false', ''] }])?.text, 'état changé à la largeur 768 px (pas 1 sur 2 de la mesure) : adresse');
  assert.equal(firstChange(start, [{ at: at(768, 1), print: start }]), null);
});
