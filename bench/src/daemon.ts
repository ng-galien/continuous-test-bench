import { ports } from './config.ts';
import { connect, migrate } from './db.ts';
import { Bench } from './engine.ts';
import { startMcpHttp } from './mcp.ts';
import { startOtlpReceiver } from './otlp.ts';

const pool = connect('bench', 10);
await migrate(pool);
const reader = connect('bench_reader', 3);
const bench = new Bench(pool, reader);
await bench.shared.live.seed(pool).catch((error) => console.error(`exécutions récentes non relues : ${error.message}`));
await bench.reconcile();

const otlp = startOtlpReceiver(pool, ports.otlp, (rows) => bench.shared.live.spans(rows));
const mcp = startMcpHttp(bench, ports.mcp);

await bench.publish();
let monitoring = false;
const monitor = setInterval(() => {
  if (monitoring) return;
  monitoring = true;
  void bench.monitor().catch(() => {}).finally(() => (monitoring = false));
}, 1000);

console.log(`banc prêt : projets ${bench.names()} ; MCP http://127.0.0.1:${ports.mcp}/mcp, OTLP http://127.0.0.1:${ports.otlp}/v1/traces`);

async function stop() {
  clearInterval(monitor);
  otlp.close();
  mcp.close();
  await bench.shutdown();
  await pool.end();
  await reader.end();
  process.exit(0);
}
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
