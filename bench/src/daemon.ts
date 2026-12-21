import fs from 'node:fs';
import path from 'node:path';
import { servedStamp } from './build-stamp.ts';
import { benchConfig, configFault, limits, runTimeoutMs, listen, otlpListen, packageDir, perfSampleMs, ports, runDir, stateDir, version } from './config.ts';
import { fileURLToPath } from 'node:url';
import { connect, expectedSchema, listMigrations, migrate, schemaVersion } from './db.ts';
import { Bench } from './engine.ts';
import type { HealthProbe } from './health.ts';
import { startJobRunner } from './jobs.ts';
import { startMcpHttp } from './mcp.ts';
import { startOtlpReceiver } from './otlp.ts';
import { metricsText, startCollector, startRetention } from './perf.ts';
import { poolGauges } from './perf-metrics.ts';
import { flatConfig } from './settings/bench-config.ts';
import { acceptTrackedSpans, isTrackedTrace } from './step-trace.ts';

const hostOf = (host: string) => (host.includes(':') ? `[${host}]` : host);

if (configFault) {
  console.error(configFault.message);
  process.exit(78);
}

const pool = connect('bench', 16);
await migrate(pool);
const expected = expectedSchema(listMigrations());
const schema = await schemaVersion(pool);
const reader = connect('bench_reader', 3);
poolGauges(pool, 'bench');
poolGauges(reader, 'bench_reader');
const bench = new Bench(pool, reader);
await bench.shared.live.seed(pool).catch((error) => console.error(`exécutions récentes non relues : ${error.message}`));
await bench.reconcile();

const otlp = startOtlpReceiver(
  pool,
  ports.otlp,
  (rows) => bench.shared.live.spans(rows),
  otlpListen(),
  acceptTrackedSpans,
  (traceId) => isTrackedTrace(traceId),
);
const startedAt = new Date().toISOString();
let stopping = false;
const probe: HealthProbe = {
  info: () => ({ status: 'ok', version, schema, pid: process.pid, stateDir, startedAt }),
  metrics: () => metricsText(reader),
  ready: async () => {
    if (stopping) return { ready: false, reason: 'arrêt en cours' };
    try {
      const now = await schemaVersion(pool);
      if (now !== expected) return { ready: false, reason: `schéma de la base ${now ?? 'non versionné'}, attendu ${expected}`, schema: now, expectedSchema: expected };
      return { ready: true, schema: now, expectedSchema: expected };
    } catch (error) {
      return { ready: false, reason: `base sans réponse : ${(error as Error).message}`, expectedSchema: expected };
    }
  },
};
const mcp = startMcpHttp(bench, ports.mcp, listen, probe);

fs.mkdirSync(runDir, { recursive: true });
fs.writeFileSync(
  path.join(runDir, 'bench.config.json'),
  JSON.stringify(
    {
      version, schema, pid: process.pid, startedAt, file: benchConfig.file, config: flatConfig(benchConfig.config), origins: benchConfig.origins,
      // Code servi : construction de dist/ (build.json), ou sources de bench/ au lancement.
      build: servedStamp(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'), packageDir),
    },
    null,
    1,
  ),
);

await bench.publish();
const jobs = startJobRunner(bench);
const retention = startRetention(pool, (line) => console.log(line));
const collector = startCollector(pool, perfSampleMs(), (line) => console.log(line));
let monitoring = false;
const monitor = setInterval(() => {
  if (monitoring) return;
  monitoring = true;
  void bench.monitor().catch(() => {}).finally(() => (monitoring = false));
}, 1000);

console.log(
  `banc ${version} prêt, schéma ${schema} : projets ${bench.names()} ; MCP http://${hostOf(listen)}:${ports.mcp}/mcp, OTLP http://${hostOf(otlpListen())}:${ports.otlp}/v1/traces, couverture http://${hostOf(otlpListen())}:${ports.otlp}/v1/coverage, santé http://${hostOf(listen)}:${ports.mcp}/health`,
);

async function stop() {
  if (stopping) return;
  stopping = true;
  const timer = setTimeout(() => {
    console.error(`arrêt du banc non terminé en ${limits.stopTimeoutMs + runTimeoutMs()} ms : sortie forcée`);
    process.exit(1);
  }, limits.stopTimeoutMs + runTimeoutMs());
  timer.unref();
  clearInterval(monitor);
  retention.stop();
  collector.stop();
  const pending = jobs.stop();
  otlp.close();
  mcp.close();
  await bench.shutdown();
  await pending;
  await pool.end();
  await reader.end();
  process.exit(0);
}
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
