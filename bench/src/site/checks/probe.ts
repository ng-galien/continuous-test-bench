import { parseColor, type ColorReader } from '../../display/color.ts';
import type { Box } from './model.ts';

/** Mesures prises dans la page, posées sous `window.ctbProbe` : contraste, marges, texte coupé, tailles, recouvrements, part visible. */

export type Found = { value: number; note: string; box?: Box };
export type Side = 'left' | 'right' | 'top' | 'bottom';
export type Probe = {
  /** Plus faible contraste des textes affichés sous le sélecteur ; un texte posé sur une image, ou cerné d'un halo, n'est pas mesuré. */
  contrast: (selector: string) => Found | null;
  /** Plus petite distance entre un texte et ce bord de son cadre. */
  inset: (text: string, frame: string, side: Side) => Found | null;
  clipped: (selector: string) => Found;
  textSize: (selector: string) => Found | null;
  targetSide: (selector: string) => Found | null;
  /** Part de l'élément le moins visible, de 0 à 1 : ni hors de l'écran, ni recouverte. */
  shown: (selector: string) => Found | null;
  /** Éléments entiers à l'écran. */
  whole: (selector: string) => Found;
  /** Paires d'éléments qui se recouvrent de plus de cette part du plus petit. */
  crossed: (first: string, second: string, ratio: number) => Found;
  /** Textes affichés qui répondent au motif. */
  matches: (selector: string, pattern: string) => Found;
};
export type ProbedWindow = Window & { ctbProbe: Probe };

/** Exécutée dans la page avec le lecteur de couleur : rien d'autre n'y vient du module. */
function installProbe(parseColor: ColorReader): void {
  type Color = [number, number, number, number];
  type Read = { element: Element; value: number };
  const boxOf = ({ x, y, width, height }: DOMRect): Box => ({ x, y, w: width, h: height });
  const visible = (element: Element): boolean => {
    const { width, height } = element.getBoundingClientRect();
    return width > 0 && height > 0 && element.checkVisibility({ opacityProperty: true, visibilityProperty: true });
  };
  const inWindow = (rect: DOMRect): boolean => rect.bottom > 0 && rect.right > 0 && rect.top < innerHeight && rect.left < innerWidth;
  const all = (selector: string): Element[] => [...document.querySelectorAll(selector)].filter(visible);
  const short = (element: Element): string => ((element instanceof HTMLElement ? element.innerText : element.textContent) ?? '').replace(/\s+/g, ' ').trim().slice(0, 80) || element.getAttribute('aria-label') || element.tagName.toLowerCase();
  const ownText = (element: Element): string => [...element.childNodes].filter((node) => node.nodeType === Node.TEXT_NODE).map((node) => node.textContent ?? '').join(' ').trim();
  const withText = (root: Element): Element[] => [root, ...root.querySelectorAll('*')].filter((element) => !element.closest('svg') && ownText(element) !== '' && visible(element));
  const textsOf = (selector: string): Element[] => [...new Set(all(selector).flatMap(withText))];
  const color = (css: string): Color => {
    const { r, g, b, a } = parseColor(css) ?? { r: 0, g: 0, b: 0, a: 0 };
    return [r, g, b, a];
  };
  const over = ([r, g, b, a]: Color, below: Color): Color => [r * a + below[0] * (1 - a), g * a + below[1] * (1 - a), b * a + below[2] * (1 - a), 1];
  const linear = (channel: number): number => (channel / 255 <= 0.03928 ? channel / 255 / 12.92 : ((channel / 255 + 0.055) / 1.055) ** 2.4);
  const light = ([r, g, b]: Color): number => 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b);
  const upward = (element: Element): Element[] => (element.parentElement ? [element, ...upward(element.parentElement)] : [element]);
  const background = (element: Element): Color | null => {
    const layers: Color[] = [];
    for (const node of upward(element)) {
      const { backgroundImage, backgroundColor } = getComputedStyle(node);
      if (backgroundImage !== 'none') return null;
      const layer = color(backgroundColor);
      layers.push(layer);
      if (layer[3] === 1) break;
    }
    return layers.reverse().reduce<Color>((below, layer) => over(layer, below), [255, 255, 255, 1]);
  };
  const contrastOf = (element: Element): number | null => {
    if (getComputedStyle(element).textShadow !== 'none') return null;
    const below = background(element);
    if (!below) return null;
    const opacity = upward(element).reduce((product, node) => product * Number(getComputedStyle(node).opacity), 1);
    const [r, g, b, a] = color(getComputedStyle(element).color);
    const [first, second] = [light(over([r, g, b, a * opacity], below)), light(below)];
    return (Math.max(first, second) + 0.05) / (Math.min(first, second) + 0.05);
  };
  const lowest = (reads: Read[], step: number, note = ''): Found | null => {
    const [low] = reads.toSorted((a, b) => a.value - b.value);
    return low ? { value: Number((Math.round(low.value / step) * step).toFixed(2)), note: `« ${short(low.element)} »${note ? `, ${note}` : ''}`, box: boxOf(low.element.getBoundingClientRect()) } : null;
  };
  const counted = (elements: Element[], describe: (element: Element) => string = (element) => `« ${short(element)} »`): Found => ({
    value: elements.length,
    note: [...new Set(elements.map(describe))].slice(0, 6).join(' ; '),
    ...(elements[0] ? { box: boxOf(elements[0].getBoundingClientRect()) } : {}),
  });
  /** Étendue du texte seul, sans les marges de son élément. */
  const textRect = (element: Element): DOMRect => {
    const range = document.createRange();
    range.selectNodeContents(element);
    return range.getBoundingClientRect();
  };
  const sidesWords = { left: 'gauche', right: 'droit', top: 'haut', bottom: 'bas' };
  const onTop = (element: Element, x: number, y: number): boolean => {
    const top = document.elementFromPoint(x, y);
    return top !== null && (element.contains(top) || top.contains(element));
  };
  const hides = (value: string): boolean => value === 'hidden' || value === 'clip';
  const cut = (element: Element): boolean => {
    const { overflowX, overflowY } = getComputedStyle(element);
    return (hides(overflowY) && element.scrollHeight > element.clientHeight + 2) || (hides(overflowX) && element.scrollWidth > element.clientWidth + 1);
  };
  const probe: Probe = {
    contrast: (selector) => {
      const texts = textsOf(selector).filter((element) => inWindow(element.getBoundingClientRect()));
      const reads = texts.flatMap((element): Read[] => {
        const value = contrastOf(element);
        return value === null ? [] : [{ element, value }];
      });
      return lowest(reads, 0.01, `${reads.length} texte(s) mesuré(s)`);
    },
    inset: (text, frame, side) =>
      lowest(
        all(text).flatMap((element): Read[] => {
          const box = element.closest(frame)?.getBoundingClientRect();
          if (!box) return [];
          const inner = textRect(element);
          const gaps = { left: inner.left - box.left, right: box.right - inner.right, top: inner.top - box.top, bottom: box.bottom - inner.bottom };
          return [{ element, value: gaps[side] }];
        }),
        1,
        `bord ${sidesWords[side]}`,
      ),
    clipped: (selector) => counted(all(selector).filter(cut), (element) => `« ${short(element)} », ${element.scrollHeight} px de texte dans ${element.clientHeight} px`),
    textSize: (selector) => lowest(textsOf(selector).map((element) => ({ element, value: Number.parseFloat(getComputedStyle(element).fontSize) })), 0.1),
    targetSide: (selector) =>
      lowest(
        all(selector).map((element) => {
          const { width, height } = element.getBoundingClientRect();
          return { element, value: Math.min(width, height) };
        }),
        1,
      ),
    shown: (selector) =>
      lowest(
        all(selector).map((element) => {
          const { left, top, width, height } = element.getBoundingClientRect();
          const points = [0.05, 0.25, 0.5, 0.75, 0.95].flatMap((y) => [0.05, 0.5, 0.95].map((x) => [left + x * width, top + y * height] as const));
          return { element, value: points.filter(([x, y]) => onTop(element, x, y)).length / points.length };
        }),
        0.01,
      ),
    whole: (selector) =>
      counted(
        all(selector).filter((element) => {
          const { left, top, bottom, width, height } = element.getBoundingClientRect();
          return top >= 0 && bottom <= innerHeight && onTop(element, left + width / 2, top + 3) && onTop(element, left + width / 2, top + height - 3);
        }),
      ),
    crossed: (first, second, ratio) => {
      const seen = (selector: string) => all(selector).filter((element) => inWindow(element.getBoundingClientRect()));
      const others = seen(second);
      const pairs = seen(first).flatMap((a, i) =>
        (first === second ? others.slice(i + 1) : others).flatMap((b) => {
          if (a.contains(b) || b.contains(a)) return [];
          const [p, q] = [a.getBoundingClientRect(), b.getBoundingClientRect()];
          const width = Math.min(p.right, q.right) - Math.max(p.left, q.left);
          const height = Math.min(p.bottom, q.bottom) - Math.max(p.top, q.top);
          return width > 0 && height > 0 && width * height > ratio * Math.min(p.width * p.height, q.width * q.height) ? [{ a, b }] : [];
        }),
      );
      return { value: pairs.length, note: pairs.slice(0, 4).map(({ a, b }) => `« ${short(a)} » et « ${short(b)} »`).join(' ; '), ...(pairs[0] ? { box: boxOf(pairs[0].a.getBoundingClientRect()) } : {}) };
    },
    matches: (selector, pattern) => counted(textsOf(selector).filter((element) => new RegExp(pattern, 'iu').test(ownText(element)))),
  };
  Object.assign(window, { ctbProbe: probe });
}

export const probeScript = `(${installProbe.toString()})(${parseColor.toString()});`;
