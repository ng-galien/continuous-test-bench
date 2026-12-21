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
  server = http.createServer((req, res) => {
    res.setHeader('content-type', 'text/html; charset=utf-8');
    res.end(req.url === '/menu' ? menu : page);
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

/**
 * Menu ouvert en plein écran : le libellé « Quitter plein écran » d'un bouton du menu passe sur deux lignes. Un libellé de
 * commande n'est pas du contenu : la hauteur avant le contenu se mesure comme hors plein écran, où le libellé tient sur une ligne.
 */
const menu = `<!doctype html><html lang="fr"><body style="margin:0;font:16px sans-serif"><div style="height:60px"><button id="m">Menu</button></div>
<div id="sheet" hidden style="position:absolute;top:0;left:300px;width:420px;padding:12px;background:#eee">
<button style="width:100%;height:50px">Reprendre</button><button style="width:100%;height:50px">Retour</button>
<div style="display:flex;gap:8px;margin-top:60px"><button style="width:130px;height:110px">Partager</button><button id="fs" style="width:130px;height:110px"><span id="fsl">Plein écran</span></button></div></div>
<main style="margin-top:900px"><p>Placez les chiffres de 1 à 9 dans chaque ligne, chaque colonne et chaque bloc de la grille.</p></main><script>
document.getElementById('m').onclick = () => (document.getElementById('sheet').hidden = false);
document.getElementById('fs').onclick = () => (document.fullscreenElement ? document.exitFullscreen() : document.documentElement.requestFullscreen());
document.addEventListener('fullscreenchange', () => (document.getElementById('fsl').textContent = document.fullscreenElement ? 'Quitter le plein écran du jeu' : 'Plein écran'));
</script></body></html>`;

test('menu ouvert en plein écran : un libellé de bouton sur deux lignes n’est pas le premier contenu', async (t) => {
  const tab = await Tab.open(await browsers.get(false));
  t.after(() => tab.close());
  const contract = { name: 'essai', dir: '/tmp', baseUrl: origin, health: '/', sources: [], coverage: {} } as never;
  const act = (action: object) => tab.step({ action: action as never, contract, pool, server: coverage, variables: {}, screenWaitMs: 0 });
  await act({ goto: '/menu' });
  await act({ click: { role: 'button', name: 'Menu' } });
  await act({ click: { role: 'button', name: 'Plein écran' } });
  assert.equal(await tab.page.evaluate(() => document.fullscreenElement !== null), true);
  const config = parseDisplayConfig({
    version: 1, widths: [390, 1100], heights: { touch: 800, pointer: 800 }, touchBelow: 600, exceptions: [],
    rules: { 'chrome-height': { enabled: true, params: { maximum: 25, fullWidthRow: 0.6, content: 'p, ul, ol, table, img, dl, form, canvas, iframe' } } },
  });
  const result = await tab.display(config);
  assert.deepEqual(result.findings.filter((f) => f.rule === 'chrome-height'), []);
});
