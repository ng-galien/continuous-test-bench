/* États de panne simulés pour les contrôles visuels : ?panne=banc|base|instance|liaison|perimee, sans arrêter aucun service. */
export const SIMULATED: Record<string, string> = { banc: 'banc arrêté', base: 'base injoignable', instance: 'instance qui ne répond pas', liaison: 'liaison perdue', perimee: 'donnée périmée' };
export const simulated = (() => {
  const v = new URLSearchParams(location.search).get('panne') || '';
  return SIMULATED[v] ? v : '';
})();

let simFrozenAt: string | null = null;

export function simulate(kind: 'pulse' | 'snapshot', data: any) {
  if (!simulated || !data) return data;
  const probes = { ...(data.probes || {}) };
  if (simulated === 'banc') probes.bench = { process: 'arrêté', state: 'arrêté', checkedAt: data.now };
  if (simulated === 'instance') probes.apps = Object.fromEntries(Object.keys(probes.apps || {}).map((name, i) => [name, i ? probes.apps[name] : { process: 'ne répond pas', state: 'ne répond pas', checkedAt: data.now }]));
  if (simulated !== 'base' && simulated !== 'perimee') return { ...data, probes };
  if (kind === 'snapshot' && !simFrozenAt) {
    simFrozenAt = data.dataAt || data.now;
    return data;
  }
  if (!simFrozenAt) return { ...data, probes };
  if (simulated === 'base') probes.base = { state: 'injoignable', since: simFrozenAt, checkedAt: data.now };
  const frozen = { ...data, probes, dataAt: simFrozenAt };
  if (kind === 'pulse') return frozen;
  return { error: simulated === 'base' ? 'base injoignable' : 'base du banc non relue', now: data.now, dataAt: simFrozenAt, probes };
}
