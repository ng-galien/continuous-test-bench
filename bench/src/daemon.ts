import { loadContract, ports } from './config.ts';
import { connect, migrate } from './db.ts';
import { Bench } from './engine.ts';
import { startMcpHttp } from './mcp.ts';
import { startOtlpReceiver } from './otlp.ts';
import { startWatching } from './selection.ts';

const contract = loadContract();
const pool = connect('bench', 10);
await migrate(pool);
const reader = connect('bench_reader', 3);
const bench = new Bench(pool, reader, contract);
const { drift, closedRuns } = await bench.init();

await bench.live.seed(pool).catch((error) => console.error(`exécutions récentes non relues : ${error.message}`));
const otlp = startOtlpReceiver(pool, ports.otlp, (rows) => bench.live.spans(rows));
const mcp = startMcpHttp(bench, ports.mcp);

const watching = startWatching(bench);

await bench.publishState();
const monitor = setInterval(() => void bench.monitorApp().catch(() => {}), 1000);
void bench.monitorApp();

if (closedRuns.length) console.log(`exécutions closes au démarrage (interrompues) : ${closedRuns.join(', ')}`);
if (drift.length) {
  console.log(`sources changées pendant l'arrêt du banc : ${drift.join(', ')}`);
  const startedAt = new Date();
  void (async () => {
    const deadline = Date.now() + 20000;
    while (!bench.app.reachable && Date.now() < deadline) {
      await bench.monitorApp().catch(() => {});
      await new Promise((r) => setTimeout(r, 200));
    }
    bench.onSourcesChanged(drift, startedAt, 'startup');
  })();
}
console.log(`banc prêt : MCP http://127.0.0.1:${ports.mcp}/mcp, OTLP http://127.0.0.1:${ports.otlp}/v1/traces`);

async function stop() {
  clearInterval(monitor);
  watching.close();
  otlp.close();
  mcp.close();
  await bench.shutdown();
  await pool.end();
  await reader.end();
  process.exit(0);
}
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
