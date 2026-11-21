#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { parseArgs } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { clusterRunning, startCluster, stopCluster } from '../src/cluster.ts';
import { loadContract, loadDisplay, pgEnv, ports, root, runDir } from '../src/config.ts';
import { rulesInForce, rulesText } from '../src/display/config.ts';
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

const serviceEnv = () => ({ ...pgEnv(), CTB_PG_PORT: String(ports.pg), OTLP_TRACES_ENDPOINT: `http://127.0.0.1:${ports.otlp}/v1/traces` });

async function launchBench(env: Record<string, string>) {
  launch('bench', process.execPath, [path.join(root, 'bench/src/daemon.ts')], root, env);
  if (!(await waitFor(`http://127.0.0.1:${ports.mcp}/mcp`, { method: 'GET' }, 20000))) throw new Error('le banc ne répond pas : voir .run/bench.log');
}

async function stopProcess(name: string) {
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

async function up() {
  const t0 = Date.now();
  startCluster();
  const pool = connect();
  await migrate(pool);
  await pool.end();
  const env = serviceEnv();
  if (!alive('bench')) await launchBench(env);
  else if (!(await waitFor(`http://127.0.0.1:${ports.mcp}/mcp`, { method: 'GET' }, 20000))) throw new Error('le banc ne répond pas : voir .run/bench.log');
  const contract = loadContract();
  if (!alive('app')) {
    const appEnv = Object.fromEntries(
      Object.entries(contract.start.env).map(([k, v]) => [k, v.replace(/\$\{(\w+)\}/g, (_m, n) => (env as Record<string, string>)[n] ?? '')]),
    );
    const [cmd, ...args] = contract.start.command;
    launch('app', cmd === 'node' ? process.execPath : cmd, args, path.join(root, contract.start.cwd), appEnv);
  }
  if (!(await waitFor(contract.baseUrl + contract.health, undefined, 20000))) throw new Error("l'application ne répond pas : voir .run/app.log");
  if (!alive('screen')) launch('screen', process.execPath, [path.join(root, 'bench/bin/ctb.ts'), 'screen'], root, env);
  if (!(await waitFor(`http://127.0.0.1:${ports.screen}/`, undefined, 10000))) throw new Error("l'écran de suivi ne répond pas : voir .run/screen.log");
  console.log(`base, banc, application et écran de suivi en marche (${Date.now() - t0} ms)`);
  console.log(`  application      ${contract.baseUrl}`);
  console.log(`  serveur MCP      http://127.0.0.1:${ports.mcp}/mcp`);
  console.log(`  écran de suivi   http://127.0.0.1:${ports.screen}/`);
  console.log(`  journaux         .run/bench.log, .run/app.log, .run/screen.log`);
}

async function down() {
  for (const name of ['screen', 'app', 'bench']) await stopProcess(name);
  stopCluster();
  console.log('écran de suivi, application, banc et base arrêtés');
}

/** Sessions d'enregistrement actives (action depuis moins de sessionIdleMs, ou ouvertes depuis moins longtemps). */
function activeSessions(sessions: { session: string; agent: string; journey: string; steps: number; startedAt: string; lastActionAt: string | null }[], now: number, idleMs: number) {
  return sessions.filter((s) => now - new Date(s.lastActionAt ?? s.startedAt).getTime() < idleMs);
}

async function restartBench() {
  if (!clusterRunning()) throw new UsageError('la base est arrêtée : ctb up démarre tout');
  const { values } = parseArgs({ args: rest, options: { force: { type: 'boolean' } } });
  const idleMs = Number(process.env.CTB_SESSION_IDLE_MS || 300000);
  if (!values.force && alive('bench')) {
    const pool = connect('bench_reader', 1);
    try {
      let said = '';
      for (;;) {
        const { rows } = await pool.query('select sessions from bench_state where id = 1');
        const open = activeSessions(rows[0]?.sessions ?? [], Date.now(), idleMs);
        if (!open.length) break;
        const line = open.map((s) => `${s.session} (${s.journey}, ${s.agent}, ${s.steps} pas)`).join(', ');
        if (line !== said) console.log(`relance en attente de la fin des sessions d'enregistrement : ${line} ; --force relance sans attendre`);
        said = line;
        await new Promise((r) => setTimeout(r, 1000));
      }
    } finally {
      await pool.end();
    }
  }
  const t0 = Date.now();
  const before = alive('bench');
  const screenBefore = alive('screen');
  await stopProcess('screen');
  await stopProcess('bench');
  if (alive('bench')) throw new Error(`le processus du banc ${before} ne s'arrête pas`);
  await launchBench(serviceEnv());
  launch('screen', process.execPath, [path.join(root, 'bench/bin/ctb.ts'), 'screen'], root, serviceEnv());
  if (!(await waitFor(`http://127.0.0.1:${ports.screen}/`, undefined, 10000))) throw new Error("l'écran de suivi ne répond pas : voir .run/screen.log");
  console.log(
    `banc relancé (processus ${before ?? 'absent'} → ${alive('bench')}), écran relancé (processus ${screenBefore ?? 'absent'} → ${alive('screen')}), ${Date.now() - t0} ms ; base et application inchangées`,
  );
}

async function responds(url: string, init?: RequestInit): Promise<boolean> {
  try {
    const res = await fetch(url, { ...init, signal: AbortSignal.timeout(1500) });
    return res.status < 500;
  } catch {
    return false;
  }
}

async function status() {
  const contract = loadContract();
  const db = clusterRunning();
  const benchUp = Boolean(alive('bench'));
  const benchResponds = benchUp && (await responds(`http://127.0.0.1:${ports.mcp}/mcp`, { method: 'GET' }));
  const appUp = Boolean(alive('app'));
  const appResponds = await responds(contract.baseUrl + contract.health);
  const say = (up: boolean, ok: boolean, what: string) => (!up ? 'arrêté' : ok ? 'en marche' : `processus présent, ${what} ne répond pas`);
  console.log(`base         ${db ? 'en marche' : 'arrêtée'}`);
  console.log(`banc         ${say(benchUp, benchResponds, 'serveur MCP')}`);
  console.log(`application  ${say(appUp, appResponds, contract.health)}`);
  const screenUp = Boolean(alive('screen'));
  const screenResponds = screenUp && (await responds(`http://127.0.0.1:${ports.screen}/`));
  console.log(`écran        ${say(screenUp, screenResponds, 'la page')}${screenResponds ? `, http://127.0.0.1:${ports.screen}/` : ''}`);
  if (db) {
    const pool = connect('bench_reader', 1);
    try {
      const { rows } = await pool.query('select phase, phase_since, active_runs, app_reachable, updated_at from bench_state where id = 1');
      const st = rows[0];
      if (st) {
        console.log(`phase        ${st.phase} depuis ${new Date(st.phase_since).toLocaleTimeString('fr-FR')}`);
        for (const r of st.active_runs) console.log(`rejeu        ${r.run} ${r.journey} (${r.trigger}), pas ${r.step}, depuis ${Math.round((Date.now() - new Date(r.startedAt).getTime()) / 1000)} s`);
      }
      const open = await pool.query("select id, journey_id, started_at from run where finished_at is null order by id");
      if (open.rows.length && !(st?.active_runs || []).length) {
        console.log(`exécutions ouvertes en base sans rejeu actif : ${open.rows.map((r: any) => r.id).join(', ')}`);
      }
    } catch {
      // base sans état du banc
    } finally {
      await pool.end();
    }
  }
  if (benchUp && !benchResponds) process.exitCode = 2;
  if (appUp && !appResponds) process.exitCode = 2;
}

async function readStdin(): Promise<string> {
  if (process.stdin.isTTY) return '';
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

async function query() {
  const sqlText = (rest.join(' ') || (await readStdin())).trim();
  if (!sqlText) throw new UsageError("Usage : ctb query \"select …\" ou ctb query <<'SQL' … SQL");
  const client = new Client({ name: 'ctb-cli', version: '0.1.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${ports.mcp}/mcp`)));
  try {
    const result: any = await client.callTool({ name: 'query', arguments: { sql: sqlText } });
    for (const c of result.content || []) console.log(c.text);
    if (result.isError) process.exitCode = 1;
  } finally {
    await client.close();
  }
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

async function withdrawProposal() {
  const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: { by: { type: 'string' } } });
  const id = Number(positionals[0]);
  if (!id || !values.by) throw new UsageError('Usage : ctb withdraw <proposition> --by "<nom de son proposant>"');
  print(await withBench((b) => b.withdrawProposal(id, values.by!)));
}

const show = (v: unknown) => (v === null || v === undefined ? '(absent)' : typeof v === 'string' ? v : JSON.stringify(v));

async function proposal() {
  const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: { json: { type: 'boolean' }, full: { type: 'boolean' }, wait: { type: 'string' }, after: { type: 'string' } } });
  const id = Number(positionals[0]);
  const waitMs = values.wait !== undefined ? Number(values.wait) : undefined;
  if (waitMs !== undefined && !(waitMs >= 0)) throw new UsageError('--wait <ms> : attente maximale en millisecondes');
  const proposals = await import('../src/proposals.ts');
  if (!id && waitMs !== undefined) {
    const found: any = await withBench((b) => proposals.awaitProposal(b, values.after ? Number(values.after) : undefined, waitMs, Infinity));
    if (values.json) return print(found);
    if (!found.proposal) {
      console.log(found.note);
      process.exitCode = 3;
      return;
    }
    const p = found.proposal;
    return console.log(`${p.id}  ${p.kind === 'reference' ? 'référence  ' : 'remplacement'}  ${p.journey}${p.run ? ` (exécution ${p.run})` : ''}  par ${p.proposedBy}  (attendue ${found.waitedMs} ms)`);
  }
  if (id && waitMs !== undefined) {
    const wait = await withBench((b) => proposals.awaitDecision(b, id, waitMs, Infinity));
    if (!values.json) console.log(wait.status === 'pending' ? `Toujours en attente après ${wait.waitedMs} ms.` : wait.status.startsWith('pending') ? `Toujours en attente, mais la référence comparée a été remplacée (après ${wait.waitedMs} ms).` : `Décision prise après ${wait.waitedMs} ms d'attente.`);
    if (wait.status.startsWith('pending')) process.exitCode = 3;
  }
  if (!id) {
    const pending = await withBench((b) => b.pendingProposals());
    if (values.json) return print(pending);
    if (!pending.length) return console.log('Aucune proposition en attente.');
    for (const p of pending as any[]) {
      console.log(`${p.id}  ${p.kind === 'reference' ? 'référence  ' : 'remplacement'}  ${p.journey_name}${p.run_id ? ` (exécution ${p.run_id})` : ''}  par ${p.proposed_by}${p.compared_reference_replaced ? `  (compare à la référence ${p.compared_reference_replaced}, remplacée depuis)` : ''}`);
    }
    return;
  }
  if (!values.full) {
    const view: any = await withBench((b) => proposals.proposalView(b, id));
    if (values.json) return print(view);
    return printProposalView(view);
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
    if (s.status !== undefined) {
      console.log(`\n  ${s.step}. ${s.action}  (${s.durationMs} ms, trace ${s.traceId})`);
      printExchange(s);
      console.log(`     invariants globaux : ${typeof s.invariants === 'string' ? s.invariants : JSON.stringify(s.invariants)}`);
      for (const i of s.ignoredAtReplay) console.log(`     ignoré au rejeu : ${i.measure} « ${i.value.trim()} » comparé comme « ${i.asCompared.trim()} » (${i.rules.join(', ')})`);
      continue;
    }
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

/** Pas HTTP d'une proposition : requête envoyée, puis statut, valeurs capturées et corps de la réponse. */
function printExchange(s: any) {
  const block = (value: unknown) => {
    for (const line of JSON.stringify(value, null, 2).split('\n')) console.log(`       ${line}`);
  };
  console.log(`     requête ${s.request}`);
  for (const [k, x] of Object.entries(s.requestHeaders ?? {})) console.log(`       ${k}: ${x}`);
  if (s.requestBody !== undefined) block(s.requestBody);
  console.log(`     réponse ${s.status}${s.captured ? `  capturé ${Object.entries(s.captured).map(([k, x]) => `${k} = ${x}`).join(', ')}` : ''}`);
  if (s.body !== undefined && s.body !== '') block(s.body);
}

function printZone(d: any, indent: string) {
  const byFile = new Map<string, string[]>();
  for (const f of d.changedFunctions || []) {
    const file = `${f.file}${f.movedIdenticalContentFrom ? ` (déplacé de ${f.movedIdenticalContentFrom}, contenu identique)` : ''}`;
    byFile.set(file, [...(byFile.get(file) ?? []), `${f.function}${f.inEarlierStep ? ` (pas ${f.inEarlierStep})` : ''}`]);
  }
  const fns = [...byFile].map(([file, names]) => `${file} : ${names.join(', ')}`);
  const where = `${d.ids ? `écart${d.ids.length > 1 ? 's' : ''} ${d.ids.join(', ')}, ` : ''}pas ${d.steps.join(', ')}`;
  if (d.zone) {
    console.log(`${indent}${where} : ${d.measure}, ${d.class}, zone de ${Object.entries(d.kinds).map(([k, n]) => `${n} ${k}`).join(', ')}`);
    for (const x of d.sample) console.log(`${indent}   ${x.kind === 'changed' ? `« ${show(x.reference)} » → « ${show(x.observed)} »` : `${x.kind === 'removed' ? '−' : '+'} ${show(x.reference ?? x.observed)}`}`);
    if (d.moreAtSameDepth) console.log(`${indent}   … ${d.moreAtSameDepth} autres nœuds de même profondeur`);
  } else {
    console.log(`${indent}${where} : ${d.measure}, ${d.class}, ${d.kind}`);
    console.log(`${indent}   avant : ${show(d.reference)}`);
    console.log(`${indent}   après : ${show(d.observed)}`);
  }
  if (fns.length) console.log(`${indent}   fonctions modifiées exécutées : ${fns.join(' ; ')}`);
}

function printProposalView(v: any) {
  const p = v.proposal;
  console.log(`Proposition ${p.id} : ${p.kind === 'reference' ? 'référence' : 'remplacement'} du parcours ${p.journey}, état ${p.status}`);
  console.log(`Proposée par ${p.proposedBy} : ${p.reason}`);
  if (v.checks) {
    const c = v.checks;
    console.log(`Invariants sur les ${c.steps} pas : ${typeof c.invariants === 'string' ? c.invariants : c.invariants.map((x: any) => `pas ${x.step} ${x.measure} ${x.kind}`).join(' ; ')}`);
    console.log(`Console sur les ${c.steps} pas : ${typeof c.console === 'string' ? c.console : c.console.map((x: any) => `pas ${x.step} : ${x.messages.join(' | ')}`).join(' ; ')}`);
  }
  if (v.deviationCount !== undefined) console.log(`Écarts : ${v.deviationCount}, ${v.allExplained ? 'tous expliqués' : 'pas tous expliqués'}`);
  if (v.siblings?.length) {
    console.log(`Remplacements mesurés sur la même version du code (${v.siblings[0].codeVersion === null ? 'initiale' : `changement ${v.siblings[0].codeVersion}`}) :`);
    for (const x of v.siblings) console.log(`  ${x.proposal}  ${x.journey}  ${x.status}  ${x.deviationCount} écarts  ${x.sameExplanations ? 'mêmes explications' : 'explications différentes'}`);
  }
  const c = v.comparedTo;
  console.log(c.reference ? `Compare à la référence ${c.reference}${c.becameReference ? `, remplacée par celle-ci (référence ${c.becameReference})` : c.reference === c.active ? ', référence active' : `, référence active ${c.active ?? 'aucune'}`}` : c.note);
  if (c.reference && c.note) console.log(`ATTENTION : ${c.note}`);
  if (v.codeVersions) console.log(`ATTENTION : pas mesurés sur plusieurs versions du code : ${v.codeVersions.map((g: any) => `pas ${g.steps} sur la version ${g.codeVersion ?? 'initiale'}`).join(' ; ')}`);
  else console.log(`Version du code : tous les pas mesurés sur une seule version (${v.codeVersion === null || v.codeVersion === undefined ? 'initiale' : `changement ${v.codeVersion}`})`);
  if (v.otherPending?.length) console.log(`Autres propositions en attente sur ce parcours : ${v.otherPending.map((o: any) => `${o.proposal} par ${o.proposedBy}${o.run ? ` (exécution ${o.run})` : ''}`).join(', ')}`);
  console.log(`Variables : ${Object.entries(v.variables).map(([k, x]) => `\${${k}} = ${x}`).join(', ') || 'aucune'}`);
  if (v.sources) {
    const s = v.sources;
    console.log(`Sources vues, référence comparée → proposition : ${s.unchanged} inchangées${s.changed.length ? ` ; changées : ${s.changed.join(', ')}` : ''}`);
    for (const m of s.movedIdenticalContent) console.log(`  déplacée, contenu identique : ${m.from} → ${m.to}`);
    if (s.added.length) console.log(`  ajoutées : ${s.added.join(', ')}`);
    if (s.removed.length) console.log(`  retirées (fichiers supprimés) : ${s.removed.join(', ')}`);
    if (s.notSeen?.length) console.log(`  non vues par cette exécution (fichiers présents) : ${s.notSeen.join(', ')}`);
  }
  if (v.byOrigin?.length) {
    console.log('Origine des écarts (fichiers désignés ou servis, changements depuis la version vue par la référence) :');
    for (const o of v.byOrigin) console.log(`  ${o.origin} : écarts ${o.deviations.join(', ')}`);
  }
  for (const e of v.deviations ?? []) {
    console.log(`\n${e.foreign ? 'Montré comme venant d\'autres changements' : 'Explication'} « ${e.explanation ?? '(aucune)'} » (écarts ${e.ids.join(', ')}) :`);
    for (const d of e.deviations) printZone(d, '  ');
  }
  if (v.againstReference) {
    const a = v.againstReference;
    console.log(`\nComparaison pas à pas avec la référence ${a.reference}, comme au rejeu : ${a.deviationCount} écart${a.deviationCount > 1 ? 's' : ''}`);
    for (const e of a.deviations) for (const d of e.deviations) printZone(d, '  ');
  }
  if (v.ignoredAtReplay.length) {
    console.log('\nIgnoré au rejeu (valeur remplacée avant comparaison, présence vérifiée) :');
    for (const i of v.ignoredAtReplay) console.log(`  ${i.rule} : ${i.count} fois, pas ${i.steps.join(', ')} ; par exemple ${i.example.measure} « ${i.example.value} » comparé comme « ${i.example.asCompared} »`);
  }
  console.log(`\nPas ${p.kind === 'reference' ? 'enregistrés' : 'observés, futurs pas de référence'}, chacun par ce qui change depuis le précédent :`);
  for (const s of v.steps) {
    console.log(`\n  ${s.step}. ${s.action}  (${s.durationMs} ms)${s.url ? `  ${s.url}` : ''}`);
    if (s.status !== undefined) {
      printExchange(s);
      if (s.invariants) console.log(`     invariants globaux : ${JSON.stringify(s.invariants)}`);
      continue;
    }
    if (Array.isArray(s.aria)) for (const line of s.aria) console.log(`     ${line}`);
    else if (s.aria === 'inchangé') console.log('     arbre inchangé');
    else {
      for (const line of s.aria.added ?? []) console.log(`   + ${line}`);
      for (const line of s.aria.removed ?? []) console.log(`   − ${line}`);
      if (s.aria.removedFromPreviousPage) console.log(`     (nouvelle page ; ${s.aria.removedFromPreviousPage} lignes de la page précédente absentes)`);
    }
    console.log(`     réseau : ${s.network.join(' ; ') || 'aucune requête'}`);
    if (s.console) console.log(`     console : ${s.console.join(' ; ')}`);
    if (s.invariants) console.log(`     invariants globaux : ${JSON.stringify(s.invariants)}`);
  }
  if (v.validation) console.log(`\nDécision : ${JSON.stringify(v.validation)}`);
  console.log('\n(ctb proposal <id> --full : chaque pas en entier, avec les valeurs ignorées pas par pas)');
}

async function feedbacks() {
  const { values } = parseArgs({ args: rest, options: { all: { type: 'boolean' }, json: { type: 'boolean' } } });
  const list: any[] = await withBench((b) => b.listFeedback(values.all ? {} : { status: 'ouvert' }));
  if (values.json) return print(list);
  if (!list.length) return console.log(values.all ? 'Aucun retour.' : 'Aucun retour ouvert.');
  for (const f of list) {
    const suite = !f.status ? '' : f.status === 'corrigé' ? `  corrigé par ${f.commit.slice(0, 7)} (${f.settled_by})` : f.status === 'non retenu' ? `  non retenu : ${f.reason} (${f.settled_by})` : '  ouvert';
    console.log(`${String(f.id).padStart(3)}  ${f.nature.padEnd(8)}  ${f.agent}${f.about ? `, ${f.about}` : ''}${suite}`);
    console.log(`     ${f.text}`);
  }
}

async function followUp() {
  const { values, positionals } = parseArgs({
    args: rest,
    allowPositionals: true,
    options: { fixed: { type: 'string' }, dismissed: { type: 'string' }, reopen: { type: 'boolean' }, reason: { type: 'string' }, by: { type: 'string' } },
  });
  const id = Number(positionals[0]);
  const chosen = [values.fixed !== undefined, values.dismissed !== undefined, Boolean(values.reopen)].filter(Boolean).length;
  if (!id || chosen !== 1 || !values.by) throw new UsageError('Usage : ctb follow-up <retour> (--fixed <commit> [--reason "<note>"] | --dismissed "<raison>" | --reopen) --by "<nom>"');
  const input = values.fixed !== undefined
    ? { feedback: id, status: 'corrigé', commit: values.fixed, reason: values.reason, by: values.by }
    : values.dismissed !== undefined
      ? { feedback: id, status: 'non retenu', reason: values.dismissed, by: values.by }
      : { feedback: id, status: 'ouvert', reason: values.reason, by: values.by };
  print(await withBench((b) => b.settleFeedback(input)));
}

async function withdrawFeedback() {
  const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: { by: { type: 'string' } } });
  const id = Number(positionals[0]);
  if (!id || !values.by) throw new UsageError('Usage : ctb feedback-withdraw <retour> --by "<nom de son auteur>"');
  print(await withBench((b) => b.withdrawFeedback({ feedback: id, by: values.by! })));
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
    const timed = rest.includes('--time');
    const [tool, json] = rest.filter((a) => a !== '--time');
    const text = json === '-' ? await readStdin() : json;
    const args = text?.trim() ? JSON.parse(text) : {};
    const t0 = Date.now();
    const result: any = await client.callTool({ name: tool, arguments: args }, undefined, { timeout: 180000 });
    for (const c of result.content || []) console.log(c.text);
    if (timed || process.stderr.isTTY) console.error(`(${tool} : ${Date.now() - t0} ms${result.isError ? ', erreur' : ''})`);
    if (result.isError) process.exitCode = 1;
  } finally {
    await client.close();
  }
}

async function screen() {
  const { startScreen } = await import('../src/screen.ts');
  const { url } = await startScreen();
  console.log(`écran de suivi : ${url}`);
}

/** Passage complet : chaque parcours de navigateur nommé, ou tous, rejoué avec l'affichage mesuré à toutes les largeurs. */
async function displayCheck() {
  const pool = connect('bench_reader', 1);
  let names: string[];
  try {
    const { rows } = await readOnlyQuery(pool, "select j.name from journey j join reference r on r.journey_id = j.id and r.replaced_at is null join capture_step s on s.capture_id = r.capture_id and s.ordinal = 1 where not (s.action ? 'request') order by j.name", 500);
    names = rows.map((r: any) => r.name).filter((n: string) => !rest.length || rest.includes(n));
  } finally {
    await pool.end();
  }
  const unknown = rest.filter((n) => !names.includes(n));
  if (unknown.length) throw new UsageError(`Parcours de navigateur inconnu : ${unknown.join(', ')}.`);
  const client = new Client({ name: 'ctb', version: '0.1.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${ports.mcp}/mcp`)));
  try {
    for (const journey of names) {
      const t0 = Date.now();
      const result: any = await client.callTool({ name: 'replay', arguments: { journey, agent: 'ctb display-check', display: 'full' } }, undefined, { timeout: 300000 });
      const body = JSON.parse(result.content?.[0]?.text ?? '{}');
      const run = body.runs?.[0] ?? {};
      const groups = (run.display ?? []).map((g: any) => `${g.rule} ${g.width} px × ${g.count}`).join(', ');
      console.log(`${journey.padEnd(22)} ${String(body.outcome ?? body.error).padEnd(11)} ${String(run.displayCount ?? 0).padStart(3)} défaut(s)  ${Date.now() - t0} ms${groups ? `  ${groups}` : ''}`);
    }
  } finally {
    await client.close();
  }
}

function displayRules() {
  const config = loadDisplay(loadContract());
  if (!config) return console.log("aucune configuration d'affichage dans le contrat");
  console.log(rest.includes('--json') ? JSON.stringify(rulesInForce(config), null, 2) : rulesText(config));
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
ctb restart-bench [--force] relance le banc et l'écran (base et application restent en marche) ; attend la fin des sessions d'enregistrement actives (action depuis moins de 5 min), sauf --force
ctb screen                  écran de suivi en premier plan (lancé aussi par ctb up)
ctb proposals [--json] [--wait <ms> [--after <id>]] | proposal <id> [--json] [--full] [--wait <ms>]
ctb validate <id> --by "<nom>" --reason "<raison>"
ctb reject <id> --by "<nom>" --reason "<raison>"
ctb withdraw <id> --by "<nom>"   retire une proposition en attente (son proposant seulement)
ctb feedbacks [--all] [--json]   retours ouverts (--all : tous, avec leur suite)
ctb follow-up <retour> (--fixed <commit> | --dismissed "<raison>" | --reopen) --by "<nom>"
ctb feedback-withdraw <retour> --by "<nom de son auteur>"   retire un retour d'essai et ses événements"
ctb mcp [--list | <outil> '<arguments JSON>' [--time]]   sortie : le JSON seul ; durée sur la sortie d'erreur au terminal ou avec --time
ctb mcp <outil> - <<'JSON' … JSON   arguments lus sur l'entrée standard (libellés avec apostrophe)
ctb display-check [parcours…]   passage complet : affichage mesuré à toutes les largeurs sur chaque pas (tous les parcours de navigateur sans argument)
ctb display-rules [--json]  règles d'affichage en vigueur pour le projet, avec leurs valeurs et exceptions
ctb query "<requête SQL>"   ou   ctb query <<'SQL' … SQL   (outil MCP query, lecture seule)
ctb sql "<requête en lecture seule>"`;

try {
  if (command === 'up') await up();
  else if (command === 'down') await down();
  else if (command === 'status') await status();
  else if (command === 'restart-bench') await restartBench();
  else if (command === 'validate') await decide('validated');
  else if (command === 'reject') await decide('rejected');
  else if (command === 'withdraw') await withdrawProposal();
  else if (command === 'proposals') await proposal();
  else if (command === 'proposal') await proposal();
  else if (command === 'mcp') await mcpCall();
  else if (command === 'feedbacks') await feedbacks();
  else if (command === 'feedback-withdraw') await withdrawFeedback();
  else if (command === 'follow-up') await followUp();
  else if (command === 'sql') await sql();
  else if (command === 'query') await query();
  else if (command === 'screen') await screen();
  else if (command === 'display-rules') displayRules();
  else if (command === 'display-check') await displayCheck();
  else console.log(usage);
} catch (error) {
  console.error((error as Error).message);
  process.exitCode = 1;
}
