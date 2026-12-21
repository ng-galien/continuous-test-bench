/** Instant en nanosecondes, à la résolution de l'horloge haute précision : les spans frères s'ordonnent sous la milliseconde. */
export const hrNs = (at = performance.now()) => BigInt(Math.round(performance.timeOrigin * 1000)) * 1000n + BigInt(Math.round(at * 1e6));
