import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { Browsers, renamedOnly, Tab } from '../src/browser.ts';
import { parseDisplayConfig } from '../src/display/config.ts';

/**
 * Libellé passager : « Copié ! » revient seul à « Copier » pendant la mesure d'affichage (ici au premier redimensionnement,
 * comme une minuterie qui finit pendant une mesure ralentie). La mesure est dite non concluante, sans défaut. Un élément
 * qui disparaît pendant la mesure reste un défaut.
 */
const page = (onResize: string) => `<!doctype html><html lang="fr"><body><main><h1>Jeton</h1>
<button id="a">Copier le jeton</button><button id="b">Copier le JSON</button><button id="c">Fermer</button></main><script>
const a = document.getElementById('a');
a.onclick = () => { a.textContent = 'Copié !'; addEventListener('resize', () => setTimeout(() => { ${onResize} }, 20), { once: true }); };
</script></body></html>`;

let server: http.Server;
let origin: string;
const browsers = new Browsers();
const pool = { query: async () => ({ rows: [{ n: 0 }] }) } as never;
const coverage = { hold: async () => {}, release: async () => [] } as never;

before(async () => {
  server = http.createServer((req, res) => {
    res.setHeader('content-type', 'text/html; charset=utf-8');
    res.end(page(req.url === '/ferme' ? "document.getElementById('c').remove();" : "a.textContent = 'Copier le jeton';"));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});

after(async () => {
  await browsers.close();
  server.close();
});

test('renamedOnly : seuls des noms de même rôle et mêmes attributs changés', () => {
  assert.deepEqual(renamedOnly(['- main:', '  - button "Copié !"', '  - button "Copié !"'], ['- main:', '  - button "Copier le jeton"', '  - button "Copier le JSON"']), [
    'button « Copié ! » → « Copier le jeton »',
    'button « Copié ! » → « Copier le JSON »',
  ]);
  assert.deepEqual(renamedOnly(['- button "A"', '- button "B"'], ['- button "A"']), []);
  assert.deepEqual(renamedOnly(['- button "A" [pressed]'], ['- button "B"']), []);
  assert.deepEqual(renamedOnly(['- button "A"'], ['- link "B"']), []);
});

for (const [path, renamed] of [['/copie', true], ['/ferme', false]] as const) {
  test(renamed ? 'un libellé passager revenu seul pendant la mesure rend une mesure non concluante, sans défaut' : 'un élément qui disparaît pendant la mesure reste un défaut', async (t) => {
    const tab = await Tab.open(await browsers.get(false));
    t.after(() => tab.close());
    const contract = { name: 'essai', dir: '/tmp', baseUrl: origin, health: '/', sources: [], coverage: {} } as never;
    const act = (action: object) => tab.step({ action: action as never, contract, pool, server: coverage, variables: {}, screenWaitMs: 0 });
    await act({ goto: path });
    assert.equal((await act({ click: { role: 'button', name: 'Copier le jeton' } })).outcome, 'done');
    const result = await tab.display(parseDisplayConfig({ version: 1, widths: [390, 1100], heights: { touch: 800, pointer: 800 }, touchBelow: 600, rules: {}, exceptions: [] }));
    const measure = result.findings.filter((f) => f.rule === 'display-measure');
    if (renamed) {
      assert.equal(result.error, undefined);
      assert.deepEqual(measure.map((f) => [f.title, f.severity, f.value]), [['Mesure non concluante à cette largeur', 'indicator', 'nom changé seul pendant la mesure : button « Copié ! » → « Copier le jeton »']]);
    } else {
      assert.match(result.error ?? '', /disparu : - button "Fermer"/);
      assert.deepEqual(measure.map((f) => [f.title, f.severity]), [['Mesure d’affichage qui change la page du parcours', undefined]]);
    }
  });
}
