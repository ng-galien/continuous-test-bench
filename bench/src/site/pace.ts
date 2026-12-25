import { setTimeout as sleep } from 'node:timers/promises';

/** Rythme humain sur un site externe : un écart minimal entre deux pages demandées à la même origine, tous parcours confondus. */

const visits = new Map<string, number>();

/** Note qu'une page de cette origine vient d'être demandée. */
export const markVisit = (origin: string, now = Date.now()): void => void visits.set(origin, now);

/** Attente avant de demander une page de plus, en ms. */
export const visitWaitMs = (origin: string, delayMs: number, now = Date.now()): number => Math.max(0, (visits.get(origin) ?? -Infinity) + delayMs - now);

/** Attend que l'écart soit passé depuis la dernière page demandée à cette origine. */
export async function awaitVisit(origin: string, delayMs: number): Promise<void> {
  const wait = visitWaitMs(origin, delayMs);
  if (wait > 0) await sleep(wait);
}
