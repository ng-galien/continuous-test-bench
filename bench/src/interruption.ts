import type { Measures } from './compare.ts';
import type { Action } from './driver.ts';

/** Application qui cesse de répondre pendant un pas enregistré : indisponibilité brève (reconstruction, redémarrage) ou panne. */

export type Interruption<T> = {
  play: () => Promise<T>;
  /** Signe, dans le pas, que l'application ne lui a pas répondu. */
  lost: (step: T) => string | null;
  /** Vrai quand la santé a été vue sans réponse depuis cet instant. */
  flagged: (since: number) => boolean;
  /** Vrai quand le pas a tout reçu de l'application, du même processus. */
  intact: (step: T) => boolean;
  /** Attente bornée du retour de l'application. */
  back: () => Promise<boolean>;
  /** Remet la page où le pas l'a trouvée. */
  reset: () => Promise<unknown>;
  /** Nouvelles tentatives admises ; 0 pour un pas qui ne se rejoue pas sans effet. */
  retries: number;
  now?: () => number;
};
export type Outcome<T> = { step: T; notice: string | null } | { step: T; signal: string; back: boolean; tried: number };

/**
 * Joue un pas malgré une indisponibilité brève. Un pas qui a tout reçu est gardé quand l'application répond de nouveau ; un
 * pas coupé est rejoué, une fois l'application revenue, dans la limite de `retries`. Au-delà, ou sans retour, il est perdu.
 */
export async function playThrough<T>({ play, lost, flagged, intact, back, reset, retries, now = Date.now }: Interruption<T>): Promise<Outcome<T>> {
  for (let tried = 0; ; tried++) {
    const [since, step] = [now(), await play()];
    const cut = lost(step);
    const again = tried ? `pas rejoué ${tried} fois après une indisponibilité brève de l'application` : null;
    if (!cut && !flagged(since)) return { step, notice: again };
    const signal = cut ?? 'application signalée injoignable pendant le pas';
    const returned = await back();
    if (returned && !cut && intact(step)) return { step, notice: again ?? "indisponibilité brève de l'application pendant le pas, vue par sa route de santé ; le pas a reçu toutes ses réponses" };
    if (!returned || tried >= retries) return { step, signal, back: returned, tried };
    await reset();
  }
}

/** Vrai pour un pas qui se rejoue sans second effet : ouverture ou rechargement d'une page, lecture HTTP. */
export const repeatable = (action: Action): boolean => 'goto' in action || 'reload' in action || ('request' in action && ['GET', 'HEAD'].includes(action.request.method.toUpperCase()));

/** Vrai quand aucune requête du pas n'a échoué ni reçu d'erreur du serveur, réponses doublées à part. */
export const answered = ({ network }: Pick<Measures, 'network'>): boolean => !network.some((entry) => !entry.doubled && (entry.failure !== undefined || (entry.status ?? 0) >= 500));
