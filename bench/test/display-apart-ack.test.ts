import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import type { Duplex } from 'node:stream';
import { Browsers, Tab, type BrowserAction } from '../src/browser.ts';
import { parseDisplayConfig } from '../src/display/config.ts';
import { correlate, rewrite } from '../src/ws-correlation.ts';

/**
 * Application dont le formulaire ne se ferme qu'à l'accusé du serveur reçu par WebSocket, accusé qui porte l'identifiant
 * tiré par la page pour son écriture : la page de mesure, qui n'envoie rien au serveur, doit recevoir l'accusé à son identifiant.
 */
const page = `<!doctype html><html lang="fr"><body><main><h1>Notes</h1><button id="w">Écrire</button><div id="forms"></div><ul id="l"></ul></main><script>
const ws = new WebSocket('ws://' + location.host + '/ws');
const pending = new Map();
ws.addEventListener('message', (e) => {
  const m = JSON.parse(e.data);
  const form = pending.get(m.requestId);
  if (!form) return;
  pending.delete(m.requestId);
  form.remove();
  document.getElementById('l').insertAdjacentHTML('beforeend', '<li>' + m.id + '</li>');
});
document.getElementById('w').onclick = () => {
  const form = document.createElement('form');
  form.setAttribute('aria-label', 'Message');
  form.innerHTML = '<button type="button" class="s">Envoyer</button><button type="button" class="a">Annuler</button>';
  form.querySelector('.s').onclick = () => {
    const requestId = Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2);
    pending.set(requestId, form);
    ws.send(JSON.stringify({ type: 'create', requestId, text: 'bonjour' }));
  };
  form.querySelector('.a').onclick = () => form.remove();
  document.getElementById('forms').append(form);
};
</script></body></html>`;

const frame = (text: string) => Buffer.concat([Buffer.from([0x81, Buffer.byteLength(text)]), Buffer.from(text)]);
/** Trame texte masquée d'un client, charge utile de moins de 126 octets. */
const unmask = (data: Buffer) => {
  const len = data[1]! & 0x7f;
  const mask = data.subarray(2, 6);
  return Buffer.from(data.subarray(6, 6 + len).map((b, i) => b ^ mask[i % 4]!)).toString();
};

let server: http.Server;
let origin: string;
const sockets: Duplex[] = [];
const browsers = new Browsers();
let creates = 0;

const pool = { query: async () => ({ rows: [{ n: 0 }] }) } as any;
const coverage = { hold: async () => {}, release: async () => [] } as any;
const contract = () => ({ name: 'essai', dir: '/nulle-part', baseUrl: origin, health: '/', sources: [], coverage: {} }) as any;
const config = parseDisplayConfig({ version: 1, widths: [390, 1280], heights: { touch: 800, pointer: 800 }, touchBelow: 600, rules: {}, exceptions: [], measure: 'apart' });

before(async () => {
  server = http.createServer((_req, res) => {
    res.setHeader('content-type', 'text/html; charset=utf-8');
    res.end(page);
  });
  server.on('upgrade', (req, socket) => {
    sockets.push(socket);
    const accept = crypto.createHash('sha1').update(`${req.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    socket.on('data', (data: Buffer) => {
      if ((data[0]! & 0x0f) !== 1) return;
      const m = JSON.parse(unmask(data)) as { requestId: string };
      creates++;
      socket.write(frame(JSON.stringify({ type: 'ack', requestId: m.requestId, id: `note${creates}` })));
    });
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

const act = async (tab: Tab, action: BrowserAction) => {
  const step = await tab.step({ action, contract: contract(), pool, server: coverage, variables: {} });
  assert.equal(step.error, null, JSON.stringify(action));
  return step;
};
const click = (name: string): BrowserAction => ({ click: { role: 'button', name } });

test('à part, un formulaire fermé par l accusé WebSocket de son écriture l est aussi sur la page de mesure, sans écriture envoyée au serveur', async (t) => {
  const tab = await Tab.open(await browsers.get(false));
  t.after(() => tab.close());
  await act(tab, { goto: '/' });
  await act(tab, click('Écrire'));
  await act(tab, click('Envoyer'));
  await act(tab, click('Écrire'));
  // Sur la page de mesure, un formulaire resté ouvert ferait deux boutons « Annuler » au pas suivant.
  await act(tab, click('Annuler'));
  const res = await tab.display(config);
  assert.deepEqual(res.findings.filter((f) => f.rule === 'display-measure'), []);
  assert.equal(res.error, undefined);
  assert.equal(creates, 1, 'seule la page du parcours a écrit');
});

test('les identifiants de deux écritures de même rang se correspondent, et l accusé reçu prend celui de la page de mesure', () => {
  const ids = new Map<string, string>();
  correlate(ids, '{"type":"create","requestId":"aaaa1111","text":"bonjour","ts":1}', '{"type":"create","requestId":"bbbb2222","text":"bonjour","ts":2}');
  assert.deepEqual([...ids], [['aaaa1111', 'bbbb2222']]);
  assert.equal(rewrite(ids, '{"type":"ack","requestId":"aaaa1111"}'), '{"type":"ack","requestId":"bbbb2222"}');
  correlate(ids, 'create aaaa3333 x', 'create bbbb4444 x');
  assert.equal(rewrite(ids, 'ack aaaa3333'), 'ack bbbb4444');
  const bin = Buffer.from('aaaa1111');
  assert.equal(rewrite(ids, bin), bin);
});
