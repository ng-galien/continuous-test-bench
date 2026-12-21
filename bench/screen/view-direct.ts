// Rubrique Exécutions en direct.
import { route, href } from './links.ts';
import { liveStatus, probeState, chosen, allProjects } from './scope.ts';
import { live, kindFilter } from './components.ts';

export function viewDirect(s: any) {
  const ls = liveStatus();
  const bench = probeState(ls.probes.bench);
  const counts: Record<string, number> = {};
  for (const j of s.journeys || []) counts[j.kind] = (counts[j.kind] || 0) + 1;
  live.pin(route().obj);
  return live.html({
    benchDown: bench && bench !== 'en marche' ? `banc ${bench}` : null,
    project: chosen() || null,
    named: allProjects(),
    kind: route().q.get('sorte') || '',
    filter: `<div class="filters">${kindFilter(counts)}</div>`,
    link: (key) => href('direct', key, null, route().q.toString()),
  });
}
