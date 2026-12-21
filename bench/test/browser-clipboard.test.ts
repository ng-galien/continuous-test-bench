import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { Browsers, Tab } from '../src/browser.ts';

/** Bouton « Copier » : navigator.clipboard accordé, la page confirme la copie et relit le presse-papiers. */
const page = `<!doctype html><html lang="fr"><body><main><button id="c">Copier le lien</button><p id="out">rien</p></main><script>
document.getElementById('c').onclick = async () => {
  try {
    await navigator.clipboard.writeText('https://exemple/partage/42');
    document.getElementById('out').textContent = 'copié : ' + (await navigator.clipboard.readText());
  } catch (e) { document.getElementById('out').textContent = 'refusé'; }
};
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

test('la page d un rejeu écrit et lit le presse-papiers', async (t) => {
  const tab = await Tab.open(await browsers.get(false));
  t.after(() => tab.close());
  const contract = { name: 'essai', dir: '/tmp', baseUrl: origin, health: '/', sources: [], coverage: {} } as never;
  const act = (action: object) => tab.step({ action: action as never, contract, pool, server: coverage, variables: {}, screenWaitMs: 0 });
  await act({ goto: '/' });
  const copied = await act({ click: { role: 'button', name: 'Copier le lien' } });
  assert.ok(copied.measures.aria.some((l) => l.includes('copié : https://exemple/partage/42')), copied.measures.aria.join('\n'));
});
