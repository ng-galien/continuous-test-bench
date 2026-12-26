import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { Browsers, Tab } from '../src/browser.ts';
import { balanceRules } from '../src/display/balance.ts';
import { parseColor } from '../src/display/color.ts';
import { contrast, hsl, largestEmptyRectangle, luminance, raster, toHex, viewportLeaves } from '../src/display/geometry.ts';
import { listRules } from '../src/display/lists.ts';
import { collectSnapshot, type Snapshot, type SnapshotElement } from '../src/display/snapshot.ts';

const browsers = new Browsers();
let tab: Tab;

before(async () => {
  tab = await Tab.open(await browsers.get(false));
});
after(async () => {
  await tab.close();
  await browsers.close();
});

function el(over: Partial<SnapshotElement>): SnapshotElement {
  const rect = over.rect ?? { x: 10, y: 10, w: 100, h: 50 };
  return {
    parent: -1,
    key: 'div',
    label: '',
    tag: 'div',
    role: '',
    rect,
    visibleRect: rect,
    touchRect: rect,
    interactive: false,
    inSentence: false,
    insideInteractive: false,
    text: '',
    textRect: null,
    visibleTextRect: null,
    lines: 0,
    fontSize: 16,
    lineHeight: 20,
    whiteSpace: 'normal',
    display: 'block',
    position: 'static',
    flexDirection: 'row',
    flexWrap: 'nowrap',
    overflowX: 'visible',
    overflowY: 'visible',
    textOverflow: 'clip',
    lineClamp: '',
    scrollWidth: rect.w,
    clientWidth: rect.w,
    scrollHeight: rect.h,
    clientHeight: rect.h,
    scrollableX: false,
    scrollableY: false,
    clippedBy: -1,
    isSvg: false,
    commandLabelled: false,
    hasBlockChildren: false,
    inlineChildren: 0,
    inHeader: false,
    content: false,
    header: false,
    labelControl: '',
    covered: '',
    except: [],
    ...over,
  };
}

const snap = (elements: SnapshotElement[], width = 400, height = 800): Snapshot => ({
  viewport: { width, height },
  document: { scrollWidth: width, scrollHeight: height, scrollsX: false, scrollsY: false, scrollX: 0, scrollY: 0 },
  elements,
  design: [],
});

const ruleById = (list: typeof balanceRules, id: string) => {
  const found = list.find((rule) => rule.id === id);
  assert.ok(found, `règle absente : ${id}`);
  return found;
};

const run = (list: typeof balanceRules, id: string, snapshot: Snapshot, params?: Record<string, unknown>) => {
  const rule = ruleById(list, id);
  return rule.evaluate(snapshot, { ...rule.params, ...(params ?? {}) }, { design: [], touch: false });
};

test('les helpers géométriques et colorimétriques calculent vide, teinte et contraste WCAG', () => {
  assert.equal(parseColor('transparent'), null);
  assert.deepEqual(parseColor('#0af'), { r: 0, g: 170, b: 255, a: 1 });
  assert.equal(toHex('rgba(20, 40, 200, 1)'), '#1428C8');
  assert.equal(toHex('rgba(20, 40, 200, 0)'), 'transparent');
  assert.equal(Math.round(hsl({ r: 255, g: 0, b: 0 }).h), 0);
  assert.equal(luminance({ r: 255, g: 255, b: 255 }), 1);
  assert.equal(Math.round(contrast({ r: 0, g: 0, b: 0 }, { r: 255, g: 255, b: 255 }) * 10) / 10, 21);

  const s = snap([el({ key: 'p', text: 'Haut', textRect: { x: 0, y: 0, w: 400, h: 100, lines: 1 }, visibleRect: { x: 0, y: 0, w: 400, h: 100 } })], 400, 400);
  assert.equal(viewportLeaves(s).length, 1);
  const grid = raster(s, viewportLeaves(s).map((leaf) => leaf.rect), 10);
  const empty = largestEmptyRectangle(grid);
  assert.equal(empty.y, 10);
  assert.equal(empty.h, 30);
});

test('toutes les règles lists et balance sont désactivées et indicatrices par défaut', () => {
  assert.equal(listRules.length, 5);
  assert.equal(balanceRules.length, 15);
  for (const rule of [...listRules, ...balanceRules]) {
    assert.equal(rule.defaultEnabled, false, rule.id);
    assert.equal(rule.defaultSeverity, 'indicator', rule.id);
  }
});

test('les cinq règles de liste distinguent une liste brute trop haute et une liste au composant déclaré', () => {
  const ul = el({ parent: -1, key: 'ul.items', tag: 'ul', rect: { x: 0, y: 0, w: 360, h: 360 } });
  const makeRow = (i: number, opts: { slot?: string; height?: number; interactive?: boolean; trailing?: boolean }) => {
    const h = opts.height ?? 120;
    const y = i * h;
    const parent = 1 + i * 4;
    const base = [
      el({ parent: 0, key: `li.row:${i + 1}`, tag: 'li', slot: opts.slot ?? '', interactive: Boolean(opts.interactive), rect: { x: 0, y, w: 360, h }, visibleRect: { x: 0, y, w: 360, h } }),
      el({ parent, key: 'span.title', text: `Ligne ${i + 1}`, rect: { x: 12, y: y + 10, w: 120, h: 20 }, textRect: { x: 12, y: y + 10, w: 120, h: 20, lines: 1 }, visibleRect: { x: 12, y: y + 10, w: 120, h: 20 } }),
      el({ parent, key: 'span.tiny', text: '1', rect: { x: 12, y: y + 60, w: 12, h: 16 }, textRect: { x: 12, y: y + 60, w: 12, h: 16, lines: 1 }, visibleRect: { x: 12, y: y + 60, w: 12, h: 16 } }),
      el({ parent, key: 'svg.chev', tag: 'svg', isSvg: true, rect: { x: opts.trailing ? 336 : 160, y: y + 10, w: 16, h: 16 }, visibleRect: { x: opts.trailing ? 336 : 160, y: y + 10, w: 16, h: 16 } }),
    ];
    return base;
  };
  const faulty = snap([ul, ...makeRow(0, { interactive: true, trailing: true }), ...makeRow(1, { interactive: true, trailing: true }), ...makeRow(2, { interactive: true, trailing: true })]);
  assert.equal(run(listRules, 'list-item-fill', faulty).length, 1);
  assert.equal(run(listRules, 'list-item-lone-small', faulty).length, 1);
  assert.equal(run(listRules, 'list-item-height-per-row', faulty).length, 1);
  assert.equal(run(listRules, 'list-item-trailing-icon', faulty).length, 1);
  assert.equal(run(listRules, 'list-row-component', faulty, { rowSlot: 'item-row' }).length, 1);

  const clean = snap([
    ul,
    ...makeRow(0, { slot: 'item-row', height: 40 }),
    ...makeRow(1, { slot: 'item-row', height: 40 }),
    ...makeRow(2, { slot: 'item-row', height: 40 }),
  ]);
  assert.equal(run(listRules, 'list-row-component', clean, { rowSlot: 'item-row' }).length, 0);
  assert.equal(run(listRules, 'list-row-component', faulty, { rowSlot: 'item-row', exclusions: [{ key: 'li.row' }] }).length, 0);
  assert.equal(run(listRules, 'list-row-component', clean, { rowSelector: '[data-slot="item-row"]' }).length, 0);
  assert.equal(run(listRules, 'list-item-trailing-icon', clean).length, 0);
});

test('les treize métriques balance, le contraste actif et le texte répété réagissent aux écarts', () => {
  const repeated = 'Libellé identique répété';
  const elements = [
    el({ key: 'nav', tag: 'nav', chrome: true, rect: { x: 0, y: 0, w: 400, h: 40 }, visibleRect: { x: 0, y: 0, w: 400, h: 40 } }),
    el({ parent: 0, key: 'a.active', tag: 'a', interactive: true, active: true, fontWeight: 400, background: 'rgb(245, 245, 245)', color: 'rgb(80, 80, 80)', rect: { x: 10, y: 8, w: 80, h: 24 }, visibleRect: { x: 10, y: 8, w: 80, h: 24 } }),
    el({ parent: 1, key: 'span.a', text: 'Onglet Un', fontSize: 14, fontWeight: 400, rect: { x: 14, y: 12, w: 60, h: 16 }, textRect: { x: 14, y: 12, w: 60, h: 16, lines: 1 }, visibleRect: { x: 14, y: 12, w: 60, h: 16 } }),
    el({ parent: 0, key: 'a.idle', tag: 'a', interactive: true, active: false, fontWeight: 400, background: 'rgb(255, 255, 255)', color: 'rgb(90, 90, 90)', rect: { x: 100, y: 8, w: 80, h: 24 }, visibleRect: { x: 100, y: 8, w: 80, h: 24 } }),
    el({ key: 'p:1', text: repeated, fontSize: 16, fontWeight: 400, rect: { x: 10, y: 60, w: 150, h: 24 }, textRect: { x: 10, y: 60, w: 150, h: 24, lines: 1 }, visibleRect: { x: 10, y: 60, w: 150, h: 24 } }),
    el({ key: 'p:2', text: repeated, fontSize: 18, fontWeight: 700, rect: { x: 10, y: 100, w: 150, h: 24 }, textRect: { x: 10, y: 100, w: 150, h: 24, lines: 1 }, visibleRect: { x: 10, y: 100, w: 150, h: 24 } }),
  ];
  const s = snap(elements, 400, 800);

  const gap = run(balanceRules, 'void-largest-gap', s);
  assert.equal(gap.length, 1);
  assert.ok(gap[0].box && gap[0].box.h > 500);
  assert.equal(run(balanceRules, 'density-coverage', s).length, 1);
  assert.equal(run(balanceRules, 'density-elements', s, { low: 10, high: 20 }).length, 1);
  assert.equal(run(balanceRules, 'density-text-blocks', s, { low: 5, high: 20 }).length, 1);
  assert.equal(run(balanceRules, 'void-bottom', s).length, 1);
  assert.equal(run(balanceRules, 'void-side-bias', s).length, 1);
  assert.equal(run(balanceRules, 'balance-horizontal', s).length, 1);
  assert.equal(run(balanceRules, 'balance-vertical', s).length, 1);
  assert.equal(run(balanceRules, 'balance-alignment-axes', s, { low: 2, high: 4 }).length, 1);
  assert.equal(run(balanceRules, 'balance-spacing-values', s, { low: 0, high: 2 }).length, 1);
  assert.equal(run(balanceRules, 'load-font-sizes', s, { low: 1, high: 2 }).length, 1);
  assert.equal(run(balanceRules, 'load-font-weights', s, { low: 1, high: 1 }).length, 1);
  assert.equal(run(balanceRules, 'load-actions', s, { low: 3, high: 10 }).length, 1);
  assert.equal(run(balanceRules, 'active-state-contrast', s).length, 1);
  assert.equal(run(balanceRules, 'repeated-text', s).length, 1);

  elements[1].fontWeight = 700;
  elements[2].fontWeight = 700;
  assert.equal(run(balanceRules, 'active-state-contrast', s).length, 0);
  elements[5].text = 'Autre texte distinct';
  assert.equal(run(balanceRules, 'repeated-text', s).length, 0);
});

test('collectSnapshot sur Chromium alimente correctement lists et balance', async () => {
  await tab.page.setViewportSize({ width: 400, height: 800 });
  await tab.page.setContent(`<!doctype html><html><body style="margin:0;width:400px;font:16px sans-serif">
    <nav style="display:flex;gap:8px">
      <a href="#a" aria-current="page" style="padding:4px 8px;background:#f4f4f4;color:#444">Accueil</a>
      <a href="#b" style="padding:4px 8px;background:#fff;color:#555">Dossiers</a>
    </nav>
    <ul style="list-style:none;padding:0;margin:0">
      <li data-slot="card-row" style="height:40px;display:flex;gap:8px;align-items:center"><span>Item un</span><span>Ok</span></li>
      <li data-slot="card-row" style="height:40px;display:flex;gap:8px;align-items:center"><span>Item deux</span><span>Ok</span></li>
      <li data-slot="card-row" style="height:40px;display:flex;gap:8px;align-items:center"><span>Item trois</span><span>Ok</span></li>
    </ul>
  </body></html>`);
  const snapshot = await tab.surface().evaluate(collectSnapshot, {
    keyAttribute: 'data-testid',
    exceptions: [],
    contentSelector: 'p, ul, li',
    headerSelector: 'header',
    design: [],
    chromeSelector: 'nav',
  });
  assert.equal(run(listRules, 'list-row-component', snapshot, { rowSlot: 'card-row' }).length, 0);
  assert.equal(run(listRules, 'list-row-component', snapshot, { rowSlot: 'other-row' }).length, 1);
  assert.equal(run(balanceRules, 'active-state-contrast', snapshot).length, 1);
});

test('list-row-component résout rowSelector dans le DOM même quand keyAttribute ou #id masque les classes CSS', async () => {
  await tab.page.setViewportSize({ width: 400, height: 800 });
  await tab.page.setContent(`<!doctype html><html><body style="margin:0;width:400px;font:16px sans-serif">
    <div id="row-wrap" class="entry-row">
      <div class="plain-item" style="height:40px;display:flex;gap:8px;align-items:center"><span>Un</span><span>Ok</span></div>
      <div class="plain-item" style="height:40px;display:flex;gap:8px;align-items:center"><span>Deux</span><span>Ok</span></div>
      <div class="plain-item" style="height:40px;display:flex;gap:8px;align-items:center"><span>Trois</span><span>Ok</span></div>
    </div>
    <ul id="rows-by-attr" style="list-style:none;padding:0;margin:0">
      <li data-testid="row" class="entry-row" style="height:40px;display:flex;gap:8px;align-items:center"><span>Un</span><span>Ok</span></li>
      <li data-testid="row" class="entry-row" style="height:40px;display:flex;gap:8px;align-items:center"><span>Deux</span><span>Ok</span></li>
      <li data-testid="row" class="entry-row" style="height:40px;display:flex;gap:8px;align-items:center"><span>Trois</span><span>Ok</span></li>
    </ul>
  </body></html>`);
  const baseOptions = {
    keyAttribute: 'data-testid',
    exceptions: [],
    contentSelector: 'p, ul, li',
    headerSelector: 'header',
    design: [],
    chromeSelector: 'nav',
  };
  const matching = await tab.surface().evaluate(collectSnapshot, { ...baseOptions, rowSelector: '.entry-row' });
  assert.ok(matching.elements.some((item) => item.key === '#row-wrap' && item.rowComponent === true));
  assert.ok(matching.elements.some((item) => item.key === '[data-testid=row]' && item.rowComponent === true));
  assert.equal(run(listRules, 'list-row-component', matching, { rowSelector: '.entry-row' }).length, 0);
  // rowSlot reste exact : aucun data-slot="entry-row" sur ces deux listes, donc deux écarts signalés.
  assert.equal(run(listRules, 'list-row-component', matching, { rowSlot: 'entry-row' }).length, 2);

  const nonMatching = await tab.surface().evaluate(collectSnapshot, { ...baseOptions, rowSelector: '.other-row' });
  assert.equal(run(listRules, 'list-row-component', nonMatching, { rowSelector: '.other-row' }).length, 2);

  // Piège : entry.key contient "entry-row" mais la classe CSS est absente du DOM.
  await tab.page.setContent(`<!doctype html><html><body style="margin:0;width:400px;font:16px sans-serif">
    <ul style="list-style:none;padding:0;margin:0">
      <li data-testid="entry-row" class="plain" style="height:40px;display:flex;gap:8px;align-items:center"><span>Un</span><span>Ok</span></li>
      <li data-testid="entry-row" class="plain" style="height:40px;display:flex;gap:8px;align-items:center"><span>Deux</span><span>Ok</span></li>
      <li data-testid="entry-row" class="plain" style="height:40px;display:flex;gap:8px;align-items:center"><span>Trois</span><span>Ok</span></li>
    </ul>
  </body></html>`);
  const trap = await tab.surface().evaluate(collectSnapshot, { ...baseOptions, rowSelector: '.entry-row' });
  assert.ok(trap.elements.some((item) => item.key === '[data-testid=entry-row]' && item.rowComponent === false));
  assert.equal(run(listRules, 'list-row-component', trap, { rowSelector: '.entry-row' }).length, 1);
  // Même test avec #id masquant la classe directement sur un élément hors clé CSS.
  await tab.page.setContent(`<!doctype html><html><body style="margin:0;width:400px;font:16px sans-serif">
    <ul style="list-style:none;padding:0;margin:0">
      <li id="entry-row" class="plain" style="height:40px;display:flex;gap:8px;align-items:center"><span>Un</span><span>Ok</span></li>
    </ul>
  </body></html>`);
  const idTrap = await tab.surface().evaluate(collectSnapshot, { ...baseOptions, rowSelector: '.entry-row' });
  assert.ok(idTrap.elements.some((item) => item.key === '#entry-row' && item.rowComponent === false));
});
