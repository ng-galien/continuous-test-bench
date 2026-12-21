/**
 * Mesures du processus du banc au format d'exposition Prometheus : histogrammes de durée (écritures en base, pas, rejeux)
 * et jauges lues à la demande (pools de connexions, file des tâches). Aucune dépendance, aucun service.
 */

/** Histogramme des durées d'écriture en base pendant l'enregistrement et le rejeu, par table. */
export const ingestMetric = 'ctb_ingest_seconds';
export const ingestHelp = "Durée d'une écriture d'enregistrement en base, par table.";

/** Bornes des histogrammes de durée, en secondes. */
export const durationBuckets = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60];

type Labels = Record<string, string>;
type Series = { labels: Labels; counts: number[]; sum: number; count: number };
type Histogram = { help: string; series: Map<string, Series> };

const histograms = new Map<string, Histogram>();
const gauges = new Map<string, { help: string; read: () => { labels: Labels; value: number }[] }>();

const labelKey = (labels: Labels) => Object.keys(labels).sort().map((k) => `${k}=${labels[k]}`).join(',');
const escape = (v: string) => v.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');
const labelText = (labels: Labels, extra: Labels = {}) => {
  const all = { ...labels, ...extra };
  const keys = Object.keys(all);
  return keys.length ? `{${keys.map((k) => `${k}="${escape(all[k])}"`).join(',')}}` : '';
};

/** Ajoute une durée, en secondes, à l'histogramme `name`. */
export function observe(name: string, help: string, seconds: number, labels: Labels = {}) {
  if (!Number.isFinite(seconds) || seconds < 0) return;
  let h = histograms.get(name);
  if (!h) histograms.set(name, (h = { help, series: new Map() }));
  const key = labelKey(labels);
  let s = h.series.get(key);
  if (!s) h.series.set(key, (s = { labels, counts: durationBuckets.map(() => 0), sum: 0, count: 0 }));
  durationBuckets.forEach((b, i) => {
    if (seconds <= b) s!.counts[i]++;
  });
  s.sum += seconds;
  s.count++;
}

/** Copie des histogrammes à un instant, par nom puis par étiquettes. */
export type HistogramState = Map<string, Map<string, Series>>;

export function histogramState(): HistogramState {
  return new Map([...histograms].map(([name, h]) => [name, new Map([...h.series].map(([k, s]) => [k, { ...s, counts: [...s.counts] }]))]));
}

/** Résumé d'un histogramme entre deux copies : nombre, moyenne, bornes des 50e et 95e centiles (secondes). */
export type HistogramDelta = { labels: Labels; count: number; mean: number | null; p50: number | null; p95: number | null };

export function histogramDelta(before: HistogramState, after: HistogramState, name: string): HistogramDelta[] {
  const out: HistogramDelta[] = [];
  for (const [key, s] of after.get(name) ?? []) {
    const was = before.get(name)?.get(key);
    const count = s.count - (was?.count ?? 0);
    if (count <= 0) continue;
    const counts = s.counts.map((n, i) => n - (was?.counts[i] ?? 0));
    const bound = (q: number) => {
      const i = counts.findIndex((n) => n >= q * count);
      return i < 0 ? null : durationBuckets[i];
    };
    out.push({ labels: s.labels, count, mean: (s.sum - (was?.sum ?? 0)) / count, p50: bound(0.5), p95: bound(0.95) });
  }
  return out;
}

/** Connexions des pools inscrits, par pool. */
export function poolCounts(): { pool: string; total: number; busy: number; waiting: number }[] {
  return [...pools].map(([pool, c]) => ({ pool, total: c.totalCount, busy: c.totalCount - c.idleCount, waiting: c.waitingCount }));
}

/** Mesure la durée d'une écriture ou d'un traitement et la range dans `name`. */
export async function timed<T>(name: string, help: string, labels: Labels, work: () => Promise<T>): Promise<T> {
  const t0 = performance.now();
  try {
    return await work();
  } finally {
    observe(name, help, (performance.now() - t0) / 1000, labels);
  }
}

/** Inscrit une jauge lue au moment de l'exposition. */
export function gauge(name: string, help: string, read: () => { labels: Labels; value: number }[]) {
  gauges.set(name, { help, read });
}

/** Jauges d'un pool `pg` : connexions ouvertes, libres, en usage et demandes en attente. */
export function poolGauges(pool: PoolCounts, name: string) {
  pools.set(name, pool);
  gauge('ctb_db_pool_connections', 'Connexions des pools du banc, par état.', () =>
    [...pools].flatMap(([p, c]) => [
      { labels: { pool: p, state: 'total' }, value: c.totalCount },
      { labels: { pool: p, state: 'idle' }, value: c.idleCount },
      { labels: { pool: p, state: 'busy' }, value: c.totalCount - c.idleCount },
      { labels: { pool: p, state: 'waiting' }, value: c.waitingCount },
    ]),
  );
}

type PoolCounts = { totalCount: number; idleCount: number; waitingCount: number };
const pools = new Map<string, PoolCounts>();

/** Texte d'exposition des histogrammes et jauges du processus. */
export function exposition(): string {
  const out: string[] = [];
  for (const [name, h] of histograms) {
    out.push(`# HELP ${name} ${h.help}`, `# TYPE ${name} histogram`);
    for (const s of h.series.values()) {
      durationBuckets.forEach((b, i) => out.push(`${name}_bucket${labelText(s.labels, { le: String(b) })} ${s.counts[i]}`));
      out.push(`${name}_bucket${labelText(s.labels, { le: '+Inf' })} ${s.count}`);
      out.push(`${name}_sum${labelText(s.labels)} ${s.sum}`, `${name}_count${labelText(s.labels)} ${s.count}`);
    }
  }
  for (const [name, g] of gauges) {
    out.push(`# HELP ${name} ${g.help}`, `# TYPE ${name} gauge`);
    for (const s of g.read()) out.push(`${name}${labelText(s.labels)} ${s.value}`);
  }
  return out.join('\n') + '\n';
}

/** Lignes d'exposition de jauges calculées ailleurs (relevés de la base). */
export function gaugeLines(name: string, help: string, samples: { labels?: Labels; value: number }[]): string {
  return [`# HELP ${name} ${help}`, `# TYPE ${name} gauge`, ...samples.map((s) => `${name}${labelText(s.labels ?? {})} ${s.value}`)].join('\n') + '\n';
}

/** Lignes d'exposition de compteurs calculés ailleurs (compteurs cumulés de PostgreSQL). */
export function counterLines(name: string, help: string, samples: { labels?: Labels; value: number }[]): string {
  return [`# HELP ${name} ${help}`, `# TYPE ${name} counter`, ...samples.map((s) => `${name}${labelText(s.labels ?? {})} ${s.value}`)].join('\n') + '\n';
}

/** Remet les histogrammes à zéro (tests). */
export function resetMetrics() {
  histograms.clear();
  stepEnds.clear();
  gauges.clear();
  pools.clear();
}

/** Fin du dernier pas enregistré de chaque capture en cours, pour l'écart entre deux pas. */
const stepEnds = new Map<number, { ordinal: number; end: number }>();

/** Range l'écart entre la fin du pas précédent d'une capture et le début de ce pas. */
export function observeStepGap(captureId: number, ordinal: number, startedAt: Date | string | number | null | undefined, durationMs: number | null | undefined) {
  if (startedAt === null || startedAt === undefined) return;
  const start = new Date(startedAt).getTime();
  const prev = stepEnds.get(captureId);
  if (prev && prev.ordinal === ordinal - 1) observe('ctb_step_gap_seconds', 'Écart entre la fin d\'un pas et le début du suivant.', (start - prev.end) / 1000);
  stepEnds.delete(captureId);
  stepEnds.set(captureId, { ordinal, end: start + (durationMs ?? 0) });
  if (stepEnds.size > 2000) stepEnds.delete(stepEnds.keys().next().value!);
}
