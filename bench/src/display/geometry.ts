import type { Box, Snapshot, SnapshotElement } from './snapshot.ts';

/** Utilitaires géométriques et colorimétriques purs partagés par les règles d'affichage. */

export type RgbColor = { r: number; g: number; b: number; a: number };
export type HslColor = { h: number; s: number; l: number };
export type ViewportLeaf = { index: number; entry: SnapshotElement; kind: 'text' | 'action' | 'media'; rect: Box };
export type RasterGrid = { grid: Uint8Array[]; columns: number; rows: number };
export type EmptyRect = { area: number; x: number; y: number; w: number; h: number };

const mediaTags = new Set(['img', 'canvas', 'video', 'input', 'textarea', 'select', 'iframe']);

export function ancestors(snapshot: Snapshot, index: number): number[] {
  const chain: number[] = [];
  for (let current = snapshot.elements[index]?.parent ?? -1; current >= 0; current = snapshot.elements[current].parent) {
    chain.push(current);
  }
  return chain;
}

export function insideHorizontalScroller(snapshot: Snapshot, index: number): boolean {
  return (
    Boolean(snapshot.elements[index]?.horizontalScroller) ||
    ancestors(snapshot, index).some((ancestor) => snapshot.elements[ancestor].scrollableX || Boolean(snapshot.elements[ancestor].horizontalScroller))
  );
}

export function insideScroller(snapshot: Snapshot, index: number): boolean {
  const main = snapshot.mainScroller;
  return main !== undefined && main >= 0 ? ancestors(snapshot, index).includes(main) : false;
}

export function intersect(a: Box, b: Box): Box {
  const x = Math.max(a.x, b.x);
  const y = Math.max(a.y, b.y);
  const right = Math.min(a.x + a.w, b.x + b.w);
  const bottom = Math.min(a.y + a.h, b.y + b.h);
  return { x, y, w: Math.max(0, right - x), h: Math.max(0, bottom - y) };
}

export function viewportBox(snapshot: Snapshot): Box {
  return { x: 0, y: 0, w: snapshot.viewport.width, h: snapshot.viewport.height };
}

/** Feuilles visibles sur la première hauteur d'écran ; `content` écarte les barres et zones d'habillage. */
export function viewportLeaves(snapshot: Snapshot, options: { content?: boolean } = {}): ViewportLeaf[] {
  const view = viewportBox(snapshot);
  const leaves: ViewportLeaf[] = [];
  snapshot.elements.forEach((entry, index) => {
    if (options.content && entry.chrome) return;
    let rect: Box | null = null;
    let kind: ViewportLeaf['kind'] | null = null;
    if (entry.textRect) {
      rect = entry.textRect;
      kind = 'text';
    } else if (entry.interactive && !entry.insideInteractive) {
      rect = entry.visibleRect;
      kind = 'action';
    } else if (entry.isSvg || mediaTags.has(entry.tag)) {
      rect = entry.visibleRect;
      kind = 'media';
    }
    if (!rect || !kind) return;
    const visible = intersect(intersect(rect, entry.visibleRect), view);
    if (visible.w < 1 || visible.h < 1) return;
    leaves.push({ index, entry, kind, rect: visible });
  });
  return leaves;
}

/** Marque sur une grille de pas `cell` les cellules couvertes par les rectangles. */
export function raster(snapshot: Pick<Snapshot, 'viewport'>, rects: Box[], cell: number): RasterGrid {
  const columns = Math.max(1, Math.ceil(snapshot.viewport.width / cell));
  const rows = Math.max(1, Math.ceil(snapshot.viewport.height / cell));
  const grid = Array.from({ length: rows }, () => new Uint8Array(columns));
  for (const rect of rects) {
    const left = Math.max(0, Math.floor(rect.x / cell));
    const right = Math.min(columns - 1, Math.ceil((rect.x + rect.w) / cell) - 1);
    const top = Math.max(0, Math.floor(rect.y / cell));
    const bottom = Math.min(rows - 1, Math.ceil((rect.y + rect.h) / cell) - 1);
    for (let row = top; row <= bottom; row++) {
      for (let column = left; column <= right; column++) grid[row][column] = 1;
    }
  }
  return { grid, columns, rows };
}

/** Plus grand rectangle vide dans une grille binaire, par méthode de l'histogramme. */
export function largestEmptyRectangle({ grid, columns }: RasterGrid): EmptyRect {
  const heights = new Array<number>(columns).fill(0);
  let best: EmptyRect = { area: 0, x: 0, y: 0, w: 0, h: 0 };
  grid.forEach((row, rowIndex) => {
    for (let column = 0; column < columns; column++) heights[column] = row[column] ? 0 : heights[column] + 1;
    const stack: { start: number; height: number }[] = [];
    for (let column = 0; column <= columns; column++) {
      const height = column === columns ? 0 : heights[column];
      let start = column;
      while (stack.length && stack[stack.length - 1].height >= height) {
        const top = stack.pop()!;
        const area = top.height * (column - top.start);
        if (area > best.area) best = { area, x: top.start, y: rowIndex - top.height + 1, w: column - top.start, h: top.height };
        start = top.start;
      }
      stack.push({ start, height });
    }
  });
  return best;
}

export function describe(entry: SnapshotElement): string {
  const label = entry.label || entry.text;
  return label ? `${entry.key} « ${label.slice(0, 60)} »` : entry.key;
}

/** Lit `rgb(...)`, `rgba(...)`, `color(srgb ...)`, `#rgb` ou `#rrggbb` ; une couleur transparente renvoie `null`. */
export function parseColor(value: string | undefined): RgbColor | null {
  if (!value) return null;
  const trimmed = value.trim().toLowerCase();
  if (!trimmed || trimmed === 'transparent') return null;
  const hexMatch = /^#([0-9a-f]{3}|[0-9a-f]{6})$/.exec(trimmed);
  if (hexMatch) {
    const raw = hexMatch[1];
    const full = raw.length === 3 ? raw.split('').map((c) => c + c).join('') : raw;
    return {
      r: Number.parseInt(full.slice(0, 2), 16),
      g: Number.parseInt(full.slice(2, 4), 16),
      b: Number.parseInt(full.slice(4, 6), 16),
      a: 1,
    };
  }
  const numbers = (trimmed.match(/[\d.]+/g) ?? []).map(Number);
  if (numbers.length < 3) return null;
  let [r, g, b, a = 1] = numbers;
  if (trimmed.startsWith('color(')) {
    r *= 255;
    g *= 255;
    b *= 255;
  }
  if (a <= 0) return null;
  return { r, g, b, a };
}

export function toHex(value: string | undefined): string {
  const color = parseColor(value);
  if (!color || color.a < 0.05) return 'transparent';
  const part = (n: number) => Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, '0').toUpperCase();
  return `#${part(color.r)}${part(color.g)}${part(color.b)}`;
}

export function hsl({ r, g, b }: Pick<RgbColor, 'r' | 'g' | 'b'>): HslColor {
  const rr = r / 255;
  const gg = g / 255;
  const bb = b / 255;
  const max = Math.max(rr, gg, bb);
  const min = Math.min(rr, gg, bb);
  const l = (max + min) / 2;
  if (max === min) return { h: 0, s: 0, l };
  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  const h = (max === rr ? (gg - bb) / d + (gg < bb ? 6 : 0) : max === gg ? (bb - rr) / d + 2 : (rr - gg) / d + 4) * 60;
  return { h, s, l };
}

export function luminance({ r, g, b }: Pick<RgbColor, 'r' | 'g' | 'b'>): number {
  const channel = (value: number) => {
    const c = value / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
}

export function contrast(a: Pick<RgbColor, 'r' | 'g' | 'b'>, b: Pick<RgbColor, 'r' | 'g' | 'b'>): number {
  const [light, dark] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (light + 0.05) / (dark + 0.05);
}
