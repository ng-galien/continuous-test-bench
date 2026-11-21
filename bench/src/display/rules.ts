import type { Box, Snapshot, SnapshotElement } from './snapshot.ts';

/** Règles d'affichage : chacune s'évalue sur le relevé d'une page à une largeur, avec ses paramètres résolus pour cette largeur. */

export type Input = 'all' | 'touch' | 'pointer';
export type Params = Record<string, number | string>;
/** Résultat d'une règle : élément en défaut (-1 : la page), valeur mesurée, valeur attendue. */
export type Hit = {
  index: number;
  value: string;
  expected: string;
  detail?: string;
  other?: number;
  box?: Box;
  /** Élément relevé hors de la liste des éléments (valeur de référence). */
  element?: { key: string; label: string; except: number[] };
};
/** Valeur de référence du design déclarée par le projet. */
export type DesignEntry = { name: string; selector: string; property: string; expected: string; input?: Input };

export type DisplayRule = {
  id: string;
  title: string;
  /** Ce que la règle exige, en une phrase. */
  statement: string;
  input: Input;
  params: Params;
  evaluate(snapshot: Snapshot, params: Params, context: { design: DesignEntry[]; touch: boolean }): Hit[];
};

const px = (n: number) => `${Math.round(n * 10) / 10} px`;
const cutting = new Set(['hidden', 'clip']);
const num = (v: number | string) => Number(v);

export function ancestors(s: Snapshot, index: number): number[] {
  const chain: number[] = [];
  for (let current = s.elements[index]?.parent ?? -1; current >= 0; current = s.elements[current].parent) chain.push(current);
  return chain;
}

const insideHorizontalScroller = (s: Snapshot, index: number) => ancestors(s, index).some((a) => s.elements[a].scrollableX);
const floating = (s: Snapshot, index: number) => [index, ...ancestors(s, index)].some((i) => ['fixed', 'sticky'].includes(s.elements[i].position));
/** Bords d'un élément, texte qui dépasse sa boîte compris ; visible : partie non masquée par un conteneur. */
function extent(e: SnapshotElement, visible = true): { left: number; right: number } {
  const box = visible ? e.visibleRect : e.rect;
  const text = visible ? e.visibleTextRect : e.textRect;
  return { left: Math.min(box.x, text?.x ?? box.x), right: Math.max(box.x + box.w, text ? text.x + text.w : -Infinity) };
}

const intersect = (a: Box, b: Box): Box => {
  const x = Math.max(a.x, b.x);
  const y = Math.max(a.y, b.y);
  return { x, y, w: Math.max(0, Math.min(a.x + a.w, b.x + b.w) - x), h: Math.max(0, Math.min(a.y + a.h, b.y + b.h) - y) };
};

const overlap: DisplayRule = {
  id: 'overlap',
  title: 'Chevauchement',
  statement: 'Deux textes ou commandes, champs compris, ne se recouvrent pas, sauf un champ et son libellé, et entre couches fixes et contenu.',
  input: 'all',
  params: { minimum: 3 },
  evaluate(s, p) {
    const boxes: { index: number; rect: Box }[] = [];
    s.elements.forEach((e, index) => {
      if (e.visibleTextRect && e.visibleTextRect.w > 0 && e.visibleTextRect.h > 0) boxes.push({ index, rect: e.visibleTextRect });
      if (e.interactive && !e.insideInteractive) boxes.push({ index, rect: e.visibleRect });
    });
    boxes.sort((a, b) => a.rect.y - b.rect.y);
    const chains = new Map<number, Set<number>>();
    const chain = (i: number) => chains.get(i) ?? (chains.set(i, new Set(ancestors(s, i))), chains.get(i)!);
    const hits: Hit[] = [];
    const seen = new Set<string>();
    for (let i = 0; i < boxes.length; i++) {
      for (let j = i + 1; j < boxes.length && boxes[j].rect.y < boxes[i].rect.y + boxes[i].rect.h; j++) {
        const a = boxes[i];
        const b = boxes[j];
        if (a.index === b.index || chain(a.index).has(b.index) || chain(b.index).has(a.index)) continue;
        if (floating(s, a.index) !== floating(s, b.index)) continue;
        const [ea, eb] = [s.elements[a.index], s.elements[b.index]];
        if ((ea.labelControl && ea.labelControl === eb.key) || (eb.labelControl && eb.labelControl === ea.key)) continue;
        const crossing = intersect(a.rect, b.rect);
        if (crossing.w < num(p.minimum) || crossing.h < num(p.minimum)) continue;
        const pair = [a.index, b.index].sort((x, y) => x - y).join('|');
        if (seen.has(pair)) continue;
        seen.add(pair);
        hits.push({ index: a.index, other: b.index, value: `${Math.round(crossing.w)} × ${Math.round(crossing.h)} px`, expected: 'aucun recouvrement', detail: `avec ${describe(s.elements[b.index])}`, box: crossing });
      }
    }
    return hits;
  },
};

const offScreen: DisplayRule = {
  id: 'off-screen',
  title: 'Hors écran',
  statement: "Un élément visible reste dans la largeur de l'écran, sauf dans une zone qui défile horizontalement.",
  input: 'all',
  params: { tolerance: 1 },
  evaluate(s, p) {
    const width = s.viewport.width;
    const out = (e: SnapshotElement) => {
      const { left, right } = extent(e);
      return left < -num(p.tolerance) || right > width + num(p.tolerance);
    };
    return s.elements.flatMap((e, index) => {
      if (!out(e) || e.position === 'fixed' || insideHorizontalScroller(s, index)) return [];
      if (e.parent >= 0 && out(s.elements[e.parent])) return [];
      const { left, right } = extent(e);
      return [{ index, value: right > width ? `jusqu'à ${px(right)}` : `depuis ${px(left)}`, expected: `de 0 à ${width} px` }];
    });
  },
};

const horizontalScroll: DisplayRule = {
  id: 'horizontal-scroll',
  title: 'Défilement horizontal',
  statement: 'Ni la page ni une zone ne défile horizontalement.',
  input: 'all',
  params: { tolerance: 1 },
  evaluate(s, p) {
    const hits: Hit[] = [];
    const width = s.viewport.width;
    if (s.document.scrollWidth - width > num(p.tolerance)) {
      let culprit = -1;
      s.elements.forEach((e, index) => {
        const right = extent(e, false).right;
        if (right <= width + num(p.tolerance) || insideHorizontalScroller(s, index)) return;
        if (e.parent >= 0 && extent(s.elements[e.parent], false).right > width + num(p.tolerance)) return;
        if (culprit < 0 || right > extent(s.elements[culprit], false).right) culprit = index;
      });
      hits.push({ index: culprit, value: `page de ${s.document.scrollWidth} px`, expected: `${width} px` });
    }
    s.elements.forEach((e, index) => {
      if (e.scrollableX) hits.push({ index, value: `contenu de ${e.scrollWidth} px`, expected: `${e.clientWidth} px` });
    });
    return hits;
  },
};

const truncatedText: DisplayRule = {
  id: 'truncated-text',
  title: 'Texte coupé',
  statement: 'Un texte plus long que sa place finit par des points de suspension.',
  input: 'all',
  params: { tolerance: 1 },
  evaluate(s, p) {
    const t = num(p.tolerance);
    return s.elements.flatMap((e, index) => {
      if (!(e.text || (!e.hasBlockChildren && e.inlineChildren > 0))) return [];
      const horizontal = cutting.has(e.overflowX) && e.scrollWidth > e.clientWidth + t && e.textOverflow !== 'ellipsis';
      const vertical = cutting.has(e.overflowY) && e.scrollHeight > e.clientHeight + t + 1 && !e.lineClamp && Boolean(e.text);
      if (!horizontal && !vertical) return [];
      const hidden = horizontal ? e.scrollWidth - e.clientWidth : e.scrollHeight - e.clientHeight;
      return [{ index, value: `${px(hidden)} masqués`, expected: 'texte entier ou points de suspension', detail: horizontal ? 'en largeur' : 'en hauteur' }];
    });
  },
};

const clippedContent: DisplayRule = {
  id: 'clipped-content',
  title: 'Contenu masqué',
  statement: 'Un texte ou une commande ne dépasse pas un conteneur qui masque son débordement.',
  input: 'all',
  params: { tolerance: 2 },
  evaluate(s, p) {
    return s.elements.flatMap((e, index) => {
      if (e.clippedBy < 0 || !(e.text || e.interactive)) return [];
      const owner = s.elements[e.clippedBy];
      if (owner.textOverflow === 'ellipsis' || owner.lineClamp) return [];
      const hidden = Math.max(e.rect.w - e.visibleRect.w, e.rect.h - e.visibleRect.h);
      if (hidden <= num(p.tolerance)) return [];
      const parent = e.parent >= 0 ? s.elements[e.parent] : null;
      if (parent && parent.clippedBy === e.clippedBy && (parent.text || parent.interactive)) return [];
      return [{ index, value: `${px(hidden)} masqués`, expected: `au plus ${px(num(p.tolerance))}`, detail: `par ${owner.key}` }];
    });
  },
};

const touchTarget: DisplayRule = {
  id: 'touch-target',
  title: 'Cible au doigt',
  statement: "Au doigt, une commande offre une zone d'appui de la taille minimale ; un lien dans une phrase en est exempté.",
  input: 'touch',
  params: { minimum: 44 },
  evaluate(s, p) {
    return s.elements.flatMap((e, index) => {
      if (!e.interactive || e.inSentence || e.insideInteractive) return [];
      const size = Math.min(e.touchRect.w, e.touchRect.h);
      return size < num(p.minimum) - 0.5 ? [{ index, value: `${Math.round(e.touchRect.w)} × ${Math.round(e.touchRect.h)} px`, expected: `au moins ${p.minimum} px` }] : [];
    });
  },
};

const coveredTarget: DisplayRule = {
  id: 'covered-target',
  title: 'Commande recouverte',
  statement: "Aucun autre élément ne recouvre une commande au centre ni aux coins de sa partie visible à l'écran.",
  input: 'all',
  params: {},
  evaluate(s) {
    return s.elements.flatMap((e, index) => (e.covered ? [{ index, value: `par ${e.covered}`, expected: 'à découvert' }] : []));
  },
};

const textSize: DisplayRule = {
  id: 'text-size',
  title: 'Taille du texte',
  statement: 'Un texte visible est écrit au moins à la taille minimale.',
  input: 'all',
  params: { minimum: 14 },
  evaluate(s, p) {
    return s.elements.flatMap((e, index) => (e.text && e.fontSize < num(p.minimum) - 0.05 ? [{ index, value: px(e.fontSize), expected: `au moins ${p.minimum} px` }] : []));
  },
};

const iconSize: DisplayRule = {
  id: 'icon-size',
  title: "Taille d'icône",
  statement: "L'icône d'une commande sans libellé mesure au moins la taille minimale.",
  input: 'all',
  params: { minimum: 16 },
  evaluate(s, p) {
    return s.elements.flatMap((e, index) => {
      if (!e.isSvg || !e.insideInteractive || e.commandLabelled) return [];
      const size = Math.max(e.rect.w, e.rect.h);
      return size > 0 && size < num(p.minimum) - 0.5 ? [{ index, value: px(size), expected: `au moins ${p.minimum} px` }] : [];
    });
  },
};

const edgeMargin: DisplayRule = {
  id: 'edge-margin',
  title: 'Marge au bord',
  statement: "Un texte commence et finit à la marge minimale des bords de l'écran.",
  input: 'all',
  params: { minimum: 8 },
  evaluate(s, p) {
    const width = s.viewport.width;
    return s.elements.flatMap((e, index) => {
      const shown = e.visibleTextRect ?? e.textRect;
      if (!shown || shown.w < 1 || e.visibleRect.w < 1 || insideHorizontalScroller(s, index)) return [];
      const left = shown.x;
      const right = width - (shown.x + shown.w);
      const margin = Math.min(left, right);
      if (margin >= num(p.minimum) || margin < -1) return [];
      return [{ index, value: px(margin), expected: `au moins ${p.minimum} px`, detail: left < right ? 'à gauche' : 'à droite' }];
    });
  },
};

const lineLength: DisplayRule = {
  id: 'line-length',
  title: 'Colonne étroite',
  statement: 'Un paragraphe de plusieurs lignes compte au moins le minimum de caractères par ligne.',
  input: 'all',
  params: { minimum: 25, lines: 3 },
  evaluate(s, p) {
    return s.elements.flatMap((e, index) => {
      if (!e.textRect || e.textRect.lines < num(p.lines) || e.interactive || e.tag === 'pre' || e.whiteSpace.startsWith('pre')) return [];
      const lines = Math.max(1, Math.round(e.textRect.h / e.lineHeight));
      if (lines < num(p.lines)) return [];
      const perLine = Math.round(e.text.length / lines);
      return perLine < num(p.minimum) ? [{ index, value: `${perLine} car./ligne`, expected: `au moins ${p.minimum}` }] : [];
    });
  },
};

const nestedScroll: DisplayRule = {
  id: 'nested-scroll',
  title: 'Défilement imbriqué',
  statement: 'Une zone qui défile ne se trouve pas dans une autre zone, ou la page, qui défile dans le même sens.',
  input: 'all',
  params: {},
  evaluate(s) {
    return s.elements.flatMap((e, index) => {
      const chain = ancestors(s, index).map((a) => s.elements[a]);
      const axes = [
        ...(e.scrollableY && (s.document.scrollsY || chain.some((a) => a.scrollableY)) ? ['vertical'] : []),
        ...(e.scrollableX && (s.document.scrollsX || chain.some((a) => a.scrollableX)) ? ['horizontal'] : []),
      ];
      return axes.length ? [{ index, value: axes.join(' et '), expected: 'une zone par sens' }] : [];
    });
  },
};

const loneWrap: DisplayRule = {
  id: 'lone-wrap',
  title: 'Élément seul à la ligne',
  statement: "Les éléments d'une rangée tiennent sur une ligne ou passent à la ligne par groupes entiers.",
  input: 'all',
  params: { share: 0.6 },
  evaluate(s, p) {
    const children = new Map<number, number[]>();
    s.elements.forEach((e, index) => children.set(e.parent, [...(children.get(e.parent) ?? []), index]));
    const hits: Hit[] = [];
    s.elements.forEach((container, index) => {
      const row = (container.display.endsWith('flex') && container.flexDirection === 'row' && container.flexWrap !== 'nowrap') || container.tag === 'tr';
      if (!row) return;
      const items = (children.get(index) ?? []).filter((i) => !['absolute', 'fixed'].includes(s.elements[i].position) && s.elements[i].rect.w > 0 && s.elements[i].rect.h > 0);
      if (items.length < 2) return;
      const lines: { top: number; bottom: number; items: number[] }[] = [];
      for (const i of items) {
        const r = s.elements[i].rect;
        const line = lines.find((l) => r.y < l.bottom - 2 && r.y + r.h > l.top + 2);
        if (line) {
          line.items.push(i);
          line.top = Math.min(line.top, r.y);
          line.bottom = Math.max(line.bottom, r.y + r.h);
        } else lines.push({ top: r.y, bottom: r.y + r.h, items: [i] });
      }
      if (lines.length < 2) return;
      const alone = lines.find((l) => l.items.length === 1 && s.elements[l.items[0]].rect.w < container.rect.w * num(p.share));
      if (alone) hits.push({ index: alone.items[0], value: `seul sur 1 ligne de ${lines.length}`, expected: 'rangée entière', detail: `dans ${container.key}` });
    });
    return hits;
  },
};

const underHeader: DisplayRule = {
  id: 'under-header',
  title: 'Sous le bandeau',
  statement: 'Aucun texte ni commande du contenu ne passe sous le bandeau désigné par le projet.',
  input: 'all',
  params: { selector: '' },
  evaluate(s) {
    const header = s.elements.findIndex((e) => e.header);
    if (header < 0) return [];
    const band = s.elements[header].visibleRect;
    return s.elements.flatMap((e, index) => {
      if (index === header || ancestors(s, index).includes(header) || ancestors(s, header).includes(index) || e.position === 'fixed') return [];
      if (!(e.visibleTextRect || (e.interactive && !e.insideInteractive))) return [];
      const v = e.visibleRect;
      const under = v.y < band.y + band.h - 1 && v.y + v.h > band.y + 1 && v.x + v.w > band.x && v.x < band.x + band.w;
      return under ? [{ index, value: `de ${px(v.y)} à ${px(v.y + v.h)}`, expected: `sous ${px(band.y + band.h)}` }] : [];
    });
  },
};

/** Haut du premier élément de contenu du premier écran, ou null quand l'écran n'en montre aucun. */
export function contentStart(s: Snapshot, fullWidthRow: number): number | null {
  let start: number | null = null;
  for (const e of s.elements) {
    if (e.inHeader || e.position === 'fixed') continue;
    const row = e.interactive && !e.insideInteractive && e.rect.w >= s.viewport.width * fullWidthRow;
    const paragraph = e.textRect && e.textRect.lines >= 2 && !/^h[1-6]$/.test(e.tag) && !e.interactive;
    if (!e.content && !row && !paragraph) continue;
    const top = e.visibleRect.y;
    if (top < 0 || top >= s.viewport.height || e.visibleRect.h < 1) continue;
    if (start === null || top < start) start = top;
  }
  return start;
}

const chromeHeight: DisplayRule = {
  id: 'chrome-height',
  title: 'Hauteur avant le contenu',
  statement: "Les en-têtes, titres et barres au-dessus du premier contenu occupent au plus la part maximale de la hauteur de l'écran.",
  input: 'all',
  params: { maximum: 25, fullWidthRow: 0.6, content: 'p, ul, ol, table, img, dl, form' },
  evaluate(s, p) {
    const start = contentStart(s, num(p.fullWidthRow));
    if (start === null) return [];
    const share = Math.round((start / s.viewport.height) * 100);
    return share > num(p.maximum) ? [{ index: -1, value: `${share} %`, expected: `au plus ${p.maximum} %` }] : [];
  },
};

const chromeRows: DisplayRule = {
  id: 'chrome-rows',
  title: 'Rangées avant le contenu',
  statement: 'Au plus le nombre maximal de rangées de commandes est empilé au-dessus du premier contenu.',
  input: 'all',
  params: { maximum: 2, fullWidthRow: 0.6 },
  evaluate(s, p) {
    const start = contentStart(s, num(p.fullWidthRow));
    if (start === null) return [];
    const bands: { top: number; bottom: number }[] = [];
    for (const e of s.elements) {
      if (!e.interactive || e.insideInteractive || e.position === 'fixed') continue;
      const { y, h } = e.visibleRect;
      if (h < 1 || y < 0 || y + h > start + 1) continue;
      const middle = y + h / 2;
      if (!bands.some((b) => middle >= b.top && middle <= b.bottom)) bands.push({ top: y, bottom: y + h });
    }
    return bands.length > num(p.maximum) ? [{ index: -1, value: `${bands.length} rangées`, expected: `au plus ${p.maximum}` }] : [];
  },
};

const menuLine: DisplayRule = {
  id: 'menu-line',
  title: 'Ligne de menu coupée',
  statement: "Chaque entrée d'un menu tient sur une ligne.",
  input: 'all',
  params: {},
  evaluate(s) {
    return s.elements.flatMap((e, index) => (/^menuitem/.test(e.role) && e.lines > 1 ? [{ index, value: `${e.lines} lignes`, expected: '1 ligne' }] : []));
  },
};

/** Valeur attendue d'une valeur de référence : couleur, police, longueur, plage de longueurs (« 40px..52px ») ou nombre. */
export function designMatches(expected: string, actual: string, tolerance: number): boolean {
  const range = expected.match(/^([\d.]+)px\.\.([\d.]+)px$/);
  if (range) {
    const v = Number.parseFloat(actual);
    return v >= Number(range[1]) - tolerance && v <= Number(range[2]) + tolerance;
  }
  if (expected.startsWith('#') || expected === 'transparent') return actual.toUpperCase() === expected.toUpperCase();
  const e = Number.parseFloat(expected);
  const a = Number.parseFloat(actual);
  if (Number.isFinite(e) && Number.isFinite(a) && /^-?[\d.]+(px)?$/.test(expected.trim())) return Math.abs(a - e) <= (expected.endsWith('px') ? tolerance : 0);
  return actual.toLowerCase().startsWith(expected.toLowerCase());
}

/** Règle des valeurs de référence : ses entrées viennent du projet ; le relevé porte la valeur calculée de chaque élément visé. */
export const designRuleId = 'design';

const design: DisplayRule = {
  id: designRuleId,
  title: 'Valeur de référence',
  statement: 'Chaque élément visé par une valeur de référence du projet la porte : couleur exacte, longueur à la tolérance près.',
  input: 'all',
  params: { tolerance: 1 },
  evaluate(s, p, { design: entries, touch }) {
    return s.design.flatMap((m) => {
      const entry = entries[m.entry];
      if (!entry || !(entry.input === undefined || entry.input === 'all' || (entry.input === 'touch') === touch) || designMatches(entry.expected, m.actual, num(p.tolerance))) return [];
      return [{ index: -1, value: m.actual, expected: entry.expected, detail: `${entry.name} · ${entry.property}`, box: m.box, element: { key: m.key, label: m.label, except: m.except } }];
    });
  },
};

export const displayRules: DisplayRule[] = [
  overlap,
  offScreen,
  horizontalScroll,
  truncatedText,
  clippedContent,
  touchTarget,
  coveredTarget,
  textSize,
  iconSize,
  edgeMargin,
  lineLength,
  nestedScroll,
  loneWrap,
  underHeader,
  chromeHeight,
  chromeRows,
  menuLine,
  design,
];

export function describe(e: SnapshotElement): string {
  return e.label ? `${e.key} « ${e.label.slice(0, 40)} »` : e.key;
}
