/**
 * Identifiants d'une écriture WebSocket propres à chaque page : la page de mesure tire les siens (requestId, uuid),
 * la page du parcours a tiré les siens. Comparer deux trames envoyées au même rang donne les paires
 * « identifiant du parcours → identifiant de la mesure » ; les trames reçues par le parcours, réécrites avec ces paires,
 * deviennent les accusés que la page de mesure attend.
 */
export type IdPairs = Map<string, string>;

/** Longueur minimale d'un identifiant réécrit : en deçà, un mot ordinaire serait remplacé partout. */
const minLength = 6;
const tokenRe = /[A-Za-z0-9_-]{6,}/g;

const parse = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

const pair = (pairs: IdPairs, observed: string, measured: string) => {
  if (observed !== measured && observed.length >= minLength && measured.length >= minLength) pairs.set(observed, measured);
};

function walk(pairs: IdPairs, observed: unknown, measured: unknown): void {
  if (typeof observed === 'string' && typeof measured === 'string') return pair(pairs, observed, measured);
  if (Array.isArray(observed) && Array.isArray(measured)) {
    observed.forEach((o, i) => walk(pairs, o, measured[i]));
    return;
  }
  if (observed && measured && typeof observed === 'object' && typeof measured === 'object') {
    for (const [k, o] of Object.entries(observed)) if (k in measured) walk(pairs, o, (measured as Record<string, unknown>)[k]);
  }
}

/** Ajoute les paires d'identifiants de deux trames envoyées au même rang : chaînes JSON de même chemin, sinon jetons de même rang. */
export function correlate(pairs: IdPairs, observedSent: string | Buffer, measuredSent: string | Buffer): void {
  if (typeof observedSent !== 'string' || typeof measuredSent !== 'string' || observedSent === measuredSent) return;
  const o = parse(observedSent);
  const m = parse(measuredSent);
  if (o !== undefined && m !== undefined) return walk(pairs, o, m);
  const ot = observedSent.match(tokenRe) ?? [];
  const mt = measuredSent.match(tokenRe) ?? [];
  if (ot.length === mt.length) ot.forEach((t, i) => pair(pairs, t, mt[i]!));
}

/** Trame reçue par la page du parcours, aux identifiants de la page de mesure. */
export function rewrite(pairs: IdPairs, payload: string | Buffer): string | Buffer {
  if (typeof payload !== 'string' || !pairs.size) return payload;
  let out = payload;
  for (const [from, to] of pairs) if (out.includes(from)) out = out.split(from).join(to);
  return out;
}
