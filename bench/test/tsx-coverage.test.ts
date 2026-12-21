import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type pg from 'pg';
import type { Contract } from '../src/config.ts';
import { unmappedReason } from '../src/coverage.ts';
import { readServerLoaded } from '../src/engine.ts';
import { ServerCoverage } from '../src/inspector.ts';
import { hashOf } from '../src/sources.ts';
import { unmappedServerReason } from '../src/sourcemap.ts';
import { mapCoverage } from '../src/step-trace.ts';

/**
 * Serveur d'un dépôt à paquets lancé sous tsx avec --inspect-wait : tsx transpile chaque module et y met une carte en
 * ligne qui embarque le source d'origine, bien plus longue que la fin du script. Démarrage et pas se lisent sur les
 * lignes des fichiers .ts, module d'un autre paquet résolu par lien compris.
 */

const tsx = path.join(path.dirname(fileURLToPath(import.meta.url)), '../../node_modules/tsx');

const shared = [
  'export type Thing = { n: number };', // 1
  'export function double(x: number): number {', // 2
  '  const y: number = x * 2;', // 3
  '  return y;', // 4
  '}', // 5
  "export const LABEL: string = 'shared';", // 6
  "export * from './types.js';", // 7  module de types seulement : tsx le rend vide, carte sans source
  '',
].join('\n');

const typesOnly = [
  "import type { Thing } from './index.js';",
  '/** Message échangé. */',
  'export interface Message {',
  '  thing: Thing;',
  '}',
  'export type Kind = Message[\'thing\'];',
  '',
].join('\n');

const routesHead = [
  "import { double } from '@t/shared';", // 1
  'const table: Record<string, number> = { base: 1 };', // 2
  'export function handle(n: number): number {', // 3
  '  if (n > 100) {', // 4
  '    return -1;', // 5
  '  }', // 6
  '  return double(n) + table.base;', // 7
  '}', // 8
];
// Assez de code pour que la carte en ligne de tsx dépasse largement quelques kilo-octets.
const filler = Array.from({ length: 120 }, (_, i) => [`export function f${i}(a: number): number {`, `  const b: number = a + ${i};`, '  return b * 2;', '}']).flat();
const routes = [...routesHead, ...filler, ''].join('\n');

const main = [
  "import http from 'node:http';",
  "import { handle } from './src/routes/big.routes.js';",
  "import { LABEL } from '@t/shared';",
  "const server = http.createServer((_req, res) => { res.end(String(handle(3)) + LABEL); });",
  "server.listen(0, '127.0.0.1', () => console.log('port ' + (server.address() as { port: number }).port));",
  '',
].join('\n');

test('serveur sous tsx : démarrage et pas rattachés aux lignes des .ts, paquet lié compris', async () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ctb-tsx-')));
  const project = path.join(dir, 'proj');
  const write = (rel: string, text: string) => {
    fs.mkdirSync(path.dirname(path.join(project, rel)), { recursive: true });
    fs.writeFileSync(path.join(project, rel), text);
  };
  write('package.json', JSON.stringify({ name: 'root', private: true, type: 'module', workspaces: ['packages/*'] }));
  write('packages/shared/package.json', JSON.stringify({ name: '@t/shared', type: 'module', main: 'src/index.ts' }));
  write('packages/shared/src/index.ts', shared);
  write('packages/shared/src/types.ts', typesOnly);
  write('packages/server/package.json', JSON.stringify({ name: '@t/server', type: 'module' }));
  write('packages/server/src/routes/big.routes.ts', routes);
  write('packages/server/index.ts', main);
  fs.mkdirSync(path.join(project, 'node_modules/@t'), { recursive: true });
  fs.symlinkSync(tsx, path.join(project, 'node_modules/tsx'));
  fs.symlinkSync('../../packages/shared', path.join(project, 'node_modules/@t/shared'));

  const child = spawn(process.execPath, ['--import', 'tsx', '--inspect-wait=127.0.0.1:0', 'packages/server/index.ts'], {
    cwd: project,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const contract = {
    name: 'proj',
    dir: project,
    baseUrl: 'http://127.0.0.1:9',
    sources: [
      { dir: 'proj/packages/server/src', side: 'server', extensions: ['.ts'] },
      { dir: 'proj/packages/shared/src', side: 'server', extensions: ['.ts'] },
    ],
  } as unknown as Contract;
  const routesPath = 'proj/packages/server/src/routes/big.routes.ts';
  const sharedPath = 'proj/packages/shared/src/index.ts';
  try {
    let err = '';
    const address = await new Promise<string>((resolve, reject) => {
      child.stderr!.on('data', (d) => {
        err += d;
        const m = /ws:\/\/(127\.0\.0\.1:\d+)\//.exec(err);
        if (m) resolve(m[1]);
      });
      setTimeout(() => reject(new Error(`inspecteur non ouvert : ${err}`)), 5000);
    });
    const port = new Promise<number>((resolve, reject) => {
      let out = '';
      child.stdout!.on('data', (d) => {
        out += d;
        const m = /port (\d+)/.exec(out);
        if (m) resolve(Number(m[1]));
      });
      setTimeout(() => reject(new Error(`serveur non démarré : ${out} ${err}`)), 15000);
    });
    const isServer = (u: string) => u.startsWith(`file://${project}/packages/`) && u.endsWith('.ts');
    const inspector = new ServerCoverage(address, isServer);
    await inspector.ensure();
    const listening = await port;
    await inspector.settleStartup();
    const loaded = await readServerLoaded(inspector, contract);
    assert.equal(await fetch(`http://127.0.0.1:${listening}/`).then((r) => r.text()), '7shared');
    const scripts = await inspector.take(isServer);
    inspector.close();

    assert.equal(loaded.scripts[routesPath], hashOf(routes), 'module chargé attesté à la version du disque');
    assert.equal(loaded.scripts[sharedPath], hashOf(shared), 'module du paquet lié attesté à la version du disque');
    assert.ok(loaded.scripts['proj/packages/shared/src/types.ts'], 'module de types chargé');
    assert.equal(loaded.unmapped, undefined, `aucun module sans rattachement : ${JSON.stringify(loaded.unmapped)}`);
    assert.ok(loaded.startup, 'chargement mesuré');
    assert.ok(loaded.startup[routesPath]?.includes(2), `niveau module au démarrage : ${loaded.startup[routesPath]}`);
    assert.ok(loaded.startup[sharedPath]?.includes(6), `niveau module du paquet lié au démarrage : ${loaded.startup[sharedPath]}`);

    const pool = { query: async () => ({ rows: [] }) } as unknown as pg.Pool;
    const coverage = await mapCoverage(pool, contract, scripts);
    const r = coverage[routesPath];
    assert.ok(r, 'module des routes couvert par le pas');
    assert.equal(r.hash, hashOf(routes), 'empreinte du fichier sur disque, pas du texte de tsx');
    for (const line of [4, 7]) assert.ok(r.lines.includes(line), `ligne ${line} exécutée : ${r.lines}`);
    for (const line of [5, 10]) assert.ok(!r.lines.includes(line), `ligne ${line} non exécutée : ${r.lines}`);
    assert.ok(r.functions.some((f) => f.name === 'handle' && f.start === 3));
    const s = coverage[sharedPath];
    assert.ok(s, 'module du paquet lié couvert par le pas');
    assert.equal(s.hash, hashOf(shared));
    for (const line of [3, 4]) assert.ok(s.lines.includes(line), `ligne ${line} du paquet lié exécutée : ${s.lines}`);
    for (const [p, f] of Object.entries(coverage)) assert.equal(f.hash, hashOf(fs.readFileSync(path.join(dir, p), 'utf8')), `${p} à la version du disque`);
  } finally {
    child.kill('SIGKILL');
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('module serveur sans rattachement : le banc en dit la raison', () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ctb-tsx-')));
  try {
    fs.mkdirSync(path.join(dir, 'proj/src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'proj/src/a.ts'), 'export const a: number = 1;\n');
    const contract = { name: 'proj', dir: path.join(dir, 'proj'), baseUrl: 'http://127.0.0.1:9', sources: [{ dir: 'proj/src', side: 'server', extensions: ['.ts'] }] } as unknown as Contract;
    const url = `file://${dir}/proj/src/a.ts`;
    const inline = (map: object) => `export const a = 1;\n//# sourceMappingURL=data:application/json;base64,${Buffer.from(JSON.stringify(map)).toString('base64')}\n`;
    assert.equal(unmappedServerReason(contract, 'proj/src/a.ts', 'export const a = 1;\n', url), null, 'texte sans carte : version du fichier, rien de non rattaché');
    assert.match(unmappedServerReason(contract, 'proj/src/a.ts', inline({ version: 3, sources: ['/ailleurs/b.ts'], mappings: 'AAAA' }), url)!, /sans ce fichier/);
    assert.equal(unmappedServerReason(contract, 'proj/src/a.ts', inline({ version: 3, sources: [`${dir}/proj/src/a.ts`], mappings: 'AAAA' }), url), null);
    // Texte vide et carte sans source, comme tsx pour un module de types : rien à rattacher, sauf si le fichier a du code.
    const empty = `\n//# sourceMappingURL=data:application/json;base64,${Buffer.from(JSON.stringify({ version: 3, mappings: '', sources: [], sourcesContent: [] })).toString('base64')}\n`;
    fs.writeFileSync(path.join(dir, 'proj/src/t.ts'), 'import type { X } from "./x.js";\nexport interface T {\n  x: X;\n}\nexport type U = T[];\n');
    assert.equal(unmappedServerReason(contract, 'proj/src/t.ts', empty, `file://${dir}/proj/src/t.ts`), null);
    assert.match(unmappedServerReason(contract, 'proj/src/a.ts', empty, url)!, /sources : aucune/);
    assert.equal(unmappedReason({ generation: 1, pid: 1, scripts: {}, unmapped: { 'proj/src/a.ts': 'raison' } }, 'proj/src/a.ts'), 'raison');
    assert.equal(unmappedReason(null, 'proj/src/a.ts'), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
