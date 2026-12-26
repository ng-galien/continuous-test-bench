import type { Bounds } from './contract.ts';

/** Mesures d'une capture : calculs purs sur des pixels RVBA. */

export type Picture = { width: number; height: number; data: Uint8Array };
/** Contour en pixels de l'image. */
export type Outline = readonly (readonly [number, number])[];
export type Toward = 'any' | 'lighter' | 'darker' | 'redder';

const channel = (picture: Picture, at: number, offset: number): number => picture.data[at * 4 + offset] ?? 0;
const light = (picture: Picture, at: number): number => 0.2126 * channel(picture, at, 0) + 0.7152 * channel(picture, at, 1) + 0.0722 * channel(picture, at, 2);
const redness = (picture: Picture, at: number): number => channel(picture, at, 0) - (channel(picture, at, 1) + channel(picture, at, 2)) / 2;

/** Rangs des pixels dont le centre est dans le contour. */
export function insideOutline(width: number, height: number, outline: Outline): number[] {
  const inside: number[] = [];
  for (let y = 0; y < height; y++) {
    const cuts = outline
      .flatMap(([x1, y1], i) => {
        const [x2, y2] = outline[(i + 1) % outline.length] ?? [x1, y1];
        const row = y + 0.5;
        return y1 > row === y2 > row ? [] : [x1 + ((row - y1) / (y2 - y1)) * (x2 - x1)];
      })
      .sort((a, b) => a - b);
    for (let i = 0; i + 1 < cuts.length; i += 2) {
      const last = Math.min(width - 1, Math.ceil((cuts[i + 1] ?? 0) - 0.5) - 1);
      for (let x = Math.max(0, Math.ceil((cuts[i] ?? 0) - 0.5)); x <= last; x++) inside.push(y * width + x);
    }
  }
  return inside;
}

const farthest = (a: Picture, b: Picture, at: number): number => Math.max(...[0, 1, 2].map((offset) => Math.abs(channel(a, at, offset) - channel(b, at, offset))));

const differs: Record<Toward, (now: Picture, before: Picture, at: number) => number> = {
  any: farthest,
  lighter: (now, before, at) => light(now, at) - light(before, at),
  darker: (now, before, at) => light(before, at) - light(now, at),
  redder: (now, before, at) => redness(now, at) - redness(before, at),
};

/** Part des pixels de la zone qui s'écartent d'au moins `delta` niveaux de l'autre image. */
export function changedShare(now: Picture, before: Picture, zone: readonly number[], toward: Toward, delta: number): number {
  if (!zone.length) return 0;
  return zone.filter((at) => differs[toward](now, before, at) >= delta).length / zone.length;
}

/** Part de la zone où le fond se voit : le même dessin sur fond noir puis blanc n'y donne pas la même couleur. */
export function gapShare(onBlack: Picture, onWhite: Picture, zone: readonly number[]): number {
  return changedShare(onWhite, onBlack, zone, 'lighter', 128);
}

/** Clarté moyenne d'une image, de 0 à 1. */
export function meanLight(picture: Picture): number {
  const count = picture.width * picture.height;
  let sum = 0;
  for (let at = 0; at < count; at++) sum += light(picture, at);
  return sum / Math.max(1, count) / 255;
}

const linear = (value: number): number => (value / 255 <= 0.04045 ? value / 255 / 12.92 : ((value / 255 + 0.055) / 1.055) ** 2.4);
const luminance = (picture: Picture, at: number): number =>
  0.2126 * linear(channel(picture, at, 0)) + 0.7152 * linear(channel(picture, at, 1)) + 0.0722 * linear(channel(picture, at, 2));

type Color = { r: number; g: number; b: number };

/** Contraste (WCAG) de deux couleurs opaques, de 1 à 21. */
export function colorContrast(a: Color, b: Color): number {
  const [low = 0, high = 0] = [a, b].map(({ r, g, b: blue }) => 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(blue)).sort((x, y) => x - y);
  return (high + 0.05) / (low + 0.05);
}

const oklab = ({ r, g, b }: Color): readonly [number, number, number] => {
  const [red, green, blue] = [linear(r), linear(g), linear(b)];
  const l = Math.cbrt(0.4122214708 * red + 0.5363325363 * green + 0.0514459929 * blue);
  const m = Math.cbrt(0.2119034982 * red + 0.6806995451 * green + 0.1073969566 * blue);
  const s = Math.cbrt(0.0883024619 * red + 0.2817188376 * green + 0.6299787005 * blue);
  return [0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s, 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s, 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s];
};

/** Écart perçu entre deux couleurs opaques, en centièmes d'oklab : 0 pour la même, 100 du noir au blanc. */
export function colorDistance(a: Color, b: Color): number {
  const [[l1, a1, b1], [l2, a2, b2]] = [oklab(a), oklab(b)];
  return 100 * Math.hypot(l1 - l2, a1 - a2, b1 - b2);
}

/** Contraste (WCAG) entre les traits d'un texte et ce qu'ils recouvrent ; `bare` est la même image sans le texte. */
export function textContrast(shown: Picture, bare: Picture): number {
  const pixels = Array.from({ length: shown.width * shown.height }, (_, at) => ({ at, change: farthest(shown, bare, at) }));
  const strongest = pixels.reduce((most, pixel) => Math.max(most, pixel.change), 0);
  if (strongest < 8) return 1;
  const strokes = pixels.filter((pixel) => pixel.change >= strongest * 0.8);
  const mean = (picture: Picture): number => strokes.reduce((sum, pixel) => sum + luminance(picture, pixel.at), 0) / strokes.length;
  const [low = 0, high = 0] = [mean(shown), mean(bare)].sort((a, b) => a - b);
  return (high + 0.05) / (low + 0.05);
}

const printColumns = 16;
const printRows = 9;

/** Empreinte grossière d'une image : clarté moyenne de 144 cases, en hexadécimal. */
export function imagePrint(picture: Picture): string {
  const sums = new Float64Array(printColumns * printRows);
  const counts = new Float64Array(printColumns * printRows);
  for (let at = 0; at < picture.width * picture.height; at++) {
    const column = Math.floor(((at % picture.width) * printColumns) / picture.width);
    const row = Math.floor((Math.floor(at / picture.width) * printRows) / picture.height);
    const cell = row * printColumns + column;
    sums[cell] = (sums[cell] ?? 0) + light(picture, at);
    counts[cell] = (counts[cell] ?? 0) + 1;
  }
  return [...sums].map((sum, cell) => Math.round(sum / Math.max(1, counts[cell] ?? 1)).toString(16).padStart(2, '0')).join('');
}

/** Plus grand écart, de 0 à 255, entre les cases de deux empreintes ; 255 quand elles ne se comparent pas. */
export function printDistance(a: string, b: string): number {
  if (a.length !== b.length || !a.length) return 255;
  const cell = (print: string, i: number): number => Number.parseInt(print.slice(i * 2, i * 2 + 2), 16);
  return Math.max(...Array.from({ length: a.length / 2 }, (_, i) => Math.abs(cell(a, i) - cell(b, i))));
}

export const within = (value: number, bounds: Bounds): boolean => value >= (bounds.atLeast ?? -Infinity) && value <= (bounds.atMost ?? Infinity);
