#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { clusterRunning, restartCluster, startCluster, tuning, tuningFile } from '../src/cluster.ts';
import { BenchError } from '../src/common.ts';
import { benchConfig, isExternalDatabase, listen, pgDir, ports } from '../src/config.ts';
import { appliedMigrations, connect, listMigrations, migrate, planMigrations } from '../src/db.ts';
import { probeBench } from '../src/health.ts';
import { comparePerf, historySummary, historyText, ingestFromExposition, mb, perfReport, perfText, purgeRetention, retentionFromExposition, retentionPlan, type PerfReport, type PerfSample } from '../src/perf.ts';
import { urlHost } from '../src/settings/bench-config.ts';

/** Performance de la base du banc : relevé, enregistrement et comparaison, purge de rétention, passage de maintenance. */
const usage = `Usage :
  ctb perf [--sample <s>] [--window <min>] [--json] [--save <fichier>] [--compare <fichier>]
      relevé de la base du banc, une ligne par mesure avec son verdict et son seuil ;
      --sample : fenêtre des compteurs (10 s), --window : fenêtre des durées (60 min),
      --save : enregistre le relevé, --compare : le compare à un relevé enregistré
  ctb perf history [--since <durée>] [--json]
      relevés enregistrés par le banc (perf.sampleMs, une minute par défaut, 30 jours gardés) depuis 30m, 6h, 7d (1h) :
      minimum, médiane et maximum par mesure, relevés hors limite
  ctb perf purge [--dry-run] [--batch <n>]
      rétention des images d'affichage et des traces : garde celles des références actives, du dernier rejeu
      de chaque parcours, des propositions en attente et des captures ouvertes ; --dry-run dit ce qui partirait
  ctb perf maintain [--dry-run]
      passage de maintenance, banc arrêté : réglages et redémarrage du serveur, migrations, purge,
      récupération de l'espace (vacuum full des images et des traces), analyse, remise à zéro des compteurs`;

const benchUrl = `http://${urlHost(listen)}:${ports.mcp}`;

/** Mesures du démon lues sur /metrics : écritures en base et dernière passe de rétention ; vides quand il ne répond pas. */
async function daemonMetrics() {
  try {
    const res = await fetch(`${benchUrl}/metrics`, { signal: AbortSignal.timeout(3000) });
    if (!res.ok) return { ingest: null, retention: null };
    const text = await res.text();
    return { ingest: ingestFromExposition(text), retention: retentionFromExposition(text) };
  } catch {
    return { ingest: null, retention: null };
  }
}

async function report(values: { sample?: string; window?: string; json?: boolean; save?: string; compare?: string }) {
  if (!clusterRunning()) throw new BenchError('la base est arrêtée : ctb up démarre tout');
  const sampleSeconds = Number(values.sample ?? 10);
  const windowMinutes = Number(values.window ?? 60);
  if (!(sampleSeconds >= 1 && sampleSeconds <= 600)) throw new BenchError('--sample : de 1 à 600 secondes.');
  if (!(windowMinutes >= 1)) throw new BenchError('--window : 1 minute ou plus.');
  const pool = connect('bench_reader', 4);
  try {
    const r = await perfReport(pool, { sampleSeconds, windowMinutes, ...(await daemonMetrics()) });
    if (values.save) {
      fs.mkdirSync(path.dirname(path.resolve(values.save)), { recursive: true });
      fs.writeFileSync(values.save, JSON.stringify(r, null, 1));
    }
    if (values.json) process.stdout.write(JSON.stringify(r, null, 1) + '\n');
    else process.stdout.write(perfText(r));
    if (values.save) console.log(`\nRelevé enregistré : ${path.resolve(values.save)}`);
    if (values.compare) {
      const before = JSON.parse(fs.readFileSync(values.compare, 'utf8')) as PerfReport;
      process.stdout.write('\n' + comparePerf(before, r));
    }
  } finally {
    await pool.end();
  }
}

function planText(plan: Awaited<ReturnType<typeof retentionPlan>>) {
  return [
    `images d'affichage : ${plan.images.kept} gardées, ${plan.images.purged} purgées (${mb(plan.images.purgedBytes)})`,
    `traces (spans)     : ${plan.spans.kept} gardées, ${plan.spans.purged} purgées (${mb(plan.spans.purgedBytes)}), dont ${plan.spans.orphans} sans pas enregistré`,
    `                     traces de tous les rejeux gardées ${plan.spans.runDays} jours (traces.runDays) : ${plan.spans.keptByRunDays} spans gardés à ce seul titre`,
  ].join('\n');
}

async function purge(values: { 'dry-run'?: boolean; batch?: string }) {
  if (!clusterRunning()) throw new BenchError('la base est arrêtée : ctb up démarre tout');
  const batch = Number(values.batch ?? 500);
  if (!(batch >= 10 && batch <= 10000)) throw new BenchError('--batch : de 10 à 10000.');
  if (values['dry-run']) {
    const pool = connect('bench_reader', 2);
    try {
      console.log(`Passage à blanc, rien n'est supprimé :\n${planText(await retentionPlan(pool))}`);
    } finally {
      await pool.end();
    }
    return;
  }
  const pool = connect('bench', 1);
  try {
    const t0 = Date.now();
    const done = await purgeRetention(pool, { batch, pauseMs: 50, onBatch: (what, n) => process.stdout.write(`  ${what} : ${n}\r`) });
    console.log(`purgés : ${done.images} images d'affichage, ${done.spans} spans (${Math.round((Date.now() - t0) / 1000)} s). L'espace libéré sert aux écritures suivantes ; ctb perf maintain le rend au disque.`);
  } finally {
    await pool.end();
  }
}

/** Espace libre du disque de la base, en octets. */
function freeBytes(dir: string): number | null {
  try {
    const s = fs.statfsSync(dir);
    return s.bavail * s.bsize;
  } catch {
    return null;
  }
}

async function maintain(values: { 'dry-run'?: boolean }) {
  if (isExternalDatabase()) throw new BenchError('maintain : réservé au serveur PostgreSQL propre au banc.');
  const dry = Boolean(values['dry-run']);
  if (dry && !clusterRunning()) throw new BenchError('passage à blanc : la base doit être en marche (avant ctb down).');
  const probe = dry ? null : await probeBench(benchUrl);
  if (probe && probe.state !== 'down') throw new BenchError(`le banc répond sur ${benchUrl} : arrêtez-le d'abord (ctb down), la maintenance réécrit des tables et redémarre la base.`);
  const step = (n: number, text: string) => console.log(`${n}. ${text}`);
  const timed = async <T>(work: () => Promise<T> | T): Promise<T> => {
    const t0 = Date.now();
    const out = await work();
    console.log(`   fait en ${((Date.now() - t0) / 1000).toFixed(1)} s`);
    return out;
  };
  const settings = tuning(benchConfig.config.database.maxConnections, true);
  step(1, `réglages du serveur (${path.join(pgDir, tuningFile)}) : ${Object.entries(settings).map(([k, v]) => `${k} = ${v}`).join(', ')} ; redémarrage du serveur`);
  if (!dry) await timed(() => (clusterRunning() ? restartCluster() : startCluster()));
  const pool = connect('bench', 2);
  try {
    const todo = planMigrations(listMigrations(), await appliedMigrations(pool));
    step(2, `migrations : ${todo.length ? todo.map((m) => m.name).join(', ') : 'aucune'}`);
    if (!dry && todo.length) await timed(() => migrate(pool));
    const plan = await retentionPlan(pool);
    step(3, `purge de rétention :\n   ${planText(plan).split('\n').join('\n   ')}`);
    if (!dry) await timed(() => purgeRetention(pool, { batch: 2000 }));
    const sizes = await pool.query<{ relname: string; total: number }>(
      "select relname, pg_total_relation_size(relid)::float8 as total from pg_stat_user_tables where relname in ('display_image', 'span')",
    );
    const free = freeBytes(pgDir);
    const kept = sizes.rows.reduce((n, r) => n + r.total, 0) - plan.images.purgedBytes - plan.spans.purgedBytes;
    step(
      4,
      `récupération de l'espace : vacuum full de display_image et span (verrou exclusif sur ces deux tables, réécriture de ce qui est gardé, environ ${mb(Math.max(0, kept))} ; ` +
        `espace libre demandé du même ordre, disponible ${free === null ? 'inconnu' : mb(free)})`,
    );
    if (!dry) {
      if (free !== null && free < kept * 1.5) throw new BenchError(`espace libre insuffisant pour le vacuum full : ${mb(free)} pour ${mb(kept)} à réécrire.`);
      await timed(async () => {
        await pool.query('vacuum (full) display_image');
        await pool.query('vacuum (full) span');
      });
    }
    step(5, 'analyse des tables (vacuum analyze de la base)');
    if (!dry) await timed(() => pool.query('vacuum (analyze)'));
    step(6, 'remise à zéro des compteurs de PostgreSQL (pg_stat_reset, et pg_stat_statements_reset si présente)');
    if (!dry) {
      await pool.query('select pg_stat_reset()');
      await pool.query("select pg_stat_statements_reset() where to_regclass('pg_stat_statements') is not null").catch(() => {});
    }
    const after = await pool.query<{ size: number }>('select pg_database_size(current_database())::float8 as size');
    console.log(dry ? `\nPassage à blanc : rien n'a changé. Base : ${mb(after.rows[0].size)}.` : `\nMaintenance faite. Base : ${mb(after.rows[0].size)}. Relancez le banc : ctb up.`);
  } finally {
    await pool.end();
  }
}

/** Durée écrite 30m, 6h ou 7d, en intervalle PostgreSQL. */
function sinceInterval(text: string): string {
  const m = text.match(/^(\d+)\s*(m|min|h|d|j)$/);
  if (!m || Number(m[1]) <= 0) throw new BenchError(`--since : durée attendue comme 30m, 6h ou 7d, reçu « ${text} ».`);
  return `${m[1]} ${{ m: 'minutes', min: 'minutes', h: 'hours', d: 'days', j: 'days' }[m[2]]}`;
}

async function history(values: { since?: string; json?: boolean }) {
  if (!clusterRunning()) throw new BenchError('la base est arrêtée : ctb up démarre tout');
  const since = values.since ?? '1h';
  const pool = connect('bench_reader', 1);
  try {
    const { rows } = await pool.query<{ at: Date; sample: PerfSample }>('select at, sample from perf_sample where at >= now() - $1::interval order by at', [sinceInterval(since)]);
    if (values.json) process.stdout.write(JSON.stringify({ since, samples: rows, summary: historySummary(rows).map(({ text, ...l }) => l) }, null, 1) + '\n');
    else process.stdout.write(historyText(rows, since));
  } finally {
    await pool.end();
  }
}

async function main() {
  const [sub, ...args] = process.argv.slice(2);
  const command = sub && !sub.startsWith('-') ? sub : 'report';
  const rest = command === 'report' ? process.argv.slice(2) : args;
  const { values } = parseArgs({
    args: rest,
    options: {
      sample: { type: 'string' },
      window: { type: 'string' },
      json: { type: 'boolean' },
      save: { type: 'string' },
      compare: { type: 'string' },
      'dry-run': { type: 'boolean' },
      batch: { type: 'string' },
      since: { type: 'string' },
      help: { type: 'boolean' },
    },
  });
  if (values.help || command === 'help') return console.log(usage);
  if (command === 'report') return report(values);
  if (command === 'purge') return purge(values);
  if (command === 'maintain') return maintain(values);
  if (command === 'history') return history(values);
  throw new BenchError(usage);
}

main().catch((error) => {
  console.error(error instanceof BenchError ? error.message : `Erreur : ${(error as Error).message}`);
  process.exit(1);
});
