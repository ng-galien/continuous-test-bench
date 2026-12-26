import { parseColor } from './color.ts';
import { contrast, largestEmptyRectangle, raster, viewportLeaves } from './geometry.ts';
import type { DisplayRule, Hit, Params } from './rules.ts';
import type { Box, Snapshot } from './snapshot.ts';

/** Indicateurs exploratoires d'équilibre d'écran, de densité, de contraste d'état actif et de répétition. */

const cell = 4;
const num = (v: unknown, fallback = 0) => (typeof v === 'number' && Number.isFinite(v) ? v : fallback);

function metricRule(definition: {
  id: string;
  title: string;
  statement: string;
  unit: string;
  low: number;
  high: number;
  measure(snapshot: Snapshot): { value: number; box?: Box };
}): DisplayRule {
  return {
    id: definition.id,
    title: definition.title,
    statement: definition.statement,
    input: 'all',
    defaultEnabled: false,
    defaultSeverity: 'indicator',
    family: 'balance',
    params: { low: definition.low, high: definition.high },
    evaluate(snapshot, params: Params): Hit[] {
      const low = num(params.low, definition.low);
      const high = num(params.high, definition.high);
      const { value, box } = definition.measure(snapshot);
      if (value >= low && value <= high) return [];
      const suffix = definition.unit ? ` ${definition.unit}` : '';
      return [
        {
          index: -1,
          value: `${value}${suffix}`,
          expected: `de ${low} à ${high}${suffix}`,
          severity: 'indicator',
          ...(box ? { box } : {}),
        },
      ];
    },
  };
}

function centroidOffset(snapshot: Snapshot, axis: 'x' | 'y'): number {
  const leaves = viewportLeaves(snapshot, { content: true });
  const total = leaves.reduce((sum, leaf) => sum + leaf.rect.w * leaf.rect.h, 0);
  if (!total) return 0;
  const size = axis === 'x' ? snapshot.viewport.width : snapshot.viewport.height;
  const weighted = leaves.reduce(
    (sum, leaf) => sum + leaf.rect.w * leaf.rect.h * (axis === 'x' ? leaf.rect.x + leaf.rect.w / 2 : leaf.rect.y + leaf.rect.h / 2),
    0,
  );
  return Math.round(((weighted / total - size / 2) / size) * 100);
}

const densityCoverage = metricRule({
  id: 'density-coverage',
  title: 'Surface occupée',
  statement: "Part de la surface de l'écran couverte par du texte, des commandes, des icônes ou des images.",
  unit: '%',
  low: 15,
  high: 60,
  measure(snapshot) {
    const { grid, columns, rows } = raster(
      snapshot,
      viewportLeaves(snapshot).map((leaf) => leaf.rect),
      cell,
    );
    const covered = grid.reduce((sum, row) => sum + row.reduce((count, value) => count + value, 0), 0);
    return { value: Math.round((covered / (columns * rows)) * 100) };
  },
});

const densityElements = metricRule({
  id: 'density-elements',
  title: 'Éléments visibles',
  statement: 'Nombre de textes, commandes, icônes et images visibles sans défiler.',
  unit: '',
  low: 5,
  high: 80,
  measure: (snapshot) => ({ value: viewportLeaves(snapshot).length }),
});

const densityTextBlocks = metricRule({
  id: 'density-text-blocks',
  title: 'Blocs de texte visibles',
  statement: 'Nombre de blocs de texte distincts visibles sans défiler.',
  unit: '',
  low: 3,
  high: 60,
  measure: (snapshot) => ({ value: viewportLeaves(snapshot).filter((leaf) => leaf.kind === 'text').length }),
});

const voidLargestGap = metricRule({
  id: 'void-largest-gap',
  title: 'Plus grand vide',
  statement: "Surface du plus grand rectangle sans contenu, en part de l'écran.",
  unit: '%',
  low: 0,
  high: 35,
  measure(snapshot) {
    const grid = raster(
      snapshot,
      viewportLeaves(snapshot).map((leaf) => leaf.rect),
      cell,
    );
    const best = largestEmptyRectangle(grid);
    return {
      value: Math.round((best.area / (grid.columns * grid.rows)) * 100),
      box: { x: best.x * cell, y: best.y * cell, w: best.w * cell, h: best.h * cell },
    };
  },
});

const voidBottom = metricRule({
  id: 'void-bottom',
  title: 'Vide sous le contenu',
  statement: "Part de la hauteur de l'écran laissée vide sous le dernier élément de contenu.",
  unit: '%',
  low: 0,
  high: 40,
  measure(snapshot) {
    const leaves = viewportLeaves(snapshot, { content: true });
    if (!leaves.length) return { value: 100 };
    const bottom = Math.max(...leaves.map((leaf) => leaf.rect.y + leaf.rect.h));
    return { value: Math.max(0, Math.round(((snapshot.viewport.height - bottom) / snapshot.viewport.height) * 100)) };
  },
});

const voidSideBias = metricRule({
  id: 'void-side-bias',
  title: "Contenu collé d'un côté",
  statement: "Différence entre les marges vides droite et gauche du contenu, en part de la largeur.",
  unit: '%',
  low: -15,
  high: 15,
  measure(snapshot) {
    const leaves = viewportLeaves(snapshot, { content: true });
    if (!leaves.length) return { value: 0 };
    const left = Math.min(...leaves.map((leaf) => leaf.rect.x));
    const right = snapshot.viewport.width - Math.max(...leaves.map((leaf) => leaf.rect.x + leaf.rect.w));
    return { value: Math.round(((right - left) / snapshot.viewport.width) * 100) };
  },
});

const balanceHorizontal = metricRule({
  id: 'balance-horizontal',
  title: 'Équilibre gauche-droite',
  statement: "Écart entre le centre de gravité du contenu et le milieu horizontal de l'écran.",
  unit: '%',
  low: -15,
  high: 15,
  measure: (snapshot) => ({ value: centroidOffset(snapshot, 'x') }),
});

const balanceVertical = metricRule({
  id: 'balance-vertical',
  title: 'Équilibre haut-bas',
  statement: "Écart entre le centre de gravité du contenu et le milieu vertical de l'écran.",
  unit: '%',
  low: -25,
  high: 15,
  measure: (snapshot) => ({ value: centroidOffset(snapshot, 'y') }),
});

const balanceAlignmentAxes = metricRule({
  id: 'balance-alignment-axes',
  title: "Axes d'alignement",
  statement: 'Nombre de positions horizontales distinctes (à 4 px) alignant au moins deux éléments de contenu.',
  unit: '',
  low: 1,
  high: 8,
  measure(snapshot) {
    const counts = new Map<number, number>();
    for (const leaf of viewportLeaves(snapshot, { content: true })) {
      if (leaf.kind === 'media' && leaf.entry.isSvg && leaf.entry.insideInteractive) continue;
      const x = Math.round(leaf.rect.x / 4) * 4;
      counts.set(x, (counts.get(x) ?? 0) + 1);
    }
    return { value: [...counts.values()].filter((count) => count >= 2).length };
  },
});

const balanceSpacingValues = metricRule({
  id: 'balance-spacing-values',
  title: 'Espacements verticaux différents',
  statement: 'Nombre de valeurs distinctes (à 4 px) entre éléments de contenu successifs superposés en largeur (1 à 64 px).',
  unit: '',
  low: 0,
  high: 8,
  measure(snapshot) {
    const leaves = viewportLeaves(snapshot, { content: true })
      .filter((leaf) => !(leaf.entry.isSvg && leaf.entry.insideInteractive))
      .sort((a, b) => a.rect.y - b.rect.y);
    const gaps = new Set<number>();
    leaves.forEach((leaf, position) => {
      const bottom = leaf.rect.y + leaf.rect.h;
      const next = leaves
        .slice(position + 1)
        .find((other) => other.rect.y >= bottom - 0.5 && other.rect.x < leaf.rect.x + leaf.rect.w && other.rect.x + other.rect.w > leaf.rect.x);
      if (!next) return;
      const gap = next.rect.y - bottom;
      if (gap >= 1 && gap <= 64) gaps.add(Math.round(gap / 4) * 4);
    });
    return { value: gaps.size };
  },
});

const loadFontSizes = metricRule({
  id: 'load-font-sizes',
  title: 'Tailles de texte différentes',
  statement: 'Nombre de tailles de caractères distinctes parmi les textes visibles sans défiler.',
  unit: '',
  low: 1,
  high: 5,
  measure: (snapshot) => ({
    value: new Set(
      viewportLeaves(snapshot)
        .filter((leaf) => leaf.kind === 'text')
        .map((leaf) => leaf.entry.fontSize),
    ).size,
  }),
});

const loadFontWeights = metricRule({
  id: 'load-font-weights',
  title: 'Graisses de texte différentes',
  statement: 'Nombre de graisses de caractères distinctes parmi les textes visibles sans défiler.',
  unit: '',
  low: 1,
  high: 3,
  measure: (snapshot) => ({
    value: new Set(
      viewportLeaves(snapshot)
        .filter((leaf) => leaf.kind === 'text')
        .map((leaf) => leaf.entry.fontWeight ?? 400),
    ).size,
  }),
});

const loadActions = metricRule({
  id: 'load-actions',
  title: 'Actions visibles',
  statement: 'Nombre de commandes visibles simultanément sans défiler.',
  unit: '',
  low: 1,
  high: 25,
  measure: (snapshot) => ({
    value: viewportLeaves(snapshot).filter((leaf) => leaf.entry.interactive && !leaf.entry.insideInteractive).length,
  }),
});

const activeStateContrast: DisplayRule = {
  id: 'active-state-contrast',
  title: 'État actif peu visible',
  statement: "Une commande active se distingue de ses voisines inactives par un contraste suffisant ou une graisse nettement plus forte.",
  input: 'all',
  defaultEnabled: false,
  defaultSeverity: 'indicator',
  family: 'balance',
  params: { minimum: 3, weightDifference: 200 },
  evaluate(snapshot, params): Hit[] {
    const minimum = num(params.minimum, 3);
    const weightDifference = num(params.weightDifference, 200);
    const white = { r: 255, g: 255, b: 255 };
    const hits: Hit[] = [];
    snapshot.elements.forEach((entry, index) => {
      if (!entry.active) return;
      const sibling = snapshot.elements.find((other) => other !== entry && other.parent === entry.parent && other.tag === entry.tag && !other.active);
      if (!sibling) return;
      const bgContrast = contrast(parseColor(entry.background) ?? white, parseColor(sibling.background) ?? white);
      const fgContrast = contrast(parseColor(entry.color) ?? white, parseColor(sibling.color) ?? white);
      const ratio = Math.round(Math.max(bgContrast, fgContrast) * 100) / 100;
      const hasVisibleText = snapshot.elements.some((other) => {
        if (!other.text) return false;
        if (other === entry) return true;
        for (let current = other.parent; current >= 0; current = snapshot.elements[current].parent) {
          if (snapshot.elements[current] === entry) return true;
        }
        return false;
      });
      const bolder = hasVisibleText && Math.abs((entry.fontWeight ?? 400) - (sibling.fontWeight ?? 400)) >= weightDifference;
      if (ratio < minimum && !bolder) {
        hits.push({
          index,
          value: `${ratio}:1`,
          expected: `au moins ${minimum}:1 ou écart de graisse ${weightDifference}`,
          severity: 'indicator',
        });
      }
    });
    return hits;
  },
};

const repeatedText: DisplayRule = {
  id: 'repeated-text',
  title: "Texte répété dans l'écran",
  statement: "Un même texte d'au moins la longueur minimale ne devrait pas apparaître inutilement plusieurs fois.",
  input: 'all',
  defaultEnabled: false,
  defaultSeverity: 'indicator',
  family: 'balance',
  params: { minimumLength: 12 },
  evaluate(snapshot, params): Hit[] {
    const minimumLength = num(params.minimumLength, 12);
    const seen = new Map<string, number[]>();
    snapshot.elements.forEach((entry, index) => {
      if (!entry.text || entry.text.length < minimumLength) return;
      const list = seen.get(entry.text);
      if (list) list.push(index);
      else seen.set(entry.text, [index]);
    });
    return [...seen.values()]
      .filter((indexes) => indexes.length > 1)
      .map((indexes) => ({
        index: indexes[1],
        value: `${indexes.length} fois`,
        expected: '1 fois',
        severity: 'indicator',
      }));
  },
};

export const balanceRules: DisplayRule[] = [
  densityCoverage,
  densityElements,
  densityTextBlocks,
  voidLargestGap,
  voidBottom,
  voidSideBias,
  balanceHorizontal,
  balanceVertical,
  balanceAlignmentAxes,
  balanceSpacingValues,
  loadFontSizes,
  loadFontWeights,
  loadActions,
  activeStateContrast,
  repeatedText,
];
