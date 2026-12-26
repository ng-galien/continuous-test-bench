import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseDisplayConfig, planWidths, rulesInForce } from '../src/display/config.ts';
import { designMatches, designWhenApplies } from '../src/display/rules.ts';
import type { Snapshot, SnapshotElement } from '../src/display/snapshot.ts';
import { findingsOf, measureDisplay, type DisplaySurface } from '../src/display/sweep.ts';
import { evaluateComponentSizeConsistency, evaluateComponentUnity } from '../src/display/unity.ts';
import { Browsers, Tab } from '../src/browser.ts';
import { groupDefects } from '../src/response.ts';
import { defectsHtml } from '../screen/display.ts';

const base = { version: 1, widths: [390, 1100], heights: { touch: 844, pointer: 800 }, touchBelow: 768 };

function el(over: Partial<SnapshotElement>): SnapshotElement {
  const rect = over.rect ?? { x: 10, y: 10, w: 100, h: 50 };
  return {
    parent: -1, key: 'div', label: '', tag: 'div', role: '', rect, visibleRect: rect, touchRect: rect, interactive: false, inSentence: false,
    insideInteractive: false, text: '', textRect: null, visibleTextRect: null, lines: 0, fontSize: 16, lineHeight: 20, whiteSpace: 'normal',
    display: 'block', position: 'static', flexDirection: 'row', flexWrap: 'nowrap', overflowX: 'visible', overflowY: 'visible', textOverflow: 'clip',
    lineClamp: '', scrollWidth: rect.w, clientWidth: rect.w, scrollHeight: rect.h, clientHeight: rect.h, scrollableX: false, scrollableY: false,
    clippedBy: -1, isSvg: false, commandLabelled: false, hasBlockChildren: false, inlineChildren: 0, inHeader: false, content: false, header: false,
    labelControl: '', covered: '', except: [], ...over,
  };
}

const snap = (elements: SnapshotElement[], width = 390): Snapshot => ({
  viewport: { width, height: 844 },
  document: { scrollWidth: width, scrollHeight: 844, scrollsX: false, scrollsY: false, scrollX: 0, scrollY: 0 },
  elements,
  design: [],
});

const rules = (list: { rule: string }[]) => list.map((f) => f.rule).sort();

test('deux textes qui se recouvrent sont un chevauchement ; un texte dans son lien ne l est pas', () => {
  const a = el({ key: '#a', text: 'Titre', textRect: { x: 10, y: 10, w: 80, h: 20, lines: 1 }, visibleTextRect: { x: 10, y: 10, w: 80, h: 20 } });
  const b = el({ key: '#b', text: 'Date', textRect: { x: 60, y: 15, w: 80, h: 20, lines: 1 }, visibleTextRect: { x: 60, y: 15, w: 80, h: 20 } });
  const link = el({ key: 'a', tag: 'a', interactive: true, rect: { x: 200, y: 10, w: 100, h: 50 }, touchRect: { x: 200, y: 10, w: 100, h: 50 }, visibleRect: { x: 200, y: 10, w: 100, h: 50 } });
  const inner = el({ parent: 2, key: 'a › span', text: 'Lien', textRect: { x: 210, y: 20, w: 40, h: 20, lines: 1 }, visibleTextRect: { x: 210, y: 20, w: 40, h: 20 } });
  const found = findingsOf(snap([a, b, link, inner]), parseDisplayConfig(base), 390, true).filter((f) => f.rule === 'overlap');
  assert.equal(found.length, 1);
  assert.equal(found[0].element, '#a');
  assert.equal(found[0].detail, 'avec #b');
});

test('un élément au-delà du bord et la page plus large que l écran sont signalés avec leurs valeurs', () => {
  const wide = el({ key: '#large', rect: { x: 0, y: 0, w: 600, h: 40 }, visibleRect: { x: 0, y: 0, w: 600, h: 40 } });
  const s = snap([wide]);
  s.document.scrollWidth = 600;
  s.document.scrollsX = true;
  const found = findingsOf(s, parseDisplayConfig(base), 390, true);
  assert.deepEqual(rules(found), ['horizontal-scroll', 'off-screen']);
  const scroll = found.find((f) => f.rule === 'horizontal-scroll')!;
  assert.equal(scroll.element, '#large');
  assert.equal(scroll.value, 'page de 600 px');
  assert.equal(scroll.expected, '390 px');
});

test('la cible au doigt ne s applique qu au doigt ; un lien dans une phrase en est exempté', () => {
  const small = el({ key: '#ok', tag: 'button', interactive: true, rect: { x: 10, y: 10, w: 80, h: 30 }, touchRect: { x: 10, y: 10, w: 80, h: 30 } });
  const inline = el({ key: 'p › a', tag: 'a', interactive: true, inSentence: true, rect: { x: 10, y: 60, w: 40, h: 18 }, touchRect: { x: 10, y: 60, w: 40, h: 18 } });
  const config = parseDisplayConfig(base);
  const touch = findingsOf(snap([small, inline]), config, 390, true).filter((f) => f.rule === 'touch-target');
  assert.deepEqual(touch.map((f) => [f.element, f.value, f.expected]), [['#ok', '80 × 30 px', 'au moins 44 px']]);
  assert.equal(findingsOf(snap([small, inline], 1100), config, 1100, false).filter((f) => f.rule === 'touch-target').length, 0);
});

test('un paramètre se règle au doigt et à la souris', () => {
  const text = el({ key: 'span', text: 'Petit', fontSize: 13, textRect: { x: 10, y: 10, w: 40, h: 16, lines: 1 }, visibleTextRect: { x: 10, y: 10, w: 40, h: 16 } });
  const config = parseDisplayConfig({ ...base, rules: { 'text-size': { params: { minimum: { touch: 14, pointer: 13 } } } } });
  assert.equal(findingsOf(snap([text]), config, 390, true).filter((f) => f.rule === 'text-size').length, 1);
  assert.equal(findingsOf(snap([text], 1100), config, 1100, false).filter((f) => f.rule === 'text-size').length, 0);
});

test('un texte coupé sans points de suspension est signalé, avec points de suspension il ne l est pas', () => {
  const cut = el({ key: '#cut', text: 'Un titre long', overflowX: 'hidden', scrollWidth: 180, clientWidth: 100 });
  const ellipsis = el({ key: '#ell', text: 'Un titre long', overflowX: 'hidden', scrollWidth: 180, clientWidth: 100, textOverflow: 'ellipsis' });
  const found = findingsOf(snap([cut, ellipsis]), parseDisplayConfig(base), 390, true).filter((f) => f.rule === 'truncated-text');
  assert.deepEqual(found.map((f) => [f.element, f.value]), [['#cut', '80 px masqués']]);
});

test('une exception déclarée fait taire sa règle sur les éléments qu elle désigne, et se lit avec sa raison', () => {
  const config = parseDisplayConfig({ ...base, exceptions: [{ rule: 'text-size', selector: '.sens', reason: 'Flèche de tri : un signe' }] });
  const arrow = el({ key: 'span.sens', text: '▲', fontSize: 12, textRect: { x: 10, y: 10, w: 10, h: 12, lines: 1 }, visibleTextRect: { x: 10, y: 10, w: 10, h: 12 }, except: [0] });
  assert.equal(findingsOf(snap([arrow]), config, 390, true).filter((f) => f.rule === 'text-size').length, 0);
  const listed = rulesInForce(config).rules.find((r) => r.id === 'text-size')!;
  assert.deepEqual(listed.exceptions, [{ selector: '.sens', reason: 'Flèche de tri : un signe' }]);
});

test('la configuration refuse une règle inconnue, un paramètre inconnu et une exception sans raison', () => {
  assert.throws(() => parseDisplayConfig({ ...base, rules: { inconnue: {} } }), /règle inconnue inconnue/);
  assert.throws(() => parseDisplayConfig({ ...base, rules: { 'touch-target': { params: { taille: 40 } } } }), /paramètre inconnu taille/);
  assert.throws(() => parseDisplayConfig({ ...base, exceptions: [{ rule: 'overlap', selector: '#x', reason: '' }] }), /raison/);
});

test('les largeurs mesurées encadrent chaque seuil CSS compris entre la plus petite et la plus grande', () => {
  const config = parseDisplayConfig({ ...base, thresholds: true });
  assert.deepEqual(planWidths(config, [768, 1280, 320]), [390, 767, 768, 1100]);
  assert.deepEqual(planWidths(parseDisplayConfig(base), [768]), [390, 1100]);
});

test('une valeur de référence se compare en couleur exacte, en longueur à la tolérance près, ou dans une plage', () => {
  assert.equal(designMatches('#2F5F9E', '#2F5F9E', 1), true);
  assert.equal(designMatches('#2F5F9E', '#2F5F9F', 1), false);
  assert.equal(designMatches('16px', '16.8px', 1), true);
  assert.equal(designMatches('16px', '18px', 1), false);
  assert.equal(designMatches('40px..52px', '44px', 1), true);
  assert.equal(designMatches('Archivo', 'Archivo Narrow', 1), true);
});

test('la réponse courte groupe les défauts par règle, largeur et valeur attendue', () => {
  const d = (element: string, step: number) => ({ rule: 'touch-target', title: 'Cible au doigt', width: 390, input: 'doigt', element, label: '', value: '80 × 30 px', expected: 'au moins 44 px', step, action: 'a', changedFunctions: [], box: { x: 0, y: 0, w: 1, h: 1 }, image: { id: 1, width: 390, height: 900 } });
  const groups = groupDefects([d('#a', 1), d('#a', 2), d('#b', 1), d('#c', 3), d('#d', 3)]);
  assert.equal(groups.length, 1);
  assert.equal(groups[0].count, 4);
  assert.equal(groups[0].more, 1);
  assert.deepEqual(groups[0].elements[0], { element: '#a', value: '80 × 30 px', steps: [1, 2] });
});

/** Page factice : relevé vide, journal des largeurs et de l'émulation tactile. */
function fakeSurface() {
  const log: string[] = [];
  let width = 1100;
  const surface: DisplaySurface = {
    viewport: () => ({ width, height: 800 }),
    resize: async (w) => {
      width = w;
      log.push(`largeur ${w}`);
    },
    evaluate: async (fn: any) => {
      if (fn.name === 'readThresholds') return [{ width: 768, query: '(max-width: 767px)', source: '/s.css' }] as any;
      if (fn.name === 'collectSnapshot') {
        log.push(`relevé ${width}`);
        return snap([], width) as any;
      }
      return undefined as any;
    },
    screenshot: async () => ({ jpeg: new Uint8Array(), width, height: 800 }),
    touch: async (on) => void log.push(on ? 'doigt' : 'souris'),
    settle: async () => (log.push('animations'), { capped: false }),
  };
  return { surface, log };
}

test('chaque mesure relève toutes les largeurs, seuils encadrés, puis rend la largeur du parcours', async () => {
  const config = parseDisplayConfig({ ...base, thresholds: true });
  const all = ['animations', 'relevé 1100', 'doigt', 'largeur 390', 'animations', 'relevé 390', 'largeur 767', 'animations', 'relevé 767', 'souris', 'largeur 768', 'animations', 'relevé 768', 'largeur 1100', 'animations'];
  for (let i = 0; i < 2; i++) {
    const page = fakeSurface();
    await measureDisplay(page.surface, config);
    assert.deepEqual(page.log, all);
  }
});

test('un champ qui recouvre un lien est un chevauchement ; un champ et son libellé ne le sont pas', () => {
  const link = el({ key: 'nav › a', tag: 'a', interactive: true, rect: { x: 16, y: 76, w: 108, h: 44 }, visibleRect: { x: 16, y: 76, w: 108, h: 44 } });
  const field = el({ key: '#q', tag: 'input', interactive: true, rect: { x: 16, y: 114, w: 358, h: 44 }, visibleRect: { x: 16, y: 114, w: 358, h: 44 } });
  const label = el({ key: 'label', tag: 'label', labelControl: '#q', text: 'Rechercher', textRect: { x: 16, y: 120, w: 90, h: 18, lines: 1 }, visibleTextRect: { x: 16, y: 120, w: 90, h: 18 } });
  const found = findingsOf(snap([link, field, label]), parseDisplayConfig(base), 390, true).filter((f) => f.rule === 'overlap');
  assert.deepEqual(found.map((f) => [f.element, f.detail]), [['nav › a', 'avec #q']]);
});

test('un texte qui dépasse sa boîte et l écran nomme son élément, hors écran et en défilement horizontal', () => {
  const h1 = el({ key: 'h1', text: 'Titre très long', rect: { x: 16, y: 10, w: 358, h: 30 }, visibleRect: { x: 16, y: 10, w: 358, h: 30 }, textRect: { x: 16, y: 10, w: 465, h: 30, lines: 1 }, visibleTextRect: { x: 16, y: 10, w: 465, h: 30 } });
  const s = snap([h1]);
  s.document.scrollWidth = 481;
  const found = findingsOf(s, parseDisplayConfig(base), 390, true);
  assert.deepEqual(found.filter((f) => ['off-screen', 'horizontal-scroll'].includes(f.rule)).map((f) => [f.rule, f.element, f.value]), [
    ['off-screen', 'h1', "jusqu'à 481 px"],
    ['horizontal-scroll', 'h1', 'page de 481 px'],
  ]);
});

test('les règles étendues : fieldGroup, horizontalScroller, stateLabel, flow et pastille finale, menu secondaire', () => {
  const a = el({ key: '#fa', text: 'Libellé', fieldGroup: '#grp', rect: { x: 10, y: 10, w: 80, h: 20 }, visibleRect: { x: 10, y: 10, w: 80, h: 20 }, touchRect: { x: 10, y: 10, w: 80, h: 44 }, textRect: { x: 10, y: 10, w: 80, h: 20, lines: 1 }, visibleTextRect: { x: 10, y: 10, w: 80, h: 20 } });
  const b = el({ key: '#fb', tag: 'input', interactive: true, fieldGroup: '#grp', rect: { x: 20, y: 10, w: 120, h: 44 }, visibleRect: { x: 20, y: 10, w: 120, h: 44 }, touchRect: { x: 20, y: 10, w: 120, h: 44 } });
  const scroller = el({ key: '.tbl', horizontalScroller: true, scrollableX: true, scrollWidth: 800, clientWidth: 300, rect: { x: 10, y: 300, w: 300, h: 40 }, visibleRect: { x: 10, y: 300, w: 300, h: 40 } });
  const child = el({ parent: 2, key: '.tbl › td', rect: { x: 10, y: 300, w: 800, h: 30 }, visibleRect: { x: 10, y: 300, w: 800, h: 30 } });
  const pill = el({ key: '.badge', text: 'Actif', fontSize: 12, stateLabel: true, rect: { x: 10, y: 360, w: 60, h: 20 }, visibleRect: { x: 10, y: 360, w: 60, h: 20 }, textRect: { x: 10, y: 360, w: 40, h: 14, lines: 1 }, visibleTextRect: { x: 10, y: 360, w: 40, h: 14 } });
  const row = el({ key: '.row', display: 'flex', flexDirection: 'row', flexWrap: 'wrap', rect: { x: 10, y: 80, w: 300, h: 80 }, visibleRect: { x: 10, y: 80, w: 300, h: 80 } });
  const item1 = el({ parent: 5, key: '.i1', rect: { x: 10, y: 80, w: 140, h: 30 }, visibleRect: { x: 10, y: 80, w: 140, h: 30 } });
  const item2 = el({ parent: 5, key: '.i2', rect: { x: 160, y: 80, w: 140, h: 30 }, visibleRect: { x: 160, y: 80, w: 140, h: 30 } });
  const item3 = el({ parent: 5, key: '.i3', trailingPill: true, rect: { x: 10, y: 120, w: 80, h: 24 }, visibleRect: { x: 10, y: 120, w: 80, h: 24 } });
  const flow = el({ key: '.flow', inLayoutFlow: true, display: 'flex', flexDirection: 'row', flexWrap: 'wrap', rect: { x: 10, y: 180, w: 300, h: 80 }, visibleRect: { x: 10, y: 180, w: 300, h: 80 } });
  const f1 = el({ parent: 9, key: '.f1', rect: { x: 10, y: 180, w: 140, h: 30 }, visibleRect: { x: 10, y: 180, w: 140, h: 30 } });
  const f2 = el({ parent: 9, key: '.f2', rect: { x: 160, y: 180, w: 140, h: 30 }, visibleRect: { x: 160, y: 180, w: 140, h: 30 } });
  const f3 = el({ parent: 9, key: '.f3', rect: { x: 10, y: 220, w: 80, h: 24 }, visibleRect: { x: 10, y: 220, w: 80, h: 24 } });
  const menu = el({ key: '.m', role: 'menuitem', interactive: true, lines: 1, secondaryLines: 2, rect: { x: 10, y: 400, w: 200, h: 48 }, visibleRect: { x: 10, y: 400, w: 200, h: 48 }, touchRect: { x: 10, y: 400, w: 200, h: 48 } });
  const found = findingsOf(snap([a, b, scroller, child, pill, row, item1, item2, item3, flow, f1, f2, f3, menu]), parseDisplayConfig(base), 390, true);
  assert.deepEqual(found.map((f) => f.rule), ['menu-line']);
  assert.equal(found[0].value, '2 lignes secondaires');
});

test('hidden-name, painted-target-size et truncated-heading détectent les cas fautifs', () => {
  const hidden = el({ key: 'h2', tag: 'h2', text: 'Titre long', fontSize: 16, rect: { x: 16, y: 0, w: 120, h: 24 }, textRect: { x: 16, y: 0, w: 120, h: 24, lines: 1 }, visibleTextRect: { x: 16, y: 0, w: 12, h: 24 } });
  const hiddenEll = el({ key: 'h3', tag: 'h3', text: 'Titre long', fontSize: 16, textOverflow: 'ellipsis', titleAttr: 'Titre long complet', rect: { x: 16, y: 30, w: 120, h: 24 }, textRect: { x: 16, y: 30, w: 120, h: 24, lines: 1 }, visibleTextRect: { x: 16, y: 30, w: 12, h: 24 } });
  const smallPainted = el({ key: '#btn', tag: 'button', interactive: true, painted: true, rect: { x: 10, y: 60, w: 20, h: 20 }, visibleRect: { x: 10, y: 60, w: 20, h: 20 }, touchRect: { x: 0, y: 50, w: 48, h: 48 } });
  const cutHeading = el({ key: 'h1', tag: 'h1', text: 'Rubrique', overflowX: 'hidden', scrollWidth: 300, clientWidth: 160, textOverflow: 'ellipsis' });
  const cfg = parseDisplayConfig({
    ...base,
    rules: {
      'painted-target-size': { enabled: true },
      'truncated-heading': { enabled: true },
    },
  });
  const found = findingsOf(snap([hidden, hiddenEll, smallPainted, cutHeading]), cfg, 390, true);
  assert.deepEqual(
    found.map((f) => [f.rule, f.element, f.severity ?? 'error']).sort(),
    [
      ['hidden-name', 'h2', 'error'],
      ['painted-target-size', '#btn', 'indicator'],
      ['truncated-heading', 'h1', 'indicator'],
    ],
  );
});

test('design étendu : statut contradiction, when, variantes, aucun filet, graisse et provenance', () => {
  assert.equal(designMatches('aucun filet', 'aucun filet', 1), true);
  assert.equal(designMatches('600', '600', 1), true);
  assert.equal(designMatches('600', '400', 1), false);
  assert.equal(designWhenApplies({ when: 'touch' }, false, true), true);
  assert.equal(designWhenApplies({ when: 'pointer-wide' }, false, true), false);
  assert.equal(designWhenApplies({ when: 'finger' }, false, true), false);
  assert.equal(designWhenApplies({ when: 'mouse' }, false, true), true);
  const cfg = parseDisplayConfig({
    ...base,
    design: [
      { name: 'filet', component: 'ligne', selector: '.row', property: 'border-bottom-color', expected: '#E0E6ED', when: 'all', status: 'retenu', decision: { date: '2026-12-01', words: 'filet fin' } },
      { name: 'écart ignoré', selector: '.x', property: 'color', expected: '#000000', status: 'contradiction' },
      { name: 'bouton', selector: 'button', property: 'background-color', expected: '#2F5F9E', variants: [{ name: 'danger', label: 'Supprimer', expected: '#B42318', source: 'guide p. 2' }] },
    ],
  });
  const s = snap([]);
  s.design = [
    { entry: 0, key: '.row', label: 'A', box: { x: 0, y: 0, w: 100, h: 40 }, actual: 'aucun filet', except: [] },
    { entry: 1, key: '.x', label: 'B', box: { x: 0, y: 0, w: 100, h: 40 }, actual: '#FFFFFF', except: [] },
    { entry: 2, key: 'button', label: 'Supprimer', box: { x: 0, y: 0, w: 100, h: 40 }, actual: '#2F5F9E', expected: '#B42318', variantName: 'danger', variantSource: 'guide p. 2', except: [] },
  ];
  const found = findingsOf(s, cfg, 390, true);
  assert.equal(found.length, 2);
  assert.match(found[0].detail ?? '', /décision du 2026-12-01, filet fin/);
  assert.equal(found[1].expected, '#B42318');
  assert.match(found[1].detail ?? '', /variante « danger », guide p\. 2/);
});

test('component-unity et component-size-consistency agrègent multi-vues avec exceptions views', () => {
  const unity = evaluateComponentUnity([
    { component: 'btn', variant: 'ordinateur, souris', signature: 'hauteur 36 px', base: 'texte 14 px 500', height: 'hauteur 36 px', selector: '[a]', width: 1100, touch: false, view: 'pas 1' },
    { component: 'btn', variant: 'ordinateur, souris', signature: 'hauteur 40 px', base: 'texte 14 px 500', height: 'hauteur 40 px', selector: '[b]', width: 1100, touch: false, view: 'pas 2' },
  ]);
  assert.equal(unity.length, 1);
  assert.equal(unity[0].rule, 'component-unity');
  assert.equal(evaluateComponentUnity([
    { component: 'btn', variant: 'ordinateur, souris', signature: 'hauteur 36 px', base: 'texte 14 px 500', height: 'hauteur 36 px', selector: '[a]', width: 1100, touch: false, view: 'pas 1' },
    { component: 'btn', variant: 'ordinateur, souris', signature: 'hauteur 40 px', base: 'texte 14 px 500', height: 'hauteur 40 px', selector: '[b]', width: 1100, touch: false, view: 'pas 2' },
  ], [{ rule: 'component-unity', selector: 'btn', reason: 'cas ponctuel', views: ['pas 2'] }]).length, 0);

  const b1 = el({ key: '#b1', tag: 'button', slot: 'button', interactive: true, rect: { x: 0, y: 0, w: 90, h: 36 } });
  const b2 = el({ key: '#b2', tag: 'button', slot: 'button', interactive: true, rect: { x: 0, y: 0, w: 90, h: 36 } });
  const b3 = el({ key: '#b3', tag: 'button', slot: 'button', interactive: true, rect: { x: 0, y: 0, w: 90, h: 48 } });
  const sized = evaluateComponentSizeConsistency([
    { view: 'pas 1', width: 1100, touch: false, snapshot: snap([b1], 1100) },
    { view: 'pas 2', width: 1100, touch: false, snapshot: snap([b2], 1100) },
    { view: 'pas 3', width: 1100, touch: false, snapshot: snap([b3], 1100) },
  ]);
  assert.equal(sized.length, 1);
  assert.equal(sized[0].element, '#b3');
});

test('l écran distingue visuellement un indicateur bleu d une erreur rouge', () => {
  const html = defectsHtml([
    { rule: 'density-coverage', title: 'Surface occupée', width: 1100, input: 'souris', element: 'page', label: '', value: '10 %', expected: '15–60 %', severity: 'indicator', box: { x: 0, y: 0, w: 50, h: 50 }, image: { id: 1, width: 1100, height: 800 } },
    { rule: 'off-screen', title: 'Hors écran', width: 1100, input: 'souris', element: '#x', label: '', value: '1200 px', expected: '1100 px' },
  ], { esc: (v) => String(v ?? ''), tag: (t, c) => `<span class="tag ${c ?? ''}">${t}</span>` });
  assert.match(html, /class="tag blue">Surface occupée/);
  assert.match(html, /class="tag blue">indicateur/);
  assert.match(html, /border-color:var\(--blue\)/);
  assert.match(html, /class="tag red">Hors écran/);
});

test('les règles @container sont converties en largeurs de fenêtre', async () => {
  const log: string[] = [];
  let width = 1100;
  const surface: DisplaySurface = {
    viewport: () => ({ width, height: 800 }),
    resize: async (w) => { width = w; },
    evaluate: async (fn: any) => {
      if (fn.name === 'readThresholds') return [{ width: 600, query: '(min-width: 600px)', source: '/s.css', kind: 'container', container: 'main' }] as any;
      if (fn.name === 'readContainers') return [{ names: ['main'], selector: 'main', width: 800, viewport: 1100 }] as any;
      if (fn.name === 'collectSnapshot') {
        log.push(`relevé ${width}`);
        return snap([], width) as any;
      }
      return undefined as any;
    },
    screenshot: async () => ({ jpeg: new Uint8Array(), width, height: 800 }),
    touch: async () => {},
    settle: async () => ({ capped: false }),
  };
  await measureDisplay(surface, parseDisplayConfig({ ...base, thresholds: true }));
  assert.ok(log.includes('relevé 899'), `attendu 899 dans ${log.join(', ')}`);
  assert.ok(log.includes('relevé 900'), `attendu 900 dans ${log.join(', ')}`);
});

test('restoreTextsPage est appelé inconditionnellement en finally même si stressTextsPage échoue', async () => {
  const calls: string[] = [];
  const surface: DisplaySurface = {
    viewport: () => ({ width: 1100, height: 800 }),
    resize: async () => {},
    evaluate: async (fn: any) => {
      calls.push(fn.name);
      if (fn.name === 'collectSnapshot') return snap([], 1100) as any;
      if (fn.name === 'stressTextsPage') throw new Error('boom');
      return 0 as any;
    },
    screenshot: async () => ({ jpeg: new Uint8Array(), width: 1100, height: 800 }),
    touch: async () => {},
    settle: async () => ({ capped: false }),
  };
  const res = await measureDisplay(surface, parseDisplayConfig({ ...base, widths: [1100], stressText: { selector: 'p', samples: ['Long texte'] } }));
  assert.equal(res.error, 'boom');
  assert.ok(calls.includes('restoreTextsPage'), `restoreTextsPage absent de ${calls.join(', ')}`);
});

test('le balayage repasse du doigt à la souris dans Chromium, et une mesure interrompue est un défaut du pas', async (t) => {
  const { Browsers, Tab } = await import('../src/browser.ts');
  const browsers = new Browsers();
  const tab = await Tab.open(await browsers.get(false));
  t.after(async () => {
    await tab.close();
    await browsers.close();
  });
  await tab.page.setContent('<!doctype html><html lang="fr"><body><main><h1>Titre</h1><p>Texte</p></main></body></html>');
  // Départ à 1100 px, puis 390 px au doigt, puis 800 px à la souris : l'émulation tactile est coupée en cours de balayage.
  const config = parseDisplayConfig({ ...base, widths: [390, 800, 1100] });
  const res = await tab.display(config);
  assert.equal(res.error, undefined);
  assert.deepEqual(res.widths.map((w) => `${w.width} ${w.touch}`), ['1100 false', '390 true', '800 false']);
  assert.ok(!res.findings.some((f) => f.rule === 'display-measure'));

  const broken = { ...tab.surface(), touch: async () => { throw new Error('Touch points must be between 1 and 16'); } };
  const failed = await measureDisplay(broken, config);
  assert.equal(failed.error, 'Touch points must be between 1 and 16');
  assert.deepEqual(failed.findings.map((f) => [f.rule, f.width, f.touch, f.value, f.severity]), [['display-measure', 390, true, 'Touch points must be between 1 and 16', undefined]]);
});

test('un texte tronqué par points de suspension compte pour sa boîte visible ; un vrai recouvrement reste un chevauchement', async (t) => {
  const { Browsers, Tab } = await import('../src/browser.ts');
  const browsers = new Browsers();
  const tab = await Tab.open(await browsers.get(false));
  t.after(async () => {
    await tab.close();
    await browsers.close();
  });
  const row = (inner: string) =>
    `<!doctype html><html lang="fr"><body style="margin:0"><main style="padding:40px 140px"><div style="display:flex;gap:8px;width:200px;font:13px sans-serif">${inner}</div></main></body></html>`;
  const config = parseDisplayConfig({ ...base, widths: [1100] });
  const overlaps = async (html: string) => {
    await tab.page.setContent(html);
    const res = await tab.display(config);
    assert.equal(res.error, undefined);
    return res.findings.filter((f) => f.rule === 'overlap' || f.rule === 'off-screen');
  };
  const truncated = await overlaps(
    row(
      '<button style="flex:1;min-width:0;display:flex"><span id="long" style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">Hold to delete "ctb-doc-un-nom-de-document-bien-trop-long-bis"</span></button><button id="cancel">Cancel</button>',
    ),
  );
  assert.deepEqual(truncated, []);
  const real = await overlaps(
    row('<span id="long" style="white-space:nowrap;min-width:0;flex:1">Hold to delete "ctb-doc-un-nom-de-document-bien-trop-long-bis"</span><button id="cancel">Cancel</button>'),
  );
  assert.ok(real.some((f) => f.rule === 'overlap' && /cancel|long/.test(`${f.element} ${f.detail}`)), JSON.stringify(real));
});

test('la hauteur avant le contenu ne se mesure que sur le premier écran : une page défilée n est pas jugée', () => {
  const header = el({ key: 'header', tag: 'header', header: true, inHeader: true, rect: { x: 0, y: 0, w: 390, h: 60 }, visibleRect: { x: 0, y: 0, w: 390, h: 60 } });
  const content = el({ key: 'p', tag: 'p', content: true, rect: { x: 10, y: 400, w: 300, h: 40 }, visibleRect: { x: 10, y: 400, w: 300, h: 40 } });
  const first = findingsOf(snap([header, content]), parseDisplayConfig(base), 390, true).filter((f) => f.rule === 'chrome-height');
  assert.equal(first.length, 1, 'premier écran : contenu à 47 % de la hauteur');
  const scrolled = snap([header, content]);
  scrolled.document.scrollY = 600;
  assert.deepEqual(findingsOf(scrolled, parseDisplayConfig(base), 390, true).filter((f) => f.rule === 'chrome-height' || f.rule === 'chrome-rows'), []);
});

test('une zone défilante ne laisse mesurer que ce qu elle montre ; un contenu coupé par un débordement masqué reste signalé', async (t) => {
  const browser = await new Browsers().get(false);
  t.after(() => browser.close());
  const tab = await Tab.open(browser);
  const line = (n: number) => `<button style="display:block;width:200px;height:48px;font-size:16px">Choix ${n}</button>`;
  await tab.page.setContent(`<header style="height:60px;font-size:16px">Titre</header>
    <div id="list" style="height:120px;overflow:auto">${[1, 2, 3, 4, 5, 6].map(line).join('')}<div id="cut" style="width:60px;height:20px;overflow:hidden"><span style="white-space:nowrap;font-size:16px">Texte bien trop long</span></div></div>
    <footer><button id="main" style="width:300px;height:96px;font-size:16px">Commencer</button></footer>`);
  const config = parseDisplayConfig({ ...base, widths: [390, 1100], rules: { 'under-header': { params: { selector: 'header' } } } });
  const found = async () => (await measureDisplay(tab.surface(), config)).findings.filter((f) => ['overlap', 'covered-target', 'under-header', 'clipped-content', 'display-measure'].includes(f.rule));
  const scroll = (to: number) => tab.page.evaluate((top) => document.querySelector('#list')?.scrollTo(0, top), to);
  assert.deepEqual(await found(), []);
  await scroll(100);
  assert.deepEqual(await found(), []);
  await scroll(1000);
  assert.ok((await found()).length > 0 && (await found()).every((f) => f.label.startsWith('Texte bien')), JSON.stringify(await found()));
});

test('la hauteur avant le contenu d une fenêtre modale se compte depuis son premier élément', () => {
  const at = (key: string, y: number, h: number, more: Partial<SnapshotElement>) => el({ key, rect: { x: 0, y, w: 390, h }, visibleRect: { x: 0, y, w: 390, h }, ...more });
  const shares = (modal: boolean, form: number) =>
    findingsOf({ ...snap([at('back', 0, 844, {}), at('h2', 420, 30, { tag: 'h2', text: 'Réglages' }), at('form', form, 200, { tag: 'form', content: true })]), ...(modal ? { modal } : {}) }, parseDisplayConfig(base), 390, true)
      .filter((f) => f.rule === 'chrome-height')
      .map((f) => f.value);
  assert.deepEqual(shares(true, 470), []);
  assert.deepEqual(shares(true, 700), ['33 %']);
  assert.deepEqual(shares(false, 470), ['56 %']);
});

test('une fenêtre fermée encore marquée modale laisse mesurer la page et se signale ; ouverte, elle est mesurée seule', async (t) => {
  const browser = await new Browsers().get(false);
  t.after(() => browser.close());
  const tab = await Tab.open(browser);
  const style = 'position:fixed;inset:0;background:#fff';
  const measured = async (panel: string) => {
    await tab.page.setContent(`<button style="position:absolute;left:20px;top:20px;width:10px;height:10px" id="tiny">x</button><div id="panel" aria-modal="true" role="dialog" style="${style};${panel}"><p>Réglages</p></div>`);
    const { findings } = await measureDisplay(tab.surface(), parseDisplayConfig({ ...base, widths: [390, 1100] }));
    return { tiny: findings.some((f) => /tiny/.test(f.element)), told: findings.filter((f) => f.rule === 'display-measure').map((f) => [f.element, f.severity]) };
  };
  for (const closed of ['opacity:0', 'visibility:hidden', 'transform:translateX(100%)']) {
    const { tiny, told } = await measured(closed);
    assert.equal(tiny, true, closed);
    assert.equal(told.length, 1, closed);
    assert.equal(told[0]?.[1], 'indicator');
  }
  assert.deepEqual(await measured('display:none'), { tiny: true, told: [] });
  assert.deepEqual(await measured('opacity:0" aria-hidden="true'), { tiny: true, told: [] });
  assert.deepEqual(await measured(''), { tiny: false, told: [] });
});

test('la cible au doigt se mesure à la zone qui répond, pas à la boîte dessinée', async (t) => {
  const browser = await new Browsers().get(false);
  t.after(() => browser.close());
  const tab = await Tab.open(browser);
  await tab.page.setContent(`<style>
    body{margin:0;font-size:16px;height:3000px} button{position:absolute;width:24px;height:24px;padding:0;border:0;background:#246}
    .wide::after{content:'';position:absolute;inset:-10px} .cut{overflow:hidden}
    #list{position:absolute;left:200px;top:300px;width:150px;height:100px;overflow:auto} #list div{position:relative;height:400px}
  </style>
  <button id="wide" class="wide" style="left:60px;top:60px" aria-label="Aide"></button>
  <button id="small" style="left:160px;top:60px" aria-label="Fermer"></button>
  <button id="cut" class="wide cut" style="left:260px;top:60px" aria-label="Couper"></button>
  <button id="eaten" class="wide" style="left:60px;top:200px" aria-label="Avant"></button>
  <button id="eater" class="wide" style="left:90px;top:200px" aria-label="Après"></button>
  <div id="list"><div><button id="scrolled" class="wide" style="left:60px;top:300px" aria-label="Ligne"></button></div></div>
  <label style="position:absolute;left:60px;top:400px;padding:16px 14px;display:block"><input id="box" type="checkbox"> Son</label>
  <button id="below" class="wide" style="left:60px;top:2500px" aria-label="Bas"></button>`);
  const { findings, error } = await measureDisplay(tab.surface(), parseDisplayConfig({ ...base, widths: [390, 1100] }));
  assert.equal(error, undefined);
  assert.deepEqual(findings.filter((f) => f.rule === 'touch-target').map((f) => [f.element, f.value]), [
    ['#small', '24 × 24 px'],
    ['#cut', '24 × 24 px'],
    ['#eaten', '30 × 44 px'],
  ]);
  assert.equal(await tab.page.evaluate(() => scrollY + (document.querySelector('#list')?.scrollTop ?? NaN)), 0);
});

test('la dernière ligne entamée d une liste défilante dans une fenêtre modale n est pas un contenu masqué ; un contenu coupé l est', async (t) => {
  const browser = await new Browsers().get(false);
  t.after(() => browser.close());
  const tab = await Tab.open(browser);
  const rows = Array.from({ length: 8 }, (_, i) => `<li><button style="display:block;width:100%;height:48px;font-size:16px">Choix ${i + 1}</button></li>`).join('');
  const clipped = async (list: string, inner = '') => {
    await tab.page.setContent(`<div role="dialog" aria-modal="true" style="position:fixed;left:20px;top:100px;width:300px;height:220px;overflow:hidden;background:#fff;border-radius:12px"><ul id="list" style="margin:0;padding:0;list-style:none;height:220px;${list}">${inner}${rows}</ul></div>`);
    const { findings, error } = await measureDisplay(tab.surface(), parseDisplayConfig({ ...base, widths: [390, 1100], thresholds: false }));
    assert.equal(error, undefined);
    return [...new Set(findings.filter((f) => f.rule === 'clipped-content').map((f) => f.label))];
  };
  for (const list of ['overflow:auto', 'overflow:hidden auto', 'overflow-x:clip;overflow-y:scroll']) assert.deepEqual(await clipped(list), [], list);
  // La fenêtre elle-même coupe sa liste, qui ne défile pas : ce contenu ne se voit jamais.
  assert.ok((await clipped('overflow:visible')).includes('Choix 5'));
  // Coupé en largeur par une liste qui ne défile qu'en hauteur.
  assert.deepEqual(await clipped('overflow:hidden auto', '<li><button style="width:420px;height:48px">Très large</button></li>'), ['Très large']);
});
