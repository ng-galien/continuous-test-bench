import type { Page } from './browser.ts';
import { settleRendering } from './frames.ts';

/** Page entière photographiée sans vides : les blocs qui n'apparaissent qu'au défilement sont amenés à l'écran avant l'image. */

const revealWaitMs = 1000;

/**
 * Fait défiler la page jusqu'à `maxHeight` quand un bloc transparent ou une image différée attend sous l'écran, puis la
 * remet à sa place. Une page sans bloc en attente ne défile pas : le défilement
 * pourrait en charger la suite. Passée à l'évaluation dans la page.
 */
async function scrollThrough({ maxHeight, waitMs }: { maxHeight: number; waitMs: number }): Promise<void> {
  const held = (window as { __ctbClock?: { native?: Window } }).__ctbClock?.native;
  const { requestAnimationFrame: nextFrame } = held ?? window;
  const frame = () => new Promise<void>((done) => nextFrame.call(window, () => done()));
  const waiting = () =>
    [...document.body.querySelectorAll<HTMLElement>('*')].filter((element) => {
      const box = element.getBoundingClientRect();
      if (box.width < 100 || box.height < 40 || box.top + scrollY >= maxHeight) return false;
      if (element instanceof HTMLImageElement && element.loading === 'lazy' && !element.complete) return true;
      const style = getComputedStyle(element);
      return Number(style.opacity) < 0.05 && style.pointerEvents !== 'none' && style.visibility === 'visible' && element.getAttribute('aria-hidden') !== 'true';
    }).length;
  if (!waiting()) return;
  const start = { left: scrollX, top: scrollY };
  const bottom = Math.min(document.documentElement.scrollHeight, maxHeight);
  for (let top = 0; top < bottom; top += Math.max(100, Math.round(innerHeight * 0.75))) {
    scrollTo({ left: start.left, top, behavior: 'instant' });
    await frame();
    await frame();
  }
  const until = performance.now() + waitMs;
  while (waiting() && performance.now() < until) await frame();
  scrollTo({ ...start, behavior: 'instant' });
  await frame();
  await frame();
}

/** Amène à l'écran les blocs de la page jusqu'à `maxHeight`, puis attend la fin de leurs animations. */
export async function revealBlocks(page: Page, maxHeight: number, renderingWaitMs: number): Promise<void> {
  await page.evaluate(scrollThrough, { maxHeight, waitMs: revealWaitMs });
  await settleRendering(page, renderingWaitMs);
}
