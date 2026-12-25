/**
 * Exécute un lot en parallèle (au plus `limit` simultanés) en sérialisant les entrées qui partagent le même compte
 * non vide ; les comptes distincts et les parcours anonymes tournent en parallèle.
 */
export async function runByAccount<T>(
  items: readonly T[],
  limit: number,
  accountOf: (item: T) => string | null | undefined,
  run: (item: T) => Promise<void>,
  shouldStop: () => boolean = () => false,
): Promise<void> {
  const pending = [...items];
  const busyAccounts = new Set<string>();
  const max = Math.max(1, limit);
  let active = 0;
  let firstError: unknown = null;
  let hasError = false;
  let notify: (() => void) | null = null;
  const wake = () => {
    const fn = notify;
    notify = null;
    fn?.();
  };
  while ((pending.length > 0 && !shouldStop() && !hasError) || active > 0) {
    let launched = false;
    while (active < max && pending.length > 0 && !shouldStop() && !hasError) {
      const idx = pending.findIndex((item) => {
        const acc = accountOf(item);
        return !acc || !busyAccounts.has(acc);
      });
      if (idx < 0) break;
      const [item] = pending.splice(idx, 1);
      const acc = accountOf(item) || null;
      if (acc) busyAccounts.add(acc);
      active++;
      launched = true;
      void Promise.resolve()
        .then(() => run(item))
        .catch((err) => {
          if (!hasError) {
            hasError = true;
            firstError = err;
          }
        })
        .finally(() => {
          if (acc) busyAccounts.delete(acc);
          active--;
          wake();
        });
    }
    if (active === 0) break;
    if (!launched || active >= max || pending.length === 0 || shouldStop() || hasError) {
      await new Promise<void>((resolve) => {
        notify = resolve;
      });
    }
  }
  if (hasError) throw firstError;
}
