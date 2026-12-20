import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { Browsers, Tab } from '../src/browser.ts';
import { parseDisplayConfig } from '../src/display/config.ts';

/** États qui changent l'affichage sans changer le HTML : chaque pas est mesuré, la page avant et après le geste. */

const config = parseDisplayConfig({ version: 1, widths: [390, 1100], heights: { touch: 844, pointer: 800 }, touchBelow: 768 });
const browsers = new Browsers();
let tab: Tab;

before(async () => {
  tab = await Tab.open(await browsers.get(false));
});
after(async () => {
  await tab.close();
  await browsers.close();
});

const page = (body: string, style = '') =>
  `<!doctype html><html lang="fr"><head><meta name="viewport" content="width=device-width"><style>body{margin:0;font:16px sans-serif} main{padding:0 16px} input{box-sizing:border-box;width:100%;min-height:44px} a{display:inline-block;min-height:44px;min-width:44px}${style}</style></head><body><main>${body}</main></body></html>`;

const defects = async () => (await tab.display(config)).findings.map((f) => `${f.rule} ${f.width} ${f.element}`);

test('une règle de style insérée par un écouteur de saisie est mesurée au pas de la saisie', async () => {
  await tab.page.setContent(
    page(`<form id="f"><input id="t" aria-label="Titre"></form><script>document.querySelector('#f').addEventListener('input', () => document.styleSheets[0].insertRule('#f input { width: 600px; }', 0));</script>`),
  );
  assert.deepEqual(await defects(), []);
  await tab.page.fill('#t', 'Dune');
  assert.deepEqual(await defects(), ['off-screen 390 #t', 'horizontal-scroll 390 #t']);
});

test('un champ qui grandit avec sa valeur est mesuré avec la valeur saisie', async () => {
  await tab.page.setContent(page('<input id="t" aria-label="Titre">', 'input{width:auto;min-width:44px;field-sizing:content}'));
  assert.deepEqual(await defects(), []);
  await tab.page.fill('#t', 'Un titre de livre bien plus long que la largeur d un téléphone tenu en main');
  assert.deepEqual(await defects(), ['off-screen 390 #t', 'horizontal-scroll 390 #t']);
});

test('le style d un champ qui a le focus est mesuré', async () => {
  await tab.page.setContent(page('<input id="t" aria-label="Titre">', 'input:focus{width:600px}'));
  assert.deepEqual(await defects(), []);
  await tab.page.focus('#t');
  assert.deepEqual(await defects(), ['off-screen 390 #t', 'horizontal-scroll 390 #t']);
});

test('une image chargée tard à la largeur du téléphone est attendue avant le relevé', async () => {
  const wide = '<svg xmlns="http://www.w3.org/2000/svg" width="600" height="20"/>';
  const small = '<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20"/>';
  await tab.page.route('http://essai.test/**', async (route) => {
    const url = route.request().url();
    if (url.endsWith('/large.svg')) await new Promise((done) => setTimeout(done, 300));
    await route.fulfill(
      url.endsWith('.svg')
        ? { contentType: 'image/svg+xml', body: url.endsWith('/large.svg') ? wide : small }
        : { contentType: 'text/html', body: page('<picture id="p"><source media="(max-width: 500px)" srcset="/large.svg"><img alt="Couverture" src="/petite.svg"></picture>') },
    );
  });
  await tab.page.goto('http://essai.test/');
  assert.deepEqual(await defects(), ['off-screen 390 #p', 'horizontal-scroll 390 #p']);
  await tab.page.unroute('http://essai.test/**');
});

test('un libellé déplacé sur un lien recouvre la commande', async () => {
  await tab.page.setContent(
    page('<nav><a href="#a">Ajouter un livre</a></nav><form><label for="q" style="display:block;position:relative;top:-44px;padding-left:200px">Rechercher</label><input id="q"></form>'),
  );
  assert.deepEqual(await defects(), ['covered-target 1100 main › nav › a', 'covered-target 390 main › nav › a']);
});

test('un libellé de lien de navigation lu au rendu, mot de 58 lettres, est mesuré à 390 px', async () => {
  await tab.page.setContent(page(`<nav><a href="/a">Ajouter</a> <a href="/t">${'E'.repeat(58)}</a></nav>`));
  assert.deepEqual(await defects(), ['off-screen 390 main › nav › a:2', 'horizontal-scroll 390 main › nav › a:2']);
});

test('une largeur au doigt est mesurée en écran tactile, puis la page retrouve son état', async () => {
  await tab.page.setContent(page('<input id="t" aria-label="Titre">', '@media (hover: none) { input { width: 600px } }'));
  assert.deepEqual(await defects(), ['off-screen 390 #t', 'horizontal-scroll 390 #t']);
  assert.deepEqual(await tab.page.evaluate(() => [matchMedia('(hover: none)').matches, matchMedia('(pointer: coarse)').matches, innerWidth]), [false, false, 1100]);
});

test('stressText allonge les textes pendant la mesure et restaure le DOM même après détection', async () => {
  await tab.page.setContent(page('<div id="wrap" style="width:120px;overflow:hidden"><span id="lbl" style="white-space:nowrap">Court</span></div>'));
  const stressed = parseDisplayConfig({
    version: 1,
    widths: [390, 1100],
    heights: { touch: 844, pointer: 800 },
    touchBelow: 768,
    stressText: { selector: '#lbl', samples: ['Libellé volontairement très long pour provoquer un débordement visible'] },
  });
  const res = await tab.display(stressed);
  assert.ok(res.findings.some((f) => f.rule === 'truncated-text' && (f.detail ?? '').includes('textes longs')));
  assert.equal(await tab.page.textContent('#lbl'), 'Court');
});

test('design lit border-bottom-color en box-shadow inset et détecte aucun filet', async () => {
  await tab.page.setContent(page('<div id="ok" style="height:30px;box-shadow:inset 0 -1px 0 rgb(20, 40, 60)">A</div><div id="ko" style="height:30px">B</div><div id="after" style="height:30px">C</div>'));
  const cfg = parseDisplayConfig({
    version: 1,
    widths: [1100],
    heights: { touch: 844, pointer: 800 },
    touchBelow: 768,
    design: [{ name: 'filet bas', selector: '#ok, #ko', property: 'border-bottom-color', expected: '#14283C' }],
  });
  const res = await tab.display(cfg);
  assert.deepEqual(res.findings.map((f) => [f.rule, f.element, f.value, f.expected]), [['design', '#ko', 'aucun filet', '#14283C']]);
});

test('component-unity détecte une différence de dessin entre deux largeurs', async () => {
  await tab.page.setContent(
    page(
      '<button id="u1" class="act">Ouvrir</button><button id="u2" class="act">Fermer</button>',
      '.act{height:36px;padding:0 12px;border:0;font:14px sans-serif} #u2{height:44px}',
    ),
  );
  const cfg = parseDisplayConfig({
    version: 1,
    widths: [1100],
    heights: { touch: 844, pointer: 800 },
    touchBelow: 768,
    unityComponents: { bouton: { selector: '.act' } },
  });
  const res = await tab.display(cfg);
  assert.ok(res.findings.some((f) => f.rule === 'component-unity' && f.value === '2 dessins'));
});

test('les seuils @container sont lus et encadrés dans la page réelle', async () => {
  await tab.page.setContent(
    page(
      '<section id="box" style="container-type:inline-size;container-name:panneau;width:100%"><div id="inner">Contenu</div></section>',
      '@container panneau (min-width: 700px) { #inner { font-size: 16px } }',
    ),
  );
  const cfg = parseDisplayConfig({ version: 1, widths: [390, 1100], heights: { touch: 844, pointer: 800 }, touchBelow: 768, thresholds: true });
  const res = await tab.display(cfg);
  const widths = res.widths.map((w) => w.width);
  assert.ok(widths.includes(731) && widths.includes(732), `seuils @container (700 + 32 px de padding) attendus dans ${widths.join(', ')}`);
});

test('tab.display orchestre les règles conformité, form-field et indicateurs balance de bout en bout', async () => {
  await tab.page.setContent(
    page(
      '<div class="field-box"><label class="field-label" for="nom">Nom</label><input id="nom" class="field-input" value="A"></div><p id="p">Texte simple</p>',
      '.field-box{display:block}.field-label{display:block;color:rgb(80,90,100)}.field-input{background:rgb(240,240,240);border:0;border-bottom:1px solid rgb(180,180,180)}',
    ),
  );
  const cfg = parseDisplayConfig({
    version: 1,
    widths: [1100],
    heights: { touch: 844, pointer: 800 },
    touchBelow: 768,
    formField: {
      boxSelector: '.field-box',
      controlSelector: '.field-input',
      labelSelector: '.field-label',
      rest: { color: '#B4B4B4', width: 1 },
      focus: { color: '#2563EB', width: 2 },
      error: { color: '#B42318', width: 2 },
    },
    rules: {
      'density-coverage': { enabled: true },
    },
  });
  const res = await tab.display(cfg);
  assert.ok(res.findings.some((f) => f.rule === 'form-field' && f.severity !== 'indicator'));
  assert.ok(res.findings.some((f) => f.rule === 'density-coverage' && f.severity === 'indicator'));
});

test('hidden-name respecte selector et excludeSelector dans le DOM même sous keyAttribute', async () => {
  await tab.page.setContent(
    page(
      '<div style="width:12px;overflow:hidden"><h2 data-testid="kept" class="kept-title" style="margin:0;white-space:nowrap">Libellé long</h2></div>' +
        '<div style="width:12px;overflow:hidden"><h2 data-testid="ignored" class="meta-muted" style="margin:0;white-space:nowrap">Métadonnée longue</h2></div>',
    ),
  );
  const cfg = parseDisplayConfig({
    version: 1,
    widths: [1100],
    heights: { touch: 844, pointer: 800 },
    touchBelow: 768,
    keyAttribute: 'data-testid',
    trailingPillSelector: '[invalide',
    rules: {
      'hidden-name': { params: { selector: 'h2', excludeSelector: '.meta-muted' } },
    },
  });
  const res = await tab.display(cfg);
  const hn = res.findings.filter((f) => f.rule === 'hidden-name').map((f) => f.element);
  assert.deepEqual(hn, ['[data-testid=kept]']);
});

test('search-on-item s active via rules[search-on-item].params.itemSelector', async () => {
  await tab.page.setContent(
    page('<section class="detail-view"><input type="search" aria-label="Filtrer"></section>'),
  );
  const cfg = parseDisplayConfig({
    version: 1,
    widths: [1100],
    heights: { touch: 844, pointer: 800 },
    touchBelow: 768,
    rules: {
      'search-on-item': { params: { itemSelector: '.detail-view' } },
    },
  });
  const res = await tab.display(cfg);
  assert.ok(res.findings.some((f) => f.rule === 'search-on-item'));
});
