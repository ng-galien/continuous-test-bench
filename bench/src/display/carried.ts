/**
 * Fonction de page et les fonctions qu'elle emploie : seul le texte d'une fonction part dans la page, celui de ses aides
 * y part donc avec elle. Le nom reste le sien, sous lequel la page la garde.
 */
export function carrying<A, H extends readonly ((...args: never[]) => unknown)[], R>(read: (arg: A, ...helpers: H) => R, ...helpers: H): (arg: A) => R {
  const whole = (arg: A): R => read(arg, ...helpers);
  Object.defineProperty(whole, 'name', { value: read.name });
  whole.toString = () => `(arg) => (${read.toString()})(arg, ${helpers.map(String).join(', ')})`;
  return whole;
}
