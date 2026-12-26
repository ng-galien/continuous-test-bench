/** Essai de pointage : ce qui répond réellement au doigt, zone d'appui élargie par un pseudo-élément comprise. */

export type TouchBox = { x: number; y: number; w: number; h: number };
export type AnswersAt = (element: Element, x: number, y: number) => boolean;

/**
 * Vrai quand un appui en ce point de la fenêtre va à l'élément : lui-même, son contenu, ou l'étiquette qui le commande ;
 * une autre commande posée dedans garde son appui. Passée à l'évaluation dans la page.
 */
export function answersAt(element: Element, x: number, y: number): boolean {
  const root = element.getRootNode();
  const hit = (root instanceof ShadowRoot ? root : document).elementFromPoint(x, y);
  if (!hit) return false;
  const command = hit.closest('a[href], button, input, select, textarea, summary, [role=button], [role=link], [role=checkbox], [role=radio], [role=switch]');
  if (element.contains(hit)) return !command || command.contains(element) || !element.contains(command);
  return hit.closest('label')?.control === element && (!command || command.contains(element));
}

/**
 * Zone d'un seul tenant qui répond autour du centre de l'élément, suivie jusqu'à `reach` px au-delà de sa boîte dessinée.
 * Trop petite là où il est, elle se mesure aussi une fois l'élément amené au milieu de ses zones défilantes, remises en
 * place aussitôt. `null` quand son centre ne répond pas. Passée à l'évaluation dans la page avec `answersAt`.
 */
export function touchZone(element: Element, reach: number, answers: AnswersAt): TouchBox | null {
  const measured = (): TouchBox | null => {
    const box = element.getBoundingClientRect();
    // Points entiers : un point fractionnaire touche aussi le pixel voisin, et la zone se lirait 1 px trop grande.
    const [cx, cy] = [Math.floor(box.left + box.width / 2), Math.floor(box.top + box.height / 2)];
    if (!answers(element, cx, cy)) return null;
    /** Pixels qui répondent à la suite depuis le centre, dans une direction. */
    const run = (dx: number, dy: number, half: number): number => {
      const stride = 4;
      const answered = (distance: number) => answers(element, cx + dx * distance, cy + dy * distance);
      const edge = Math.max(0, Math.floor(half) - 1);
      let last = answered(edge) ? edge : 0;
      while (last < half + reach && answered(last + stride)) last += stride;
      while (answered(last + 1) && last < half + reach) last++;
      return last;
    };
    const [left, right, up, down] = [run(-1, 0, box.width / 2), run(1, 0, box.width / 2), run(0, -1, box.height / 2), run(0, 1, box.height / 2)];
    return { x: cx - left, y: cy - up, w: left + right + 1, h: up + down + 1 };
  };
  const side = (zone: TouchBox | null) => (zone ? Math.min(zone.w, zone.h) : 0);
  const here = measured();
  if (side(here) >= reach - 0.5) return here;

  const scrolling = document.scrollingElement;
  const scrollers: Element[] = [];
  for (let up = element.parentElement; up; up = up.parentElement) {
    const { overflowX, overflowY } = getComputedStyle(up);
    const kept = up === scrolling ? overflowY !== 'hidden' && overflowY !== 'clip' : /auto|scroll/.test(`${overflowX} ${overflowY}`);
    if (kept && (up.scrollHeight > up.clientHeight + 1 || up.scrollWidth > up.clientWidth + 1)) scrollers.push(up);
  }
  if (!scrollers.length) return here;
  const before = scrollers.map((scroller) => [scroller.scrollLeft, scroller.scrollTop] as const);
  for (const scroller of scrollers) {
    const box = element.getBoundingClientRect();
    const frame = scroller === scrolling ? { left: 0, top: 0, width: innerWidth, height: innerHeight } : scroller.getBoundingClientRect();
    scroller.scrollBy({ left: box.left + box.width / 2 - frame.left - frame.width / 2, top: box.top + box.height / 2 - frame.top - frame.height / 2, behavior: 'instant' });
  }
  const centred = measured();
  scrollers.forEach((scroller, i) => scroller.scrollTo({ left: before[i]?.[0] ?? 0, top: before[i]?.[1] ?? 0, behavior: 'instant' }));
  return side(centred) > side(here) ? centred : here;
}
