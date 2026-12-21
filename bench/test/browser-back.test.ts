import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { Browsers, describeBrowserAction, Tab } from '../src/browser.ts';
import { validateAction } from '../src/common.ts';

/** Retour et avance du navigateur : une page à une seule adresse (pushState) rend son état au popstate. */
const page = `<!doctype html><html lang="fr"><body><main><h1 id="t">Magasin</h1><button id="d">Détail</button></main><script>
const show = () => { document.getElementById('t').textContent = location.pathname === '/detail' ? 'Détail du jeu' : 'Magasin'; };
document.getElementById('d').onclick = () => { history.pushState({}, '', '/detail'); show(); };
addEventListener('popstate', show);
show();
</script></body></html>`;

let server: http.Server;
let origin: string;
const browsers = new Browsers();
const pool = { query: async () => ({ rows: [{ n: 0 }] }) } as never;
const coverage = { hold: async () => {}, release: async () => [] } as never;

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

test('back et forward jouent le retour et l avance du navigateur, popstate compris', async (t) => {
  assert.equal(validateAction({ back: true }), true);
  assert.equal(validateAction({ forward: true }), true);
  assert.equal(validateAction({ back: false }), false);
  assert.equal(describeBrowserAction({ back: true }), 'revenir en arrière (navigateur)');
  const tab = await Tab.open(await browsers.get(false));
  t.after(() => tab.close());
  const contract = { name: 'essai', dir: '/tmp', baseUrl: origin, health: '/', sources: [], coverage: {} } as never;
  const act = (action: object) => tab.step({ action: action as never, contract, pool, server: coverage, variables: {}, screenWaitMs: 0 });
  const first = await act({ back: true });
  assert.equal(first.outcome, 'failed');
  assert.match(first.error ?? '', /retour impossible/);
  await act({ goto: '/' });
  await act({ click: { role: 'button', name: 'Détail' } });
  const back = await act({ back: true });
  assert.equal(back.outcome, 'done', back.error ?? '');
  assert.equal(new URL(back.measures.url).pathname, '/');
  assert.ok(back.measures.aria.some((l) => l.includes('heading "Magasin"')), back.measures.aria.join('\n'));
  const forward = await act({ forward: true });
  assert.equal(forward.outcome, 'done', forward.error ?? '');
  assert.ok(forward.measures.aria.some((l) => l.includes('heading "Détail du jeu"')), forward.measures.aria.join('\n'));
});
