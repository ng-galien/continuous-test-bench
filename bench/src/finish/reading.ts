import { carrying } from '../display/carried.ts';
import { parseColor, type ColorReader } from '../display/color.ts';
import { answersAt, touchZone, type AnswersAt, type TouchBox } from '../display/touch-zone.ts';

/** Relevés faits dans la page d'un jeu ; chaque fonction s'exécute dans la page, seule ou avec les aides qu'elle reçoit. */

export type SeenElement = {
  name: string;
  text: string;
  /** Affiché, au moins en partie dans la fenêtre. */
  shown: boolean;
  x: number;
  y: number;
  width: number;
  height: number;
  /** Petit côté de la zone qui répond au doigt, quand il est demandé ; 0 quand le centre ne répond pas. */
  touch?: number;
  /** Opacité du fond, de 0 à 1 ; un fond en image compte 1. */
  alpha: number;
  style: string;
  /** Largeur sur hauteur des pixels d'un canvas ; 0 pour un autre élément. */
  ratio: number;
};
export type SeenPage = { width: number; height: number; elements: SeenElement[] };

/** Portée de l'essai de pointage au-delà d'un élément, en pixels. */
export const touchReach = 64;

export const readElements = carrying(function readElements(
  { selector, property, reach = 0 }: { selector: string; property: string; reach?: number },
  parseColor: ColorReader,
  touchZone: (element: Element, reach: number, answers: AnswersAt) => TouchBox | null,
  answersAt: AnswersAt,
): SeenPage {
  const elements = [...document.querySelectorAll(selector)].map((element) => {
    const box = element.getBoundingClientRect();
    const words = element.textContent.trim();
    const style = getComputedStyle(element);
    let opacity = 1;
    for (let up: Element | null = element; up; up = up.parentElement) opacity *= Number(getComputedStyle(up).opacity);
    const zone = reach ? touchZone(element, reach, answersAt) : null;
    const inside = box.right > 0 && box.bottom > 0 && box.left < innerWidth && box.top < innerHeight;
    return {
      name: element.id ? `#${element.id}` : element.getAttribute('aria-label') || (words && words.length < 32 ? words : `${element.tagName.toLowerCase()}.${element.classList[0] ?? ''}`),
      text: words,
      shown: inside && box.width > 0 && box.height > 0 && element.checkVisibility({ opacityProperty: true, visibilityProperty: true }),
      x: box.left,
      y: box.top,
      width: box.width,
      height: box.height,
      ...(reach ? { touch: zone ? Math.min(zone.w, zone.h) : 0 } : {}),
      alpha: opacity * (style.backgroundImage !== 'none' ? 1 : (parseColor(style.backgroundColor)?.a ?? 0)),
      style: property ? style.getPropertyValue(property) : '',
      ratio: element instanceof HTMLCanvasElement && element.height ? element.width / element.height : 0,
    };
  });
  return { width: innerWidth, height: innerHeight, elements };
}, parseColor, touchZone, answersAt);

export type VisiblePart = { x: number; y: number; width: number; height: number; share: number };

/** Partie de chaque élément que laissent voir la fenêtre et ses ancêtres qui coupent ou défilent ; `share` : part de sa surface. */
export function readVisibleParts(selector: string): VisiblePart[] {
  return [...document.querySelectorAll(selector)].map((element) => {
    const box = element.getBoundingClientRect();
    let [left, top, right, bottom] = [Math.max(0, box.left), Math.max(0, box.top), Math.min(innerWidth, box.right), Math.min(innerHeight, box.bottom)];
    let placed = getComputedStyle(element).position;
    for (let up = element.parentElement; up && up !== document.body && placed !== 'fixed'; up = up.parentElement) {
      const style = getComputedStyle(up);
      // Un élément absolu n'est coupé que depuis son ancêtre positionné.
      if (placed === 'absolute' && style.position === 'static' && style.transform === 'none') continue;
      const edge = up.getBoundingClientRect();
      if (style.overflowX !== 'visible') [left, right] = [Math.max(left, edge.left), Math.min(right, edge.right)];
      if (style.overflowY !== 'visible') [top, bottom] = [Math.max(top, edge.top), Math.min(bottom, edge.bottom)];
      placed = style.position;
    }
    const [width, height] = [Math.max(0, right - left), Math.max(0, bottom - top)];
    return { x: left, y: top, width, height, share: box.width * box.height ? (width * height) / (box.width * box.height) : 0 };
  });
}

export type Reach = { name: string; x: number; y: number; reached: boolean; why: string };

/** Où un doigt toucherait chaque élément affiché, là où il est : le milieu de sa partie visible, qui doit lui répondre. */
export const readReach = carrying(function readReach(selector: string, visibleParts: (selector: string) => VisiblePart[], answersAt: AnswersAt): Reach[] {
  const named = (element: Element): string => (element.id ? `#${element.id}` : element.getAttribute('aria-label') || `${element.tagName.toLowerCase()}.${element.classList[0] ?? ''}`);
  /** Côté visible, en pixels, sans lequel un élément entamé n'est pas à portée du doigt. */
  const least = 24;
  const parts = visibleParts(selector);
  return [...document.querySelectorAll(selector)].flatMap((element, i): Reach[] => {
    const [part, box] = [parts[i], element.getBoundingClientRect()];
    if (!part || !element.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return [];
    const [x, y] = [Math.floor(part.x + part.width / 2), Math.floor(part.y + part.height / 2)];
    const name = named(element);
    if (part.width < Math.max(1, Math.min(least, box.width - 1)) || part.height < Math.max(1, Math.min(least, box.height - 1))) return [{ name, x, y, reached: false, why: 'hors de la vue' }];
    if (answersAt(element, x, y)) return [{ name, x, y, reached: true, why: '' }];
    const over = document.elementFromPoint(x, y);
    return [{ name, x, y, reached: false, why: over ? `recouvert par ${named(over)}` : 'sans réponse' }];
  });
}, readVisibleParts, answersAt);

export type Paint = { name: string; r: number; g: number; b: number };

/** Couleur des éléments visibles telle que peinte : posée sur les fonds de ses ancêtres quand elle est translucide. */
export const readPaints = carrying(function readPaints({ selector, property }: { selector: string; property: string }, parseColor: ColorReader): Paint[] {
  return [...document.querySelectorAll(selector)].flatMap((element) => {
    const box = element.getBoundingClientRect();
    if (box.width <= 0 || box.height <= 0 || !element.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return [];
    const layers = property === 'background-color' ? [] : [parseColor(getComputedStyle(element).getPropertyValue(property))];
    for (let up: Element | null = element; up && layers.at(-1)?.a !== 1; up = up.parentElement) layers.push(parseColor(getComputedStyle(up).backgroundColor));
    const { r, g, b } = layers.reduceRight((under, layer) => (layer ? { r: layer.r * layer.a + under.r * (1 - layer.a), g: layer.g * layer.a + under.g * (1 - layer.a), b: layer.b * layer.a + under.b * (1 - layer.a) } : under), { r: 255, g: 255, b: 255 });
    return [{ name: element.id ? `#${element.id}` : `${element.tagName.toLowerCase()}.${element.classList[0] ?? ''}`, r, g, b }];
  });
}, parseColor);

/** Textes affichés, un par nœud, et noms accessibles donnés par attribut. */
export function readWords(): string[] {
  const shown = (element: Element | null): boolean => Boolean(element?.checkVisibility({ opacityProperty: true, visibilityProperty: true }));
  const words: string[] = [];
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) if (shown(walker.currentNode.parentElement)) words.push(walker.currentNode.nodeValue ?? '');
  for (const element of document.querySelectorAll('[aria-label],[title],[placeholder]')) {
    if (shown(element)) for (const attribute of ['aria-label', 'title', 'placeholder']) words.push(element.getAttribute(attribute) ?? '');
  }
  return [...new Set(words.map((word) => word.replace(/\s+/g, ' ').trim()).filter(Boolean))];
}

export function readOverflow(): number {
  const { scrollWidth, scrollHeight } = document.documentElement;
  return Math.max(0, scrollWidth - innerWidth, scrollHeight - innerHeight, document.body.scrollHeight - innerHeight, document.body.scrollWidth - innerWidth);
}

export function readAnimated(): string[] {
  const longest = (list: string): number => Math.max(...list.split(',').map((time) => Number.parseFloat(time) * (time.trim().endsWith('ms') ? 0.001 : 1)));
  return [...document.querySelectorAll('body *')]
    .filter((element) => {
      const style = getComputedStyle(element);
      const moving = (style.animationName !== 'none' && longest(style.animationDuration) > 0.01) || (style.transitionProperty !== 'none' && longest(style.transitionDuration) > 0.01);
      return moving && element.checkVisibility({ opacityProperty: true, visibilityProperty: true });
    })
    .map((element) => (element.id ? `#${element.id}` : `${element.tagName.toLowerCase()}.${element.classList[0] ?? ''}`));
}

/** Changements du texte d'un élément pendant une durée ; -1 quand il manque. */
export async function readMoves({ selector, during }: { selector: string; during: number }): Promise<number> {
  const element = document.querySelector(selector);
  if (!element) return -1;
  let [last, moves] = [element.textContent, 0];
  const end = performance.now() + during;
  while (performance.now() < end) {
    await new Promise((resolve) => setTimeout(resolve, 20));
    if (element.textContent !== last) moves++;
    last = element.textContent;
  }
  return moves;
}

/** Valeurs du stockage local ; aucune quand la page n'y a pas droit. */
export function readStorage(): string[] {
  try {
    return Object.values(localStorage).map(String);
  } catch {
    return [];
  }
}

/** Posé avant les scripts du jeu : onglet masqué, sans image, à la demande ; gestes relevés avec leur sort. */
export const pageScript = `(() => {
  const asked = [], touches = [], raf = requestAnimationFrame.bind(window);
  let hidden = false;
  window.requestAnimationFrame = (draw) => (hidden ? -asked.push(draw) : raf(draw));
  Object.defineProperty(document, 'hidden', { get: () => hidden });
  Object.defineProperty(document, 'visibilityState', { get: () => (hidden ? 'hidden' : 'visible') });
  addEventListener('touchmove', (event) => touches.push(event), { capture: true, passive: true });
  window.__ctbPage = {
    hide(on) {
      hidden = on;
      document.dispatchEvent(new Event('visibilitychange', { bubbles: true }));
      if (!on) asked.splice(0).forEach((draw) => raf(draw));
    },
    touches: () => touches.map((event) => event.defaultPrevented),
    forget: () => { touches.length = 0; },
  };
})();`;
