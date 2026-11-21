import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseDisplayConfig, planWidths, rulesInForce } from '../src/display/config.ts';
import { designMatches } from '../src/display/rules.ts';
import type { Snapshot, SnapshotElement } from '../src/display/snapshot.ts';
import { findingsOf, measureDisplay, newPlan, type DisplaySurface } from '../src/display/sweep.ts';
import { groupDefects } from '../src/response.ts';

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
function fakeSurface(signature: string, resources: string[] = []) {
  const log: string[] = [];
  let width = 1100;
  const surface: DisplaySurface = {
    viewport: () => ({ width, height: 800 }),
    resize: async (w) => {
      width = w;
      log.push(`largeur ${w}`);
    },
    evaluate: async (fn: any) => {
      if (fn.name === 'pageFacts') return { resources } as any;
      if (fn.name === 'readThresholds') return [{ width: 768, query: '(max-width: 767px)', source: '/s.css' }] as any;
      if (fn.name === 'collectSnapshot') {
        log.push(`relevé ${width}`);
        return snap([], width) as any;
      }
      return undefined as any;
    },
    screenshot: async () => ({ jpeg: new Uint8Array(), width, height: 800 }),
    touch: async (on) => void log.push(on ? 'doigt' : 'souris'),
  };
  return { surface, log };
}

test('un pas que le changement ne touche pas est mesuré à la largeur du parcours seule ; chaque pas est mesuré', async () => {
  const config = parseDisplayConfig({ ...base, thresholds: true });
  const plan = newPlan(false, ['/static/style.css']);
  const quiet = fakeSurface('a', ['/static/other.css']);
  assert.equal((await measureDisplay(quiet.surface, config, plan)).scope, 'current');
  assert.deepEqual(quiet.log, ['relevé 1100']);
  const touched = fakeSurface('b', ['/static/style.css']);
  const result = await measureDisplay(touched.surface, config, plan);
  assert.equal(result.scope, 'all');
  assert.equal(result.touched, true);
  const all = ['relevé 1100', 'doigt', 'largeur 390', 'relevé 390', 'largeur 767', 'relevé 767', 'souris', 'largeur 768', 'relevé 768', 'largeur 1100'];
  assert.deepEqual(touched.log, all);
  const again = fakeSurface('b', ['/static/style.css']);
  assert.equal((await measureDisplay(again.surface, config, plan)).scope, 'all');
  assert.deepEqual(again.log, all);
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
