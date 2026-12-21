import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { benignAbort, Browsers, Tab } from '../src/browser.ts';

/**
 * Requêtes dont le serveur a rendu la réponse, que la page ne lit pas jusqu'au bout : appel d'enregistrement d'une
 * préférence (réponse avec un ou plusieurs Set-Cookie, corps jamais lu, appel abandonné par la page à son délai), et
 * télémétrie keepalive envoyée au départ d'une page. Aucune n'est comptée en échec ; le pas n'attend pas l'abandon.
 */
const page = `<!doctype html><html lang="fr"><body><main><h1>Préférences</h1>
<button id="one">Daylight theme</button><button id="many">FR</button><button id="leave">Quitter</button><p id="out">rien</p></main><script>
window.kept = [];
const send = (path, keepalive) => fetch(path, { method: 'POST', keepalive, signal: AbortSignal.timeout(4000), headers: { 'content-type': 'application/json' }, body: '{"theme":"light"}' })
  .then((r) => { window.kept.push(r); document.getElementById('out').textContent = 'enregistré · ' + document.cookie; });
document.getElementById('one').onclick = () => send('/api/me/preferences', false);
document.getElementById('many').onclick = () => send('/api/me/preferences?many=1', true);
document.getElementById('leave').onclick = () => {
  fetch('/api/events', { method: 'POST', keepalive: true, headers: { 'content-type': 'application/json' }, body: '{"event":"quit"}' }).catch(() => {});
  location.href = '/suite';
};
</script></body></html>`;

let server: http.Server;
let origin: string;
let events = 0;
const browsers = new Browsers();
const pool = { query: async () => ({ rows: [{ n: 0 }] }) } as any;
const coverage = { hold: async () => {}, release: async () => [] } as any;
const contract = () => ({ name: 'essai', dir: '/tmp', baseUrl: origin, health: '/', sources: [], coverage: {} }) as any;

before(async () => {
  server = http.createServer((req, res) => {
    if (req.url === '/api/events') {
      events++;
      req.resume();
      // Réponse rendue après le départ de la page : le navigateur poursuit la requête hors de la page.
      req.on('end', () => setTimeout(() => res.end('{"ok":true}'), 300));
      return;
    }
    if (req.method === 'POST') {
      req.resume();
      req.on('end', () => {
        const many = req.url?.includes('many');
        res.setHeader('content-type', 'application/json');
        res.setHeader('set-cookie', many ? ['theme=light; Path=/; Max-Age=31536000; SameSite=Lax; Secure', 'lang=fr; Path=/; SameSite=Lax', 'sid=s2; Path=/; HttpOnly; SameSite=Lax'] : ['theme=light; Path=/; Max-Age=31536000; SameSite=Lax; Secure']);
        res.end('{"ok":true,"preferred_theme":"light"}');
      });
      return;
    }
    res.setHeader('content-type', 'text/html; charset=utf-8');
    res.end(req.url === '/suite' ? '<!doctype html><html lang="fr"><body><h1>Suite</h1></body></html>' : page);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});

after(async () => {
  await browsers.close();
  server.close();
});

const open = async (t: { after: (fn: () => Promise<void>) => void }) => {
  const tab = await Tab.open(await browsers.get(false), [{ name: 'sid', value: 's1', domain: '127.0.0.1', path: '/', expires: -1, httpOnly: true, sameSite: 'Lax' }]);
  t.after(() => tab.close());
  const act = (action: object) => tab.step({ action: action as never, contract: contract(), pool, server: coverage, variables: {}, screenWaitMs: 0 });
  await act({ goto: '/' });
  return act;
};

for (const [name, button, cookie] of [
  ['un Set-Cookie', 'Daylight theme', 'theme=light'],
  ['plusieurs Set-Cookie (keepalive)', 'FR', 'theme=light; lang=fr'],
] as const) {
  test(`une réponse reçue avec ${name}, corps jamais lu par la page, n'est pas un échec et le pas ne l'attend pas`, async (t) => {
    const act = await open(t);
    const step = await act({ click: { role: 'button', name: button } });
    assert.equal(step.outcome, 'done', step.error ?? '');
    const post = step.measures.network.find((n) => n.method === 'POST');
    assert.equal(post?.status, 200, JSON.stringify(step.measures.network));
    assert.equal(post?.failure, undefined);
    assert.ok(step.durationMs < 3000, `pas de ${step.durationMs} ms`);
    assert.ok(step.measures.aria.some((l) => l.includes(`enregistré · ${cookie}`)), step.measures.aria.join('\n'));
  });
}

test('une requête keepalive émise au départ de la page est reconnue partie avec la page, pas en échec', async (t) => {
  const act = await open(t);
  events = 0;
  const step = await act({ click: { role: 'button', name: 'Quitter' } });
  assert.equal(step.outcome, 'done', step.error ?? '');
  const sent = step.measures.network.find((n) => n.path === '/api/events');
  assert.ok(sent, JSON.stringify(step.measures.network));
  assert.equal(sent.failure, undefined, JSON.stringify(sent));
  assert.equal(events, 1);
});

test('seul un abandon après réception du corps ou départ de la page est bénin', () => {
  assert.equal(benignAbort('net::ERR_ABORTED', { bodyReceived: true, departedDuring: false }), 'body-received');
  assert.equal(benignAbort('net::ERR_ABORTED', { bodyReceived: false, departedDuring: true }), 'page-departed');
  assert.equal(benignAbort('net::ERR_ABORTED', { bodyReceived: false, departedDuring: false }), null);
  assert.equal(benignAbort('net::ERR_CONNECTION_REFUSED', { bodyReceived: false, departedDuring: true }), null);
});
