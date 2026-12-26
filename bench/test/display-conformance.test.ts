import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { Browsers, Tab } from '../src/browser.ts';
import {
  conformanceDisplayRules,
  evaluateConformancePage,
  evaluateFormFieldsPage,
  scanExplanationCatalog,
} from '../src/display/conformance.ts';
import type { ConformancePageOptions, FormFieldConfig, IconRulesConfig } from '../src/display/rules.ts';

const browsers = new Browsers();
let tab: Tab;

before(async () => {
  tab = await Tab.open(await browsers.get(false));
});
after(async () => {
  await tab.close();
  await browsers.close();
});

const svgPath = (d: string) => `<svg width="20" height="20" viewBox="0 0 24 24"><path d="${d}"/></svg>`;
const chevronD = 'M8 5l8 7-8 7';
const plusD = 'M12 5v14M5 12h14';
const filledD = 'M2 2h20v20H2z';
const boldD = 'M4 4h16v16H4z';
const regularD = 'M5 5h14v14H5z';

const iconRules: IconRulesConfig = {
  fingerprints: {
    [chevronD]: 'CaretRight:regular',
    [plusD]: 'Plus:regular',
    [filledD]: 'Home:fill',
    [boldD]: 'Home:bold',
    [regularD]: 'Home:regular',
  },
  weightExemptSelector: '.menu [data-open=true]',
};

const style = `<style>
  body { margin: 0; font: 16px "TestSans", sans-serif; color: #161a20; background: #fff; }
  .row { display: flex; gap: 8px; align-items: center; }
  .primary { background: rgb(37, 78, 219); color: #fff; border: 0; padding: 8px 14px; }
  .secondary { background: rgb(234, 240, 255); color: rgb(27, 69, 173); border: 0; padding: 8px 14px; }
  .plain { background: transparent; border: 0; padding: 8px; }
  .dot::before { content: ""; display: inline-block; width: 8px; height: 8px; background: #15803d; margin-right: 4px; }
</style>`;

async function runRule(
  ruleId: string,
  body: string,
  params: Record<string, unknown>,
  extra: Partial<ConformancePageOptions> = {},
) {
  await tab.page.setViewportSize({ width: extra.phone ? 390 : 1100, height: 800 });
  await tab.page.setContent(`<!doctype html><html lang="fr"><head>${style}</head><body>${body}</body></html>`);
  const options: ConformancePageOptions = {
    keyAttribute: 'data-testid',
    touch: false,
    phone: false,
    item: false,
    pathname: '/items',
    ignoreSelectors: [],
    stateLabelSelector: '',
    fieldSelector: '',
    horizontalScrollSelector: '[data-horizontal-scroll]',
    headerSelector: '',
    contentSelector: '[contenteditable], pre, code',
    itemSelector: '',
    exceptions: [],
    ...extra,
    rules: { [ruleId]: { ...(conformanceDisplayRules.find((rule) => rule.id === ruleId)?.params ?? {}), ...params } },
  };
  return (await tab.surface().evaluate(evaluateConformancePage, options)).filter((f) => f.rule === ruleId);
}

test('le catalogue de règles de conformité couvre les 35 règles distinctes', () => {
  assert.equal(conformanceDisplayRules.length, 35);
  assert.equal(new Set(conformanceDisplayRules.map((rule) => rule.id)).size, 35);
});

test('scanExplanationCatalog extrait les clés explicatives et textes multi-phrases en excluant erreurs et exemptions', () => {
  const scanned = scanExplanationCatalog(
    {
      'page.hint': 'Cliquez ici pour activer le filtre actif.',
      'page.errorHint': 'Impossible de charger les éléments demandés.',
      'page.manual': 'Ceci explique la procédure complète. Utilisez le bouton principal ensuite.',
      'page.short': 'OK',
      'page.kept': 'Cette phrase explicative reste volontairement visible.',
    },
    { exemptKeys: ['page.kept'], exemptTextPattern: '^Impossible\\b' },
  );
  assert.deepEqual(scanned.map((entry) => entry.key), ['page.hint', 'page.manual']);
  assert.ok(new RegExp(`^${scanned[0].pattern}$`, 'u').test('Cliquez ici pour activer le filtre actif.'));
});

test('les règles d empreintes icônes vérifient chevron, ajout sans libellé, icône pleine, graisse et plus-not-add', async () => {
  assert.equal((await runRule('disclosure-chevron', `<button aria-expanded="false">${svgPath(chevronD)}Ouvrir</button>`, {}, { iconRules })).length, 1);
  assert.equal((await runRule('disclosure-chevron', `<button aria-expanded="false" aria-haspopup="menu">${svgPath(chevronD)}Menu</button>`, {}, { iconRules })).length, 0);

  assert.equal((await runRule('unlabelled-create', `<button aria-label="Créer">${svgPath(plusD)}</button>`, {}, { iconRules })).length, 1);
  assert.equal((await runRule('unlabelled-create', `<button>${svgPath(plusD)}Nouveau</button>`, {}, { iconRules })).length, 0);

  assert.equal((await runRule('filled-icon', svgPath(filledD), {}, { iconRules })).length, 1);
  assert.equal((await runRule('filled-icon', svgPath(regularD), {}, { iconRules })).length, 0);

  assert.equal((await runRule('icon-weight', svgPath(boldD), {}, { iconRules })).length, 1);
  assert.equal((await runRule('icon-weight', `<div class="menu"><a data-open="true">${svgPath(boldD)}</a></div>`, {}, { iconRules })).length, 0);

  const addParams = { additionPattern: 'nouveau|ajouter|créer' };
  assert.equal((await runRule('plus-not-add', `<button>${svgPath(plusD)}Imprimer</button>`, addParams, { iconRules })).length, 1);
  assert.equal((await runRule('plus-not-add', `<button>${svgPath(plusD)}Ajouter</button>`, addParams, { iconRules })).length, 0);
});

test('les règles de style, texte interdit, police, teinte chaude, tableaux et listes réagissent aux paramètres', async () => {
  assert.equal((await runRule('warm-tint', `<style>.w{background:rgb(253,230,138)}</style><span class="w">Brouillon</span>`, {})).length, 1);
  for (const warm of ['oklch(0.92 0.1 85)', 'oklab(0.75 0.08 0.12)', 'lab(80 20 60)', 'lch(80 60 70)', 'color(display-p3 0.9 0.6 0.2)', 'color-mix(in oklch, orange 60%, white)']) {
    assert.equal((await runRule('warm-tint', `<style>.w{background:${warm}}</style><span class="w">Brouillon</span>`, {})).length, 1, warm);
  }
  assert.equal((await runRule('warm-tint', `<style>.w{background:oklch(0.92 0.05 250)}</style><span class="w">Brouillon</span>`, {})).length, 0);
  assert.equal((await runRule('warm-tint', `<span class="state" style="background:rgb(253,230,138)">En attente</span>`, {}, { stateLabelSelector: '.state' })).length, 0);

  assert.equal((await runRule('forbidden-text', '<p>Ouvrir dans LegacyMail</p>', { patterns: ['legacymail'] })).length, 1);
  assert.equal((await runRule('forbidden-text', '<p>Ouvrir dans la messagerie</p>', { patterns: ['legacymail'] })).length, 0);

  assert.equal((await runRule('font-family', '<p style="font-family:Georgia,serif">Texte</p>', { expected: 'TestSans' })).length, 1);
  assert.equal((await runRule('font-family', '<p>Texte</p>', { expected: 'TestSans' })).length, 0);

  assert.equal((await runRule('local-table', '<table><tr><td>Un</td></tr></table>', {})).length, 1);
  assert.equal((await runRule('local-table', '<div data-horizontal-scroll><table><tr><td>Un</td></tr></table></div>', {})).length, 0);

  const listParams = { rowSlot: 'list-row' };
  assert.equal((await runRule('local-list', '<ul><li><a href="#1">Un</a></li><li><a href="#2">Deux</a></li><li><a href="#3">Trois</a></li></ul>', listParams)).length, 1);
  assert.equal((await runRule('local-list', '<ul data-slot="list-row-list"><li><a href="#1">Un</a></li><li><a href="#2">Deux</a></li><li><a href="#3">Trois</a></li></ul>', listParams)).length, 0);
});

test('les règles de champs, boutons, pastilles, bandeau, doublons et navigation respectent leurs sélecteurs', async () => {
  assert.equal((await runRule('field-form', '<label>Nom<input aria-label="Nom"></label>', { fieldSelector: '.field' })).length, 1);
  assert.equal((await runRule('field-form', '<div class="field"><input aria-label="Nom"></div>', { fieldSelector: '.field' })).length, 0);

  assert.equal((await runRule('button-form', '<button style="border:1px solid #999;background:#fff">Action</button>', {})).length, 1);
  assert.equal((await runRule('button-form', '<button class="secondary">Action</button>', {})).length, 0);

  assert.equal((await runRule('single-primary', '<button class="primary">Valider</button><button class="primary">Publier</button>', {})).length, 1);
  assert.equal((await runRule('single-primary', '<button class="primary">Valider</button><button class="secondary">Publier</button>', {})).length, 0);

  const pillParams = { selector: '.pill', forbiddenHueRanges: [{ min: 195, max: 255, minSaturation: 0.4 }] };
  assert.equal((await runRule('state-pill', '<span class="pill dot">Actif</span>', pillParams)).length, 2);
  assert.equal((await runRule('state-pill', '<span class="pill" style="background:rgb(227,244,234);color:rgb(23,99,58)">Actif</span>', pillParams)).length, 0);

  const headerBody = (extra: string) => `<header class="hdr"><div class="line row">${extra}<a class="trail" href="#x">Dossiers</a></div></header><h1>Budget</h1>`;
  assert.equal((await runRule('header-first-line', headerBody('<button class="secondary">Modifier</button>'), { firstLineSelector: '.line', allowedSelector: '.trail' })).length, 1);
  assert.equal((await runRule('header-first-line', headerBody(''), { firstLineSelector: '.line', allowedSelector: '.trail' })).length, 0);

  assert.equal((await runRule('title-after-commands', '<header class="hdr"><div class="line">Chemin</div></header><div class="row"><button class="secondary">Modifier</button></div><h1>Titre</h1>', { firstLineSelector: '.line' })).length, 1);
  assert.equal((await runRule('title-after-commands', '<header class="hdr"><div class="line">Chemin</div></header><h1>Titre</h1>', { firstLineSelector: '.line' })).length, 0);

  assert.equal((await runRule('search-on-item', '<input type="search" placeholder="Filtrer">', { itemSelector: '.item' }, { item: true })).length, 1);
  assert.equal((await runRule('search-on-item', '<input type="search" role="combobox" placeholder="Lier">', { itemSelector: '.item' }, { item: true })).length, 0);

  assert.equal((await runRule('duplicate-command', '<div role="dialog"><h2>Fiche</h2><button class="plain">Fermer</button><button class="plain">Fermer</button></div>', {})).length, 1);
  assert.equal((await runRule('duplicate-command', '<div role="dialog"><h2>Fiche</h2><button class="plain">Fermer</button><button class="plain">Enregistrer</button></div>', {})).length, 0);

  const barHtml = (n: number) => `<nav class="bar row">${Array.from({ length: n }, (_, i) => `<a href="#${i}">${svgPath(regularD)}Tab${i}</a>`).join('')}</nav>`;
  assert.equal((await runRule('bottom-bar', barHtml(4), { selector: '.bar', expectedCount: 5 }, { phone: true, touch: true })).length, 1);
  assert.equal((await runRule('bottom-bar', barHtml(5), { selector: '.bar', expectedCount: 5 }, { phone: true, touch: true })).length, 0);
});

test('les règles de mise en page avancée, aide contextuelle, édition et hauteurs fonctionnent avec exemptions', async () => {
  assert.equal((await runRule('writing-modes', '<button data-edit>Modifier</button><button data-done>Terminé</button>', { editSelector: '[data-edit]', finishSelector: '[data-done]' }, { phone: true })).length, 1);
  assert.equal((await runRule('writing-modes', '<button data-edit>Modifier</button>', { editSelector: '[data-edit]', finishSelector: '[data-done]' }, { phone: false })).length, 1);
  assert.equal((await runRule('writing-modes', '<button data-done>Terminé</button>', { editSelector: '[data-edit]', finishSelector: '[data-done]' }, { phone: true })).length, 0);

  assert.equal((await runRule('pointer-scale', '<aside><span class="nav-t" style="font-size:14px">Menu</span></aside><div class="row-t" style="font-size:16px">Ligne</div>', { menuLabelSelector: '.nav-t', rowTitleSelector: '.row-t' })).length, 1);
  assert.equal((await runRule('pointer-scale', '<aside><span class="nav-t" style="font-size:14px">Menu</span></aside><div class="row-t" style="font-size:14px">Ligne</div>', { menuLabelSelector: '.nav-t', rowTitleSelector: '.row-t' })).length, 0);

  assert.equal((await runRule('button-icon-unity', `<button data-variant="secondary">${svgPath(regularD)}Modifier</button><button data-variant="secondary">Réinitialiser</button>`, {})).length, 1);
  assert.equal((await runRule('button-icon-unity', '<button data-variant="secondary">Modifier</button><button data-variant="secondary">Réinitialiser</button>', {})).length, 0);

  assert.equal((await runRule('section-header', '<section><header class="row" style="width:360px"><h2>Un</h2><button>Ajout</button></header></section><section><header class="row" style="width:360px;justify-content:space-between"><h3>Deux</h3><button>Ajout</button></header></section>', {})).length, 2);
  assert.equal((await runRule('section-header', '<section><header class="row" style="width:360px;justify-content:space-between"><h2 style="font-size:16px">Un</h2><button>Ajout</button></header></section><section><header class="row" style="width:360px;justify-content:space-between"><h2 style="font-size:16px">Deux</h2><button>Ajout</button></header></section>', {})).length, 0);

  assert.equal((await runRule('menu-icons', `<aside><a href="#1">${svgPath(regularD)}A</a><a href="#2">${svgPath(regularD)}B</a></aside>`, {})).length, 1);
  assert.equal((await runRule('menu-icons', `<aside><a href="#1">${svgPath(regularD)}A</a><a href="#2">${svgPath(plusD)}B</a></aside>`, {})).length, 0);

  const year = new Date().getFullYear();
  const dateParams = { months: 'janvier|novembre' };
  assert.equal((await runRule('date-format', `<p>Date : 06/11/${year}</p><p>Le 6 novembre ${year}</p>`, dateParams)).length, 2);
  assert.equal((await runRule('date-format', '<p>Le 6 novembre</p><p>Le 4 décembre 2024</p>', dateParams)).length, 0);

  assert.equal((await runRule('header-line-height', '<div class="line" style="height:60px">X</div>', { selector: '.line', expected: 44 })).length, 1);
  assert.equal((await runRule('header-line-height', '<div class="line" style="height:44px">X</div>', { selector: '.line', expected: 44 })).length, 0);

  assert.equal((await runRule('disclosure-mark', '<details><summary>Section</summary><p>Texte</p></details>', { badgeSelector: '.badge' })).length, 1);
  assert.equal((await runRule('disclosure-mark', '<details><summary><span class="badge"><svg class="plus"><rect width="8" height="8"/></svg></span>Section</summary><p>Texte</p></details>', { badgeSelector: '.badge', plusSelector: '.plus', minusSelector: '.minus' })).length, 0);

  const explanations = { entries: [{ key: 'k.hint', pattern: 'Texte explicatif assez long pour la règle\\.' }], excludePaths: ['/guide'] };
  assert.equal((await runRule('explanation-text', '<p>Texte explicatif assez long pour la règle.</p>', {}, { explanations, pathname: '/items' })).length, 1);
  assert.equal((await runRule('explanation-text', '<p>Texte explicatif assez long pour la règle.</p>', {}, { explanations, pathname: '/guide/intro' })).length, 0);
  assert.equal((await runRule('explanation-text', '<p>Texte explicatif assez long pour la règle.</p>', {}, { explanations, pathname: '/items', exceptions: [{ rule: 'explanation-text', selector: 'p' }] })).length, 0);

  assert.equal((await runRule('item-more-menu', '<button class="more">…</button>', { selector: '.more' }, { phone: false, item: true })).length, 1);
  assert.equal((await runRule('item-more-menu', '<button class="more">…</button>', { selector: '.more' }, { phone: true, item: true })).length, 0);

  assert.equal((await runRule('create-position', '<button class="fab" style="position:fixed;left:16px;bottom:200px">+</button><nav class="bar" style="position:fixed;bottom:0;height:60px;width:100%"></nav>', { selector: '.fab', bottomBarSelector: '.bar' }, { phone: true })).length, 1);
  assert.equal((await runRule('create-position', '<button class="fab" style="position:fixed;right:16px;bottom:76px">+</button><nav class="bar" style="position:fixed;bottom:0;height:60px;width:100%"></nav>', { selector: '.fab', bottomBarSelector: '.bar' }, { phone: true })).length, 0);

  assert.equal((await runRule('type-icon-pad', `<span class="icon" style="display:inline-flex;background:#eef">${svgPath(regularD)}</span>`, { selector: '.icon' })).length, 1);
  assert.equal((await runRule('type-icon-pad', `<span class="icon" style="display:inline-flex">${svgPath(regularD)}</span>`, { selector: '.icon' })).length, 0);

  assert.equal((await runRule('large-row', '<div class="person-row">Alice</div>', { selector: '.person-row', largeSelector: '[data-size=large]' })).length, 1);
  assert.equal((await runRule('large-row', '<div class="person-row" data-size="large">Alice</div>', { selector: '.person-row', largeSelector: '[data-size=large]' })).length, 0);

  const editorParams = { editSelector: '[data-edit]', finishSelector: '[data-done]', toolbarSelector: '.tb', photoSelector: '.photo', headerSelector: '.phdr' };
  assert.equal((await runRule('editor-tools', '<header class="phdr" style="position:sticky;top:0;height:56px">Note</header><button data-done>Terminé</button><button class="photo">Photo</button><div class="tb" style="margin-top:40px">G</div>', editorParams, { phone: true })).length >= 2, true);
  assert.equal((await runRule('editor-tools', '<header class="phdr" style="position:sticky;top:0;height:56px">Note</header><div class="tb" style="position:sticky;top:56px;height:40px">G <button class="photo">Photo</button></div><button data-done>Terminé</button>', editorParams, { phone: true })).length, 0);

  assert.equal((await runRule('row-height', '<div class="item-row" style="height:48px">Un</div>', { rowSelector: '.item-row' }, { touch: true, phone: true })).length, 1);
  assert.equal((await runRule('row-height', '<div class="item-row" style="height:64px">Un</div>', { rowSelector: '.item-row' }, { touch: true, phone: true })).length, 0);
  assert.equal((await runRule('row-height', '<div class="item-row" style="height:40px">Un</div>', { rowSelector: '.item-row' }, { touch: false, phone: false })).length, 0);
});

test('evaluateFormFieldsPage vérifie fond, filet par état, alignement, vide et restaure le focus dans try/finally', async () => {
  const field: FormFieldConfig = {
    boxSelector: '.field-box',
    controlSelector: '.field-box > .field-ctrl',
    labelSelector: ':scope > .field-label',
    emptySelector: '.field-empty',
    rest: { color: '#B4BECB', width: 1 },
    focus: { color: '#2457D6', width: 2 },
    error: { color: '#B42323', width: 2 },
    labelColor: '#5B6472',
    empty: { text: 'Non renseigné', color: '#8A94A3', fontStyle: 'italic' },
  };
  const fieldCss = `<style>
    .field-box { display: grid; width: 240px; }
    .field-label { color: rgb(91, 100, 114); font-size: 13px; }
    .field-ctrl { border: 0; padding: 0; height: 32px; font: inherit; background: transparent; box-shadow: inset 0 -1px 0 rgb(180, 190, 203); outline: none; }
    .field-ctrl:focus { box-shadow: inset 0 -2px 0 rgb(36, 87, 214); }
    .field-ctrl::placeholder { color: rgb(138, 148, 163); font-style: italic; }
    .bad .field-ctrl { background: rgb(238, 241, 245); box-shadow: none; padding-left: 10px; }
  </style>`;

  await tab.page.setContent(`<!doctype html><html><head>${style}${fieldCss}</head><body><button id="before">Avant</button><div class="good"><div class="field-box"><label class="field-label" for="ok">Lieu</label><input class="field-ctrl" id="ok" placeholder="Non renseigné"></div></div></body></html>`);
  await tab.page.focus('#before');
  const okFindings = await tab.surface().evaluate(evaluateFormFieldsPage, { keyAttribute: 'id', ignoreSelectors: [], exceptions: [], field });
  assert.equal(okFindings.length, 0);
  assert.equal(await tab.page.evaluate(() => document.activeElement?.id), 'before');

  await tab.page.setContent(`<!doctype html><html><head>${style}${fieldCss}</head><body><button id="before">Avant</button><div class="bad"><div class="field-box"><label class="field-label" for="ko">Lieu</label><input class="field-ctrl" id="ko" placeholder=""></div></div></body></html>`);
  await tab.page.focus('#before');
  const koFindings = await tab.surface().evaluate(evaluateFormFieldsPage, { keyAttribute: 'id', ignoreSelectors: [], exceptions: [], field });
  assert.equal(koFindings.length >= 4, true);
  assert.equal(await tab.page.evaluate(() => document.activeElement?.id), 'before');
});
