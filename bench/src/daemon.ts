import fs from 'node:fs';
import path from 'node:path';
import { loadContract, ports, root } from './config.ts';
import { connect, migrate } from './db.ts';
import { Bench } from './engine.ts';
import { startMcpHttp } from './mcp.ts';
import { startOtlpReceiver } from './otlp.ts';
import { sourceDirOf } from './sources.ts';

const contract = loadContract();
const pool = connect('bench', 10);
await migrate(pool);
const reader = connect('bench_reader', 3);
const bench = new Bench(pool, reader, contract);
const { drift, closedRuns } = await bench.init();

const otlp = startOtlpReceiver(pool, ports.otlp, () => {});
const mcp = startMcpHttp(bench, ports.mcp);

const pendingPaths = new Set<string>();
let firstEvent: Date | undefined;
let timer: NodeJS.Timeout | undefined;
const watchers = [...new Set(contract.sources.map((s) => s.dir.split('/')[0]))].map((top) =>
  fs.watch(path.join(root, top), { recursive: true }, (_event, filename) => {
    if (!filename) return;
    const rel = `${top}/${String(filename).split(path.sep).join('/')}`;
    if (!sourceDirOf(contract, rel)) return;
    bench.noteSourceActivity();
    pendingPaths.add(rel);
    firstEvent ||= new Date();
    clearTimeout(timer);
    timer = setTimeout(() => {
      const paths = [...pendingPaths];
      const detectedAt = firstEvent!;
      pendingPaths.clear();
      firstEvent = undefined;
      bench.onSourcesChanged(paths, detectedAt);
    }, 250);
  }),
);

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
  watchers.forEach((w) => w.close());
  otlp.close();
  mcp.close();
  await bench.shutdown();
  await pool.end();
  await reader.end();
  process.exit(0);
}
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
