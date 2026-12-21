import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { Browsers, Tab } from '../src/browser.ts';

/**
 * Réponse d'un appel de la page (fetch) qui porte un ou plusieurs Set-Cookie : la page la reçoit pendant le pas, le cookie
 * est posé, comme sans le banc.
 */
const page = `<!doctype html><html lang="fr"><body><main><h1>Préférences</h1>
<button id="one">Daylight theme</button><button id="many">FR</button><p id="out">rien</p></main><script>
const send = async (path) => {
  // Comme une page qui enregistre une préférence : la réponse n'est pas lue, l'appel est abandonné au bout de 3 s.
  const r = await fetch(path, { method: 'POST', keepalive: path.includes('many'), signal: AbortSignal.timeout(3000), headers: { 'content-type': 'application/json' }, body: '{"theme":"light"}' });
  document.getElementById('out').textContent = 'ok · ' + document.cookie;
};
document.getElementById('one').onclick = () => send('/api/me/preferences');
document.getElementById('many').onclick = () => send('/api/me/preferences?many=1');
</script></body></html>`;

let server: http.Server;
let origin: string;
const browsers = new Browsers();
const pool = { query: async () => ({ rows: [{ n: 0 }] }) } as any;
const coverage = { hold: async () => {}, release: async () => [] } as any;
const contract = () => ({ name: 'essai', dir: '/tmp', baseUrl: origin, health: '/', sources: [], coverage: {} }) as any;

before(async () => {
  server = http.createServer((req, res) => {
    if (req.method === 'POST') {
      req.resume();
      req.on('end', () => {
        const many = req.url?.includes('many');
        res.setHeader('content-type', 'application/json');
        res.setHeader('set-cookie', many ? ['theme=light; Path=/; SameSite=Lax', 'lang=fr; Path=/; SameSite=Lax', 'sid=s2; Path=/; HttpOnly; SameSite=Lax'] : ['theme=light; Path=/; SameSite=Lax']);
        res.end('{"saved":"ok"}');
      });
      return;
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

for (const [name, button, cookie] of [
  ['un Set-Cookie', 'Daylight theme', 'theme=light'],
  ['plusieurs Set-Cookie', 'FR', 'theme=light; lang=fr'],
] as const) {
  test(`un fetch dont la réponse porte ${name} reçoit sa réponse pendant le pas`, async (t) => {
    const tab = await Tab.open(await browsers.get(false), [{ name: 'sid', value: 's1', domain: '127.0.0.1', path: '/', expires: -1, httpOnly: true, sameSite: 'Lax' }]);
    t.after(() => tab.close());
    const act = (action: object) => tab.step({ action: action as never, contract: contract(), pool, server: coverage, variables: {}, screenWaitMs: 0 });
    await act({ goto: '/' });
    const step = await act({ click: { role: 'button', name: button } });
    assert.equal(step.outcome, 'done', step.error ?? '');
    const post = step.measures.network.find((n) => n.method === 'POST');
    assert.equal(post?.status, 200, JSON.stringify(step.measures.network));
    assert.equal(post?.failure, undefined);
    assert.ok(step.measures.aria.some((l) => l.includes(`ok · ${cookie}`)), step.measures.aria.join('\n'));
  });
}
