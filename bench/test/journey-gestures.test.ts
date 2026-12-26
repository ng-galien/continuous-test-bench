import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { Browsers, describeBrowserAction, Tab, type BrowserAction } from '../src/browser.ts';
import { validateAction } from '../src/common.ts';
import type { Contract } from '../src/config.ts';
import type { ServerCoverage } from '../src/inspector.ts';
import { sourceOfAction } from '../src/playwright-projection.ts';

/** Survol, molette, défilement dans une fenêtre et titre d'un bloc dépliable. */

const page = `<!doctype html><html lang="fr"><body style="margin:0"><main><h1>Plan</h1>
<style>#bulle{display:none}#aide:hover + #bulle{display:block}</style>
<button id="aide">Aide</button><p id="bulle">Bulle ouverte</p>
<canvas id="plan" style="display:block;width:600px;height:300px"></canvas><p id="echelle"></p><p id="tours"></p>
<details><summary>Plus  de <b>détails</b></summary><p>Bloc déplié</p></details>
<details><summary aria-label="Réglages">⚙</summary><p>Réglages dépliés</p></details>
<div role="dialog" aria-label="Conditions"><header>Conditions</header><div id="corps" style="height:100px;width:300px;overflow:auto"><div style="height:900px">Texte</div></div></div>
<div role="region" aria-label="Fixe">Rien à faire défiler</div><p id="lu"></p><div style="height:3000px"></div><p id="bas">Bas de page</p></main><script>
let echelle = 0, tours = 0;
document.getElementById('plan').addEventListener('wheel', (e) => { e.preventDefault(); if (e.ctrlKey) echelle += e.deltaY; else tours += e.deltaY;
  document.getElementById('echelle').textContent = 'échelle ' + echelle; document.getElementById('tours').textContent = 'tours ' + tours; }, { passive: false });
const corps = document.getElementById('corps');
corps.addEventListener('scroll', () => { document.getElementById('lu').textContent = corps.scrollTop + corps.clientHeight >= corps.scrollHeight ? 'tout lu' : 'lu ' + corps.scrollTop; });
</script></body></html>`;

const browsers = new Browsers();
const pool = { query: async () => ({ rows: [{ n: 0 }] }) } as never;
const coverage = { hold: async () => {}, release: async () => [] } as unknown as ServerCoverage;
let server: http.Server;
let contract: Contract;

before(async () => {
  server = http.createServer((_, response) => response.setHeader('content-type', 'text/html; charset=utf-8').end(page));
  await new Promise<void>((ready) => server.listen(0, '127.0.0.1', ready));
  const { port } = server.address() as { port: number };
  contract = { name: 'essai', dir: '/nulle-part', baseUrl: `http://127.0.0.1:${port}`, health: '/', sources: [], coverage: {} } as unknown as Contract;
});

after(async () => {
  await browsers.close();
  server.closeAllConnections();
  server.close();
});

test('les nouveaux pas sont validés et décrits', () => {
  assert.equal(validateAction({ hover: { role: 'button', name: 'Aide' } }), true);
  assert.equal(validateAction({ wheel: { by: -300, at: [0.5, 0.5], zoom: true } }), true);
  assert.equal(validateAction({ wheel: { by: 0 } }), false);
  assert.equal(validateAction({ scroll: { to: 'end', on: { role: 'dialog', name: 'Conditions' } } }), true);
  assert.equal(validateAction({ scroll: { to: 'end', by: 10 } }), false);
  assert.equal(describeBrowserAction({ hover: { role: 'button', name: 'Aide' } }), 'survoler button « Aide »');
  assert.equal(describeBrowserAction({ wheel: { by: -300, zoom: true } }), 'tourner la molette de 300 px vers le haut, touche Ctrl tenue, au point 50 % × 50 % de la plus grande surface dessinée');
  assert.equal(describeBrowserAction({ scroll: { to: 'end', on: { role: 'dialog', name: 'Conditions' } } }), "défiler dans dialog « Conditions » jusqu'en bas");
  assert.equal(describeBrowserAction({ scroll: { by: -40 } }), 'défiler dans la page de 40 px vers le haut');
});

test('les tests générés jouent le survol et refusent les autres', () => {
  assert.match(sourceOfAction({ hover: { role: 'button', name: 'Aide' } }, '', 'value'), /target\.hover\(\)/);
  for (const action of [{ wheel: { by: 100 } }, { scroll: { to: 'end' } }, { click: { role: 'summary', name: 'Détails' } }] satisfies BrowserAction[]) assert.throws(() => sourceOfAction(action, '', 'value'), /non projetés/);
});

test('survol, molette, défilement et titre dépliable se jouent sur la page', async () => {
  const tab = await Tab.open(await browsers.get(false));
  const step = (action: BrowserAction) => tab.step({ action, contract, pool, server: coverage, screenWaitMs: 0, actionTimeoutMs: 1500 });
  const text = async (action: BrowserAction) => {
    const { measures, error } = await step(action);
    assert.equal(error, null, JSON.stringify(action));
    return measures.text;
  };
  try {
    assert.ok(!(await text({ goto: '/' })).includes('Bulle ouverte'));
    assert.ok((await text({ hover: { role: 'button', name: 'Aide' } })).includes('Bulle ouverte'));
    assert.ok((await text({ wheel: { by: 250 } })).includes('tours 250'));
    assert.ok((await text({ wheel: { by: -100, at: [0.2, 0.2], zoom: true } })).includes('échelle -100'));

    const conditions = { role: 'dialog', name: 'Conditions' };
    assert.ok((await text({ scroll: { by: 120, on: conditions } })).includes('lu 120'));
    assert.ok((await text({ scroll: { to: 'end', on: conditions } })).includes('tout lu'));
    assert.match((await step({ scroll: { by: 10, on: conditions } })).error ?? '', /déjà en bas/);
    assert.match((await step({ scroll: { to: 'end', on: { role: 'region', name: 'Fixe' } } })).error ?? '', /region « Fixe » : aucune zone à faire défiler/);
    await text({ scroll: { to: 'end' } });
    assert.ok((await tab.page.evaluate(() => scrollY)) > 2000);

    assert.ok((await text({ click: { role: 'summary', name: 'Plus de détails' } })).includes('Bloc déplié'));
    assert.ok((await text({ click: { role: 'summary', name: 'Réglages' } })).includes('Réglages dépliés'));
    assert.deepEqual((await tab.summaries()).map(({ name }) => name), ['Plus de détails', 'Réglages']);
    assert.match((await step({ click: { role: 'summary', name: 'Plus de détail' } })).error ?? '', /introuvable ; cibles proches : summary « Plus de détails »/);
  } finally {
    await tab.close();
  }
});
