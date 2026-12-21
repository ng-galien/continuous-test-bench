import type pg from 'pg';

/**
 * Compare deux formes d'une requête sur la base réelle, en lecture seule : mêmes paramètres, mêmes lignes (dans le même
 * ordre avec ordered), durées de chaque passage en alternance.
 */

const key = (row: unknown) => JSON.stringify(row, (_k, v) => (typeof v === 'bigint' ? String(v) : v));

/** Lignes propres à chaque forme, comptées comme multiensembles ; avec ordered, premier rang qui diffère. */
export function compareRows(before: unknown[], after: unknown[], ordered = false) {
  if (ordered) {
    const n = Math.max(before.length, after.length);
    for (let i = 0; i < n; i++) if (key(before[i]) !== key(after[i])) return { equal: false, firstDifference: i + 1, onlyBefore: [] as unknown[], onlyAfter: [] as unknown[] };
    return { equal: true, onlyBefore: [] as unknown[], onlyAfter: [] as unknown[] };
  }
  const counts = new Map<string, number>();
  for (const r of before) counts.set(key(r), (counts.get(key(r)) ?? 0) + 1);
  const onlyAfter: unknown[] = [];
  for (const r of after) {
    const n = counts.get(key(r)) ?? 0;
    if (n > 0) counts.set(key(r), n - 1);
    else onlyAfter.push(r);
  }
  const onlyBefore = [...counts].flatMap(([k, n]) => Array.from({ length: n }, () => JSON.parse(k)));
  return { equal: !onlyBefore.length && !onlyAfter.length, onlyBefore, onlyAfter };
}

const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
};

export async function compareQueries(pool: pg.Pool, before: string, after: string, options: { params?: unknown[]; runs?: number; ordered?: boolean; timeoutS?: number } = {}) {
  const runs = Math.max(1, options.runs ?? 3);
  const client = await pool.connect();
  const timings = { before: [] as number[], after: [] as number[] };
  let rows: { before: unknown[]; after: unknown[] } = { before: [], after: [] };
  try {
    const once = async (sql: string) => {
      await client.query('begin transaction read only');
      try {
        await client.query(`set local statement_timeout = '${Math.max(1, Math.round(options.timeoutS ?? 60))}s'`);
        const t0 = performance.now();
        const r = await client.query(sql, options.params ?? []);
        return { rows: r.rows, ms: performance.now() - t0 };
      } finally {
        await client.query('rollback');
      }
    };
    // En alternance, pour que le cache serve les deux formes de la même façon.
    for (let i = 0; i < runs; i++) {
      const a = await once(before);
      const b = await once(after);
      timings.before.push(a.ms);
      timings.after.push(b.ms);
      if (i === 0) rows = { before: a.rows, after: b.rows };
    }
  } finally {
    client.release();
  }
  return {
    rows: { before: rows.before.length, after: rows.after.length },
    ...compareRows(rows.before, rows.after, options.ordered),
    ms: { before: timings.before.map(Math.round), after: timings.after.map(Math.round) },
    medianMs: { before: Math.round(median(timings.before)), after: Math.round(median(timings.after)) },
  };
}

export function compareText(r: Awaited<ReturnType<typeof compareQueries>>): string[] {
  const lines = [
    r.equal ? `mêmes lignes : ${r.rows.before}` : `lignes différentes : ${r.rows.before} avant, ${r.rows.after} après${'firstDifference' in r && r.firstDifference ? `, premier écart au rang ${r.firstDifference}` : ''}`,
    `durée médiane : avant ${r.medianMs.before} ms, après ${r.medianMs.after} ms (passages ${r.ms.before.join(', ')} / ${r.ms.after.join(', ')} ms)`,
  ];
  for (const row of r.onlyBefore.slice(0, 3)) lines.push(`  seulement avant : ${JSON.stringify(row)}`);
  for (const row of r.onlyAfter.slice(0, 3)) lines.push(`  seulement après : ${JSON.stringify(row)}`);
  const more = r.onlyBefore.length + r.onlyAfter.length - Math.min(3, r.onlyBefore.length) - Math.min(3, r.onlyAfter.length);
  if (more > 0) lines.push(`  … ${more} autres (--json)`);
  return lines;
}
