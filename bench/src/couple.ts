/** Nom du couple parcours et compte : notes-suppression@lecteur ; le parcours seul sans compte. */
export const coupleName = (journey: string, account?: string | null) => (account ? `${journey}@${account}` : journey);

/** Parcours et compte d'un nom de couple. */
export function splitCouple(name: string): { journey: string; account: string | null } {
  const at = name.indexOf('@');
  return at < 0 ? { journey: name, account: null } : { journey: name.slice(0, at), account: name.slice(at + 1) };
}
