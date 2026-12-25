/** Commande face à un banc en relance : erreur de connexion reconnue, outils rejouables sans effet de bord, attente du retour. */

/** Outils sans effet de bord : une requête perdue pendant une relance se rejoue telle quelle. */
const readTools = new Set([
  'journeys', 'deviation_read', 'run_read', 'step_screen', 'run_trace', 'project_status', 'proposal_read', 'proposal_wait', 'change_response', 'coverage_read', 'coverage_lines',
  'journey_search', 'journey_texts', 'display_rules', 'query', 'report', 'tx_status', 'rehearse', 'perf', 'criteria', 'judgments',
]);

/** Vrai pour un outil qui ne change rien : lecture, ou concurrence d'un parcours lue sans exclusive ni group. */
export function readOnlyTool(name: string, args: Record<string, unknown> = {}): boolean {
  if (name === 'journey_concurrency') return args.exclusive === undefined && args.group === undefined;
  if (name === 'journey_restore') return args.restore === undefined;
  return readTools.has(name);
}

const connectionCodes = new Set(['ECONNREFUSED', 'ECONNRESET', 'EPIPE', 'UND_ERR_SOCKET', 'UND_ERR_CLOSED', 'ECONNABORTED']);

/** Vrai quand l'erreur dit que le banc ne répond plus : connexion refusée ou coupée, « fetch failed ». */
export function benchUnreachable(error: unknown): boolean {
  for (let e: any = error, depth = 0; e && depth < 5; e = e.cause, depth++) {
    if (connectionCodes.has(e.code) || /fetch failed|other side closed|socket hang up/i.test(String(e.message ?? ''))) return true;
  }
  return false;
}

/** Attend que `ready` réponde vrai, au plus `timeoutMs` ; rend vrai dès qu'il répond. */
export async function awaitBenchBack(ready: () => Promise<boolean>, timeoutMs: number, pollMs = 500): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await ready().catch(() => false)) return true;
    if (Date.now() >= deadline) return false;
    await new Promise((r) => setTimeout(r, Math.min(pollMs, Math.max(0, deadline - Date.now()))));
  }
}

/** Refus d'une commande qui écrit, quand le banc est tombé pendant sa requête. */
export const writeLostMessage = (tool: string) =>
  `Banc en relance pendant ${tool} : la requête a peut-être été perdue ; relancez la commande une fois le banc prêt (ctb status --wait-ready).`;

/** Erreur de connexion survenue avant l'envoi de l'outil : la requête se rejoue, quel que soit l'outil. */
export class NotSent extends Error {}

/**
 * Appel d'un outil qui traverse une relance du banc : connexion impossible ou lecture perdue, attente du retour du banc
 * puis un second essai ; outil qui écrit perdu en route, refus qui dit de relancer la commande.
 */
export async function throughRelaunch<T>(
  name: string,
  args: Record<string, unknown>,
  call: () => Promise<T>,
  bench: { ready: () => Promise<boolean>; waitMs: number; say: (line: string) => void; refuse: (message: string) => Error; pollMs?: number },
): Promise<T> {
  try {
    return await call();
  } catch (error) {
    if (!benchUnreachable(error)) throw error;
    if (!(error instanceof NotSent) && !readOnlyTool(name, args)) throw bench.refuse(writeLostMessage(name));
    bench.say(`banc injoignable : attente de son retour, au plus ${Math.round(bench.waitMs / 1000)} s, puis ${name} rejoué`);
    if (!(await awaitBenchBack(bench.ready, bench.waitMs, bench.pollMs))) throw bench.refuse(`Banc toujours injoignable après ${Math.round(bench.waitMs / 1000)} s : ctb status.`);
    return call();
  }
}
