import type pg from 'pg';
import { traceRunDays } from './config.ts';
import { all, one } from './db.ts';
import { settleDurations, settleLine } from './settle-stats.ts';
import { counterLines, exposition, gauge, gaugeLines, histogramDelta, histogramState, ingestMetric, poolCounts, type HistogramDelta, type HistogramState } from './perf-metrics.ts';

/**
 * Performance de la base du banc : relevé par fenêtre et par différence des compteurs de PostgreSQL, verdict par ligne
 * avec son seuil, comparaison à un relevé enregistré, rétention des images d'affichage et des traces, exposition Prometheus.
 */

export type Verdict = 'bon' | 'à surveiller' | 'mauvais' | 'relevé';
export type PerfLine = { name: string; value: string; threshold: string; verdict: Verdict };

type DbCounters = { blks_read: number; blks_hit: number; temp_files: number; temp_bytes: number; xact_commit: number; xact_rollback: number; deadlocks: number };
type TableCounters = { relname: string; n_live_tup: number; seq_scan: number; seq_tup_read: number; idx_scan: number; total_bytes: number; heap_bytes: number };

/** Compteurs cumulés à un instant : base, tables. */
export type Counters = { at: number; db: DbCounters; tables: TableCounters[] };

export async function readCounters(pool: pg.Pool): Promise<Counters> {
  const [db, tables] = await Promise.all([
    one<DbCounters>(
      pool,
      `select blks_read::float8, blks_hit::float8, temp_files::float8, temp_bytes::float8, xact_commit::float8, xact_rollback::float8, deadlocks::float8
         from pg_stat_database where datname = current_database()`,
    ),
    all<TableCounters>(
      pool,
      `select relname, n_live_tup::float8, coalesce(seq_scan, 0)::float8 as seq_scan, coalesce(seq_tup_read, 0)::float8 as seq_tup_read,
              coalesce(idx_scan, 0)::float8 as idx_scan, pg_total_relation_size(relid)::float8 as total_bytes, pg_relation_size(relid)::float8 as heap_bytes
         from pg_stat_user_tables order by pg_total_relation_size(relid) desc`,
    ),
  ]);
  return { at: Date.now(), db: db!, tables };
}

/** Différence de deux relevés de compteurs, par minute. */
export function rates(a: Counters, b: Counters) {
  const minutes = Math.max((b.at - a.at) / 60000, 1 / 60);
  const d = (k: keyof DbCounters) => b.db[k] - a.db[k];
  const read = d('blks_read');
  const hit = d('blks_hit');
  const tables = b.tables.map((t) => {
    const was = a.tables.find((x) => x.relname === t.relname);
    const seqScans = t.seq_scan - (was?.seq_scan ?? t.seq_scan);
    const seqRows = t.seq_tup_read - (was?.seq_tup_read ?? t.seq_tup_read);
    return { table: t.relname, rows: t.n_live_tup, seqScansPerMin: seqScans / minutes, seqRowsPerMin: seqRows / minutes, idxScansPerMin: (t.idx_scan - (was?.idx_scan ?? t.idx_scan)) / minutes };
  });
  return {
    minutes,
    cacheHit: read + hit > 0 ? hit / (read + hit) : 1,
    diskBlocksPerMin: read / minutes,
    tempFilesPerMin: d('temp_files') / minutes,
    tempBytesPerMin: d('temp_bytes') / minutes,
    commitsPerMin: d('xact_commit') / minutes,
    rollbacksPerMin: d('xact_rollback') / minutes,
    deadlocks: d('deadlocks'),
    tables,
  };
}

/** Lecture séquentielle anormale : table de plus de `rows` lignes lue en entier pendant la fenêtre. */
export const seqScanRows = 10000;

/** État instantané : verrous, sessions, réglages, requêtes les plus lentes. */
async function readState(pool: pg.Pool) {
  const [locks, sessions, settings, pending, statements] = await Promise.all([
    one<{ waiting: number }>(pool, `select count(*)::int as waiting from pg_locks where not granted`),
    all<{ state: string; n: number; oldest_xact_s: number | null }>(
      pool,
      `select coalesce(state, 'autre') as state, count(*)::int as n, max(extract(epoch from now() - xact_start))::float8 as oldest_xact_s
         from pg_stat_activity where backend_type = 'client backend' and pid <> pg_backend_pid() group by 1`,
    ),
    all<{ name: string; setting: string; unit: string | null }>(
      pool,
      `select name, setting, unit from pg_settings where name in ('shared_buffers', 'work_mem', 'effective_cache_size', 'max_connections', 'shared_preload_libraries', 'idle_in_transaction_session_timeout')`,
    ),
    all<{ name: string }>(pool, 'select name from pg_settings where pending_restart'),
    readStatements(pool),
  ]);
  const up = await one<{ s: number }>(pool, 'select extract(epoch from now() - pg_postmaster_start_time())::float8 as s');
  return { waitingLocks: locks?.waiting ?? 0, sessions, settings, pendingRestart: pending.map((p) => p.name), statements, uptimeSeconds: up?.s ?? null };
}

/** Requêtes les plus coûteuses selon pg_stat_statements ; vide quand l'extension n'est ni chargée ni créée. */
async function readStatements(pool: pg.Pool) {
  try {
    const present = await one<{ ok: boolean }>(pool, "select to_regclass('pg_stat_statements') is not null as ok");
    if (!present?.ok) return null;
    return await all<{ query: string; calls: number; total_ms: number; mean_ms: number; temp_blks: number }>(
      pool,
      `select left(regexp_replace(query, '\\s+', ' ', 'g'), 200) as query, calls::float8, round(total_exec_time)::float8 as total_ms,
              round(mean_exec_time::numeric, 2)::float8 as mean_ms, temp_blks_written::float8 as temp_blks
         from pg_stat_statements where dbid = (select oid from pg_database where datname = current_database())
        order by total_exec_time desc limit 10`,
    );
  } catch {
    return null;
  }
}

/** Durées du banc sur une fenêtre : rejeux, écart entre deux pas, écriture des images après le pas, réception des traces. */
export async function benchDurations(pool: pg.Pool, windowMinutes: number) {
  const since = `${Math.max(1, Math.round(windowMinutes))} minutes`;
  const [replays, steps, images, spans, settle] = await Promise.all([
    one<{ n: number; p50: number | null; p95: number | null }>(
      pool,
      `select count(*)::int as n, percentile_cont(0.5) within group (order by extract(epoch from finished_at - started_at))::float8 as p50,
              percentile_cont(0.95) within group (order by extract(epoch from finished_at - started_at))::float8 as p95
         from run where finished_at is not null and started_at > now() - $1::interval`,
      [since],
    ),
    one<{ n: number; p50: number | null; p95: number | null }>(
      pool,
      `select count(*)::int as n, percentile_cont(0.5) within group (order by gap)::float8 as p50, percentile_cont(0.95) within group (order by gap)::float8 as p95
         from (select extract(epoch from lead(s.started_at) over w - (s.started_at + s.duration_ms * interval '1 millisecond')) as gap
                 from capture_step s where s.started_at > now() - $1::interval window w as (partition by s.capture_id order by s.ordinal)) g
        where gap is not null`,
      [since],
    ),
    one<{ n: number; p50: number | null; p95: number | null }>(
      pool,
      `select count(*)::int as n, percentile_cont(0.5) within group (order by d)::float8 as p50, percentile_cont(0.95) within group (order by d)::float8 as p95
         from (select extract(epoch from i.created_at - (s.started_at + s.duration_ms * interval '1 millisecond')) as d
                 from display_image i join capture_step s on s.capture_id = i.capture_id and s.ordinal = i.ordinal where i.created_at > now() - $1::interval) x`,
      [since],
    ),
    all<{ source: string; n: number; p50: number | null; p95: number | null }>(
      pool,
      `select source, count(*)::int as n, percentile_cont(0.5) within group (order by lag)::float8 as p50, percentile_cont(0.95) within group (order by lag)::float8 as p95
         from (select source, extract(epoch from received_at) - end_ns / 1e9 as lag from span where received_at > now() - $1::interval) x group by source order by source`,
      [since],
    ),
    settleDurations(pool, windowMinutes),
  ]);
  return { windowMinutes, replays: replays!, stepGap: steps!, imageDelay: images!, spanLag: spans, settle };
}

/** Relevé complet : compteurs avant et après `sampleSeconds`, état, durées du banc ; avec les mesures du démon si elles sont lisibles. */
export type PerfFacts = {
  at: string;
  sampleSeconds: number;
  windowMinutes: number;
  sizes: { table: string; rows: number; bytes: number; heapBytes: number }[];
  totalBytes: number;
  rates: ReturnType<typeof rates>;
  cumulative: { cacheHit: number; tempFiles: number; deadlocks: number };
  state: Awaited<ReturnType<typeof readState>>;
  durations: Awaited<ReturnType<typeof benchDurations>>;
  ingest: IngestSummary | null;
  retention?: RetentionSummary | null;
};
export type PerfReport = PerfFacts & { lines: PerfLine[] };

export async function perfReport(
  pool: pg.Pool,
  opts: { sampleSeconds: number; windowMinutes: number; ingest?: IngestSummary | null; retention?: RetentionSummary | null; now?: number },
): Promise<PerfReport> {
  const before = await readCounters(pool);
  await new Promise((r) => setTimeout(r, Math.max(1, opts.sampleSeconds) * 1000));
  const after = await readCounters(pool);
  const [state, durations] = await Promise.all([readState(pool), benchDurations(pool, opts.windowMinutes)]);
  const r = rates(before, after);
  const sizes = after.tables.slice(0, 12).map((t) => ({ table: t.relname, rows: t.n_live_tup, bytes: t.total_bytes, heapBytes: t.heap_bytes }));
  const report: PerfFacts = {
    at: new Date(after.at).toISOString(),
    sampleSeconds: opts.sampleSeconds,
    windowMinutes: opts.windowMinutes,
    sizes,
    totalBytes: after.tables.reduce((n, t) => n + t.total_bytes, 0),
    rates: r,
    cumulative: { cacheHit: after.db.blks_hit / Math.max(1, after.db.blks_hit + after.db.blks_read), tempFiles: after.db.temp_files, deadlocks: after.db.deadlocks },
    state,
    durations,
    ingest: opts.ingest ?? null,
    retention: opts.retention ?? null,
  };
  return { ...report, lines: verdicts(report, opts.now ?? Date.now()) };
}

const pct = (x: number) => `${(x * 100).toFixed(1)} %`;
const ms = (s: number | null | undefined) => (s === null || s === undefined ? '—' : `${Math.round(s * 1000)} ms`);
const sec = (s: number | null | undefined) => (s === null || s === undefined ? '—' : `${s.toFixed(2)} s`);
export const mb = (b: number) => `${(b / 1048576).toFixed(b < 10485760 ? 1 : 0)} Mo`;

function grade(value: number, good: number, watch: number, higherIsBetter = false): Verdict {
  if (higherIsBetter) return value >= good ? 'bon' : value >= watch ? 'à surveiller' : 'mauvais';
  return value <= good ? 'bon' : value <= watch ? 'à surveiller' : 'mauvais';
}

/** Une ligne par mesure, avec le seuil qui la juge. */
export function verdicts(r: PerfFacts, now = Date.now()): PerfLine[] {
  const lines: PerfLine[] = [];
  lines.push({ name: 'taille de la base', value: mb(r.totalBytes), threshold: 'relevé', verdict: 'relevé' });
  for (const t of r.sizes.slice(0, 6)) lines.push({ name: `table ${t.table}`, value: `${mb(t.bytes)}, ${Math.round(t.rows)} lignes`, threshold: 'relevé', verdict: 'relevé' });
  const images = r.sizes.find((t) => t.table === 'display_image');
  if (images) lines.push({ name: "images d'affichage", value: mb(images.bytes), threshold: '≤ 300 Mo bon, ≤ 600 Mo à surveiller', verdict: grade(images.bytes, 300 * 1048576, 600 * 1048576) });
  const up = r.state.uptimeSeconds;
  lines.push({ name: 'cache (fenêtre)', value: `${pct(r.rates.cacheHit)}${up === null || up === undefined ? '' : `, serveur démarré il y a ${duration(up)}${up < 3600 ? ' (cache encore froid)' : ''}`}`, threshold: '≥ 99 % bon, ≥ 95 % à surveiller', verdict: grade(r.rates.cacheHit, 0.99, 0.95, true) });
  lines.push({ name: 'blocs lus sur disque', value: `${Math.round(r.rates.diskBlocksPerMin)} / min`, threshold: '≤ 5 000 / min bon, ≤ 50 000 à surveiller', verdict: grade(r.rates.diskBlocksPerMin, 5000, 50000) });
  const abnormal = r.rates.tables.filter((t) => t.rows > seqScanRows && t.seqScansPerMin > 0);
  lines.push({
    name: 'lectures séquentielles anormales',
    value: abnormal.length ? abnormal.map((t) => `${t.table} ${t.seqScansPerMin.toFixed(1)}/min (${Math.round(t.seqRowsPerMin)} lignes/min)`).join(', ') : 'aucune',
    threshold: `aucune table de plus de ${seqScanRows} lignes lue en entier`,
    verdict: abnormal.length ? 'mauvais' : 'bon',
  });
  lines.push({ name: 'fichiers temporaires', value: `${r.rates.tempFilesPerMin.toFixed(1)} / min, ${mb(r.rates.tempBytesPerMin)} / min`, threshold: '0 bon, ≤ 2 / min à surveiller', verdict: grade(r.rates.tempFilesPerMin, 0, 2) });
  lines.push({ name: 'interblocages (fenêtre)', value: String(r.rates.deadlocks), threshold: '0', verdict: r.rates.deadlocks ? 'mauvais' : 'bon' });
  lines.push({ name: 'verrous en attente', value: String(r.state.waitingLocks), threshold: '0 bon, ≤ 5 à surveiller', verdict: grade(r.state.waitingLocks, 0, 5) });
  const idleTx = r.state.sessions.filter((s) => s.state.startsWith('idle in transaction'));
  const idleN = idleTx.reduce((n, s) => n + s.n, 0);
  const idleAge = Math.max(0, ...idleTx.map((s) => s.oldest_xact_s ?? 0));
  lines.push({ name: 'sessions en transaction ouverte', value: idleN ? `${idleN}, la plus ancienne ${Math.round(idleAge)} s` : 'aucune', threshold: 'aucune de plus de 10 s', verdict: idleAge > 10 ? 'mauvais' : 'bon' });
  const used = r.state.sessions.reduce((n, s) => n + s.n, 0) + 1;
  const max = Number(r.state.settings.find((s) => s.name === 'max_connections')?.setting ?? 0);
  if (max) lines.push({ name: 'connexions', value: `${used} / ${max}`, threshold: '≤ 60 % bon, ≤ 85 % à surveiller', verdict: grade(used / max, 0.6, 0.85) });
  if (r.state.pendingRestart.length) lines.push({ name: 'réglages en attente de redémarrage', value: r.state.pendingRestart.join(', '), threshold: 'aucun', verdict: 'à surveiller' });
  const d = r.durations;
  lines.push({ name: `rejeux (${d.windowMinutes} min)`, value: `${d.replays.n}, médiane ${sec(d.replays.p50)}, 95e centile ${sec(d.replays.p95)}`, threshold: '95e centile ≤ 15 s bon, ≤ 30 s à surveiller', verdict: d.replays.n ? grade(d.replays.p95 ?? 0, 15, 30) : 'relevé' });
  lines.push(settleLine(d.settle, d.windowMinutes));
  lines.push({ name: `écart entre deux pas (${d.windowMinutes} min)`, value: `médiane ${ms(d.stepGap.p50)}, 95e centile ${ms(d.stepGap.p95)}`, threshold: '95e centile ≤ 1,5 s bon, ≤ 3 s à surveiller', verdict: d.stepGap.n ? grade(d.stepGap.p95 ?? 0, 1.5, 3) : 'relevé' });
  lines.push({ name: 'image d\'affichage écrite après le pas', value: `médiane ${ms(d.imageDelay.p50)}, 95e centile ${ms(d.imageDelay.p95)}`, threshold: 'relevé (balayage des largeurs compris)', verdict: 'relevé' });
  for (const s of d.spanLag) lines.push({ name: `réception des traces ${s.source}`, value: `${s.n}, médiane ${ms(s.p50)}, 95e centile ${ms(s.p95)}`, threshold: 'relevé', verdict: 'relevé' });
  if (r.ingest) {
    for (const [table, v] of Object.entries(r.ingest)) {
      lines.push({ name: `écriture ${table}`, value: `${v.count}, moyenne ${ms(v.mean)}, 95e centile ≤ ${ms(v.p95)}`, threshold: '95e centile ≤ 50 ms bon, ≤ 250 ms à surveiller', verdict: grade(v.p95 ?? 0, 0.05, 0.25) });
    }
  }
  if (r.retention) lines.push(retentionLine(r.retention, now));
  return lines;
}

/** Durée lisible : secondes, minutes ou heures. */
function duration(s: number): string {
  if (s < 120) return `${Math.round(s)} s`;
  if (s < 7200) return `${Math.round(s / 60)} min`;
  return `${(s / 3600).toFixed(1)} h`;
}

/** Dernière passe de la rétention continue : en retard au-delà de deux intervalles, ou en échec. */
export function retentionLine(t: RetentionSummary, now: number): PerfLine {
  const name = 'rétention continue';
  const threshold = `une passe toutes les ${duration(t.intervalSeconds)}, en retard au-delà de deux`;
  const late = 2 * t.intervalSeconds;
  if (t.lastAt === null) {
    const since = (now - t.startedAt) / 1000;
    return since > late
      ? { name, value: `aucune passe depuis le démarrage du démon il y a ${duration(since)}`, threshold, verdict: 'mauvais' }
      : { name, value: `pas encore de passe, démon démarré il y a ${duration(since)}`, threshold, verdict: 'bon' };
  }
  const age = (now - t.lastAt) / 1000;
  const what = t.failed ? 'en échec' : `${t.images} images et ${t.spans} spans retirés`;
  const value = `dernière passe il y a ${duration(age)}, ${t.seconds.toFixed(1)} s, ${what}`;
  return { name, value, threshold, verdict: t.failed || age > late ? 'mauvais' : 'bon' };
}

/** Dernière passe de rétention lue dans l'exposition du démon ; null quand le démon ne l'expose pas. */
export type RetentionSummary = { startedAt: number; intervalSeconds: number; lastAt: number | null; seconds: number; images: number; spans: number; failed: boolean };

export function retentionFromExposition(text: string): RetentionSummary | null {
  const v = (name: string, label = '') => {
    const m = text.match(new RegExp(`^${name}${label ? `\\{kind="${label}"\\}` : ''} (\\S+)$`, 'm'));
    return m ? Number(m[1]) : null;
  };
  const started = v('ctb_retention_started_timestamp_seconds');
  const interval = v('ctb_retention_interval_seconds');
  if (started === null || interval === null) return null;
  const last = v('ctb_retention_last_pass_timestamp_seconds');
  return {
    startedAt: started * 1000,
    intervalSeconds: interval,
    lastAt: last ? last * 1000 : null,
    seconds: v('ctb_retention_last_pass_duration_seconds') ?? 0,
    images: v('ctb_retention_last_purged', 'images') ?? 0,
    spans: v('ctb_retention_last_purged', 'spans') ?? 0,
    failed: v('ctb_retention_last_pass_failed') === 1,
  };
}

/** Texte lisible d'un relevé : une ligne par mesure, verdict et seuil ; requêtes les plus coûteuses si elles sont connues. */
export function perfText(r: PerfReport): string {
  const width = Math.max(...r.lines.map((l) => l.name.length));
  const out = [`Base du banc, ${r.at}, compteurs sur ${r.sampleSeconds} s, durées sur ${r.windowMinutes} min`];
  for (const l of r.lines) out.push(`${l.verdict === 'relevé' ? '  ' : l.verdict === 'bon' ? 'ok' : l.verdict === 'mauvais' ? '!!' : ' ?'} ${l.name.padEnd(width)}  ${l.value}${l.verdict === 'relevé' ? '' : `  [${l.verdict} ; ${l.threshold}]`}`);
  if (r.state.statements?.length) {
    out.push('', 'Requêtes au temps total le plus long (pg_stat_statements) :');
    for (const s of r.state.statements) out.push(`  ${Math.round(s.total_ms)} ms en ${s.calls} appels, ${s.mean_ms} ms en moyenne${s.temp_blks ? `, ${s.temp_blks} blocs temporaires` : ''} : ${s.query}`);
  } else out.push('', 'pg_stat_statements absente : requêtes les plus lentes non relevées.');
  return out.join('\n') + '\n';
}

/** Comparaison de deux relevés, mesure par mesure. */
export function comparePerf(before: PerfReport, after: PerfReport): string {
  const out = [`Comparaison : avant ${before.at}, après ${after.at}`];
  const row = (name: string, a: string, b: string) => out.push(`  ${name.padEnd(34)} ${a.padStart(16)}  →  ${b}`);
  row('taille de la base', mb(before.totalBytes), mb(after.totalBytes));
  for (const t of after.sizes.slice(0, 8)) row(`table ${t.table}`, mb(before.sizes.find((x) => x.table === t.table)?.bytes ?? 0), mb(t.bytes));
  row('cache (fenêtre)', pct(before.rates.cacheHit), pct(after.rates.cacheHit));
  row('blocs lus sur disque / min', String(Math.round(before.rates.diskBlocksPerMin)), String(Math.round(after.rates.diskBlocksPerMin)));
  row('fichiers temporaires / min', before.rates.tempFilesPerMin.toFixed(1), after.rates.tempFilesPerMin.toFixed(1));
  const seq = (r: PerfReport) => r.rates.tables.filter((t) => t.rows > seqScanRows).reduce((n, t) => n + t.seqScansPerMin, 0).toFixed(1);
  row('lectures séquentielles / min', seq(before), seq(after));
  row('rejeux médiane', sec(before.durations.replays.p50), sec(after.durations.replays.p50));
  row('rejeux 95e centile', sec(before.durations.replays.p95), sec(after.durations.replays.p95));
  row('écart entre pas médiane', ms(before.durations.stepGap.p50), ms(after.durations.stepGap.p50));
  row('écart entre pas 95e centile', ms(before.durations.stepGap.p95), ms(after.durations.stepGap.p95));
  for (const [table, v] of Object.entries(after.ingest ?? {})) row(`écriture ${table} 95e centile`, ms(before.ingest?.[table]?.p95), ms(v.p95));
  return out.join('\n') + '\n';
}

/** Écritures mesurées par le démon : nombre, moyenne et borne du 95e centile par table, lues de son exposition. */
export type IngestSummary = Record<string, { count: number; mean: number | null; p95: number | null }>;

export function ingestFromExposition(text: string, metric = 'ctb_ingest_seconds'): IngestSummary {
  const out: IngestSummary = {};
  const buckets = new Map<string, { le: number; n: number }[]>();
  for (const line of text.split('\n')) {
    const m = line.match(new RegExp(`^${metric}_(bucket|sum|count)\\{([^}]*)\\} (\\S+)$`));
    if (!m) continue;
    const labels = Object.fromEntries([...m[2].matchAll(/(\w+)="([^"]*)"/g)].map((x) => [x[1], x[2]]));
    const table = labels.table ?? '';
    out[table] ??= { count: 0, mean: null, p95: null };
    const value = Number(m[3]);
    if (m[1] === 'count') out[table].count = value;
    else if (m[1] === 'sum') out[table].mean = value;
    else (buckets.get(table) ?? buckets.set(table, []).get(table)!).push({ le: labels.le === '+Inf' ? Infinity : Number(labels.le), n: value });
  }
  for (const [table, v] of Object.entries(out)) {
    v.mean = v.count && v.mean !== null ? v.mean / v.count : null;
    const list = (buckets.get(table) ?? []).sort((a, b) => a.le - b.le);
    const hit = list.find((b) => b.n >= 0.95 * v.count);
    v.p95 = v.count && hit ? (Number.isFinite(hit.le) ? hit.le : null) : null;
  }
  return out;
}

/** Ce que le produit relit, donc garde : captures des références actives (ordinaires et de sélection), dernier rejeu de chaque
 * parcours, captures des propositions en attente et de leurs rejeux, captures ouvertes. */
export const keptCapturesSql = `
  select capture_id as id from reference where replaced_at is null
  union select selection_capture_id from reference where replaced_at is null and selection_capture_id is not null
  union select (select x.capture_id from run x where x.journey_id = j.id order by x.id desc limit 1) from journey j
  union select capture_id from proposal where status = 'pending' and capture_id is not null
  union select r.capture_id from proposal p join run r on r.id = p.run_id where p.status = 'pending'
  union select id from capture where finished_at is null`;

/** Images citées par les défauts d'affichage des pas des captures gardées. */
const keptImagesSql = `
  select distinct (d->'image'->>'id')::int as id
    from capture_step s join (${keptCapturesSql}) k on k.id = s.capture_id
    cross join lateral jsonb_array_elements(case when jsonb_typeof(s.display->'defects') = 'array' then s.display->'defects' else '[]'::jsonb end) d
   where d->'image'->>'id' is not null`;

/**
 * Traces gardées : celles des pas des captures gardées, des ouvertures de session des comptes et, `runDays` jours durant,
 * celles de tous les rejeux ; avec elles, les traces qui s'y rattachent par un lien, de proche en proche (traitement
 * asynchrone lancé par un pas).
 */
function keptTracesSql(runDays: number): string {
  const days = Math.max(0, Math.floor(runDays));
  const recentRuns = days
    ? `union select s.trace_id from run r join capture_step s on s.capture_id = r.capture_id where r.started_at >= now() - interval '${days} days'`
    : '';
  return `
  select trace_id from (
    with recursive linked(trace_id) as (
      select s.trace_id from capture_step s join (${keptCapturesSql}) k on k.id = s.capture_id
      union select e.detail->>'traceId' from loop_event e where e.kind = 'account-session' and e.detail ? 'traceId'
      ${recentRuns}
      union select l.trace_id from linked x join span l on l.link_trace_ids @> array[x.trace_id]
    )
    select trace_id from linked
  ) kept_traces`;
}

/** Délai de garde : une image ou une trace plus récente n'est jamais purgée, sa capture peut être en cours d'écriture. */
export const retentionGraceMinutes = 60;

export type RetentionPlan = {
  images: { kept: number; purged: number; purgedBytes: number };
  /** keptByRunDays : spans que la règle seule purgerait, gardés parce que leur rejeu a moins de runDays jours. */
  spans: { kept: number; purged: number; purgedBytes: number; orphans: number; runDays: number; keptByRunDays: number };
};

/** Passage à blanc : ce que la rétention garderait et purgerait, en lignes et en octets stockés. */
export async function retentionPlan(pool: pg.Pool, graceMinutes = retentionGraceMinutes, runDays = traceRunDays()): Promise<RetentionPlan> {
  const grace = `${graceMinutes} minutes`;
  const [images, spans] = await Promise.all([
    one<{ kept: number; purged: number; bytes: number }>(
      pool,
      `with kept as (${keptImagesSql})
       select count(*) filter (where i.id in (select id from kept) or i.created_at >= now() - $1::interval)::int as kept,
              count(*) filter (where i.id not in (select id from kept where id is not null) and i.created_at < now() - $1::interval)::int as purged,
              coalesce(sum(pg_column_size(i.jpeg)) filter (where i.id not in (select id from kept where id is not null) and i.created_at < now() - $1::interval), 0)::float8 as bytes
         from display_image i`,
      [grace],
    ),
    one<{ kept: number; purged: number; bytes: number; orphans: number; by_days: number }>(
      pool,
      `with kept as (select distinct trace_id from (${keptTracesSql(runDays)}) t where trace_id is not null),
            ruled as (select distinct trace_id from (${keptTracesSql(0)}) t where trace_id is not null),
            stepped as (select distinct trace_id from capture_step)
       select count(*) filter (where not purge)::int as kept, count(*) filter (where purge)::int as purged,
              coalesce(sum(size) filter (where purge), 0)::float8 as bytes, count(*) filter (where purge and orphan)::int as orphans,
              count(*) filter (where not purge and old and not ruled)::int as by_days
         from (select s.received_at < now() - $1::interval as old, s.received_at < now() - $1::interval and k.trace_id is null as purge,
                      r.trace_id is not null as ruled, c.trace_id is null as orphan, pg_column_size(s.*) as size
                 from span s left join kept k on k.trace_id = s.trace_id left join ruled r on r.trace_id = s.trace_id
                 left join stepped c on c.trace_id = s.trace_id) x`,
      [grace],
    ),
  ]);
  return {
    images: { kept: images!.kept, purged: images!.purged, purgedBytes: images!.bytes },
    spans: { kept: spans!.kept, purged: spans!.purged, purgedBytes: spans!.bytes, orphans: spans!.orphans, runDays, keptByRunDays: spans!.by_days },
  };
}

/** Purge par lots courts, chacun dans sa propre transaction : aucun verrou long, la base sert pendant la purge. */
export async function purgeRetention(
  pool: pg.Pool,
  opts: { batch?: number; pauseMs?: number; graceMinutes?: number; runDays?: number; maxBatches?: number; onBatch?: (what: 'images' | 'spans', n: number) => void } = {},
): Promise<{ images: number; spans: number }> {
  const batch = opts.batch ?? 500;
  const grace = `${opts.graceMinutes ?? retentionGraceMinutes} minutes`;
  const maxBatches = opts.maxBatches ?? Infinity;
  const done = { images: 0, spans: 0 };
  const steps: ['images' | 'spans', string][] = [
    [
      'images',
      `with kept as (${keptImagesSql})
       delete from display_image where id in (
         select i.id from display_image i where i.created_at < now() - $1::interval and i.id not in (select id from kept where id is not null)
          order by i.id limit $2)`,
    ],
    [
      'spans',
      `with kept as (${keptTracesSql(opts.runDays ?? traceRunDays())})
       delete from span where ctid = any(array(
         select s.ctid from span s where s.received_at < now() - $1::interval and not exists (select 1 from kept k where k.trace_id = s.trace_id)
          order by s.received_at limit $2))`,
    ],
  ];
  for (const [what, sql] of steps) {
    for (let i = 0; i < maxBatches; i++) {
      const { rowCount } = await pool.query(sql, [grace, batch]);
      const n = rowCount ?? 0;
      done[what] += n;
      if (n) opts.onBatch?.(what, n);
      if (n < batch) break;
      if (opts.pauseMs) await new Promise((r) => setTimeout(r, opts.pauseMs));
    }
  }
  return done;
}

/** Dernière passe de la rétention continue du démon. */
export type RetentionPass = { at: number; seconds: number; images: number; spans: number; failed: boolean };
let lastPass: RetentionPass | null = null;
export const lastRetentionPass = () => lastPass;

/** Tâche de rétention du démon : une passe bornée toutes les `intervalMs`, jamais deux en même temps. */
export function startRetention(pool: pg.Pool, log: (line: string) => void, intervalMs = 10 * 60000): { stop(): void; pass(): Promise<void> } {
  let running = false;
  const startedAt = Date.now();
  lastPass = null;
  const single = (name: string, help: string, value: () => number | null) =>
    gauge(name, help, () => {
      const v = value();
      return v === null ? [] : [{ labels: {}, value: v }];
    });
  single('ctb_retention_started_timestamp_seconds', 'Démarrage de la rétention continue (secondes Unix).', () => startedAt / 1000);
  single('ctb_retention_interval_seconds', 'Intervalle entre deux passes de rétention.', () => intervalMs / 1000);
  single('ctb_retention_last_pass_timestamp_seconds', 'Fin de la dernière passe de rétention (secondes Unix).', () => (lastPass ? lastPass.at / 1000 : null));
  single('ctb_retention_last_pass_duration_seconds', 'Durée de la dernière passe de rétention.', () => lastPass?.seconds ?? null);
  single('ctb_retention_last_pass_failed', 'Dernière passe de rétention en échec (1) ou réussie (0).', () => (lastPass ? Number(lastPass.failed) : null));
  gauge('ctb_retention_last_purged', 'Lignes retirées par la dernière passe de rétention, zéro compris.', () =>
    lastPass ? [{ labels: { kind: 'images' }, value: lastPass.images }, { labels: { kind: 'spans' }, value: lastPass.spans }] : [],
  );
  const pass = async () => {
    if (running) return;
    running = true;
    const t0 = Date.now();
    try {
      const d = await purgeRetention(pool, { batch: 500, pauseMs: 100, maxBatches: 40 });
      lastPass = { at: Date.now(), seconds: (Date.now() - t0) / 1000, images: d.images, spans: d.spans, failed: false };
      if (d.images || d.spans) log(`rétention : ${d.images} images d'affichage et ${d.spans} spans purgés`);
    } catch (error) {
      lastPass = { at: Date.now(), seconds: (Date.now() - t0) / 1000, images: 0, spans: 0, failed: true };
      log(`rétention : ${(error as Error).message}`);
    } finally {
      running = false;
    }
  };
  const timer = setInterval(() => void pass(), intervalMs);
  timer.unref();
  return { stop: () => clearInterval(timer), pass };
}

/** Exposition Prometheus : mesures du processus, puis relevés de la base et durées du banc sur 15 minutes. */
export async function metricsText(pool: pg.Pool): Promise<string> {
  const [counters, state, durations, queue] = await Promise.all([
    readCounters(pool),
    readState(pool),
    benchDurations(pool, 15),
    all<{ state: string; n: number }>(pool, 'select state, count(*)::int as n from job group by state'),
  ]);
  const running = await one<{ n: number }>(pool, 'select count(*)::int as n from run where finished_at is null');
  const parts = [
    exposition(),
    gaugeLines('ctb_db_size_bytes', 'Taille de chaque table, index et TOAST compris.', counters.tables.map((t) => ({ labels: { table: t.relname }, value: t.total_bytes }))),
    gaugeLines('ctb_db_rows', 'Lignes vivantes estimées de chaque table.', counters.tables.map((t) => ({ labels: { table: t.relname }, value: t.n_live_tup }))),
    counterLines('ctb_db_seq_scans_total', 'Lectures séquentielles de chaque table.', counters.tables.map((t) => ({ labels: { table: t.relname }, value: t.seq_scan }))),
    counterLines('ctb_db_seq_rows_total', 'Lignes lues par lecture séquentielle, par table.', counters.tables.map((t) => ({ labels: { table: t.relname }, value: t.seq_tup_read }))),
    counterLines('ctb_db_index_scans_total', 'Lectures par index, par table.', counters.tables.map((t) => ({ labels: { table: t.relname }, value: t.idx_scan }))),
    counterLines('ctb_db_blocks_total', 'Blocs lus, en cache (hit) ou sur disque (read).', [
      { labels: { source: 'hit' }, value: counters.db.blks_hit },
      { labels: { source: 'read' }, value: counters.db.blks_read },
    ]),
    counterLines('ctb_db_temp_files_total', 'Fichiers temporaires écrits par les tris et hachages.', [{ value: counters.db.temp_files }]),
    counterLines('ctb_db_temp_bytes_total', 'Octets écrits en fichiers temporaires.', [{ value: counters.db.temp_bytes }]),
    counterLines('ctb_db_deadlocks_total', 'Interblocages.', [{ value: counters.db.deadlocks }]),
    counterLines('ctb_db_transactions_total', 'Transactions validées et annulées.', [
      { labels: { outcome: 'commit' }, value: counters.db.xact_commit },
      { labels: { outcome: 'rollback' }, value: counters.db.xact_rollback },
    ]),
    gaugeLines('ctb_db_locks_waiting', 'Verrous demandés et non accordés.', [{ value: state.waitingLocks }]),
    gaugeLines('ctb_db_sessions', 'Sessions clientes du serveur, par état.', state.sessions.map((s) => ({ labels: { state: s.state }, value: s.n }))),
    gaugeLines('ctb_db_oldest_transaction_seconds', 'Âge de la plus ancienne transaction ouverte, par état de session.', state.sessions.map((s) => ({ labels: { state: s.state }, value: s.oldest_xact_s ?? 0 }))),
    gaugeLines('ctb_job_queue', 'Tâches du banc, par état.', queue.map((q) => ({ labels: { state: q.state }, value: q.n }))),
    gaugeLines('ctb_replays_running', 'Rejeux en cours.', [{ value: running?.n ?? 0 }]),
    gaugeLines('ctb_replay_duration_window_seconds', 'Durée des rejeux finis dans les 15 dernières minutes, par quantile.', [
      { labels: { quantile: '0.5' }, value: durations.replays.p50 ?? 0 },
      { labels: { quantile: '0.95' }, value: durations.replays.p95 ?? 0 },
    ]),
    gaugeLines('ctb_replays_window', 'Rejeux finis dans les 15 dernières minutes.', [{ value: durations.replays.n }]),
    gaugeLines('ctb_step_gap_window_seconds', 'Écart entre la fin d\'un pas et le début du suivant, 15 dernières minutes, par quantile.', [
      { labels: { quantile: '0.5' }, value: durations.stepGap.p50 ?? 0 },
      { labels: { quantile: '0.95' }, value: durations.stepGap.p95 ?? 0 },
    ]),
  ];
  return parts.join('');
}

/** Relevé compact enregistré par le démon à chaque intervalle ; durées en secondes, taux par minute. */
export type PerfSample = {
  seconds: number;
  dbBytes: number;
  tables: Record<string, number>;
  cacheHit: number;
  diskBlocksPerMin: number;
  tempFilesPerMin: number;
  tempBytesPerMin: number;
  commitsPerMin: number;
  deadlocks: number;
  waitingLocks: number;
  pools: ReturnType<typeof poolCounts>;
  runsRunning: number;
  runs: HistogramDelta | null;
  stepGap: HistogramDelta | null;
  ingest: Record<string, HistogramDelta>;
  retention: RetentionPass | null;
  costMs: number;
};

/** Durée de conservation des relevés enregistrés. */
export const sampleKeepDays = 30;

/**
 * Relevé suivant, par différence avec le précédent : compteurs cumulés de PostgreSQL (statistiques, sans lecture de
 * table), histogrammes et pools tenus en mémoire par le processus, une requête sur l'index des rejeux ouverts.
 */
export async function collectSample(pool: pg.Pool, prev: { counters: Counters; histograms: HistogramState }) {
  const t0 = performance.now();
  const [counters, live] = await Promise.all([
    readCounters(pool),
    one<{ waiting: number; running: number }>(
      pool,
      'select (select count(*) from pg_locks where not granted)::int as waiting, (select count(*) from run where finished_at is null)::int as running',
    ),
  ]);
  const histograms = histogramState();
  const r = rates(prev.counters, counters);
  const one1 = (name: string) => histogramDelta(prev.histograms, histograms, name)[0] ?? null;
  const sample: PerfSample = {
    seconds: (counters.at - prev.counters.at) / 1000,
    dbBytes: counters.tables.reduce((n, t) => n + t.total_bytes, 0),
    tables: Object.fromEntries(counters.tables.slice(0, 5).map((t) => [t.relname, t.total_bytes])),
    cacheHit: r.cacheHit,
    diskBlocksPerMin: r.diskBlocksPerMin,
    tempFilesPerMin: r.tempFilesPerMin,
    tempBytesPerMin: r.tempBytesPerMin,
    commitsPerMin: r.commitsPerMin,
    deadlocks: r.deadlocks,
    waitingLocks: live?.waiting ?? 0,
    pools: poolCounts(),
    runsRunning: live?.running ?? 0,
    runs: one1('ctb_run_seconds'),
    stepGap: one1('ctb_step_gap_seconds'),
    ingest: Object.fromEntries(histogramDelta(prev.histograms, histograms, ingestMetric).map((d) => [d.labels.table ?? '', d])),
    retention: lastPass,
    costMs: 0,
  };
  sample.costMs = Math.round((performance.now() - t0) * 10) / 10;
  return { sample, next: { counters, histograms } };
}

/** Collecte du démon : un relevé toutes les `intervalMs` (0 : aucune), relevés de plus de 30 jours retirés. */
export function startCollector(pool: pg.Pool, intervalMs: number, log: (line: string) => void): { stop(): void; tick(): Promise<void> } {
  let prev: { counters: Counters; histograms: HistogramState } | null = null;
  let running = false;
  let failing = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      if (!prev) prev = { counters: await readCounters(pool), histograms: histogramState() };
      else {
        const { sample, next } = await collectSample(pool, prev);
        prev = next;
        await pool.query('insert into perf_sample (at, sample) values (now(), $1) on conflict (at) do nothing', [sample]);
        await pool.query(`delete from perf_sample where at < now() - interval '${sampleKeepDays} days'`);
      }
      failing = false;
    } catch (error) {
      if (!failing) log(`relevé de performance : ${(error as Error).message}`);
      failing = true;
    } finally {
      running = false;
    }
  };
  if (!intervalMs) return { stop() {}, tick };
  void tick();
  const timer = setInterval(() => void tick(), intervalMs);
  timer.unref();
  return { stop: () => clearInterval(timer), tick };
}

/** Une mesure de l'historique : sa valeur dans un relevé, sa limite et son unité. */
type HistoryMeasure = { name: string; value: (s: PerfSample) => number | null; bad: (v: number) => boolean; limit: string; text: (v: number) => string };

const historyMeasures: HistoryMeasure[] = [
  { name: 'cache', value: (s) => s.cacheHit, bad: (v) => v < 0.95, limit: '< 95 %', text: pct },
  { name: 'blocs lus sur disque / min', value: (s) => s.diskBlocksPerMin, bad: (v) => v > 50000, limit: '> 50 000', text: (v) => String(Math.round(v)) },
  { name: 'fichiers temporaires / min', value: (s) => s.tempFilesPerMin, bad: (v) => v > 2, limit: '> 2', text: (v) => v.toFixed(1) },
  { name: 'interblocages', value: (s) => s.deadlocks, bad: (v) => v > 0, limit: '> 0', text: String },
  { name: 'verrous en attente', value: (s) => s.waitingLocks, bad: (v) => v > 5, limit: '> 5', text: String },
  { name: 'connexions en attente', value: (s) => s.pools.reduce((n, p) => n + p.waiting, 0), bad: (v) => v > 0, limit: '> 0', text: String },
  { name: 'rejeux en cours', value: (s) => s.runsRunning, bad: () => false, limit: '—', text: String },
  { name: 'rejeux finis', value: (s) => s.runs?.count ?? 0, bad: () => false, limit: '—', text: String },
  { name: 'rejeu, 95e centile', value: (s) => s.runs?.p95 ?? null, bad: (v) => v > 30, limit: '> 30 s', text: sec },
  { name: 'écart entre pas, 95e centile', value: (s) => s.stepGap?.p95 ?? null, bad: (v) => v > 3, limit: '> 3 s', text: ms },
  { name: 'écriture, 95e centile le plus haut', value: (s) => maxOf(Object.values(s.ingest).map((d) => d.p95)), bad: (v) => v > 0.25, limit: '> 250 ms', text: ms },
  { name: 'taille de la base', value: (s) => s.dbBytes, bad: () => false, limit: '—', text: mb },
  { name: 'coût du relevé', value: (s) => s.costMs / 1000, bad: (v) => v > 0.5, limit: '> 500 ms', text: ms },
];

function maxOf(values: (number | null)[]): number | null {
  const v = values.filter((x): x is number => x !== null);
  return v.length ? Math.max(...v) : null;
}

/** Série des relevés : minimum, médiane et maximum par mesure, minutes hors limite. */
export function historySummary(rows: { at: Date; sample: PerfSample }[]) {
  return historyMeasures.map((m) => {
    const values = rows.map((r) => ({ at: r.at, v: m.value(r.sample) })).filter((x): x is { at: Date; v: number } => x.v !== null && Number.isFinite(x.v));
    const sorted = values.map((x) => x.v).sort((a, b) => a - b);
    const at = (q: number) => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] : null);
    const out = values.filter((x) => m.bad(x.v));
    return { name: m.name, limit: m.limit, n: values.length, min: at(0), median: at(0.5), max: sorted.length ? sorted[sorted.length - 1] : null, outside: out.map((x) => ({ at: x.at.toISOString(), value: m.text(x.v) })), text: m.text };
  });
}

export function historyText(rows: { at: Date; sample: PerfSample }[], since: string): string {
  if (!rows.length) return `Aucun relevé enregistré depuis ${since}.\n`;
  const out = [`Relevés du banc depuis ${since} : ${rows.length}, du ${rows[0].at.toISOString()} au ${rows[rows.length - 1].at.toISOString()}`];
  const lines = historySummary(rows);
  const width = Math.max(...lines.map((l) => l.name.length));
  const f = (l: (typeof lines)[number], v: number | null) => (v === null ? '—' : l.text(v));
  for (const l of lines) {
    if (!l.n) continue;
    out.push(`${l.outside.length ? '!!' : '  '} ${l.name.padEnd(width)}  min ${f(l, l.min)}, médiane ${f(l, l.median)}, max ${f(l, l.max)}${l.outside.length ? `  [${l.outside.length} hors limite ${l.limit}]` : ''}`);
  }
  const outside = lines.flatMap((l) => l.outside.map((o) => ({ ...o, name: l.name }))).sort((a, b) => a.at.localeCompare(b.at));
  if (outside.length) {
    out.push('', 'Relevés hors limite :');
    for (const o of outside.slice(-30)) out.push(`  ${o.at}  ${o.name} ${o.value}`);
    if (outside.length > 30) out.push(`  … ${outside.length - 30} plus anciens`);
  }
  return out.join('\n') + '\n';
}
