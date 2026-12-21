import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type pg from 'pg';
import type { Contract } from '../src/config.ts';
import { ServerCoverage } from '../src/inspector.ts';
import { hashOf } from '../src/sources.ts';
import { mapCoverage } from '../src/step-trace.ts';

/**
 * Serveur Node dont les modules .ts sont transpilés au chargement par un crochet de module, avec carte de sources en
 * ligne : la couverture d'un pas se lit sur le fichier d'origine, à son empreinte sur disque.
 */

const app = [
  'interface Options {', // 1  ligne de type, retirée par le transpileur
  '  max?: number;', // 2
  '}', // 3
  'type Pick = { value: number };', // 4
  'const some = <T,>(v: T): { v: T } => ({ v });', // 5
  'const none = { v: undefined };', // 6
  'export function pick(args: Options): Pick {', // 7
  '  const max = args.max !== undefined', // 8
  '    ? some<unknown>(args.max)', // 9
  '    : none;', // 10
  '  if (max.v === undefined) {', // 11
  '    return { value: 0 };', // 12
  '  }', // 13
  '  return { value: Number(max.v) };', // 14
  '}', // 15
  'export function unused(): number {', // 16
  '  return 1;', // 17
  '}', // 18
  '',
].join('\n');

/**
 * Crochet de chargement : sortie de tsc compilée d'avance (lignes décalées, carte de tsc), ou retrait des types par Node
 * (lignes conservées, carte identité, comme le serveur de développement d'un projet observé).
 */
const hook = `
import { registerHooks, stripTypeScriptTypes } from 'node:module';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import path from 'node:path';
registerHooks({
  load(url, context, next) {
    if (!url.startsWith('file:') || !url.endsWith('.ts')) return next(url, context);
    const file = fileURLToPath(url);
    const raw = fs.readFileSync(file, 'utf8');
    if (process.env.MODE !== 'strip') {
      const out = path.join(path.dirname(file), '..', 'out', path.basename(file).replace(/\\.ts$/, '.js'));
      return { format: 'module', source: fs.readFileSync(out, 'utf8'), shortCircuit: true };
    }
    const stripped = stripTypeScriptTypes(raw, { mode: 'strip' });
    const lines = stripped.split('\\n').length;
    const map = { version: 3, sources: [file], sourcesContent: [raw], names: [], mappings: ['AAAA', ...Array(lines - 1).fill('AACA')].join(';') };
    const source = stripped + '\\n//# sourceMappingURL=data:application/json;base64,' + Buffer.from(JSON.stringify(map)).toString('base64') + '\\n';
    return { format: 'module', source, shortCircuit: true };
  },
});
`;

async function measured(mode: 'transpile' | 'strip') {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ctb-tsmap-')));
  const project = path.join(dir, 'proj');
  fs.mkdirSync(path.join(project, 'src'), { recursive: true });
  fs.writeFileSync(path.join(project, 'src/app.ts'), app);
  fs.writeFileSync(path.join(project, 'hook.mjs'), hook);
  if (mode === 'transpile') {
    const tsc = path.join(path.dirname(fileURLToPath(import.meta.url)), '../../node_modules/.bin/tsc');
    execFileSync(tsc, ['src/app.ts', '--outDir', 'out', '--inlineSourceMap', '--inlineSources', '--module', 'esnext', '--target', 'es2022', '--skipLibCheck', '--types', ''], { cwd: project });
  }
  fs.writeFileSync(path.join(project, 'main.mjs'), "import { pick } from './src/app.ts';\nsetInterval(() => pick({ max: 5 }), 20);\n");
  const child = spawn(process.execPath, ['--import', './hook.mjs', '--inspect-wait=127.0.0.1:0', 'main.mjs'], {
    cwd: project,
    env: { ...process.env, MODE: mode },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  const contract = { name: 'proj', dir: project, baseUrl: 'http://127.0.0.1:9', sources: [{ dir: 'proj/src', side: 'server', extensions: ['.ts'] }] } as unknown as Contract;
  try {
    const address = await new Promise<string>((resolve, reject) => {
      let err = '';
      child.stderr!.on('data', (d) => {
        err += d;
        const m = /ws:\/\/(127\.0\.0\.1:\d+)\//.exec(err);
        if (m) resolve(m[1]);
      });
      setTimeout(() => reject(new Error(`inspecteur non ouvert : ${err}`)), 5000);
    });
    const appUrl = `file://${path.join(project, 'src/app.ts')}`;
    const inspector = new ServerCoverage(address, (u) => u === appUrl);
    await inspector.ensure();
    await new Promise((r) => setTimeout(r, 300));
    await inspector.settleStartup();
    await new Promise((r) => setTimeout(r, 150));
    const scripts = await inspector.take((u) => u === appUrl);
    inspector.close();
    const pool = { query: async () => ({ rows: [] }) } as unknown as pg.Pool;
    return (await mapCoverage(pool, contract, scripts))['proj/src/app.ts'];
  } finally {
    child.kill('SIGKILL');
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

for (const mode of ['transpile', 'strip'] as const) {
  test(`module serveur ${mode === 'transpile' ? 'transpilé par TypeScript' : 'aux types retirés'} : lignes du .ts par sa carte, ternaire sur plusieurs lignes compris`, async () => {
    const file = await measured(mode);
    assert.ok(file, 'fichier d origine couvert');
    assert.equal(file.hash, hashOf(app), 'empreinte du fichier sur disque');
    for (const line of [8, 9, 11, 14]) assert.ok(file.lines.includes(line), `ligne ${line} exécutée : ${file.lines}`);
    for (const line of [12, 17]) assert.ok(!file.lines.includes(line), `ligne ${line} non exécutée : ${file.lines}`);
    assert.ok(file.functions.some((f) => f.name === 'pick' && f.start === 7));
    assert.ok(!file.functions.some((f) => f.name === 'unused'));
  });
}
