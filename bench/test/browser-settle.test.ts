import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import type { Duplex } from 'node:stream';
import { Browsers, Tab } from '../src/browser.ts';

/**
 * Pas d'un clic qui envoie une trame WebSocket : le serveur répond plus tard par une notification sur la socket, et la
 * page relit alors l'état. Le pas attend la réponse et range la relecture avec son statut, jamais 0.
 */

const page = `<!doctype html><html lang="fr"><body><main><h1>Partage</h1><button id="stop">Arrêter le partage</button></main><script>
const ws = new WebSocket('ws://' + location.host + '/ws');
document.getElementById('stop').addEventListener('click', () => ws.send('stop'));
ws.addEventListener('message', () => { fetch('/api/state'); fetch('/api/store'); });
</script></body></html>`;

/** Trame texte non masquée du serveur. */
const frame = (text: string) => Buffer.concat([Buffer.from([0x81, Buffer.byteLength(text)]), Buffer.from(text)]);

let server: http.Server;
let origin: string;
const sockets: Duplex[] = [];
const browsers = new Browsers();
let tab: Tab;

before(async () => {
  server = http.createServer((req, res) => {
    if (req.url === '/') {
      res.setHeader('content-type', 'text/html; charset=utf-8');
      return res.end(page);
    }
    // Sous charge : la relecture répond lentement.
    setTimeout(() => {
      res.setHeader('content-type', 'application/json');
      res.end('{"ok":true}');
    }, 300);
  });
  server.on('upgrade', (req, socket) => {
    sockets.push(socket);
    const accept = crypto.createHash('sha1').update(`${req.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    // Toute trame reçue de la page : la notification part bien après le délai de calme du banc.
    socket.on('data', () => setTimeout(() => socket.write(frame('{"t":"notify"}')), 400));
    socket.on('error', () => {});
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  tab = await Tab.open(await browsers.get(false));
});

after(async () => {
  await tab.close();
  await browsers.close();
  for (const s of sockets) s.destroy();
  server.close();
});

test('une trame WebSocket compte comme activité et une requête en vol à la clôture du pas n est jamais rangée avec le statut 0', async () => {
  const pool = { query: async () => ({ rows: [{ n: 0 }] }) } as any;
  const coverage = { hold: async () => {}, release: async () => [] } as any;
  const contract = { name: 'essai', dir: '/nulle-part', baseUrl: origin, health: '/', sources: [], coverage: {} } as any;
  await tab.step({ action: { goto: '/' }, contract, pool, server: coverage, variables: {} });
  // Au rejeu, l'écran attendu est déjà là : rien d'autre que la stabilisation ne retient la clôture du pas.
  const step = await tab.step({ action: { click: { role: 'button', name: 'Arrêter le partage' } }, contract, pool, server: coverage, variables: {}, expectScreen: () => true });
  const reads = step.measures.network.filter((n) => n.path.startsWith('/api/'));
  assert.deepEqual(reads.map((n) => `${n.method} ${n.path} ${n.status}`).sort(), ['GET /api/state 200', 'GET /api/store 200']);
  assert.ok(step.measures.network.every((n) => n.status !== 0 || n.failure), JSON.stringify(step.measures.network));
  // Le pas garde son attente : le calme du réseau attend la notification (400 ms) et la relecture (300 ms).
  const settle = step.measures.settle!;
  assert.ok(settle.networkMs >= 600, JSON.stringify(settle));
  assert.ok(settle.renderingMs >= 0 && settle.capped === false, JSON.stringify(settle));
});
