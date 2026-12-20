import { raster } from './geometry.ts';
import type { DisplayRule, Hit, Params } from './rules.ts';
import type { Box, Snapshot, SnapshotElement } from './snapshot.ts';

/** Règles exploratoires sur les éléments répétés d'une liste : remplissage, alignement, hauteur et composant partagé. */

type ListLeaf = { entry: SnapshotElement; rect: Box; kind: 'text' | 'media' };
type ListItem = { index: number; entry: SnapshotElement; leaves: ListLeaf[] };
type ListBand = { top: number; bottom: number; leaves: ListLeaf[] };
type ExclusionEntry = { key: string; reason?: string };

const num = (v: unknown, fallback = 0) => (typeof v === 'number' && Number.isFinite(v) ? v : fallback);

function childrenMap(snapshot: Snapshot): Map<number, number[]> {
  const map = new Map<number, number[]>();
  snapshot.elements.forEach((entry, index) => {
    const list = map.get(entry.parent);
    if (list) list.push(index);
    else map.set(entry.parent, [index]);
  });
  return map;
}

function leavesOf(snapshot: Snapshot, childMap: Map<number, number[]>, root: number): ListLeaf[] {
  const leaves: ListLeaf[] = [];
  const stack = [...(childMap.get(root) ?? [])];
  while (stack.length) {
    const index = stack.pop()!;
    const entry = snapshot.elements[index];
    if (entry.textRect) leaves.push({ entry, rect: entry.textRect, kind: 'text' });
    else if (entry.isSvg || ['img', 'input', 'select', 'textarea'].includes(entry.tag)) {
      leaves.push({ entry, rect: entry.visibleRect, kind: 'media' });
    }
    stack.push(...(childMap.get(index) ?? []));
  }
  return leaves.filter((leaf) => leaf.rect.w >= 1 && leaf.rect.h >= 1);
}

/** Éléments répétés regroupés par liste (au moins `minimumItems` frères de même signature). */
export function listItems(snapshot: Snapshot, params: Params): ListItem[][] {
  const minimumItems = num(params.minimumItems, 3);
  const minimumWidth = num(params.minimumWidth, 0.5);
  const childMap = childrenMap(snapshot);
  const lists: ListItem[][] = [];
  for (const [parent, indexes] of childMap) {
    if (parent < 0) continue;
    const byKey = new Map<string, number[]>();
    for (const index of indexes) {
      const entry = snapshot.elements[index];
      if (entry.rect.w < snapshot.viewport.width * minimumWidth || entry.rect.h < 24) continue;
      const signature = entry.key.replace(/:\d+$/, '');
      const group = byKey.get(signature);
      if (group) group.push(index);
      else byKey.set(signature, [index]);
    }
    for (const group of byKey.values()) {
      if (group.length < minimumItems) continue;
      const items = group
        .map((index) => ({ index, entry: snapshot.elements[index], leaves: leavesOf(snapshot, childMap, index) }))
        .filter((item) => item.leaves.length >= 2);
      if (items.length >= minimumItems) lists.push(items);
    }
  }
  return lists;
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)] ?? 0;
}

function bandsOf(item: ListItem): ListBand[] {
  const bands: ListBand[] = [];
  for (const leaf of [...item.leaves].sort((a, b) => a.rect.y - b.rect.y)) {
    const middle = leaf.rect.y + leaf.rect.h / 2;
    const band = bands.find((entry) => middle >= entry.top && middle <= entry.bottom);
    if (band) band.leaves.push(leaf);
    else bands.push({ top: leaf.rect.y, bottom: leaf.rect.y + leaf.rect.h, leaves: [leaf] });
  }
  return bands;
}

function matchesComponent(snapshot: Snapshot, entry: SnapshotElement, rowSlot: string, rowSelector: string): boolean {
  if (rowSlot && entry.slot === rowSlot) return true;
  if (!rowSelector) return false;
  if (snapshot.rowSelector === rowSelector && entry.rowComponent !== undefined) return entry.rowComponent;
  for (const rawPart of rowSelector.split(',')) {
    const part = rawPart.trim();
    if (!part) continue;
    const slotMatch = /^\[data-slot=["']?([^"'\]\s]+)["']?\]$/.exec(part);
    if (slotMatch && entry.slot === slotMatch[1]) return true;
    if (entry.key.includes(part)) return true;
    const segment = entry.key.split(' › ').at(-1) ?? '';
    if (part.startsWith('.') && segment.split('.').slice(1).includes(part.slice(1))) return true;
    if (part.startsWith('#') && segment === part) return true;
    if (/^[a-z][a-z0-9-]*$/i.test(part) && entry.tag === part.toLowerCase()) return true;
  }
  return false;
}

function insideRowComponent(snapshot: Snapshot, index: number, rowSlot: string, rowSelector: string): boolean {
  for (let current = index; current >= 0; current = snapshot.elements[current].parent) {
    if (matchesComponent(snapshot, snapshot.elements[current], rowSlot, rowSelector)) return true;
  }
  return false;
}

const listDefaults = { minimumItems: 3, minimumWidth: 0.5 };

const listItemFill: DisplayRule = {
  id: 'list-item-fill',
  title: 'Élément de liste peu rempli',
  statement: "Part médiane de la surface d'un élément répété de liste couverte par ses textes et icônes.",
  input: 'all',
  defaultEnabled: false,
  defaultSeverity: 'indicator',
  family: 'lists',
  params: { ...listDefaults, minimum: 20 },
  evaluate(snapshot, params) {
    const minimum = num(params.minimum, 20);
    return listItems(snapshot, params).flatMap((items): Hit[] => {
      const fills = items.map((item) => {
        const box = item.entry.visibleRect;
        const shifted = item.leaves.map((leaf) => ({ ...leaf.rect, x: leaf.rect.x - box.x, y: leaf.rect.y - box.y }));
        const { grid, columns, rows } = raster({ viewport: { width: Math.max(1, box.w), height: Math.max(1, box.h) } }, shifted, 2);
        const covered = grid.reduce((sum, row) => sum + row.reduce((total, value) => total + value, 0), 0);
        return Math.round((covered / (columns * rows)) * 100);
      });
      const value = median(fills);
      return value < minimum
        ? [{ index: items[0].index, value: `${value} %`, expected: `au moins ${minimum} %`, detail: `${items.length} éléments` }]
        : [];
    });
  },
};

const listItemLoneSmall: DisplayRule = {
  id: 'list-item-lone-small',
  title: 'Petit élément seul sur sa rangée',
  statement: "Dans un élément répété de liste, aucune petite icône ni texte étroit n'occupe seul une rangée.",
  input: 'all',
  defaultEnabled: false,
  defaultSeverity: 'indicator',
  family: 'lists',
  params: { ...listDefaults, maximumWidth: 32 },
  evaluate(snapshot, params) {
    const maximumWidth = num(params.maximumWidth, 32);
    return listItems(snapshot, params).flatMap((items): Hit[] => {
      const lone = items
        .map((item) => bandsOf(item).find((band) => band.leaves.length === 1 && band.leaves[0].rect.w < maximumWidth))
        .filter((band): band is ListBand => Boolean(band));
      if (lone.length * 2 < items.length) return [];
      const leaf = lone[0].leaves[0];
      return [
        {
          index: snapshot.elements.indexOf(leaf.entry),
          value: `${Math.round(leaf.rect.w)} px`,
          expected: `au moins ${maximumWidth} px ou accompagné`,
          detail: `seul sur sa rangée dans ${lone.length} élément(s) sur ${items.length}`,
        },
      ];
    });
  },
};

const listItemHeightPerRow: DisplayRule = {
  id: 'list-item-height-per-row',
  title: 'Élément de liste haut pour son contenu',
  statement: "Hauteur médiane d'un élément répété de liste rapportée au nombre de rangées qu'il contient.",
  input: 'all',
  defaultEnabled: false,
  defaultSeverity: 'indicator',
  family: 'lists',
  params: { ...listDefaults, maximum: 40 },
  evaluate(snapshot, params) {
    const maximum = num(params.maximum, 40);
    return listItems(snapshot, params).flatMap((items): Hit[] => {
      const value = median(items.map((item) => Math.round(item.entry.rect.h / Math.max(1, bandsOf(item).length))));
      return value > maximum
        ? [{ index: items[0].index, value: `${value} px/rangée`, expected: `au plus ${maximum} px/rangée`, detail: `${items.length} éléments` }]
        : [];
    });
  },
};

const listItemTrailingIcon: DisplayRule = {
  id: 'list-item-trailing-icon',
  title: 'Signe en bout de ligne déjà cliquable',
  statement: "Un élément répété entièrement cliquable ne finit pas par une icône décorative sans rôle propre au bord droit.",
  input: 'all',
  defaultEnabled: false,
  defaultSeverity: 'indicator',
  family: 'lists',
  params: { ...listDefaults, edge: 24, maximumIcon: 24 },
  evaluate(snapshot, params) {
    const edge = num(params.edge, 24);
    const maximumIcon = num(params.maximumIcon, 24);
    return listItems(snapshot, params).flatMap((items): Hit[] => {
      const trailing = items
        .filter((item) => item.entry.interactive)
        .map((item) => {
          const right = item.entry.visibleRect.x + item.entry.visibleRect.w;
          return item.leaves.find(
            (leaf) =>
              leaf.entry.isSvg &&
              !leaf.entry.interactive &&
              Math.max(leaf.rect.w, leaf.rect.h) <= maximumIcon &&
              right - (leaf.rect.x + leaf.rect.w) <= edge &&
              !item.leaves.some((other) => other !== leaf && other.rect.x > leaf.rect.x),
          );
        })
        .filter((leaf): leaf is ListLeaf => Boolean(leaf));
      if (trailing.length * 2 < items.length) return [];
      const leaf = trailing[0];
      return [
        {
          index: snapshot.elements.indexOf(leaf.entry),
          value: `${Math.round(Math.max(leaf.rect.w, leaf.rect.h))} px`,
          expected: 'aucune icône décorative en bout de ligne',
          detail: `${trailing.length} élément(s) sur ${items.length}`,
        },
      ];
    });
  },
};

const listRowComponent: DisplayRule = {
  id: 'list-row-component',
  title: 'Ligne de liste hors composant partagé',
  statement: "Un élément répété de liste utilise le composant de ligne déclaré par le projet.",
  input: 'all',
  defaultEnabled: false,
  defaultSeverity: 'indicator',
  family: 'lists',
  params: { ...listDefaults, rowSlot: '', rowSelector: '', exclusions: [] as ExclusionEntry[] },
  evaluate(snapshot, params) {
    const rowSlot = typeof params.rowSlot === 'string' ? params.rowSlot.trim() : '';
    const rowSelector = typeof params.rowSelector === 'string' ? params.rowSelector.trim() : '';
    if (!rowSlot && !rowSelector) return [];
    const exclusions = Array.isArray(params.exclusions) ? (params.exclusions as ExclusionEntry[]) : [];
    return listItems(snapshot, params).flatMap((items): Hit[] => {
      const first = items[0].entry;
      if (['section', 'details'].includes(first.tag)) return [];
      if (items.some((item) => item.leaves.some((leaf) => ['input', 'select', 'textarea'].includes(leaf.entry.tag)))) return [];
      if (exclusions.some((exclusion) => Boolean(exclusion?.key) && first.key.includes(exclusion.key))) return [];
      const outside = items.filter((item) => !insideRowComponent(snapshot, item.index, rowSlot, rowSelector));
      if (!outside.length) return [];
      const expected = rowSlot ? `data-slot="${rowSlot}"` : rowSelector;
      return [
        {
          index: outside[0].index,
          value: `${outside.length} élément(s)`,
          expected,
          detail: `${outside.length} élément(s) sur ${items.length}`,
        },
      ];
    });
  },
};

export const listRules: DisplayRule[] = [
  listItemFill,
  listItemLoneSmall,
  listItemHeightPerRow,
  listItemTrailingIcon,
  listRowComponent,
];
