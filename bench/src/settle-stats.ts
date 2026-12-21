import type pg from 'pg';

/** Attente de stabilisation des pas de navigateur sur une fenêtre : médiane et 95e centile, pas qui ont atteint un plafond. */
export type SettleDurations = { n: number; capped: number; networkP50: number | null; networkP95: number | null; renderingP50: number | null; renderingP95: number | null };

export async function settleDurations(pool: pg.Pool, windowMinutes: number): Promise<SettleDurations> {
  const { rows } = await pool.query<SettleDurations>(
    `select count(*)::int as n, count(*) filter (where (st->>'capped')::boolean)::int as capped,
            percentile_cont(0.5) within group (order by (st->>'networkMs')::float8) as "networkP50",
            percentile_cont(0.95) within group (order by (st->>'networkMs')::float8) as "networkP95",
            percentile_cont(0.5) within group (order by (st->>'renderingMs')::float8) as "renderingP50",
            percentile_cont(0.95) within group (order by (st->>'renderingMs')::float8) as "renderingP95"
       from (select s.measures->'settle' as st from capture_step s
              where s.started_at > now() - $1::interval and s.measures ? 'settle') x`,
    [`${Math.max(1, Math.round(windowMinutes))} minutes`],
  );
  return rows[0];
}

const ms = (v: number | null) => (v === null ? '—' : `${Math.round(v)} ms`);

/** Ligne de ctb perf : 95e centile de l'attente de rendu, dont le plafond est de 2 s, et part des pas plafonnés. */
export function settleLine(d: SettleDurations, windowMinutes: number) {
  const share = d.n ? d.capped / d.n : 0;
  return {
    name: `attente de stabilisation par pas (${windowMinutes} min)`,
    value: `${d.n} pas ; réseau médiane ${ms(d.networkP50)}, 95e centile ${ms(d.networkP95)} ; rendu médiane ${ms(d.renderingP50)}, 95e centile ${ms(d.renderingP95)} ; plafond atteint ${d.capped}`,
    threshold: 'plafond atteint ≤ 1 % des pas bon, ≤ 5 % à surveiller',
    verdict: !d.n ? ('relevé' as const) : share <= 0.01 ? ('bon' as const) : share <= 0.05 ? ('à surveiller' as const) : ('mauvais' as const),
  };
}
