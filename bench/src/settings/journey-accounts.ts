import { asAccountOf } from '../driver.ts';

/** Parcours lu en base pour `config check` : nom (couple parcours@compte), compte, pas, concurrence en vigueur. */
export type StoredJourney = { name: string; account: string | null; actions: unknown[]; exclusive: boolean; group: string | null };

/**
 * Pas HTTP joués sous un autre compte (`as`) : refusés quand le compte n'est pas déclaré dans le fichier des comptes du
 * projet ou qu'il est celui du parcours ; avertissement quand le parcours reste parallèle sans groupe, alors qu'un second
 * compte y modifie des données que d'autres parcours lisent.
 */
export function checkJourneyAccounts(journeys: StoredJourney[], accounts: string[]): { faults: string[]; warnings: string[] } {
  const faults: string[] = [];
  const warnings: string[] = [];
  const known = new Set(accounts);
  for (const j of journeys) {
    const steps = j.actions.flatMap((a, i) => {
      const as = asAccountOf(a);
      return as ? [{ step: i + 1, as }] : [];
    });
    for (const s of steps) {
      if (!known.has(s.as)) faults.push(`${j.name} : pas ${s.step} : compte ${s.as} absent du fichier des comptes (${accounts.join(', ') || 'aucun compte déclaré'})`);
      else if (s.as === j.account) faults.push(`${j.name} : pas ${s.step} : ${s.as} est le compte du parcours ; un pas « as » part sous un autre compte`);
    }
    if (steps.length && !j.exclusive && !j.group) {
      const others = [...new Set(steps.map((s) => s.as))].join(', ');
      warnings.push(`${j.name} : pas sous ${others} et déclaré "parallel" sans groupe : ses données peuvent croiser d'autres parcours de ${others} ; ctb concurrency ${j.name} donne la ligne à écrire`);
    }
  }
  return { faults, warnings };
}
