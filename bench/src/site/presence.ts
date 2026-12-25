/** Santé d'un site externe : une lecture toutes les dix minutes, une par minute tant qu'il ne répond pas, jamais chaque seconde. */

const upMs = 10 * 60_000;
const downMs = 60_000;

const readings = new Map<string, { at: number; up: boolean }>();

/** Vrai quand la santé du site doit être relue. */
export function presenceDue(name: string, now = Date.now()): boolean {
  const last = readings.get(name);
  return !last || now - last.at >= (last.up ? upMs : downMs);
}

/** Dernière réponse connue du site ; faux tant qu'il n'a pas été lu. */
export const lastPresence = (name: string): boolean => readings.get(name)?.up ?? false;

export const notePresence = (name: string, up: boolean, now = Date.now()): void => void readings.set(name, { at: now, up });
