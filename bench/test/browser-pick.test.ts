import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { Browsers, describeBrowserAction, Tab } from '../src/browser.ts';
import { validateAction } from '../src/common.ts';
import { parseTargets } from '../src/targets.ts';

/** Deux cibles de même nom : dans un dialogue modal ouvert, celle du dialogue ; ailleurs, par rang ou par conteneur nommé. */
const page = `<!doctype html><html lang="fr"><body><main><h1>Échanges</h1>
<article aria-label="Note de Bob"><p>Bonjour</p><button onclick="out('bob')">Delete message</button></article>
<article aria-label="Note d'Alice"><p>Salut</p><button onclick="out('alice')">Delete message</button></article>
<button onclick="out('fond')">Fermer</button><p id="out">rien</p></main>
<div role="dialog" aria-modal="true" aria-label="Partager"><button onclick="out('dialogue')">Fermer</button></div>
<script>function out(v) { document.getElementById('out').textContent = 'supprimé ' + v; }</script></body></html>`;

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

test('une cible se choisit dans le dialogue modal, par rang ou par conteneur ; une ambiguïté restante dit comment viser', async (t) => {
  assert.equal(validateAction({ click: { role: 'button', name: 'Delete message', nth: 2 } }), true);
  assert.equal(validateAction({ click: { role: 'button', name: 'Delete message', within: { role: 'article', name: 'Note de Bob' } } }), true);
  assert.equal(validateAction({ click: { role: 'button', name: 'x', nth: 0 } }), false);
  assert.equal(describeBrowserAction({ click: { role: 'button', name: 'Delete message', nth: 2 } }), 'cliquer sur button « Delete message » (n° 2)');
  const tab = await Tab.open(await browsers.get(false));
  t.after(() => tab.close());
  const contract = { name: 'essai', dir: '/tmp', baseUrl: origin, health: '/', sources: [], coverage: {} } as never;
  const act = (action: object) => tab.step({ action: action as never, contract, pool, server: coverage, variables: {}, screenWaitMs: 0, actionTimeoutMs: 1500 });
  const shown = (step: Awaited<ReturnType<typeof act>>) => step.measures.aria.find((l) => l.includes('supprimé') || l.includes('rien'));
  await act({ goto: '/' });
  const modal = await act({ click: { role: 'button', name: 'Fermer' } });
  assert.equal(modal.outcome, 'done', modal.error ?? '');
  assert.match(shown(modal) ?? '', /supprimé dialogue/);
  const ambiguous = await act({ click: { role: 'button', name: 'Delete message' } });
  assert.equal(ambiguous.outcome, 'failed');
  assert.match(ambiguous.error ?? '', /2 cibles de ce nom : précisez "nth" \(1 à 2/);
  const second = await act({ click: { role: 'button', name: 'Delete message', nth: 2 } });
  assert.match(shown(second) ?? '', /supprimé alice/);
  const bob = await act({ click: { role: 'button', name: 'Delete message', within: { role: 'article', name: 'Note de Bob' } } });
  assert.match(shown(bob) ?? '', /supprimé bob/);
  const targets = parseTargets(bob.measures.aria).filter((x) => x.name === 'Delete message');
  assert.deepEqual(targets.map((x) => x.action), [{ click: { role: 'button', name: 'Delete message', nth: 1 } }, { click: { role: 'button', name: 'Delete message', nth: 2 } }]);
});
