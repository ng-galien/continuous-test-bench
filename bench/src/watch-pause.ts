import type { Project } from './project.ts';

/** Suspension des rejeux sur changement : les fichiers changés s'accumulent et partent ensemble à la reprise. */
export type WatchPause = { since: Date; until: Date; by: string | null; timer: NodeJS.Timeout };

export const pauseDefaultMinutes = 30;
export const pauseMaxMinutes = 240;

export type PauseState = { paused: false } | { paused: true; since: string; until: string; by: string | null; queued: number };

export function pauseState(b: { watchPause?: WatchPause; queuedPaths?: string[]; carriedPaths?: string[] }): PauseState {
  const p = b.watchPause;
  if (!p) return { paused: false };
  return { paused: true, since: p.since.toISOString(), until: p.until.toISOString(), by: p.by, queued: new Set([...(b.queuedPaths ?? []), ...(b.carriedPaths ?? [])]).size };
}

// Le moteur n'est chargé qu'à la pause : le texte et l'état restent lisibles par la ligne de commande sans lui.
const engine = async () => ({ ...(await import('./selection.ts')), ...(await import('./state.ts')) });

/** Suspend (ou prolonge) les rejeux sur changement du projet, avec une reprise automatique bornée. */
export async function pauseWatch(b: Project, minutes = pauseDefaultMinutes, by: string | null = null): Promise<PauseState> {
  const m = Math.min(pauseMaxMinutes, Math.max(1, Math.round(minutes)));
  if (b.watchPause) clearTimeout(b.watchPause.timer);
  const until = new Date(Date.now() + m * 60_000);
  const timer = setTimeout(() => void resumeWatch(b, 'reprise automatique'), m * 60_000);
  timer.unref?.();
  b.watchPause = { since: b.watchPause?.since ?? new Date(), until, by, timer };
  const { event } = await engine();
  await event(b, 'watch-paused', { detail: { until: until.toISOString(), by } }).catch(() => {});
  return pauseState(b);
}

/** Reprend les rejeux sur changement ; les fichiers changés pendant la pause partent aussitôt. */
export async function resumeWatch(b: Project, reason = 'reprise demandée'): Promise<PauseState & { resumed: boolean; queued: number }> {
  const was = b.watchPause;
  const queued = new Set([...b.queuedPaths, ...b.carriedPaths]).size;
  if (!was) return { paused: false, resumed: false, queued };
  clearTimeout(was.timer);
  b.watchPause = undefined;
  const { event, resumePendingChanges } = await engine();
  await event(b, 'watch-resumed', { detail: { reason, queued } }).catch(() => {});
  resumePendingChanges(b);
  return { paused: false, resumed: true, queued };
}

const hhmm = (iso: string) => new Date(iso).toTimeString().slice(0, 5);

export function pauseText(project: string, s: PauseState): string {
  if (!s.paused) return `${project} : rejeux sur changement actifs`;
  const queued = s.queued ? `${s.queued} fichier${s.queued > 1 ? 's' : ''} changé${s.queued > 1 ? 's' : ''} en attente` : 'aucun changement en attente';
  return `${project} : rejeux sur changement suspendus depuis ${hhmm(s.since)}${s.by ? ` par ${s.by}` : ''}, reprise automatique à ${hhmm(s.until)} ; ${queued} ; reprise : ctb watch resume ${project}`;
}
