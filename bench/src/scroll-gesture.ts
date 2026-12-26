import type { Locator, Page } from './browser.ts';

/** Défilement de la page, ou de la zone défilante d'un conteneur nommé (fenêtre, liste, panneau). */

export type ScrollGesture = { on?: { role: string; name: string } } & ({ to: 'start' | 'end' } | { by: number });

const on = { type: 'object', required: ['role', 'name'], properties: { role: { type: 'string', minLength: 1 }, name: { type: 'string', minLength: 1 } }, additionalProperties: false } as const;
export const scrollSchema = {
  type: 'object',
  oneOf: [
    { required: ['to'], properties: { to: { enum: ['start', 'end'] }, on }, additionalProperties: false },
    { required: ['by'], properties: { by: { type: 'integer', minimum: -20000, maximum: 20000, not: { const: 0 } }, on }, additionalProperties: false },
  ],
} as const;

const zoneText = ({ on: zone }: ScrollGesture): string => (zone ? `${zone.role} « ${zone.name} »` : 'la page');

export function describeScroll(gesture: ScrollGesture): string {
  if ('to' in gesture) return `défiler dans ${zoneText(gesture)} jusqu'${gesture.to === 'end' ? 'en bas' : 'en haut'}`;
  return `défiler dans ${zoneText(gesture)} de ${Math.abs(gesture.by)} px vers le ${gesture.by > 0 ? 'bas' : 'haut'}`;
}

/** Dans la page : fait défiler la plus grande zone défilante du conteneur ; rend ce qui l'empêche, vide quand c'est fait. */
function scrollIn(container: Element, move: { to?: 'start' | 'end'; by?: number }): string {
  const whole = document.scrollingElement;
  const room = (element: Element): number => element.scrollHeight - element.clientHeight;
  const scrolls = (element: Element): boolean => room(element) > 0 && (element === whole || /auto|scroll/.test(getComputedStyle(element).overflowY));
  const inside = container === whole ? [container] : [container, ...container.querySelectorAll('*')];
  const [zone] = inside.filter(scrolls).sort((a, b) => b.clientWidth * b.clientHeight - a.clientWidth * a.clientHeight);
  if (!zone) return 'aucune zone à faire défiler';
  const before = zone.scrollTop;
  const top = move.by === undefined ? (move.to === 'end' ? room(zone) : 0) : before + move.by;
  zone.scrollTo({ top, behavior: 'instant' });
  return move.by !== undefined && zone.scrollTop === before ? `déjà ${move.by > 0 ? 'en bas' : 'en haut'}` : '';
}

/** Joue le défilement ; une zone qui ne défile pas est refusée. */
export async function playScroll(page: Page, gesture: ScrollGesture, named: (on: { role: string; name: string }) => Promise<Locator>, timeout: number): Promise<void> {
  const container = gesture.on ? await named(gesture.on) : page.locator(':root');
  const refused = await container.evaluate(scrollIn, 'to' in gesture ? { to: gesture.to } : { by: gesture.by }, { timeout });
  if (refused) throw new Error(`défilement impossible dans ${zoneText(gesture)} : ${refused}`);
}
