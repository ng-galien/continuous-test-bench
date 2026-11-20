#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { parseArgs } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { clusterRunning, startCluster, stopCluster } from '../src/cluster.ts';
import { loadContract, pgEnv, ports, root, runDir } from '../src/config.ts';
import { connect, migrate, readOnlyQuery } from '../src/db.ts';
import type { Bench } from '../src/engine.ts';

class UsageError extends Error {}

const [command, ...rest] = process.argv.slice(2);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const pidFile = (name: string) => path.join(runDir, `${name}.pid`);

function alive(name: string): number | undefined {
  if (!fs.existsSync(pidFile(name))) return undefined;
  const pid = Number(fs.readFileSync(pidFile(name), 'utf8'));
  try {
    process.kill(pid, 0);
    return pid;
  } catch {
    return undefined;
  }
}

function launch(name: string, cmd: string, args: string[], cwd: string, env: Record<string, string>) {
  fs.mkdirSync(runDir, { recursive: true });
  const log = fs.openSync(path.join(runDir, `${name}.log`), 'a');
  const child = spawn(cmd, args, { cwd, env: { ...process.env, ...env }, detached: true, stdio: ['ignore', log, log] });
  fs.writeFileSync(pidFile(name), String(child.pid));
  child.unref();
}

async function waitFor(url: string, init: RequestInit | undefined, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url, init);
      if (res.status < 500) return true;
    } catch {}
    await sleep(150);
  }
  return false;
}

async function up() {
  const t0 = Date.now();
  startCluster();
  const pool = connect();
  await migrate(pool);
  await pool.end();
  const env = { ...pgEnv(), CTB_PG_PORT: String(ports.pg), OTLP_TRACES_ENDPOINT: `http://127.0.0.1:${ports.otlp}/v1/traces` };
  if (!alive('bench')) launch('bench', process.execPath, [path.join(root, 'bench/src/daemon.ts')], root, env);
  if (!(await waitFor(`http://127.0.0.1:${ports.mcp}/mcp`, { method: 'GET' }, 20000))) throw new Error('le banc ne répond pas : voir .run/bench.log');
  const contract = loadContract();
  if (!alive('app')) {
    const appEnv = Object.fromEntries(
      Object.entries(contract.start.env).map(([k, v]) => [k, v.replace(/\$\{(\w+)\}/g, (_m, n) => (env as Record<string, string>)[n] ?? '')]),
    );
    const [cmd, ...args] = contract.start.command;
    launch('app', cmd === 'node' ? process.execPath : cmd, args, path.join(root, contract.start.cwd), appEnv);
  }
  if (!(await waitFor(contract.baseUrl + contract.health, undefined, 20000))) throw new Error("l'application ne répond pas : voir .run/app.log");
  console.log(`base, banc et application en marche (${Date.now() - t0} ms)`);
  console.log(`  application   ${contract.baseUrl}`);
  console.log(`  serveur MCP   http://127.0.0.1:${ports.mcp}/mcp`);
  console.log(`  journaux      .run/bench.log, .run/app.log`);
}

async function down() {
  for (const name of ['app', 'bench']) {
    const pid = alive(name);
    if (pid) {
      try {
        process.kill(-pid, 'SIGTERM');
      } catch {
        process.kill(pid, 'SIGTERM');
      }
      for (let i = 0; i < 50 && alive(name); i++) await sleep(100);
    }
    fs.rmSync(pidFile(name), { force: true });
  }
  stopCluster();
  console.log('application, banc et base arrêtés');
}

async function status() {
  console.log(`base         ${clusterRunning() ? 'en marche' : 'arrêtée'}`);
  console.log(`banc         ${alive('bench') ? 'en marche' : 'arrêté'}`);
  console.log(`application  ${alive('app') ? 'en marche' : 'arrêtée'}`);
}

async function withBench<T>(fn: (bench: Bench) => Promise<T>): Promise<T> {
  const { Bench } = await import('../src/engine.ts');
  const pool = connect('bench', 2);
  const reader = connect('bench_reader', 1);
  try {
    return await fn(new Bench(pool, reader, loadContract()));
  } finally {
    await pool.end();
    await reader.end();
  }
}

function print(value: unknown) {
  console.log(JSON.stringify(value, null, 2));
}

async function decide(decision: 'validated' | 'rejected') {
  const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: { by: { type: 'string' }, reason: { type: 'string' } } });
  const id = Number(positionals[0]);
  if (!id) throw new UsageError(`Usage : ctb ${decision === 'validated' ? 'validate' : 'reject'} <proposition> --by "<nom>" --reason "<raison>"`);
  print(await withBench((b) => b.decide(id, decision, values.by || '', values.reason || '')));
}

const show = (v: unknown) => (v === null || v === undefined ? '(absent)' : typeof v === 'string' ? v : JSON.stringify(v));

async function proposal() {
  const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: { json: { type: 'boolean' } } });
  const id = Number(positionals[0]);
  if (!id) {
    const pending = await withBench((b) => b.pendingProposals());
    if (values.json) return print(pending);
    if (!pending.length) return console.log('Aucune proposition en attente.');
    for (const p of pending as any[]) {
      console.log(`${p.id}  ${p.kind === 'reference' ? 'référence  ' : 'remplacement'}  ${p.journey_name}${p.run_id ? ` (exécution ${p.run_id})` : ''}  par ${p.proposed_by}`);
    }
    return;
  }
  const detail: any = await withBench((b) => b.proposalDetail(id));
  if (values.json) return print(detail);
  const p = detail.proposal;
  console.log(`Proposition ${p.id} : ${p.kind === 'reference' ? 'référence' : 'remplacement'} du parcours ${p.journey}, état ${p.status}`);
  console.log(`Proposée par ${p.proposedBy} : ${p.reason}`);
  console.log(`Variables de cette exécution : ${Object.entries(detail.variables).map(([k, v]) => `\${${k}} = ${v}`).join(', ') || 'aucune'}`);
  if (detail.deviations.length) {
    console.log(`\nÉcarts de l'exécution ${p.run} par rapport à la référence active, avec l'explication du proposant :`);
    const groups: any[] = [];
    for (const d of detail.deviations) {
      const key = JSON.stringify([d.measure, d.class, d.kind, d.before, d.after, d.explanation]);
      const g = groups.find((x) => x.key === key);
      if (g) {
        g.ids.push(d.id);
        g.steps.push(d.step);
      } else groups.push({ ...d, key, ids: [d.id], steps: [d.step] });
    }
    for (const d of groups) {
      console.log(`\n  écart${d.ids.length > 1 ? 's' : ''} ${d.ids.join(', ')}, pas ${d.steps.join(', ')} : ${d.measure}, ${d.class}, ${d.kind}`);
      console.log(`     avant : ${show(d.before) ?? '(absent)'}`);
      console.log(`     après : ${show(d.after) ?? '(absent)'}`);
      if (d.changed_functions?.length) console.log(`     fonctions modifiées exécutées : ${d.changed_functions.map((f: any) => `${f.file} ${f.function}`).join(', ')}`);
      console.log(`     explication : ${d.explanation ?? '(aucune)'}`);
    }
  }
  console.log(`\nPas ${p.kind === 'reference' ? 'enregistrés' : 'observés, futurs pas de référence'} :`);
  for (const s of detail.steps) {
    console.log(`\n  ${s.step}. ${s.action}  (${s.durationMs} ms, hauteur ${s.pageHeight}, trace ${s.traceId})`);
    console.log(`     ${s.url}`);
    for (const line of s.aria) console.log(`     ${line}`);
    console.log(`     réseau : ${s.network.join(' ; ') || 'aucune requête'}`);
    console.log(`     console : ${s.console.length ? s.console.join(' ; ') : 'aucune erreur'}`);
    console.log(`     invariants globaux : ${typeof s.invariants === 'string' ? s.invariants : JSON.stringify(s.invariants)}`);
    if (s.ignoredAtReplay.length) {
      console.log('     ignoré au rejeu (valeur remplacée avant comparaison, présence vérifiée) :');
      for (const i of s.ignoredAtReplay) console.log(`       ${i.measure} « ${i.value.trim()} » comparé comme « ${i.asCompared.trim()} » (${i.rules.join(', ')})`);
    }
  }
  if (detail.validation) console.log(`\nDécision : ${JSON.stringify(detail.validation)}`);
}

async function mcpCall() {
  const client = new Client({ name: 'ctb-cli', version: '0.1.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${ports.mcp}/mcp`)));
  try {
    if (!rest[0] || rest[0] === '--list') {
      const { tools } = await client.listTools();
      for (const t of tools) console.log(`${t.name.padEnd(20)} ${t.description}`);
      return;
    }
    const args = rest[1] ? JSON.parse(rest[1]) : {};
    const t0 = Date.now();
    const result: any = await client.callTool({ name: rest[0], arguments: args }, undefined, { timeout: 180000 });
    for (const c of result.content || []) console.log(c.text);
    console.error(`(${rest[0]} : ${Date.now() - t0} ms${result.isError ? ', erreur' : ''})`);
    if (result.isError) process.exitCode = 1;
  } finally {
    await client.close();
  }
}

async function sql() {
  const pool = connect('bench_reader', 1);
  try {
    const { rows } = await readOnlyQuery(pool, rest.join(' '), 500);
    console.table(rows);
  } finally {
    await pool.end();
  }
}

const usage = `ctb up | down | status
ctb proposals [--json] | proposal <id> [--json]
ctb validate <id> --by "<nom>" --reason "<raison>"
ctb reject <id> --by "<nom>" --reason "<raison>"
ctb mcp [--list | <outil> '<arguments JSON>']
ctb sql "<requête en lecture seule>"`;

try {
  if (command === 'up') await up();
  else if (command === 'down') await down();
  else if (command === 'status') await status();
  else if (command === 'validate') await decide('validated');
  else if (command === 'reject') await decide('rejected');
  else if (command === 'proposals') await proposal();
  else if (command === 'proposal') await proposal();
  else if (command === 'mcp') await mcpCall();
  else if (command === 'sql') await sql();
  else console.log(usage);
} catch (error) {
  console.error((error as Error).message);
  process.exitCode = 1;
}
