import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { Browsers, Tab } from '../src/browser.ts';
import { parseDisplayConfig } from '../src/display/config.ts';

/**
 * Pas qui met la page en plein écran : la mesure d'affichage aux autres largeurs sort du plein écran avant de
 * redimensionner, puis y remet la page ; le pas reste enregistrable et la page du parcours inchangée.
 */
const page = `<!doctype html><html lang="fr"><body><main id="jeu"><h1>Jeu</h1><button id="fs">Plein écran</button></main><script>
const button = document.getElementById('fs');
button.onclick = () => (document.fullscreenElement ? document.exitFullscreen() : document.getElementById('jeu').requestFullscreen());
document.addEventListener('fullscreenchange', () => (button.textContent = document.fullscreenElement ? 'Quitter le plein écran' : 'Plein écran'));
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

for (const measure of ['inline', 'apart'] as const) {
  test(`mesure ${measure === 'apart' ? 'sur sa propre page' : 'sur la page du parcours'} après un pas qui met la page en plein écran`, async (t) => {
    const tab = await Tab.open(await browsers.get(false));
    t.after(() => tab.close());
    const contract = { name: 'essai', dir: '/tmp', baseUrl: origin, health: '/', sources: [], coverage: {} } as never;
    const act = (action: object) => tab.step({ action: action as never, contract, pool, server: coverage, variables: {}, screenWaitMs: 0 });
    await act({ goto: '/' });
    const full = await act({ click: { role: 'button', name: 'Plein écran' } });
    assert.equal(full.outcome, 'done', full.error ?? '');
    assert.equal(await tab.page.evaluate(() => document.fullscreenElement !== null), true, 'page en plein écran après le pas');
    const config = parseDisplayConfig({ version: 1, widths: [390, 1280], heights: { touch: 800, pointer: 800 }, touchBelow: 600, rules: {}, exceptions: [], ...(measure === 'apart' ? { measure } : {}) });
    const result = await tab.display(config);
    assert.equal(result.error, undefined, JSON.stringify(result.findings.filter((f) => f.element === 'page')));
    assert.deepEqual(result.widths.map((w) => w.width), [390, 1280]);
    assert.equal(await tab.page.evaluate(() => document.fullscreenElement !== null), true, 'page remise en plein écran après la mesure');
    const next = await act({ click: { role: 'button', name: 'Quitter le plein écran' } });
    assert.equal(next.outcome, 'done', next.error ?? '');
  });
}
