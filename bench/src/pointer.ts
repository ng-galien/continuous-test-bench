import type { Locator, Page } from './browser.ts';

/** Geste au pointeur dans une surface dessinée (canevas, carte) : ses points sont des parts de la surface, de 0 à 1, justes à toute largeur. */

export type Point = readonly [number, number];
export type PointerGesture = { at: Point; to?: Point; count?: number; on?: { role: string; name: string } };

const point = { type: 'array', items: { type: 'number', minimum: 0, maximum: 1 }, minItems: 2, maxItems: 2 } as const;

export const pointerSchema = {
  type: 'object',
  required: ['at'],
  properties: {
    at: point,
    to: point,
    count: { type: 'integer', minimum: 1, maximum: 2 },
    on: { type: 'object', required: ['role', 'name'], properties: { role: { type: 'string', minLength: 1 }, name: { type: 'string', minLength: 1 } }, additionalProperties: false },
  },
  additionalProperties: false,
} as const;

/** Molette sur un point d'une surface : `by`, en pixels, positif vers le bas ; `zoom`, touche Ctrl tenue, comme un pincement du pavé tactile. */
export type WheelGesture = { by: number; at?: Point; zoom?: true; on?: PointerGesture['on'] };

export const wheelSchema = {
  type: 'object',
  required: ['by'],
  properties: {
    by: { type: 'integer', minimum: -5000, maximum: 5000, not: { const: 0 } },
    at: point,
    zoom: { const: true },
    on: pointerSchema.properties.on,
  },
  additionalProperties: false,
} as const;

const percent = ([x, y]: Point): string => `${Math.round(x * 1000) / 10} % × ${Math.round(y * 1000) / 10} %`;
const surfaceText = ({ on }: Pick<PointerGesture, 'on'>): string => (on ? `${on.role} « ${on.name} »` : 'la plus grande surface dessinée');

export function describePointer(gesture: PointerGesture): string {
  if (gesture.to) return `glisser de ${percent(gesture.at)} à ${percent(gesture.to)} de ${surfaceText(gesture)}`;
  return `${gesture.count === 2 ? 'double-cliquer' : 'cliquer'} au point ${percent(gesture.at)} de ${surfaceText(gesture)}`;
}

const middle: Point = [0.5, 0.5];

export const describeWheel = (gesture: WheelGesture): string =>
  `tourner la molette de ${Math.abs(gesture.by)} px vers le ${gesture.by > 0 ? 'bas' : 'haut'}${gesture.zoom ? ', touche Ctrl tenue,' : ''} au point ${percent(gesture.at ?? middle)} de ${surfaceText(gesture)}`;

type Box = { x: number; y: number; width: number; height: number };
const dragMoves = 12;

/** Canevas visible le plus étendu de la page. */
async function largestCanvas(page: Page): Promise<Locator> {
  const canvases = page.locator('canvas:visible');
  const areas = await canvases.evaluateAll((list) => list.map((canvas) => canvas.clientWidth * canvas.clientHeight));
  if (!areas.length) throw new Error('aucune surface dessinée (canvas) visible sur la page');
  return canvases.nth(areas.indexOf(Math.max(...areas)));
}

/** Dans la page : ce qui recouvre ce point de la surface, vide quand le point lui revient. */
function coveredBy(surface: Element, [x, y]: readonly [number, number]): string {
  const top = document.elementFromPoint(x, y);
  if (!top) return "hors de l'écran";
  if (surface.contains(top) || top.contains(surface)) return '';
  const command = top.closest('button, a, [role="button"], input, select');
  // Un calque posé sur le canevas transmet le geste ; une commande le prend pour elle.
  return command ? `${command.tagName.toLowerCase()} « ${(command.getAttribute('aria-label') ?? command.textContent ?? '').trim().slice(0, 60)} »` : '';
}

const within = (box: Box, [x, y]: Point): [number, number] => [box.x + x * box.width, box.y + y * box.height];

type Named = (on: { role: string; name: string }) => Locator;

/** Point visé, à l'écran, et boîte de sa surface ; un point que recouvre une commande est refusé, avec le nom de cette commande. */
async function aimed(page: Page, gesture: { at: Point; on?: PointerGesture['on'] }, named: Named, timeout: number): Promise<{ from: [number, number]; box: Box }> {
  const surface = gesture.on ? named(gesture.on) : await largestCanvas(page);
  await surface.scrollIntoViewIfNeeded({ timeout });
  const box = await surface.boundingBox({ timeout });
  if (!box) throw new Error(`${surfaceText(gesture)} sans étendue à l'écran`);
  const from = within(box, gesture.at);
  const covered = await surface.evaluate(coveredBy, from);
  if (covered) throw new Error(`point ${percent(gesture.at)} recouvert : ${covered}`);
  return { from, box };
}

export async function playPointer(page: Page, gesture: PointerGesture, named: Named, timeout: number): Promise<void> {
  const { from, box } = await aimed(page, gesture, named, timeout);
  if (!gesture.to) return page.mouse.click(...from, { clickCount: gesture.count ?? 1 });
  await page.mouse.move(...from);
  await page.mouse.down();
  await page.mouse.move(...within(box, gesture.to), { steps: dragMoves });
  await page.mouse.up();
}

/** Un cran de molette, en pixels : une grande rotation se joue cran par cran, comme à la main. */
const notch = 100;

export async function playWheel(page: Page, gesture: WheelGesture, named: Named, timeout: number): Promise<void> {
  const { from } = await aimed(page, { at: gesture.at ?? middle, ...(gesture.on ? { on: gesture.on } : {}) }, named, timeout);
  await page.mouse.move(...from);
  if (gesture.zoom) await page.keyboard.down('Control');
  try {
    for (let left = Math.abs(gesture.by); left > 0; left -= notch) await page.mouse.wheel(0, Math.sign(gesture.by) * Math.min(notch, left));
  } finally {
    if (gesture.zoom) await page.keyboard.up('Control');
  }
}
