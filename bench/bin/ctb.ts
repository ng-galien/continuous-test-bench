#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import { parseArgs } from 'node:util';
import * as z from 'zod';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { clusterRunning, ensureDatabase, startCluster, stopCluster } from '../src/cluster.ts';
import { fileURLToPath } from 'node:url';
import {
  appRunName,
  benchConfig,
  configFault,
  limits,
  listen,
  loadDisplay,
  loadProject,
  parallelReplays,
  pgEnv,
  placeWaitMs,
  ports,
  restartWaitMs,
  root,
  runDir,
  stateDir,
  version,
  type Contract,
  runTimeoutMs,
} from '../src/config.ts';
import { splitCouple } from '../src/couple.ts';
import { resolveJourneyName, type JourneyDefinition } from '../src/common.ts';
import { runByAccount } from '../src/account-batch.ts';
import { accountLine } from '../src/account-view.ts';
import { doctor, type Check } from '../src/doctor.ts';
import { lastPresence, notePresence, presenceDue } from '../src/site/presence.ts';
import { listJudgments, openJudgments, pendingStates } from '../src/judgment.ts';
import { openText } from '../src/judgment-text.ts';
import { probeBench } from '../src/health.ts';
import { describeConfig, flatConfig, isLoopback, urlHost } from '../src/settings/bench-config.ts';
import { portCollisions } from '../src/settings/ports.ts';
import { zodFaults } from '../src/settings/versions.ts';
import { readSecrets } from '../src/settings/secrets.ts';
import { rulesInForce, rulesText } from '../src/display/config.ts';
import { compareQueries, compareText } from '../src/query-compare.ts';
import { appDrainFile, endDrain, restartFile, startDrain } from '../src/drain.ts';
import { stampLines, stampOf, type BuildStamp } from '../src/build-stamp.ts';
import { asAccountOf } from '../src/driver.ts';
import { appPrint, holderPrint, holderRun, holderRunName, type HolderRun } from '../src/holder-run.ts';
import { all, connect, expectedSchema, listMigrations, migrate, one, readOnlyQuery, schemaVersion } from '../src/db.ts';
import { loadProductSpec, projectionDir } from '../src/product-spec.ts';
import { products as listProducts, registerProduct, retireProduct } from '../src/products.ts';
import * as states from '../src/states.ts';
import * as feedbackRecords from '../src/feedback.ts';
import * as review from '../src/review.ts';
import * as description from '../src/journey-description.ts';
import { proposalScreens } from '../src/proposal-screens.ts';
import * as concurrency from '../src/concurrency.ts';
import { fileView } from '../src/concurrency-file.ts';
import * as manual from '../src/manual-replay.ts';
import { runText } from '../src/run-reading.ts';
import { runTraceText } from '../src/run-trace.ts';
import { statusText } from '../src/project-status.ts';
import { pauseText } from '../src/watch-pause.ts';
import { appsNotReady, brokenLine } from '../src/state.ts';
import { proposalDisplayLines } from '../src/display-defects.ts';
import { defectRows, lastBrowserRuns, runPeriod, summarizeDefects, summaryText } from '../src/display-summary.ts';
import { observedLine } from '../src/observed-search.ts';
import { readRestore, restoreFrom, setRestore } from '../src/restore.ts';
import * as relaunch from '../src/relaunch.ts';
import { awaitBenchBack, NotSent } from '../src/relaunch.ts';

export class UsageError extends Error {}

const [command, ...rest] = process.argv.slice(2);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const pidFile = (name: string) => path.join(runDir, `${name}.pid`);
const logOf = (name: string) => path.join(runDir, `${name}.log`);
/** Fichiers du démon et de la commande, de même extension que ce module (source ou code construit). */
const here = fileURLToPath(import.meta.url);
const daemonFile = fileURLToPath(new URL(`../src/daemon${path.extname(here)}`, import.meta.url));
const benchUrl = `http://${urlHost(listen)}:${ports.mcp}`;
const screenUrl = `http://${urlHost(listen)}:${ports.screen}/`;
const apiHost = benchConfig.config.api.listen;
/** Adresse que visent les clients de l'API : la boucle locale quand elle écoute sur toutes les adresses. */
const apiUrl = `http://${urlHost(apiHost === '0.0.0.0' || apiHost === '::' ? '127.0.0.1' : apiHost)}:${ports.api}/api/v1`;
const apiOffMachine = () => !isLoopback(apiHost) && apiHost !== 'localhost';
const apiOffMachineNote = `écoute de l'API sur ${apiHost}, hors de la boucle locale : règle provisoire, un banc joignable hors de la machine attend la décision du propriétaire`;
/** Fichier d'une commande livrée à côté de ctb, de même extension que ce module. */
const binFile = (name: string) => fileURLToPath(new URL(`./${name}${path.extname(here)}`, import.meta.url));

/** Passe les arguments à une commande livrée à côté de ctb et rend son code de sortie. */
async function delegate(name: string, args: string[]) {
  const file = binFile(name);
  if (!fs.existsSync(file)) throw new Error(`Commande absente du banc : ${file}.`);
  const child = spawn(process.execPath, [file, ...args], { stdio: 'inherit' });
  process.exitCode = await new Promise<number>((resolve, reject) => {
    child.on('error', reject);
    child.on('close', (code, signal) => resolve(code ?? (signal ? 1 : 0)));
  });
}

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

const serviceEnv = () => ({ ...pgEnv(), CTB_PG_PORT: String(ports.pg), OTLP_TRACES_ENDPOINT: `http://${urlHost(listen)}:${ports.otlp}/v1/traces` });

/** Lance l'API d'intégration (processus api) et vérifie que C'EST BIEN CTB API qui répond sur /health (et que le processus vit). */
async function startApi(env: Record<string, string>) {
  if (!alive('api')) launch('api', process.execPath, [binFile('api')], root, env);
  const deadline = Date.now() + limits.startTimeoutMs;
  while (Date.now() < deadline) {
    if (!alive('api')) {
      const tail = fs.existsSync(logOf('api')) ? fs.readFileSync(logOf('api'), 'utf8').trim().split('\n').slice(-3).join(' | ') : '';
      throw new Error(`l'API s'est arrêtée au démarrage (${logOf('api')})${tail ? ` : ${tail}` : ''}`);
    }
    try {
      const r = await fetch(`${apiUrl}/health`, { signal: AbortSignal.timeout(1000) });
      if (r.ok) {
        const body = (await r.json().catch(() => null)) as { status?: string; version?: string } | null;
        if (body?.status === 'ok' && body?.version === 'v1') return;
      }
    } catch {}
    await sleep(150);
  }
  throw new Error(`l'API CTB ne répond pas sur ${apiUrl}/health : voir ${logOf('api')}`);
}

/** Attend que le banc soit prêt (GET /ready), ou qu'un banc sans route de santé réponde. */
async function waitBench(timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const p = await probeBench(benchUrl);
    if (p.state === 'legacy' || (p.state === 'up' && p.readiness.ready)) return true;
    if (!alive('bench')) return false;
    await sleep(150);
  }
  return false;
}

async function launchBench(env: Record<string, string>) {
  launch('bench', process.execPath, [daemonFile], root, env);
  if (!(await waitBench(limits.startTimeoutMs))) throw new Error(`le banc n'est pas prêt : voir ${logOf('bench')}`);
}

async function stopProcess(name: string) {
  const pid = alive(name);
  // Le banc arrête ses rejeux au pas suivant et joue leur remise en état avant de sortir : il dispose de ce délai en plus.
  const allowedMs = limits.stopTimeoutMs + (name === 'bench' ? runTimeoutMs() : 0);
  if (pid) {
    try {
      process.kill(-pid, 'SIGTERM');
    } catch {
      process.kill(pid, 'SIGTERM');
    }
    const deadline = Date.now() + allowedMs + 2000;
    while (alive(name) && Date.now() < deadline) await sleep(100);
    if (alive(name)) {
      try {
        process.kill(-pid, 'SIGKILL');
      } catch {
        try {
          process.kill(pid, 'SIGKILL');
        } catch {}
      }
      for (let i = 0; i < 20 && alive(name); i++) await sleep(100);
      console.error(`${name} (processus ${pid}) arrêté de force : pas d'arrêt en ${allowedMs + 2000} ms`);
    }
  }
  fs.rmSync(pidFile(name), { force: true });
}

type Registered = { id: number; name: string; dir: string; contract: Contract | null; error?: string };

/** Projets inscrits, avec leur contrat lu du dossier. */
async function registered(): Promise<Registered[]> {
  if (!clusterRunning()) return [];
  const pool = connect('bench_reader', 1);
  try {
    const rows = await all<{ id: number; name: string; dir: string }>(pool, 'select id, name, dir from project where dir is not null and retired_at is null order by id').catch(() => []);
    return rows.map((r) => {
      try {
        return { ...r, contract: loadProject(r.dir) };
      } catch (error) {
        return { ...r, contract: null, error: (error as Error).message };
      }
    });
  } finally {
    await pool.end();
  }
}

/** Projet d'une commande : nommé par --project, ou le seul inscrit. */
async function pickProject(name?: string): Promise<Registered & { contract: Contract }> {
  const list = (await registered()).filter((p) => p.contract);
  const names = list.map((p) => p.name).join(', ') || 'aucun';
  const p = name ? list.find((x) => x.name === name) : list.length === 1 ? list[0] : undefined;
  if (!p) throw new UsageError(name ? `Projet inconnu : ${name}. Projets inscrits : ${names}.` : list.length ? `Plusieurs projets inscrits : --project parmi ${names}.` : 'Aucun projet inscrit : ctb project add <dossier>.');
  return p as Registered & { contract: Contract };
}

export type StartAppDeps = {
  ensureDatabase?: typeof ensureDatabase;
  alive?: typeof alive;
  serviceEnv?: typeof serviceEnv;
  launch?: typeof launch;
  waitFor?: typeof waitFor;
  startTimeoutMs?: number;
  /** Journal de l'application écrit depuis le lancement. */
  logSince?: (name: string, offset: number) => string;
};

/**
 * Vrai quand le journal montre un processus lancé avec --inspect-wait encore en attente : son dernier « Debugger
 * listening » n'est suivi d'aucun « Debugger attached ».
 */
export function awaitingInspector(log: string): boolean {
  const listening = log.lastIndexOf('Debugger listening on ');
  return listening >= 0 && log.indexOf('Debugger attached.', listening) < 0;
}

const logSize = (name: string) => {
  try {
    return fs.statSync(logOf(name)).size;
  } catch {
    return 0;
  }
};

const logSinceOffset = (name: string, offset: number) => {
  try {
    return fs.readFileSync(logOf(name)).subarray(offset).toString('utf8');
  } catch {
    return '';
  }
};

/** Lance l'application d'un projet (ou vérifie sa route de santé pour une cible externe) et attend sa disponibilité. */
export async function startApp(contract: Contract, deps: StartAppDeps = {}) {
  if (contract.database) (deps.ensureDatabase ?? ensureDatabase)(contract.database);
  const wait = deps.waitFor ?? waitFor;
  // Une application gérée se construit au démarrage (paquet du navigateur, inspecteur attendu) : même attente qu'après un changement.
  const timeoutMs = deps.startTimeoutMs ?? (contract.start ? Math.max(limits.startTimeoutMs, restartWaitMs()) : limits.startTimeoutMs);
  if (contract.site) {
    if (!(await appAnswers(contract))) console.error(`${contract.name} (site externe) ne répond pas sur ${contract.baseUrl + contract.health}`);
    return;
  }
  if (!contract.start) {
    if (!(await wait(contract.baseUrl + contract.health, undefined, timeoutMs))) {
      throw new Error(`${contract.name} (cible externe) ne répond pas sur ${contract.baseUrl + contract.health}`);
    }
    return;
  }
  const name = appRunName(contract.name);
  const offset = logSize(name);
  if (!(deps.alive ?? alive)(name)) {
    if (!deps.launch) await startHolder(contract);
    const env = (deps.serviceEnv ?? serviceEnv)() as Record<string, string>;
    const appEnv = Object.fromEntries(Object.entries(contract.start.env ?? {}).map(([k, v]) => [k, v.replace(/\$\{(\w+)\}/g, (_m: string, n: string) => env[n] ?? '')]));
    const [cmd, ...args] = contract.start.command;
    (deps.launch ?? launch)(name, cmd === 'node' ? process.execPath : cmd, args, contract.start.cwd, appEnv);
  }
  if (!(await wait(contract.baseUrl + contract.health, undefined, timeoutMs))) {
    if (awaitingInspector((deps.logSince ?? logSinceOffset)(name, offset))) {
      throw new Error(`${contract.name} en attente de l'inspecteur, le banc ne s'est pas joint en ${Math.round(timeoutMs / 1000)} s : voir ${logOf(name)} et ${logOf('bench')} ; reprise : ctb restart-bench`);
    }
    throw new Error(`${contract.name} ne répond pas : voir ${logOf(name)}`);
  }
}

/**
 * Porteur de mesure d'une application mesurée dès son démarrage, lancé avant elle : il tient la session d'inspecteur pour
 * qu'une relance du banc garde la mesure à la ligne. Un porteur dont le lancement ou le code a changé est remplacé.
 */
async function startHolder(contract: Contract) {
  if (!measuredFromStart(contract)) return;
  const print = appPrint(contract);
  const run = holderRun(contract.name);
  if (run && run.appPrint === print && run.holderPrint === holderPrint()) return;
  await stopProcess(holderRunName(contract.name));
  launch(holderRunName(contract.name), process.execPath, [binFile('coverage-holder'), contract.name, contract.coverage!.server!.address, print], root, {});
  const deadline = Date.now() + 5000;
  while (!holderRun(contract.name) && Date.now() < deadline && alive(holderRunName(contract.name))) await sleep(50);
  if (!holderRun(contract.name)) console.error(`${contract.name} : porteur de mesure non lancé, voir ${logOf(holderRunName(contract.name))} ; le banc se joint à l'application sans lui`);
}

/** Arrête l'application lancée par le banc et son porteur de mesure. */
async function stopApp(project: string) {
  await stopProcess(appRunName(project));
  await stopProcess(holderRunName(project));
}

/** Ligne du porteur de mesure pour ctb status ; null pour une application qui n'est pas mesurée dès son démarrage ou arrêtée. */
export function holderLine(contract: Pick<Contract, 'name' | 'start' | 'coverage'>, appUp: boolean, run: HolderRun | null, currentHolder: string): string | null {
  if (!measuredFromStart(contract) || !appUp) return null;
  if (!run) return `porteur de mesure absent : la prochaine relance du banc relancera l'application ; reprise : ctb app restart ${contract.name}`;
  if (run.appPrint !== appPrint(contract)) return "porteur de mesure actif, lancement de l'application changé : la prochaine relance du banc la relancera";
  if (run.holderPrint !== currentHolder) return 'porteur de mesure actif, code du porteur changé : la prochaine relance du banc relancera porteur et application';
  return `porteur de mesure actif (127.0.0.1:${run.port}) : une relance du banc garde la mesure à la ligne`;
}

export type RestartAppDeps = { alive?: typeof alive; stopProcess?: typeof stopProcess; startApp?: (contract: Contract) => Promise<void> };

/**
 * Relance l'application d'un projet lancée par le banc, contrat relu : arrêt de son groupe de processus (enfants compris),
 * lancement, attente de sa route de santé. Refuse une cible externe, que le banc ne lance pas.
 */
export async function restartApp(contract: Contract, deps: RestartAppDeps = {}): Promise<string> {
  const url = contract.baseUrl + contract.health;
  if (!contract.start) throw new UsageError(`${contract.name} : cible externe, le banc ne la lance pas ; relancez-la de votre côté, puis ctb status (${url}).`);
  const isAlive = deps.alive ?? alive;
  const name = appRunName(contract.name);
  const t0 = Date.now();
  const before = isAlive(name);
  await (deps.stopProcess ?? stopProcess)(name);
  if (!deps.stopProcess) await stopProcess(holderRunName(contract.name));
  await (deps.startApp ?? startApp)(contract);
  return `${contract.name} relancée (processus ${before ?? 'absent'} → ${isAlive(name) ?? 'absent'}), répond sur ${url} en ${Date.now() - t0} ms`;
}

/** ctb app restart <projet> : contrat relu, application relancée et attendue. */
async function appCommand() {
  const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: { force: { type: 'boolean' } } });
  const [verb, name, ...extra] = positionals;
  if (verb !== 'restart' || !name || extra.length) throw new UsageError('Usage : ctb app restart <projet> [--force]');
  if (!clusterRunning()) throw new UsageError('la base est arrêtée : ctb up démarre tout');
  const list = await registered();
  const p = list.find((x) => x.name === name);
  if (!p) throw new UsageError(`Projet inconnu : ${name}. Projets inscrits : ${list.map((x) => x.name).join(', ') || 'aucun'}.`);
  if (!p.contract) throw new UsageError(`${name} : contrat illisible, application laissée en l'état : ${p.error}`);
  // Relance annoncée : aucun nouveau rejeu du projet ne démarre ; ceux en cours finissent, remise en état comprise.
  const file = appDrainFile(name);
  startDrain(process.pid, file);
  try {
    if (!values.force && alive('bench')) await waitIdle(`relance de ${name}`, limits.sessionIdleMs, name);
    const pool = connect('bench_reader', 1);
    const cut = await busyWork(pool, limits.sessionIdleMs, name).finally(() => pool.end());
    console.log(await restartApp(p.contract));
    for (const line of appCutLines(cut.runs, cut.open)) console.log(line);
  } finally {
    endDrain(file);
  }
}

/** Rejeux et sessions coupés par une relance forcée d'application, avec leur reprise. */
export function appCutLines(runs: { id: number; journey: string; project: string }[], sessions: { session: string; journey: string; agent: string }[]): string[] {
  return [
    ...runs.map((r) => `rejeu coupé par la relance : ${r.journey} (${r.project}, rejeu ${r.id}) ; son issue ne compte pas ; reprise : ctb replay ${r.journey}`),
    ...sessions.map((s) => `session coupée par la relance : ${s.session} (${s.journey}, ${s.agent}) ; l'application a repris son état de départ`),
  ];
}

/** Formate la ligne d'état d'un projet pour `ctb status` et indique s'il est en défaut. */
export function projectStatus(
  contract: Pick<Contract, 'name' | 'baseUrl' | 'health' | 'start' | 'site'>,
  appUp: boolean,
  appResponds: boolean,
): { line: string; unhealthy: boolean } {
  if (!contract.start) {
    const kind = contract.site ? 'site externe' : 'externe';
    const state = appResponds ? `${kind}, en marche` : `${kind}, injoignable (${contract.health})`;
    return { line: `${contract.name.padEnd(12)} ${state}, ${contract.baseUrl}`, unhealthy: !appResponds };
  }
  const state = !appUp ? 'arrêté' : appResponds ? 'en marche' : `processus présent, ${contract.health} ne répond pas`;
  return { line: `${contract.name.padEnd(12)} ${state}, ${contract.baseUrl}`, unhealthy: appUp && !appResponds };
}

async function up() {
  const t0 = Date.now();
  startCluster();
  const pool = connect();
  await migrate(pool);
  await pool.end();
  const env = serviceEnv();
  const projects = await registered();
  const benchWasUp = Boolean(alive('bench'));
  // Banc lancé à côté d'une application déjà en marche : elle redémarre pour que le banc la mesure dès son premier code.
  const late = benchWasUp ? [] : projects.flatMap((p) => (p.contract && measuredFromStart(p.contract) && alive(appRunName(p.name)) ? [p.contract] : []));
  for (const c of late) await stopApp(c.name);
  if (!benchWasUp) await launchBench(env);
  else if (!(await waitBench(limits.startTimeoutMs))) throw new Error(`le banc n'est pas prêt : voir ${logOf('bench')}`);
  await startApi(env);
  for (const p of projects) {
    if (!p.contract) console.error(`${p.name} : ${p.error}`);
    else await startApp(p.contract);
  }
  if (late.length) console.log(`applications relancées pour la mesure à la ligne : ${late.map((c) => c.name).join(', ')}`);
  if (!alive('screen')) launch('screen', process.execPath, [here, 'screen'], root, env);
  if (!(await waitFor(screenUrl, undefined, 10000))) throw new Error(`l'écran de suivi ne répond pas : voir ${logOf('screen')}`);
  console.log(`base, banc, API, applications et écran de suivi en marche (${Date.now() - t0} ms)`);
  for (const p of projects) if (p.contract) console.log(`  ${p.name.padEnd(16)} ${p.contract.baseUrl}${p.contract.start ? '' : ' (externe)'}`);
  if (!projects.length) console.log('  aucun projet : ctb project add <dossier>');
  console.log(`  serveur MCP      ${benchUrl}/mcp`);
  console.log(`  API              ${apiUrl}`);
  if (apiOffMachine()) console.log(`  ${apiOffMachineNote}`);
  console.log(`  écran de suivi   ${screenUrl}`);
  console.log(`  journaux         ${runDir}`);
}

async function down() {
  await stopProcess('screen');
  for (const p of await registered()) {
    if (!p.contract || p.contract.start) await stopApp(p.name);
  }
  await stopProcess('api');
  await stopProcess('bench');
  stopCluster();
  console.log('écran de suivi, applications, API, banc et base arrêtés');
}

/**
 * Efface un projet inscrit par une commande en échec : retiré d'abord pour que le banc arrête son moteur, puis supprimé avec
 * les seuls événements de démarrage et d'arrêt que le banc a écrits entre-temps. Une autre ligne liée le laisse retiré.
 */
async function forgetNewProject(pool: ReturnType<typeof connect>, name: string) {
  await pool.query('update project set retired_at = now() where name = $1', [name]);
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline && alive('bench')) {
    const row = await one<{ projects: { project: string }[] }>(pool, 'select projects from bench_state where id = 1');
    if (!row?.projects?.some((p) => p.project === name)) break;
    await sleep(250);
  }
  const client = await pool.connect();
  try {
    await client.query('begin');
    await client.query(`delete from loop_event where project_id = (select id from project where name = $1) and kind in ('project-started', 'project-stopped')`, [name]);
    await client.query('delete from project where name = $1', [name]);
    await client.query('commit');
  } catch {
    await client.query('rollback');
  } finally {
    client.release();
  }
}

/** ctb project add <dossier> | remove <nom> */
async function project() {
  const [verb, target] = rest;
  if (verb === 'init') return delegate('project-init', rest.slice(1));
  if (!clusterRunning()) throw new UsageError('la base est arrêtée : ctb up démarre tout');
  if (verb === 'add' && target) {
    const contract = loadProject(target);
    const pool = connect('bench', 1);
    try {
      await migrate(pool);
      const same = await one<{ name: string }>(
        pool,
        `select name from project where dir is not null and retired_at is null and name <> $1 and dir = $2`,
        [contract.name, contract.dir],
      );
      if (same) throw new UsageError(`${contract.dir} est déjà inscrit sous le nom ${same.name}.`);
      const others = (await registered()).filter((o) => o.name !== contract.name && o.contract).map((o) => o.dir);
      const clash = portCollisions([...others, contract.dir]).filter((f) => f.file === `${path.basename(contract.dir)}/bench/contract.json`);
      if (clash.length) throw new UsageError(`Ports en collision : ${clash.map((f) => `${f.file} : ${f.key} : ${f.message}`).join(' ; ')}.`);
      const current = await one<{ dir: string | null; retired_at: Date | null }>(pool, 'select dir, retired_at from project where name = $1', [contract.name]);
      if (current?.dir && !current.retired_at && current.dir !== contract.dir) throw new UsageError(`Le projet ${contract.name} est inscrit depuis ${current.dir} : ctb project remove ${contract.name} d'abord.`);
      // Inscription avant le lancement : une application en --inspect-wait reste figée tant que le banc ne la prend pas.
      const before = await one<{ dir: string | null; registered_at: Date | null; retired_at: Date | null }>(
        pool,
        'select dir, registered_at, retired_at from project where name = $1',
        [contract.name],
      );
      const wasRunning = contract.start ? alive(appRunName(contract.name)) : false;
      await pool.query(
        `insert into project (name, dir, registered_at) values ($1, $2, now())
         on conflict (name) do update set dir = excluded.dir, registered_at = case when project.retired_at is null and project.dir = excluded.dir then project.registered_at else now() end, retired_at = null`,
        [contract.name, contract.dir],
      );
      try {
        await startApp(contract);
      } catch (error) {
        if (contract.start && !wasRunning) await stopApp(contract.name);
        if (before) await pool.query('update project set dir = $2, registered_at = $3, retired_at = $4 where name = $1', [contract.name, before.dir, before.registered_at, before.retired_at]);
        else await forgetNewProject(pool, contract.name);
        throw error;
      }
      const deadline = Date.now() + 20000;
      let served = false;
      while (!served && Date.now() < deadline && alive('bench')) {
        const row = await one<{ projects: { project: string }[] }>(pool, 'select projects from bench_state where id = 1');
        served = Boolean(row?.projects?.some((p) => p.project === contract.name));
        if (!served) await sleep(250);
      }
      console.log(`${contract.name} inscrit : ${contract.dir}, ${contract.baseUrl}${served ? ', servi par le banc' : alive('bench') ? `, pas encore servi par le banc : voir ${logOf('bench')}` : ', banc arrêté'}`);
    } finally {
      await pool.end();
    }
    return;
  }
  if (verb === 'remove' && target) {
    const pool = connect('bench', 1);
    try {
      const row = await one<{ id: number; dir: string | null }>(pool, 'update project set retired_at = now() where name = $1 and dir is not null and retired_at is null returning id, dir', [target]);
      if (!row) throw new UsageError(`Projet non inscrit : ${target}.`);
      let managed = true;
      if (row.dir) {
        try {
          managed = Boolean(loadProject(row.dir).start);
        } catch {
          managed = true;
        }
      }
      if (managed) await stopApp(target);
      console.log(`${target} retiré ; son historique reste en base`);
    } finally {
      await pool.end();
    }
    return;
  }
  throw new UsageError('Usage : ctb project add <dossier> | ctb project remove <nom> | ctb project init <dossier> [--name <nom>] [--port <port> | --url <adresse>]');
}

/** Sessions d'enregistrement actives (action depuis moins de sessionIdleMs, ou ouvertes depuis moins longtemps). */
function activeSessions(sessions: { session: string; agent: string; journey: string; steps: number; startedAt: string; lastActionAt: string | null }[], now: number, idleMs: number) {
  return sessions.filter((s) => now - new Date(s.lastActionAt ?? s.startedAt).getTime() < idleMs);
}

async function restartBench() {
  if (!clusterRunning()) throw new UsageError('la base est arrêtée : ctb up démarre tout');
  const { values } = parseArgs({ args: rest, options: { force: { type: 'boolean' } } });
  const idleMs = limits.sessionIdleMs;
  const force = Boolean(values.force);
  // Première phase : les sessions ouvertes finissent, aucune ne s'ouvre ; les rejeux des agents continuent.
  startDrain(process.pid, restartFile());
  try {
    if (!force && alive('bench')) await waitIdle('relance', idleMs, null, 'sessions');
    // Seconde phase : aucun nouveau rejeu ne démarre ; ceux en cours finissent, remise en état comprise.
    startDrain();
    try {
      await restartBenchDrained(force, idleMs);
    } finally {
      endDrain();
    }
  } finally {
    endDrain(restartFile());
  }
}

/** Ce que la relance attend : sessions d'enregistrement actives et rejeux en cours, nommés. */
export function restartWaitLine(sessions: { session: string; journey: string; agent: string; steps: number }[], runs: { id: number; journey: string; project: string }[]): string {
  return [
    sessions.length ? `sessions d'enregistrement : ${sessions.map((s) => `${s.session} (${s.journey}, ${s.agent}, ${s.steps} pas)`).join(', ')}` : '',
    runs.length ? `rejeux en cours : ${runs.map((r) => `${r.journey} (${r.project}, rejeu ${r.id})`).join(', ')}` : '',
  ].filter(Boolean).join(' ; ');
}

/** Sessions d'enregistrement actives et rejeux en cours, de tout le banc ou d'un projet. */
async function busyWork(pool: ReturnType<typeof connect>, idleMs: number, project: string | null) {
  const { rows } = await pool.query('select sessions from bench_state where id = 1');
  const open = activeSessions((rows[0]?.sessions ?? []).filter((s: { project?: string }) => project === null || s.project === project), Date.now(), idleMs);
  const runs = await all<{ id: number; journey: string; project: string }>(
    pool,
    `select r.id, j.name as journey, p.name as project from run r join journey j on j.id = r.journey_id join project p on p.id = r.project_id
      where r.finished_at is null and ($1::text is null or p.name = $1) order by r.id`,
    [project],
  );
  return { open, runs };
}

/** Attend la fin des sessions et rejeux en cours (d'un projet, ou de tout le banc), en disant ce qu'il attend. */
async function waitIdle(what: string, idleMs: number, project: string | null, only: 'sessions' | 'runs' | 'both' = 'both') {
  const pool = connect('bench_reader', 1);
  try {
    let said = '';
    for (;;) {
      const busy = await busyWork(pool, idleMs, project);
      const open = only === 'runs' ? [] : busy.open;
      const runs = only === 'sessions' ? [] : busy.runs;
      if (!open.length && !runs.length) break;
      const line = restartWaitLine(open, runs);
      if (line !== said) console.log(`${what} en attente de la fin des ${line} ; --force relance sans attendre`);
      said = line;
      await new Promise((r) => setTimeout(r, 1000));
    }
  } finally {
    await pool.end();
  }
}

async function restartBenchDrained(force: boolean, idleMs: number) {
  if (!force && alive('bench')) await waitIdle('relance', idleMs, null, 'runs');
  const t0 = Date.now();
  const stoppedAt = new Date();
  const before = alive('bench');
  const screenBefore = alive('screen');
  const downBefore = await appsDown();
  // Un banc qui se joint à une application déjà en marche ne mesure plus ses lignes : elle redémarre avec lui, sauf quand
  // son porteur de mesure tient la session et que ni son lancement ni le code du porteur n'ont changé.
  const running = (await registered()).flatMap((p) => (p.contract && measuredFromStart(p.contract) && alive(appRunName(p.name)) ? [p.contract] : []));
  const kept = running.filter((c) => {
    const run = holderRun(c.name);
    return Boolean(run && run.appPrint === appPrint(c) && run.holderPrint === holderPrint());
  });
  const measured = running.filter((c) => !kept.includes(c));
  await stopProcess('screen');
  await stopProcess('bench');
  if (alive('bench')) throw new Error(`le processus du banc ${before} ne s'arrête pas`);
  // Rejeux coupés (relance forcée) : lus avant le banc neuf, pour qu'une application à état dans son processus soit
  // relancée avant qu'aucun rejeu ne la vise.
  const cut = await interruptedByRestart(stoppedAt, new Set(measured.map((c) => c.name)));
  const dirtied = runningApps(kept, cut);
  for (const c of [...measured, ...dirtied]) await stopApp(c.name);
  for (const c of dirtied) await stopProcess(holderRunName(c.name));
  await launchBench(serviceEnv());
  for (const c of [...measured, ...dirtied]) await startApp(c);
  launch('screen', process.execPath, [here, 'screen'], root, serviceEnv());
  if (!(await waitFor(screenUrl, undefined, 10000))) throw new Error(`l'écran de suivi ne répond pas : voir ${logOf('screen')}`);
  // L'API d'intégration tourne sur le code d'avant la relance : elle repart avec le banc.
  const apiBefore = alive('api');
  if (apiBefore) {
    await stopProcess('api');
    await startApi(serviceEnv());
  }
  const apps = [
    measured.length ? `applications relancées pour la mesure à la ligne : ${measured.map((c) => c.name).join(', ')}` : '',
    kept.length ? `gardées en marche, mesure tenue par leur porteur : ${kept.map((c) => c.name).join(', ')}` : '',
  ].filter(Boolean).join(' ; ') || 'applications inchangées';
  console.log(
    `banc relancé (processus ${before ?? 'absent'} → ${alive('bench')}), écran relancé (processus ${screenBefore ?? 'absent'} → ${alive('screen')}), ` +
      `${apiBefore ? `API relancée (processus ${apiBefore} → ${alive('api')})` : 'API arrêtée, non lancée'}, ${Date.now() - t0} ms ; base inchangée, ${apps}`,
  );
  const old = oldCodeLine(openCommands());
  if (old) console.log(old);
  // La commande rend la main quand le banc, les applications et l'écran répondent : rien à attendre après elle.
  const missing = await untilAnswering(restartAnswerMs, new Set(downBefore));
  if (downBefore.length) console.log(`déjà sans réponse avant la relance, non attendu : ${downBefore.join(', ')}`);
  if (missing.length) {
    console.log(`relance faite, pas encore prêt après ${Math.round(restartAnswerMs / 1000)} s : ${missing.join(' ; ')}`);
    process.exitCode = 2;
  } else console.log('banc prêt, applications et écran répondent');
  for (const c of dirtied) {
    // Application dont l'état vit dans le processus, qu'un rejeu coupé a pu modifier : relancée avec le banc.
    console.log(`${c.name} : état dans le processus, modifié par un rejeu coupé : relancée avec le banc`);
    for (const r of cut) if (r.project === c.name) r.line = interruptedLine(r, true);
  }
  for (const r of cut) console.log(r.line);
}

/** Attente bornée, après une relance, de ce qui doit répondre. */
const restartAnswerMs = 120000;

/** Applications qui ne répondent pas : celles déjà arrêtées avant une relance ne sont pas attendues après elle. */
async function appsDown(): Promise<string[]> {
  const down: string[] = [];
  for (const p of await registered()) if (p.contract && !(await appAnswers(p.contract))) down.push(p.name);
  return down;
}

/** Ce qui ne répond pas encore : banc, applications hors de `apart`, données de l'écran ; vide dès que tout répond, au plus timeoutMs. */
async function untilAnswering(timeoutMs: number, apart: ReadonlySet<string>): Promise<string[]> {
  let missing: string[] = [];
  await awaitBenchBack(async () => {
    missing = await notReady(apart);
    if (!(await responds(`${screenUrl}api/snapshot`))) missing.push("écran sans données");
    return !missing.length;
  }, timeoutMs, 300);
  return missing;
}

/** Commandes du banc ouvertes avant la relance (serveurs « ctb mcp » des agents, commandes en cours) : la relance ne les touche pas. */
function openCommands(): { pid: number; command: string }[] {
  try {
    return execFileSync('ps', ['-axo', 'pid=,command='], { encoding: 'utf8' })
      .split('\n')
      .map((line) => line.trim().match(/^(\d+)\s+(.*)$/))
      .flatMap((m) => (m ? [{ pid: Number(m[1]), command: m[2] ?? '' }] : []))
      .filter((p) => p.pid !== process.pid && p.pid !== process.ppid && commandOf(p.command, root) !== null);
  } catch {
    return [];
  }
}

/** Nom de la commande du banc que porte une ligne de processus (« mcp », « replay »…) ; null pour un autre processus ou un service relancé. */
export function commandOf(command: string, packageDir: string): string | null {
  const at = command.indexOf(packageDir + path.sep);
  if (at < 0) return null;
  const [file = '', name = ''] = command.slice(at + packageDir.length + 1).split(/\s+/);
  if (!/^(dist|bench)\/bin\/ctb\.(js|ts)$/.test(file)) return null;
  return name && name !== 'screen' && name !== 'restart-bench' ? name : null;
}

/** Ce que la relance laisse sur le code d'avant, nommé. */
export function oldCodeLine(open: { pid: number; command: string }[]): string {
  if (!open.length) return '';
  const named = open.map((p) => `${commandOf(p.command, root) ?? 'ctb'} (processus ${p.pid})`);
  return `non relancé, sur le code d'avant jusqu'à sa fermeture : ${named.join(', ')}`;
}

/** Applications gardées en marche à relancer : état dans le processus et rejeu coupé sans remise en état complète. */
export function runningApps(kept: Contract[], cut: { project: string; dirty: boolean }[]): Contract[] {
  return kept.filter((c) => c.start?.state === 'process' && cut.some((r) => r.project === c.name && r.dirty));
}

/** Rejeux coupés par cette relance : remise en état jouée, ou état de l'application peut-être modifié et sa reprise. */
async function interruptedByRestart(since: Date, restarted: Set<string>): Promise<{ id: number; journey: string; project: string; restored: { outcome: string }[] | null; dirty: boolean; line: string }[]> {
  const pool = connect('bench_reader', 1);
  try {
    const rows = await all<{ id: number; journey: string; project: string; restored: { outcome: string }[] | null }>(
      pool,
      `select r.id, j.name as journey, p.name as project,
              (select e.detail->'restored' from loop_event e where e.kind = 'replay-finished' and e.run_id = r.id order by e.id desc limit 1) as restored
         from run r join journey j on j.id = r.journey_id join project p on p.id = r.project_id
        where r.outcome = 'interrupted' and r.error = 'banc arrêté pendant le rejeu' and r.finished_at >= $1 order by r.id`,
      [since],
    );
    return rows.map((r) => ({ ...r, dirty: !restarted.has(r.project) && !restoredFully(r.restored), line: interruptedLine(r, restarted.has(r.project)) }));
  } finally {
    await pool.end();
  }
}

const restoredFully = (restored: { outcome: string }[] | null) => Boolean(restored?.length && restored.every((x) => x.outcome === 'done'));

export function interruptedLine(r: { id: number; journey: string; project: string; restored: { outcome: string }[] | null }, appRestarted: boolean): string {
  const head = `rejeu interrompu : ${r.journey} (${r.project}, rejeu ${r.id})`;
  if (appRestarted) return `${head} ; application relancée avec le banc`;
  if (restoredFully(r.restored)) return `${head} ; remise en état jouée`;
  return `${head} ; état de l'application peut-être modifié ; reprise : ctb app restart ${r.project}`;
}

/**
 * Application que le banc mesure depuis son premier code : lancée par lui, couverture serveur par l'inspecteur, processus
 * qui attend l'inspecteur (--inspect-wait, --inspect-brk). Le banc la redémarre quand il se relance.
 */
export function measuredFromStart(contract: Pick<Contract, 'start' | 'coverage'>): boolean {
  return Boolean(contract.start && contract.coverage?.server && contract.start.command.some((a) => /^--inspect-(wait|brk)\b/.test(a)));
}

async function responds(url: string, init?: RequestInit): Promise<boolean> {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(1500), ...init });
    return res.status < 500;
  } catch {
    return false;
  }
}

/** Réponse d'une application ; un site externe n'est relu qu'à la cadence de sa présence. */
async function appAnswers(contract: Contract): Promise<boolean> {
  const url = contract.baseUrl + contract.health;
  if (!contract.site) return responds(url);
  if (presenceDue(contract.name)) notePresence(contract.name, await responds(url, { signal: AbortSignal.timeout(siteAnswerMs) }));
  return lastPresence(contract.name);
}

/** Attente de la réponse d'un site externe, en ms. */
const siteAnswerMs = 10_000;

/** Ce qui manque pour que le banc et les applications soient prêts ; vide quand tout répond. */
async function notReady(apart: ReadonlySet<string> = new Set()): Promise<string[]> {
  if (!clusterRunning()) return ['base arrêtée'];
  const probe = await probeBench(benchUrl);
  const out: string[] = [];
  if (probe.state === 'down') out.push('banc sans réponse');
  else if (probe.state === 'up' && !probe.readiness.ready) out.push(`banc pas prêt : ${probe.readiness.reason}`);
  for (const p of await registered()) {
    if (p.contract && !apart.has(p.name) && !(await appAnswers(p.contract))) out.push(`${p.name} ne répond pas sur ${p.contract.health}`);
  }
  // Une application qui répond encore peut être en plein redémarrage côté banc : l'état publié par le banc le dit.
  if (probe.state === 'up') out.push(...appsNotReady((await publishedProjects()).filter((p) => !apart.has(p.project))).filter((line) => !out.some((o) => o.startsWith(line.split(' : ')[0] + ' '))));
  return out;
}

/** État des projets publié par le banc en marche (bench_state) ; vide s'il n'est pas lisible. */
async function publishedProjects(): Promise<{ project: string; phase?: string; since?: string; app?: { reachable?: boolean } }[]> {
  const pool = connect('bench_reader', 1);
  try {
    return (await pool.query<{ projects: any[] }>('select projects from bench_state where id = 1')).rows[0]?.projects ?? [];
  } catch {
    return [];
  } finally {
    await pool.end().catch(() => {});
  }
}

/** ctb status --wait-ready : rend la main quand banc et applications répondent, au plus --timeout secondes (120 par défaut). */
async function waitReady(timeoutS: number): Promise<boolean> {
  const t0 = Date.now();
  let said = '';
  const ready = await awaitBenchBack(async () => {
    const missing = await notReady();
    const line = missing.join(' ; ');
    if (line && line !== said) console.error(`en attente : ${line}`);
    said = line;
    return !missing.length;
  }, timeoutS * 1000, 500);
  console.error(ready ? `prêt après ${Math.round((Date.now() - t0) / 1000)} s` : `toujours pas prêt après ${timeoutS} s : ${said}`);
  return ready;
}

async function status() {
  const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: { 'wait-ready': { type: 'boolean' }, timeout: { type: 'string' }, json: { type: 'boolean' } } });
  if (positionals.length > 1) throw new UsageError('Usage : ctb status [<projet>] [--json]');
  if (positionals.length) {
    const r = await callTool('project_status', { project: positionals[0] });
    if (values.json) return print(r);
    for (const line of statusText(r)) console.log(line);
    if (r.failing.length) process.exitCode = 1;
    return;
  }
  const timeoutS = values.timeout === undefined ? 120 : Number(values.timeout);
  if (!(timeoutS > 0)) throw new UsageError('--timeout <secondes> : nombre positif');
  const waited = values['wait-ready'] ? await waitReady(timeoutS) : true;
  const db = clusterRunning();
  const benchUp = Boolean(alive('bench'));
  const probe = benchUp ? await probeBench(benchUrl) : ({ state: 'down' } as const);
  const benchResponds = probe.state !== 'down';
  const say = (up: boolean, ok: boolean, what: string) => (!up ? 'arrêté' : ok ? 'en marche' : `processus présent, ${what} ne répond pas`);
  const expected = expectedSchema(listMigrations());
  console.log(`version      ${version}, schéma attendu ${expected}`);
  console.log(`état         ${stateDir}`);
  console.log(`base         ${db ? 'en marche' : 'arrêtée'}`);
  if (probe.state === 'up') {
    const r = probe.readiness;
    console.log(`banc         ${r.ready ? 'prêt' : `en marche, pas prêt : ${r.reason}`} ; version ${probe.health.version}, schéma ${probe.health.schema ?? 'non versionné'}, processus ${probe.health.pid}`);
    if (!r.ready) process.exitCode = 2;
    const recorded = path.join(runDir, 'bench.config.json');
    if (fs.existsSync(recorded)) {
      const file = JSON.parse(fs.readFileSync(recorded, 'utf8')) as { config: Record<string, unknown>; build?: BuildStamp };
      for (const l of stampLines(file.build, stampOf(root))) console.log(l);
      const running = file.config;
      const mine = flatConfig(benchConfig.config);
      const differ = Object.keys(mine).filter((k) => JSON.stringify(running[k] ?? null) !== JSON.stringify(mine[k]));
      if (differ.length) console.log(`configuration du banc en marche différente de celle de la commande : ${differ.map((k) => `${k} ${running[k]} ≠ ${mine[k]}`).join(', ')}`);
    }
  } else if (probe.state === 'legacy') console.log('banc         en marche, sans route de santé (lancé avant cette version)');
  else console.log(`banc         ${say(benchUp, false, 'GET /health')}`);
  for (const p of await registered()) {
    if (!p.contract) {
      console.log(`${p.name.padEnd(12)} ${p.error}`);
      continue;
    }
    const appUp = p.contract.start ? Boolean(alive(appRunName(p.name))) : false;
    const appResponds = await appAnswers(p.contract);
    const { line, unhealthy } = projectStatus(p.contract, appUp, appResponds);
    console.log(line);
    const held = holderLine(p.contract, appUp, holderRun(p.name), holderPrint());
    if (held) console.log(`             ${held}`);
    for (const repoLine of await repositoryLines(p.contract)) console.log(`             ${repoLine}`);
    if (unhealthy) process.exitCode = 2;
  }
  const apiUp = Boolean(alive('api'));
  const apiResponds = apiUp && (await responds(`${apiUrl}/health`));
  console.log(`api          ${say(apiUp, apiResponds, 'GET /api/v1/health')}, ${apiUrl}`);
  if (apiOffMachine()) console.log(`             ${apiOffMachineNote}`);
  if (apiUp && !apiResponds) process.exitCode = 2;
  const screenUp = Boolean(alive('screen'));
  const screenResponds = screenUp && (await responds(screenUrl));
  console.log(`écran        ${say(screenUp, screenResponds, 'la page')}${screenResponds ? `, ${screenUrl}` : ''}`);
  if (db) {
    const pool = connect('bench_reader', 1);
    try {
      const { rows } = await pool.query('select phase, phase_since, active_runs, app_reachable, updated_at, projects from bench_state where id = 1');
      const st = rows[0];
      if (st) {
        console.log(`phase        ${st.phase} depuis ${new Date(st.phase_since).toLocaleTimeString('fr-FR')}`);
        for (const p of st.projects ?? []) if (p.app?.coverage) console.log(`couverture   ${p.project} : ${p.app.coverage}`);
        for (const p of st.projects ?? []) if (p.app?.broken) console.log(brokenLine(p.project, p.app));
        for (const p of st.projects ?? []) {
          const server = Object.entries(p.serverLoaded?.unmapped ?? {});
          const browser: { url: string; reason: string }[] = p.unmappedBrowser ?? [];
          if (!server.length && !browser.length) continue;
          console.log(`couverture   ${p.project} : ${server.length + browser.length} script${server.length + browser.length > 1 ? 's' : ''} aux lignes non rattachables, sans taux (ctb coverage --project ${p.project})`);
          for (const x of browser) console.log(`             navigateur ${x.url} : ${x.reason}`);
          for (const [file, reason] of server) console.log(`             serveur ${file} : ${reason}`);
        }
        for (const r of st.active_runs) console.log(`rejeu        ${r.run} ${r.project ? `${r.project} ` : ''}${r.journey} (${r.trigger}), pas ${r.step}, depuis ${Math.round((Date.now() - new Date(r.startedAt).getTime()) / 1000)} s`);
      }
      const judged = await listJudgments(pool, { states: pendingStates });
      for (const name of new Set(judged.map((g) => g.project))) console.log(`jugements    ${name} : ${openText(openJudgments(judged.filter((g) => g.project === name)))}`);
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
  if (!waited) process.exitCode = 2;
}

/** ctb --version : version du banc, schéma attendu, schéma de la base quand elle est en marche. */
async function versionCommand() {
  const known = listMigrations();
  const expected = expectedSchema(known);
  console.log(`continuous-test-bench ${version}`);
  console.log(`schéma attendu      ${expected} (${known.at(-1)?.name ?? 'aucune migration'})`);
  if (configFault) {
    console.log('schéma de la base   non lu : configuration du banc fautive');
    console.error(configFault.message);
    process.exitCode = 1;
  } else if (clusterRunning()) {
    const pool = connect('bench_reader', 1);
    try {
      const v = await schemaVersion(pool);
      console.log(`schéma de la base   ${v ?? 'non versionné (base antérieure aux migrations)'}`);
    } catch (error) {
      console.log(`schéma de la base   illisible : ${(error as Error).message}`);
    } finally {
      await pool.end();
    }
  } else console.log('schéma de la base   base arrêtée');
}

/** ctb config : chaque clé, sa valeur et son origine ; ctb config check … vérifie des projets. */
async function configCommand() {
  if (rest[0] === 'check') return delegate('config-check', rest.slice(1));
  if (configFault) {
    console.error(configFault.message);
    process.exitCode = 78;
    return;
  }
  console.log(`fichier : ${benchConfig.file ?? 'aucun'}`);
  for (const line of describeConfig(benchConfig)) console.log(line);
  if (apiOffMachine()) console.log(apiOffMachineNote);
}

/** Sites externes inscrits, joignables ou non. */
async function siteChecks(): Promise<Check[]> {
  const sites = (await registered()).flatMap((p) => (p.contract?.site ? [p.contract] : []));
  return Promise.all(sites.map(async (site) => ({ name: `site externe ${site.name}`, ok: await appAnswers(site), required: false, detail: site.baseUrl + site.health })));
}

/** ctb doctor : prérequis présents et absents. */
async function doctorCommand() {
  const checks = [...(await doctor()), ...(await siteChecks())];
  for (const c of checks) console.log(`${c.ok ? 'présent' : c.required ? 'ABSENT ' : 'absent '}  ${c.name.padEnd(42)} ${c.detail}${!c.ok && !c.required ? ' (facultatif)' : ''}`);
  if (checks.some((c) => c.required && !c.ok)) process.exitCode = 1;
}

async function readStdin(): Promise<string> {
  if (process.stdin.isTTY) return '';
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

/** Attente maximale du retour du banc par une commande tombée pendant une relance. */
const relaunchWaitMs = 120000;
const benchReady = async () => {
  const p = await probeBench(benchUrl);
  return p.state === 'legacy' || (p.state === 'up' && p.readiness.ready);
};

/** Client MCP connecté au banc ; une connexion impossible devient NotSent. */
async function benchClient(): Promise<Client> {
  const client = new Client({ name: 'ctb-cli', version: '0.1.0' });
  try {
    await client.connect(new StreamableHTTPClientTransport(new URL(`${benchUrl}/mcp`)));
  } catch (error) {
    throw new NotSent((error as Error).message, { cause: error });
  }
  return client;
}

/** Appel d'outil à travers une relance du banc (bench/src/relaunch.ts). */
const throughRelaunch = <T>(name: string, args: Record<string, unknown>, call: () => Promise<T>) =>
  relaunch.throughRelaunch(name, args, call, { ready: benchReady, waitMs: relaunchWaitMs, say: (line) => console.error(line), refuse: (m) => new UsageError(m) });

/** Appelle un outil du banc et rend son JSON ; une erreur d'outil devient l'erreur de la commande. */
async function callTool(name: string, args: Record<string, unknown>, timeout = 180000): Promise<any> {
  return throughRelaunch(name, args, async () => {
    const client = await benchClient();
    try {
      const result: any = await client.callTool({ name, arguments: args }, undefined, { timeout });
      const text = (result.content || []).map((c: any) => c.text).join('\n');
      if (result.isError) throw new UsageError(text);
      return JSON.parse(text);
    } finally {
      await client.close();
    }
  });
}

async function query() {
  const sqlText = (rest.join(' ') || (await readStdin())).trim();
  if (!sqlText) throw new UsageError("Usage : ctb query \"select …\" ou ctb query <<'SQL' … SQL");
  console.log(JSON.stringify(await callTool('query', { sql: sqlText }), null, 1));
}

/** Base du banc, le temps d'une commande. */
async function withPool<T>(fn: (pool: ReturnType<typeof connect>) => Promise<T>): Promise<T> {
  const pool = connect('bench', 2);
  try {
    return await fn(pool);
  } finally {
    await pool.end();
  }
}

async function productCommand() {
  const [verb, target, ...extra] = rest;
  if (!target || extra.length || !['add', 'remove'].includes(verb)) {
    throw new UsageError('Usage : ctb product add <fichier> | remove <nom>');
  }
  if (verb === 'remove') {
    await withPool((db) => retireProduct(db, target));
    console.log(`Produit retiré · ${target}`);
    return;
  }
  const file = path.resolve(target);
  let spec: ReturnType<typeof loadProductSpec>;
  try {
    spec = loadProductSpec(file);
  } catch (error) {
    if (!(error instanceof z.ZodError)) throw error;
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    const valueAt = (keys: readonly PropertyKey[]) => keys.reduce<any>((at, k) => (at && typeof at === 'object' ? at[k as any] : undefined), raw);
    const relative = path.relative(process.cwd(), file);
    const shown = relative && !relative.startsWith('..') ? relative : file;
    const faults = error.issues.flatMap((issue) => {
      const value = valueAt(issue.path);
      return zodFaults(shown, raw, new z.ZodError([issue])).map((f) => `${f.key} : ${f.message}${typeof value === 'string' ? ` (« ${value} »)` : ''}`);
    });
    throw new UsageError(`Produit fautif : ${shown} : ${faults.join(' ; ')}.`);
  }
  const repository = execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd: path.dirname(file), encoding: 'utf8' }).trim();
  projectionDir(repository, spec.projection);
  await withPool((db) => registerProduct(db, spec, repository));
  console.log(`Produit inscrit · ${spec.name}`);
}

/** Résultat du dernier rejeu d'un parcours, en clair. */
function lastReplayText(j: any): string {
  if (!j.reference) return 'sans référence';
  if (!j.replays) return 'jamais rejoué';
  return `${j.replays} rejeu${j.replays > 1 ? 'x' : ''}, ${j.clean_share ?? 0} % propres`;
}

async function journeysCommand() {
  const { values } = parseArgs({ args: rest, options: { product: { type: 'string' }, project: { type: 'string' }, json: { type: 'boolean' } } });
  const { products } = await callTool('journeys', { product: values.product, project: values.project });
  if (values.json) return print({ products });
  if (!products.length) return console.log('Aucun produit inscrit');
  for (const product of products) {
    console.log(product.label);
    if (!product.units.length) console.log('  aucun parcours');
    for (const unit of product.units) {
      console.log(`\n  ${unit.label}`);
      const nominal = unit.journeys.filter((j: any) => j.nature === 'nominal');
      const other = unit.journeys.filter((j: any) => j.nature !== 'nominal');
      if (nominal.length) console.log('    Parcours nominaux');
      for (const j of nominal) {
        console.log(`      ${j.intent}`);
        console.log(`        ${j.name} · ${j.project} · ${lastReplayText(j)}${concurrencyNote(j)}`);
        for (const step of j.walkthrough) console.log(`        ${step.ordinal}. ${step.label ?? step.action}${step.label && step.account ? ` · compte ${step.account}` : ''}${step.screen ? ' · écran' : ''}`);
      }
      if (other.length) console.log('    Autres parcours');
      for (const j of other) console.log(`      ${j.name} · ${j.project} · ${j.intent ?? j.title} · ${lastReplayText(j)}${concurrencyNote(j)}`);
      for (const proposal of unit.pendingProposals) console.log(`    ${proposal.journey_name} · proposition ${proposal.id} en attente`);
    }
  }
}

/** Concurrence d'un parcours dans ctb journeys : rien pour un parcours parallèle. */
function concurrencyNote(j: any): string {
  const c = concurrency.concurrencyOf(j);
  return c.exclusive || c.group ? ` · ${concurrency.concurrencyText(c)}` : '';
}

/** Lit ou pose la concurrence d'un parcours existant : exclusif, groupe d'état nommé ou parallèle. */
const concurrencyUsage = 'Usage : ctb concurrency <parcours> [--project <nom>] [--exclusive | --group <nom> | --parallel --by "<nom>"] [--json] ; options dans n\'importe quel ordre';

/** Option refusée par parseArgs, nommée en français ; l'erreur telle quelle sinon. */
export function argsFault(error: unknown): string {
  const e = error as { code?: string; message?: string };
  const option = /'([^']+)'/.exec(e.message ?? '')?.[1];
  if (e.code === 'ERR_PARSE_ARGS_UNKNOWN_OPTION') return `Option inconnue : ${option ?? e.message}.`;
  if (e.code === 'ERR_PARSE_ARGS_INVALID_OPTION_VALUE') return `Option ${option ?? ''} : valeur attendue ou en trop.`;
  return e.message ?? String(error);
}

/** Arguments de ctb concurrency, dans n'importe quel ordre ; une écriture exige --by. */
export function concurrencyArgs(args: string[]) {
  let parsed;
  try {
    parsed = parseArgs({
      args,
      allowPositionals: true,
      options: { project: { type: 'string' }, exclusive: { type: 'boolean' }, group: { type: 'string' }, parallel: { type: 'boolean' }, by: { type: 'string' }, json: { type: 'boolean' } },
    });
  } catch (e) {
    throw new UsageError(`${argsFault(e)} ${concurrencyUsage}`);
  }
  const { values, positionals } = parsed;
  const chosen = [values.exclusive, values.group !== undefined, values.parallel].filter(Boolean).length;
  if (positionals.length !== 1) throw new UsageError(`${positionals.length ? `Un seul parcours, reçu ${positionals.join(', ')}.` : 'Parcours manquant.'} ${concurrencyUsage}`);
  if (chosen > 1) throw new UsageError(`Une seule de --exclusive, --group, --parallel. ${concurrencyUsage}`);
  if (chosen === 1 && !values.by?.trim()) throw new UsageError(`--by "<nom>" obligatoire pour changer la concurrence : il nomme qui la change. ${concurrencyUsage}`);
  return { values, journey: positionals[0]! };
}

async function concurrencyCommand() {
  const { values, journey } = concurrencyArgs(rest);
  const positionals = [journey];
  const chosen = [values.exclusive, values.group !== undefined, values.parallel].filter(Boolean).length;
  const p0 = values.project ? await pickProject(values.project) : null;
  const name = await withPool((pool) => resolveJourneyName(pool, positionals[0], p0?.id ?? null));
  const p = p0 ?? (await withPool((pool) => one<{ id: number; name: string }>(pool, 'select x.id, x.name from journey j join project x on x.id = j.project_id where j.name = $1', [name])));
  if (!p) throw new UsageError(`Parcours inconnu : ${name}.`);
  const result = await withPool(async (pool) => {
    const set = chosen
      ? await concurrency.applyConcurrency(pool, p, name, { exclusive: Boolean(values.exclusive), group: values.group ?? null }, values.by!, 'cli')
      : await concurrency.readConcurrency(pool, p, name);
    const def = await one<{ actions: unknown[] }>(pool, "select definition->'actions' as actions from journey where project_id = $1 and name = $2", [p.id, name]);
    const others = [...new Set((def?.actions ?? []).flatMap((x) => asAccountOf(x) ?? []))];
    return { ...set, ...(await fileView(pool, p.id, name, set)), ...(others.length ? { otherAccounts: others } : {}) };
  });
  if (values.json) return print(result);
  console.log(`${name} · ${p.name} · ${result.text} · dans le fichier du produit : ${JSON.stringify(result.declaration)}`);
  if (result.diverges) console.log(`Fichier du produit ${result.file} : ${result.inFile ? JSON.stringify(result.inFile) : 'aucune déclaration'} ; pour qu'il porte celle de la base : ${result.fileLine}`);
  if (result.otherAccounts) {
    console.log(`Pas joués sous ${result.otherAccounts.join(', ')} : ces comptes agissent aussi ; un groupe { "group": "<nom>" } partagé avec les parcours de ${result.otherAccounts.join(', ')} qui touchent la même donnée les sérialise.`);
  }
}

/** Suspend, reprend ou lit les rejeux sur changement d'un projet. */
async function watchCommand() {
  const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: { minutes: { type: 'string' }, by: { type: 'string' }, json: { type: 'boolean' } } });
  const [action, project] = positionals.length === 1 && !['pause', 'resume'].includes(positionals[0]) ? ['read', positionals[0]] : [positionals[0] ?? 'read', positionals[1]];
  const minutes = values.minutes === undefined ? undefined : Number(values.minutes);
  if (!['pause', 'resume', 'read'].includes(action) || positionals.length > 2 || (minutes !== undefined && !(minutes > 0)) || (minutes !== undefined && action !== 'pause')) {
    throw new UsageError('Usage : ctb watch [pause | resume] [<projet>] [--minutes <n>] [--by "<nom>"] [--json]');
  }
  const r = await callTool('watch_pause', { action, ...(project ? { project } : {}), ...(minutes ? { minutes } : {}), ...(values.by ? { by: values.by } : {}) });
  if (values.json) return print(r);
  if (action === 'resume') console.log(r.resumed ? `${r.project} : rejeux sur changement repris${r.queued ? ` ; ${r.queued} fichier${r.queued > 1 ? 's' : ''} changé${r.queued > 1 ? 's' : ''} rejoué${r.queued > 1 ? 's' : ''} maintenant` : ''}` : `${r.project} : rejeux sur changement déjà actifs`);
  else console.log(pauseText(r.project, r));
  if (action === 'pause' && r.running) console.log(`${r.project} : un changement en cours de traitement finit ses rejeux`);
}

/** Lit ou pose la remise en état d'un parcours : ses derniers pas toujours joués. */
async function restoreCommand() {
  const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: { project: { type: 'string' }, last: { type: 'string' }, by: { type: 'string' }, json: { type: 'boolean' } } });
  if (positionals.length !== 1 || (values.last !== undefined && (!/^\d+$/.test(values.last) || !values.by))) {
    throw new UsageError('Usage : ctb restore <parcours> [--project <nom>] [--last <n> --by "<nom>"] [--json] ; --last 0 retire la remise en état');
  }
  const p0 = values.project ? await pickProject(values.project) : null;
  const name = await withPool((pool) => resolveJourneyName(pool, positionals[0], p0?.id ?? null));
  const p = p0 ?? (await withPool((pool) => one<{ id: number; name: string }>(pool, 'select x.id, x.name from journey j join project x on x.id = j.project_id where j.name = $1', [name])));
  if (!p) throw new UsageError(`Parcours inconnu : ${name}.`);
  const result = await withPool((pool) => (values.last === undefined ? readRestore(pool, p, name) : setRestore(pool, p, name, Number(values.last), values.by!)));
  if (values.json) return print(result);
  console.log(`${name} · ${p.name} · ${result.text}`);
}

/** Lecture d'un parcours pour ctb journey : description, pas, remise en état, concurrence, dernier rejeu propre. */
export type JourneyView = {
  name: string;
  project: string;
  title: string | null;
  reading: description.JourneyReading;
  restoreFrom: number | null;
  concurrency: string;
  lastClean: { run: number; at: string | null } | null;
};

/** Texte de ctb journey : en tête le parcours et sa description, puis un pas par ligne, la remise en état marquée. */
export function journeyViewText(v: JourneyView): string[] {
  return [
    `${v.name} · ${v.project} · ${v.reading.nature === 'nominal' ? 'parcours nominal' : 'autre parcours'}`,
    ...(v.reading.intent ?? v.title ? [`  ${v.reading.intent ?? v.title}`] : []),
    ...v.reading.walkthrough.map((step) =>
      `  ${step.ordinal}. ${step.label ?? step.action}${step.label ? ` (${step.action})` : step.account ? ` · compte ${step.account}` : ''}${v.restoreFrom !== null && step.ordinal >= v.restoreFrom ? ' · remise en état' : ''}`),
    `  concurrence : ${v.concurrency}`,
    `  ${v.lastClean ? `dernier rejeu propre : ${v.lastClean.run}${v.lastClean.at ? `, ${v.lastClean.at}` : ''}` : 'aucun rejeu propre de la référence active'}`,
  ];
}

/** Texte de la référence active d'un parcours. */
async function journeyCommand() {
  const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: { project: { type: 'string' }, json: { type: 'boolean' } } });
  if (positionals.length !== 1) throw new UsageError('Usage : ctb journey <parcours[@compte]> [--project <nom>] [--json]');
  const chosen = values.project ? await pickProject(values.project) : null;
  const name = await withPool((pool) => resolveJourneyName(pool, positionals[0], chosen?.id ?? null));
  const p = chosen ?? (await withPool((pool) => one<{ id: number; name: string }>(pool, 'select x.id, x.name from journey j join project x on x.id = j.project_id where j.name = $1', [name])));
  if (!p) throw new UsageError(`Parcours inconnu : ${name}.`);
  const view = await withPool(async (pool): Promise<JourneyView> => {
    const reading = await description.readingOf(pool, p.name, name);
    if (!reading) throw new UsageError(`Parcours inconnu dans ${p.name} : ${name}.`);
    const row = await one<{ title: string | null; definition: JourneyDefinition }>(pool, 'select title, definition from journey where id = $1', [reading.id]);
    const clean = await one<{ id: number; finished_at: Date | null }>(
      pool,
      `select r.id, r.finished_at from run r join reference f on f.id = r.reference_id and f.replaced_at is null
        where r.journey_id = $1 and r.outcome = 'clean' order by r.id desc limit 1`,
      [reading.id],
    );
    return {
      name,
      project: p.name,
      title: row?.title ?? null,
      reading,
      restoreFrom: row ? restoreFrom(row.definition) : null,
      concurrency: (await concurrency.readConcurrency(pool, p, name)).text,
      lastClean: clean ? { run: clean.id, at: clean.finished_at ? at(clean.finished_at) : null } : null,
    };
  });
  if (values.json) return print(view);
  for (const line of journeyViewText(view)) console.log(line);
}

/** Change la description d'un parcours : nature, phrase, libellés ; un --step absent garde le libellé courant. */
async function describeCommand() {
  const { values, positionals } = parseArgs({
    args: rest,
    allowPositionals: true,
    options: { project: { type: 'string' }, nature: { type: 'string' }, intent: { type: 'string' }, step: { type: 'string', multiple: true }, by: { type: 'string' }, json: { type: 'boolean' } },
  });
  if (positionals.length !== 1 || !values.nature || !values.by) {
    throw new UsageError('Usage : ctb describe <parcours[@compte]> [--project <nom>] --nature nominal|other [--intent "Pour …, l\'utilisateur …"] [--step "<n>=<libellé>"]… --by "<nom>"');
  }
  const chosen = values.project ? await pickProject(values.project) : null;
  const name = await withPool((pool) => resolveJourneyName(pool, positionals[0], chosen?.id ?? null));
  const p = chosen ?? (await withPool((pool) => one<{ id: number; name: string }>(pool, 'select x.id, x.name from journey j join project x on x.id = j.project_id where j.name = $1', [name])));
  if (!p) throw new UsageError(`Parcours inconnu : ${name}.`);
  const result = await withPool(async (pool) => {
    const current = await description.currentDescription(pool, p.id, name);
    if (!current) throw new UsageError(`Parcours inconnu dans ${p.name} : ${name}.`);
    const labels: (string | null)[] = Array.from({ length: current.steps }, (_, i) => current.step_labels[i] ?? null);
    for (const entry of values.step ?? []) {
      const m = /^(\d+)=(.*)$/s.exec(entry);
      if (!m || Number(m[1]) < 1 || Number(m[1]) > current.steps) throw new UsageError(`--step "<n>=<libellé>", n de 1 à ${current.steps} : ${entry}`);
      labels[Number(m[1]) - 1] = m[2];
    }
    await description.applyDescription(pool, p.id, name, { nature: values.nature, intent: values.intent, labels }, values.by!, 'cli');
    return description.readingOf(pool, p.name, name);
  });
  if (values.json) return print(result);
  console.log(`${name} · ${p.name} · ${result!.nature === 'nominal' ? 'parcours nominal' : 'autre parcours'}${result!.intent ? ` · ${result!.intent}` : ''}`);
  for (const step of result!.walkthrough) console.log(`  ${step.ordinal}. ${step.label ?? step.action}${step.label && step.account ? ` · compte ${step.account}` : ''}`);
}

/** Lignes du dépôt et de l'état des sources d'un projet, pour ctb status ; lecture seule. */
async function repositoryLines(contract: Contract): Promise<string[]> {
  let view: Awaited<ReturnType<typeof states.repositoryView>>;
  try {
    view = await states.repositoryView(contract);
  } catch (error) {
    return [`état des sources non nommé : ${(error as Error).message}`];
  }
  const state = `état ${view.state.slice(0, 12)}`;
  if (!view.repository) return [`sans dépôt Git ; ${state}`];
  const lines = [
    `dépôt ${view.remote ?? 'sans adresse distante'}, ${view.branch ? `branche ${view.branch}` : 'tête détachée'}, commit ${view.commit?.slice(0, 12) ?? 'aucun'}, ${view.clean ? 'dossier propre' : 'dossier modifié'} ; ${state}${view.headState ? ', celui du commit' : ''}`,
  ];
  if (view.untracked?.length) lines.push(states.untrackedNote(view.untracked));
  return lines;
}

const outcomeText: Record<string, string> = { accepted: 'acceptée', refused: 'refusée', error: 'en erreur', running: 'en cours' };
const at = (d: unknown) => (d ? new Date(d as string).toISOString().slice(0, 19).replace('T', ' ') : '');

/** Texte d'une lecture de commit pour un projet. */
function commitText(r: any, indent = ''): string[] {
  if (!r.found) return [`${indent}${r.project} · ${r.commit} : ${r.reason}`];
  const lines = [`${indent}${r.project} · commit ${r.commit.slice(0, 12)} · état ${r.state.slice(0, 12)} · ${r.seen ? 'état connu du banc' : 'état jamais vu par le banc'}`];
  const sub = indent + '  ';
  if (r.changes.length) lines.push(`${sub}changements : ${r.changes.map((c: any) => `${c.id} (${c.role === 'arrival' ? 'arrivée' : 'départ'}${c.operation ? `, ${c.operation.text}` : ''})`).join(', ')}`);
  if (r.runs.length) lines.push(`${sub}rejeux : ${r.runs.map((x: any) => `${x.id} ${x.journey} ${x.outcome}`).join(', ')}`);
  if (r.references.length) lines.push(`${sub}références : ${r.references.map((x: any) => `${x.id} ${x.journey}${x.active ? '' : ' (remplacée)'}`).join(', ')}`);
  if (r.baselines.length) lines.push(`${sub}baselines : ${r.baselines.map((b: any) => `${b.id} ${outcomeText[b.outcome] ?? b.outcome} (${b.product})`).join(', ')}`);
  if (r.nearest) {
    const n = r.nearest;
    const parts = [n.modified.length ? `modifiés ${n.modified.join(', ')}` : '', n.added.length ? `ajoutés ${n.added.join(', ')}` : '', n.removed.length ? `retirés ${n.removed.join(', ')}` : ''].filter(Boolean);
    lines.push(`${sub}état connu le plus proche ${n.state.slice(0, 12)} : ${parts.join(' ; ') || 'aucun fichier'}`);
    if (n.note) lines.push(`${sub}${n.note}`);
  }
  return lines;
}

async function commitCommand() {
  const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: { json: { type: 'boolean' } } });
  if (positionals.length !== 2) throw new UsageError('Usage : ctb commit <projet | produit> <commit> [--json]');
  const [target, rev] = positionals;
  if (!clusterRunning()) throw new UsageError('la base est arrêtée : ctb up démarre tout');
  const list = (await registered()).filter((p) => p.contract) as (Registered & { contract: Contract })[];
  const pool = connect('bench_reader', 2);
  try {
    const project = list.find((p) => p.name === target);
    if (project) {
      const r = await states.commitReading(pool, project, rev);
      return values.json ? print(r) : console.log(commitText(r).join('\n'));
    }
    const product = (await listProducts(pool)).find((p) => p.name === target);
    if (!product) throw new UsageError(`Ni projet ni produit : ${target}. Projets inscrits : ${list.map((p) => p.name).join(', ') || 'aucun'}.`);
    const members = product.projects.map((x) => list.find((p) => p.id === x.id));
    const missing = product.projects.filter((_, i) => !members[i]).map((x) => x.name);
    if (missing.length) throw new UsageError(`Projets du produit retirés ou au contrat illisible : ${missing.join(', ')}.`);
    const r = await states.productCommitReading(pool, product, members as (Registered & { contract: Contract })[], rev);
    if (values.json) return print(r);
    if (!r.found) return console.log(`${r.product} · ${r.commit} : ${r.reason}`);
    console.log(`${r.product} · commit ${r.commit.slice(0, 12)}`);
    for (const p of r.projects) console.log(commitText(p, '  ').join('\n'));
    console.log(r.baselines.length ? `baselines sur ces états : ${r.baselines.map((b) => `${b.id} ${outcomeText[b.outcome] ?? b.outcome}`).join(', ')}` : 'aucune baseline sur ces états');
  } finally {
    await pool.end();
  }
}

async function stateCommand() {
  const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: { json: { type: 'boolean' } } });
  if (positionals.length < 1 || positionals.length > 3) throw new UsageError('Usage : ctb state <projet> [état [autre état]] [--json]');
  const [name, state, other] = positionals;
  const p = await pickProject(name);
  if (!state) {
    const view = await states.repositoryView(p.contract);
    if (values.json) return print(view);
    console.log(`${p.name} · état ${view.state} (${view.algorithm})`);
    for (const line of await repositoryLines(p.contract)) console.log(line);
    return;
  }
  const pool = connect('bench_reader', 1);
  try {
    const r = await states.stateReading(pool, p, other ?? state, other ? state : undefined);
    if (!r) throw new UsageError(`État inconnu du projet ${p.name} : ${other ?? state}.`);
    if (values.json) return print(r);
    if ('files' in r && r.files) {
      console.log(`${p.name} · état ${r.state} (${r.algorithm}) · vu le ${at(r.firstSeenAt)}${r.repositoryCommit ? ` · gardé par ${r.repositoryCommit.slice(0, 12)}` : ''}`);
      for (const f of r.files) console.log(`  ${f.path}`);
    } else if ('against' in r && r.against) {
      if (!r.against.found) throw new UsageError(`État inconnu du projet ${p.name} : ${state}.`);
      const d = r as { modified?: string[]; added?: string[]; removed?: string[] };
      console.log(`${p.name} · de ${r.against.state.slice(0, 12)} à ${r.state.slice(0, 12)}`);
      for (const f of d.modified ?? []) console.log(`  modifié  ${f}`);
      for (const f of d.added ?? []) console.log(`  ajouté   ${f}`);
      for (const f of d.removed ?? []) console.log(`  retiré   ${f}`);
      if (!(d.modified?.length || d.added?.length || d.removed?.length)) console.log('  aucun fichier différent');
    }
    if (r.note) console.log(r.note);
  } finally {
    await pool.end();
  }
}

/** Versions attestées par une baseline, acceptée ou refusée : empreinte, processus, état et sources non suivies par Git. */
function versionLines(versions: { project: string; fingerprint: string; pid: number; state?: string; untracked?: string[] }[]): string[] {
  return versions.flatMap((v) => [
    `${v.project} · ${v.fingerprint} · PID ${v.pid}`,
    ...(v.state ? [`  état ${v.state}${v.untracked?.length ? ` · ${states.untrackedNote(v.untracked)}` : ''}`] : []),
  ]);
}

/** Demandeur enregistré d'une baseline lancée par la commande. */
const baselineRequester = 'ctb baseline (ligne de commande)';
const baselineOutcomes: Record<string, string> = { accepted: 'acceptée', refused: 'refusée', error: 'en erreur' };

async function baselineCommand() {
  if (rest.length !== 1) throw new UsageError('Usage : ctb baseline <produit>');
  const product = rest[0];
  const waitMs = placeWaitMs();
  const running = await withReader((pool) =>
    one<{ id: number; requested_by: string | null; started_at: Date }>(
      pool,
      'select b.id, b.requested_by, b.started_at from baseline b join product p on p.id = b.product_id where p.name = $1 and b.finished_at is null order by b.id desc limit 1',
      [product],
    ),
  ).catch(() => undefined);
  if (running && waitMs) console.error(`Baseline ${running.id} de ${product} en cours depuis ${at(running.started_at)}, demandée par ${running.requested_by ?? 'inconnu'} : en attente de sa fin, au plus ${Math.round(waitMs / 1000)} s (CTB_PLACE_WAIT_MS)`);
  const since = new Date();
  let result: any;
  try {
    result = await callTool('product_baseline', { product, by: baselineRequester, ...(waitMs ? { waitMs } : {}) }, 1_800_000 + waitMs);
  } catch (error) {
    // La baseline refusée ou en erreur garde sa ligne : son numéro et son issue précèdent la raison.
    const row = await withPool((pool) =>
      one<{ id: number; outcome: string | null }>(
        pool,
        `select b.id, b.outcome from baseline b join product p on p.id = b.product_id
          where p.name = $1 and b.requested_by = $2 and b.started_at >= $3 order by b.id desc limit 1`,
        [product, baselineRequester, since],
      ),
    ).catch(() => undefined);
    if (!row) throw error;
    const versions = await withPool((pool) => one<{ versions: any[] }>(pool, 'select versions from baseline where id = $1', [row.id])).catch(() => undefined);
    const lines = versionLines(versions?.versions ?? []);
    throw new UsageError([`Baseline ${row.id} ${baselineOutcomes[row.outcome ?? ''] ?? 'sans issue'} · ${product} : ${(error as Error).message}`, ...lines].join('\n'));
  }
  console.log(`Baseline ${result.baseline} acceptée · ${product}
${result.references} références propres · ${result.projected} parcours projetés
${result.projection}`);
  for (const line of versionLines(result.versions)) console.log(line);
  console.log(`Rejeux : ${result.runs.map((run: { run: number }) => run.run).join(', ')}`);
}

function print(value: unknown) {
  console.log(JSON.stringify(value, null, 2));
}

async function decide(decision: 'validated' | 'rejected') {
  const { values, positionals } = parseArgs({
    args: rest,
    allowPositionals: true,
    options: { by: { type: 'string' }, reason: { type: 'string' }, nature: { type: 'string' }, intent: { type: 'string' }, step: { type: 'string', multiple: true } },
  });
  const id = Number(positionals[0]);
  if (!id) throw new UsageError(`Usage : ctb ${decision === 'validated' ? 'validate' : 'reject'} <proposition> --by "<nom>" --reason "<raison>"${decision === 'validated' ? ' [--nature nominal|other] [--intent "…"] [--step "<n>=<libellé>"]…' : ''}`);
  // Description déclarée à la validation : libellés donnés par rang, les autres sans libellé.
  const labels: (string | null)[] | undefined = values.step?.length ? [] : undefined;
  for (const entry of values.step ?? []) {
    const m = /^(\d+)=(.*)$/s.exec(entry);
    if (!m || Number(m[1]) < 1) throw new UsageError(`--step "<n>=<libellé>", n à partir de 1 : ${entry}`);
    labels![Number(m[1]) - 1] = m[2];
  }
  const declared = { ...(values.nature !== undefined ? { nature: values.nature } : {}), ...(values.intent !== undefined ? { intent: values.intent } : {}), ...(labels ? { labels: Array.from(labels, (l) => l ?? null) } : {}) };
  print(await withPool((pool) => review.decide(pool, id, decision, values.by || '', values.reason || '', decision === 'validated' ? declared : {})));
}

async function withdrawProposal() {
  const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: { by: { type: 'string' } } });
  const id = Number(positionals[0]);
  if (!id || !values.by) throw new UsageError('Usage : ctb withdraw <proposition> --by "<nom de son proposant>"');
  print(await withPool((pool) => review.withdraw(pool, id, values.by!)));
}

/** Retire un parcours de son projet : sa référence active cesse de l'être, son historique reste en base. */
async function retireCommand() {
  const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: { project: { type: 'string' }, by: { type: 'string' }, reason: { type: 'string' }, json: { type: 'boolean' } } });
  if (positionals.length !== 1 || !values.by || !values.reason) throw new UsageError('Usage : ctb retire <parcours[@compte]> [--project <nom>] --by "<nom>" --reason "<raison>"');
  const res = await callTool('journey_retire', { journey: positionals[0], ...(values.project ? { project: values.project } : {}), agent: values.by, reason: values.reason });
  if (values.json) return print(res);
  console.log(`${res.journey} · ${res.project} : retiré (référence ${res.reference} désactivée).`);
}

const show = (v: unknown) => (v === null || v === undefined ? '(absent)' : typeof v === 'string' ? v : JSON.stringify(v));

const setAside = (i: { measure: string; value: string; asCompared: string; leftOut?: true }) => (i.leftOut ? `${i.measure} « ${i.value.trim()} » écartée de la comparaison` : `${i.measure} « ${i.value.trim()} » comparé comme « ${i.asCompared.trim()} »`);

/** Écrans d'une proposition, avant sa décision : un pas (--screen), ou tous dans un dossier (--screens). */
async function proposalScreensCommand(id: number, wanted: { screen?: string; screens?: string; out?: string; json?: boolean }) {
  if (!id) throw new UsageError('Usage : ctb proposal <id> --screen <pas> [--out <fichier.jpg>] | ctb proposal <id> --screens <dossier>');
  const { screens, ...head } = await withReader((db) => proposalScreens(db, id));
  const kept = wanted.screen === undefined ? screens : screens.filter((shot) => shot.step === Number(wanted.screen));
  if (!kept.length) throw new UsageError(`--screen <pas> : un pas parmi ${screens.map((shot) => shot.step).join(', ')}, reçu ${wanted.screen}.`);
  if (wanted.screens !== undefined) fs.mkdirSync(path.resolve(wanted.screens), { recursive: true });
  const files = kept.map(({ jpeg, ...shot }) => {
    const name = `ctb-proposition-${id}-pas-${shot.step}.jpg`;
    const file = path.resolve(wanted.screens === undefined ? (wanted.out ?? path.join(os.tmpdir(), name)) : path.join(wanted.screens, name));
    fs.writeFileSync(file, jpeg);
    return { ...shot, file };
  });
  if (wanted.json) return print({ ...head, screens: files });
  for (const shot of files) console.log(`${shot.file} · proposition ${id} · ${head.journey} · pas ${shot.step} · ${shot.label} · ${shot.width}×${shot.height}`);
}

async function proposal() {
  const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: { json: { type: 'boolean' }, full: { type: 'boolean' }, wait: { type: 'string' }, after: { type: 'string' }, screen: { type: 'string' }, screens: { type: 'string' }, out: { type: 'string' } } });
  const id = Number(positionals[0]);
  if (values.screen !== undefined || values.screens !== undefined) return proposalScreensCommand(id, values);
  const waitMs = values.wait !== undefined ? Number(values.wait) : undefined;
  if (waitMs !== undefined && !(waitMs >= 0)) throw new UsageError('--wait <ms> : attente maximale en millisecondes');
  if (!id && waitMs !== undefined) {
    const found: any = await withPool((pool) => review.awaitProposal(pool, values.after ? Number(values.after) : undefined, waitMs, Infinity));
    if (values.json) return print(found);
    if (!found.proposal) {
      console.log(found.note);
      process.exitCode = 3;
      return;
    }
    const p = found.proposal;
    return console.log(`${p.id}  ${p.project}  ${p.kind === 'reference' ? 'référence  ' : 'remplacement'}  ${p.journey}${p.run ? ` (exécution ${p.run})` : ''}  par ${p.proposedBy}  (attendue ${found.waitedMs} ms)`);
  }
  if (id && waitMs !== undefined) {
    const wait = await withPool((pool) => review.awaitDecision(pool, id, waitMs, Infinity));
    if (!values.json) console.log(wait.status === 'pending' ? `Toujours en attente après ${wait.waitedMs} ms.` : wait.status.startsWith('pending') ? `Toujours en attente, mais la référence comparée a été remplacée (après ${wait.waitedMs} ms).` : `Décision prise après ${wait.waitedMs} ms d'attente.`);
    if (wait.status.startsWith('pending')) process.exitCode = 3;
  }
  if (!id) {
    const pending = await withPool((pool) => review.pendingProposals(pool));
    if (values.json) return print(pending);
    if (!pending.length) return console.log('Aucune proposition en attente.');
    for (const p of pending as any[]) {
      console.log(`${p.id}  ${p.project}  ${p.kind === 'reference' ? 'référence  ' : 'remplacement'}  ${p.journey_name}${p.run_id ? ` (exécution ${p.run_id})` : ''}  par ${p.proposed_by}${p.compared_reference_replaced ? `  (compare à la référence ${p.compared_reference_replaced}, remplacée depuis)` : ''}`);
    }
    return;
  }
  if (!values.full) {
    const view: any = await callTool('proposal_read', { proposal: id, ...(values.json ? { allElements: true } : {}) });
    if (values.json) return print(view);
    return printProposalView(view);
  }
  const detail: any = await callTool('proposal_read', { proposal: id, detail: true });
  if (values.json) return print(detail);
  const p = detail.proposal;
  console.log(`Proposition ${p.id} : ${p.kind === 'reference' ? 'référence' : 'remplacement'} du parcours ${p.journey}${p.project ? ` (${p.project})` : ''}, état ${p.status}`);
  console.log(`Proposée par ${p.proposedBy} : ${p.reason}`);
  for (const line of descriptionLines(p.description)) console.log(line);
  if (p.account) console.log(`Compte : ${accountLine(p.account, p.login)}`);
  console.log(`Variables de cette exécution : ${Object.entries(detail.variables).map(([k, v]) => shownVariable(k, v)).join(', ') || 'aucune'}`);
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
  for (const line of proposalDisplayLines(detail, '--all')) console.log(line);
  console.log(`\nPas ${p.kind === 'reference' ? 'enregistrés' : 'observés, futurs pas de référence'} :`);
  for (const s of detail.steps) {
    if (s.status !== undefined) {
      console.log(`\n  ${s.step}. ${s.action}  (${s.durationMs} ms, trace ${s.traceId})`);
      printExchange(s);
      console.log(`     invariants globaux : ${typeof s.invariants === 'string' ? s.invariants : JSON.stringify(s.invariants)}`);
      for (const i of s.ignoredAtReplay) console.log(`     ignoré au rejeu : ${setAside(i)} (${i.rules.join(', ')})`);
      continue;
    }
    console.log(`\n  ${s.step}. ${s.action}  (${s.durationMs} ms, hauteur ${s.pageHeight}, trace ${s.traceId})`);
    console.log(`     ${s.url}`);
    for (const line of s.aria) console.log(`     ${line}`);
    console.log(`     réseau : ${s.network.join(' ; ') || 'aucune requête'}`);
    console.log(`     console : ${s.console.length ? s.console.join(' ; ') : 'aucune erreur'}`);
    console.log(`     invariants globaux : ${typeof s.invariants === 'string' ? s.invariants : JSON.stringify(s.invariants)}`);
    if (s.ignoredAtReplay.length) {
      console.log('     ignoré au rejeu (valeur remplacée avant comparaison, ou ligne écartée) :');
      for (const i of s.ignoredAtReplay) console.log(`       ${setAside(i)} (${i.rules.join(', ')})`);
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
  for (const line of manual.zoneLines(d, indent)) console.log(line);
}

/** Variable d'une vue : sa valeur, ou « masquée » pour une valeur sensible. */
const shownVariable = (k: string, v: unknown) => (v === `{{${k}}}` ? `\${${k}} masquée` : `\${${k}} = ${v}`);

/** Description déclarée d'une proposition de référence, confirmée par sa validation. */
function descriptionLines(d: { nature: string; intent: string | null; steps: (string | null)[] } | null | undefined): string[] {
  if (d === undefined) return [];
  if (d === null) return ['Aucune description déclarée : la description du parcours reste à la validation.'];
  const lines = [`Description déclarée, appliquée au parcours à la validation : ${d.nature === 'nominal' ? 'parcours nominal' : 'autre parcours'}${d.intent ? ` · ${d.intent}` : ''}`];
  d.steps.forEach((label, i) => label && lines.push(`  ${i + 1}. ${label}`));
  return lines;
}

function printProposalView(v: any) {
  const p = v.proposal;
  console.log(`Proposition ${p.id} : ${p.kind === 'reference' ? 'référence' : 'remplacement'} du parcours ${p.journey}${p.project ? ` (${p.project})` : ''}, état ${p.status}`);
  console.log(`Proposée par ${p.proposedBy} : ${p.reason}`);
  for (const line of descriptionLines(p.description)) console.log(line);
  if (p.account) console.log(`Compte : ${accountLine(p.account, p.login)}`);
  if (v.checks) {
    const c = v.checks;
    console.log(`Invariants sur les ${c.steps} pas : ${typeof c.invariants === 'string' ? c.invariants : c.invariants.map((x: any) => `pas ${x.step} ${x.measure} ${x.kind}`).join(' ; ')}`);
    console.log(`Console sur les ${c.steps} pas : ${typeof c.console === 'string' ? c.console : c.console.map((x: any) => `pas ${x.step} : ${x.messages.join(' | ')}`).join(' ; ')}`);
  }
  if (v.deviationCount !== undefined) console.log(`Écarts : ${v.deviationCount}, ${v.allExplained ? 'tous expliqués' : 'pas tous expliqués'}`);
  for (const line of proposalDisplayLines(v, '--full')) console.log(line);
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
  console.log(`Variables : ${Object.entries(v.variables).map(([k, x]) => shownVariable(k, x)).join(', ') || 'aucune'}`);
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
  for (const warning of v.ruleWarnings ?? []) console.log(`ATTENTION : ${warning}`);
  if (v.ignoredAtReplay.length) {
    console.log('\nIgnoré au rejeu (valeur remplacée avant comparaison, ou ligne écartée) :');
    for (const i of v.ignoredAtReplay) console.log(`  ${i.rule} : ${i.count} fois, pas ${i.steps.join(', ')} ; par exemple ${setAside(i.example)}`);
  }
  if (v.text) {
    console.log(`\nParcours en texte Hurl, tel qu'il se rejoue :\n\n${v.text}`);
    for (const s of v.steps) if (s.invariants) console.log(`pas ${s.step} ${s.action} : invariants globaux ${JSON.stringify(s.invariants)}`);
  } else console.log(`\nPas ${p.kind === 'reference' ? 'enregistrés' : 'observés, futurs pas de référence'}, chacun par ce qui change depuis le précédent :`);
  for (const s of v.text ? [] : v.steps) {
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
  const list: any[] = await withPool((pool) => feedbackRecords.listFeedback(pool, values.all ? {} : { status: 'ouvert' }));
  if (values.json) return print(list);
  if (!list.length) return console.log(values.all ? 'Aucun retour.' : 'Aucun retour ouvert.');
  for (const f of list) {
    const suite = !f.status ? '' : f.status === 'corrigé' ? `  corrigé par ${f.commit.slice(0, 7)} (${f.settled_by})` : f.status === 'non retenu' ? `  non retenu : ${f.reason} (${f.settled_by})` : '  ouvert';
    console.log(`${String(f.id).padStart(3)}  ${f.nature.padEnd(8)}  ${f.agent}${f.project ? `, ${f.project}` : ''}${f.about ? `, ${f.about}` : ''}${suite}`);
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
  print(await withPool((pool) => feedbackRecords.settleFeedback(pool, input)));
}

async function withdrawFeedback() {
  const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: { by: { type: 'string' } } });
  const id = Number(positionals[0]);
  if (!id || !values.by) throw new UsageError('Usage : ctb feedback-withdraw <retour> --by "<nom de son auteur>"');
  print(await withPool((pool) => feedbackRecords.withdrawFeedback(pool, { feedback: id, by: values.by! })));
}

async function mcpCall() {
  if (!rest[0] || rest[0] === '--list') {
    const client = await throughRelaunch('journeys', {}, () => benchClient());
    try {
      const { tools } = await client.listTools();
      for (const t of tools) console.log(`${t.name.padEnd(20)} ${t.description}`);
    } finally {
      await client.close();
    }
    return;
  }
  const timed = rest.includes('--time');
  const [tool, json] = rest.filter((a) => a !== '--time');
  const text = json === '-' ? await readStdin() : json;
  const args = text?.trim() ? JSON.parse(text) : {};
  const t0 = Date.now();
  const result: any = await throughRelaunch(tool, args, async () => {
    const client = await benchClient();
    try {
      return await client.callTool({ name: tool, arguments: args }, undefined, { timeout: 180000 });
    } finally {
      await client.close();
    }
  });
  for (const c of result.content || []) console.log(c.text);
  if (timed || process.stderr.isTTY) console.error(`(${tool} : ${Date.now() - t0} ms${result.isError ? ', erreur' : ''})`);
  if (result.isError) process.exitCode = 1;
}

async function screen() {
  const { startScreen } = await import('../src/screen.ts');
  const { url } = await startScreen();
  console.log(`écran de suivi : ${url}`);
}

/**
 * Rejeu par l'outil replay au nom de la commande : réponse de l'outil, ou refus du banc. Au plafond de rejeux, la demande
 * attend sa place dans la file du banc, au plus limits.placeWaitMs ; onWait dit l'attente et ce qui la cause.
 */
async function replayOnce(journey: string, project: string, options: { agent?: string; onWait?: (refusal: string, waitMs: number) => void } = {}): Promise<{ reply?: any; refused?: string; ms: number; waitedMs: number }> {
  const t0 = Date.now();
  const call = (waitMs = 0) => callTool('replay', { journey, project, agent: options.agent ?? manual.manualRequester, ...(waitMs ? { waitMs } : {}) }, 600000 + waitMs);
  const refusal = (error: unknown) => {
    if (!(error instanceof UsageError)) throw error;
    return error.message;
  };
  let first: string;
  try {
    return { reply: await call(), ms: Date.now() - t0, waitedMs: 0 };
  } catch (error) {
    first = refusal(error);
  }
  const waitMs = placeWaitMs();
  if (!manual.waitsForPlace(first) || !waitMs) return { refused: first, ms: Date.now() - t0, waitedMs: 0 };
  options.onWait?.(first, waitMs);
  try {
    const reply = await call(waitMs);
    const waitedMs: number = reply.placeWaitedMs ?? 0;
    return { reply, ms: Date.now() - t0 - waitedMs, waitedMs };
  } catch (error) {
    return { refused: refusal(error), ms: Date.now() - t0, waitedMs: Date.now() - t0 };
  }
}

/** Ligne d'attente d'une place de rejeu, sur la sortie d'erreur. */
const sayWaiting = (journey: string) => (refusal: string, waitMs: number) =>
  console.error(`${journey} : en attente d'une place de rejeu, au plus ${Math.round(waitMs / 1000)} s (CTB_PLACE_WAIT_MS) ; ${refusal}`);

/** ctb replay <parcours | parcours@compte> [--project <nom>] | --product <produit> ; rejoue par l'outil replay du banc. */
async function replayCommand() {
  const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: { project: { type: 'string' }, product: { type: 'string' }, json: { type: 'boolean' } } });
  if (values.product ? positionals.length || values.project : positionals.length !== 1) {
    throw new UsageError('Usage : ctb replay <parcours | parcours@compte> [--project <nom>] [--json] | ctb replay --product <produit> [--json]');
  }
  if (!clusterRunning()) throw new UsageError('la base est arrêtée : ctb up démarre tout');
  if (values.product) return replayProduct(values.product, Boolean(values.json));
  const journeys = await withReader((db) => manual.registeredJourneys(db));
  const inProject = values.project ? journeys.filter((j) => j.project === values.project) : journeys;
  if (values.project && !journeys.some((j) => j.project === values.project) && !(await registered()).some((p) => p.name === values.project)) {
    throw new UsageError(`Projet inconnu : ${values.project}. Projets inscrits : ${(await registered()).map((p) => p.name).join(', ') || 'aucun'}.`);
  }
  const found = manual.journeysNamed(positionals[0], inProject);
  if (!found.length) throw new UsageError(manual.unknownJourney(positionals[0], inProject, values.project));
  const names = [...new Set(found.map((j) => j.name))];
  if (names.length > 1) throw new UsageError(`Parcours ambigu : ${positionals[0]}. Précisez le compte : ${names.join(', ')}.`);
  if (found.length > 1) throw new UsageError(`Parcours ${names[0]} présent dans plusieurs projets : --project parmi ${found.map((j) => j.project).join(', ')}.`);
  const { project, name } = found[0];
  const r = await replayOnce(name, project, { onWait: values.json ? undefined : sayWaiting(name) });
  if (r.refused) throw new UsageError(`Rejeu refusé · ${name} · ${project} : ${r.refused}`);
  if (values.json) print(r.reply);
  else for (const line of manual.replayText(r.reply, project, r.ms)) console.log(line);
  if (r.reply.outcome !== 'clean') process.exitCode = 1;
}

/** Rejoue chaque parcours à référence active d'un produit en parallèle (sérialisé par @compte) ; au plafond, attend une place. */
async function replayProduct(name: string, json: boolean) {
  const product = (await withReader((db) => listProducts(db))).find((p) => p.name === name);
  if (!product) throw new UsageError(`Produit inconnu : ${name}.`);
  const journeys = await withReader((db) => manual.productJourneys(db, product.id));
  if (!journeys.length) throw new UsageError(`Aucun parcours à référence active dans le produit ${name}.`);
  const results: manual.ProductReplay[] = new Array(journeys.length);
  const indexed = journeys.map((j, idx) => ({ ...j, idx }));
  const concurrency = Math.max(1, parallelReplays());
  await runByAccount(
    indexed,
    concurrency,
    (j) => splitCouple(j.name).account,
    async (j) => {
      const r = await replayOnce(j.name, j.project, { onWait: json ? undefined : sayWaiting(j.name) });
      const result = { journey: j.name, project: j.project, ms: r.ms, waitedMs: r.waitedMs, reply: r.reply, refused: r.refused };
      results[j.idx] = result;
      if (!json) console.log(manual.productLine(result));
    },
  );
  if (json) print({ product: name, results });
  else console.log(manual.productSummary(name, results));
  process.exitCode = manual.exitCodeOf(results);
}

/** Base du banc en lecture seule, le temps d'une commande. */
async function withReader<T>(fn: (pool: ReturnType<typeof connect>) => Promise<T>): Promise<T> {
  const pool = connect('bench_reader', 1);
  try {
    return await fn(pool);
  } finally {
    await pool.end();
  }
}

/** Passage complet : chaque parcours de navigateur nommé, ou tous, rejoué ; l'affichage est mesuré à chaque pas et à toutes les largeurs. */
async function displayCheck() {
  const { values, positionals } = parseArgs({
    args: rest,
    allowPositionals: true,
    options: { project: { type: 'string' }, summary: { type: 'boolean' }, runs: { type: 'string' }, json: { type: 'boolean' } },
  });
  const p = await pickProject(values.project);
  const summarize = async (runs: number[] | null, journeys: string[] = []) => {
    const reader = connect('bench_reader', 1);
    try {
      const scope = runs ? await runPeriod(reader, runs) : await lastBrowserRuns(reader, Number(p.id), journeys);
      const s = summarizeDefects(await defectRows(reader, scope.runs), scope);
      console.log(values.json ? JSON.stringify(s, null, 2) : summaryText(s).join('\n'));
    } finally {
      await reader.end();
    }
  };
  if (values.runs) {
    const runs = values.runs.split(/[\s,]+/).filter(Boolean).map(Number);
    if (runs.some((r) => !Number.isInteger(r))) throw new UsageError('--runs attend des numéros de rejeu séparés par des virgules.');
    return summarize(runs);
  }
  const pool = connect('bench_reader', 1);
  let names: string[];
  try {
    const { rows } = await readOnlyQuery(
      pool,
      `select j.name from journey j join reference r on r.journey_id = j.id and r.replaced_at is null join capture_step s on s.capture_id = r.capture_id and s.ordinal = 1
        where not (s.action ? 'request') and j.project_id = ${Number(p.id)} order by j.name`,
      500,
    );
    names = rows.map((r: any) => r.name);
  } finally {
    await pool.end();
  }
  const candidates = names.map((name) => ({ name, project: p.name }));
  let named = positionals.map((n) => ({ n, found: manual.journeysNamed(n, candidates).map((j) => j.name) }));
  if (named.some((x) => !x.found.length)) {
    // Un parcours retiré (sans référence active) est écarté en le disant ; seul un nom inconnu refuse la commande.
    const reader = connect('bench_reader', 1);
    const retired = await reader
      .query<{ name: string }>(
        'select j.name from journey j where j.project_id = $1 and not exists (select 1 from reference r where r.journey_id = j.id and r.replaced_at is null)',
        [Number(p.id)],
      )
      .then((r) => r.rows.map((x) => ({ name: x.name, project: p.name })))
      .finally(() => reader.end());
    const skipped = named.filter((x) => !x.found.length && manual.journeysNamed(x.n, retired).length);
    for (const x of skipped) console.error(`${x.n} : retiré, ignoré`);
    named = named.filter((x) => !skipped.includes(x));
    if (!named.length) return;
  }
  const unknown = named.filter((x) => !x.found.length).map((x) => x.n);
  if (unknown.length) throw new UsageError(`Parcours de navigateur inconnu dans ${p.name} : ${unknown.join(', ')}.`);
  const ambiguous = named.find((x) => x.found.length > 1);
  if (ambiguous) throw new UsageError(`Parcours ambigu : ${ambiguous.n}. Précisez le compte : ${ambiguous.found.join(', ')}.`);
  if (positionals.length) names = names.filter((n) => named.some((x) => x.found[0] === n));
  if (values.summary) return summarize(null, positionals.length ? names : []);
  const played: number[] = [];
  for (const journey of names) {
    const t0 = Date.now();
    const r = await replayOnce(journey, p.name, { agent: 'ctb display-check', onWait: sayWaiting(journey) });
    const body = r.reply ?? { error: r.refused };
    const run = body.runs?.[0] ?? {};
    const groups = (run.display ?? []).map((g: any) => `${g.rule} ${g.width} px × ${g.count}`).join(', ');
    if (typeof body.run === 'number') played.push(body.run);
    const detail = body.outcome && body.outcome !== 'clean' && typeof body.run === 'number' ? `  détail : ctb run ${body.run}` : '';
    (values.json ? console.error : console.log)(`${journey.padEnd(22)} ${String(body.outcome ?? body.error).padEnd(11)} ${String(run.displayCount ?? 0).padStart(3)} défaut(s)  ${Date.now() - t0} ms${groups ? `  ${groups}` : ''}${detail}`);
  }
  if (played.length > 1 || values.json) {
    if (!values.json) console.log('');
    await summarize(played);
  }
}

/**
 * Parcours HTTP pour l'outil hurl : le texte de sa référence (ou d'une proposition), connexion du compte en tête, secrets
 * en {{nom}} ; le projet se lit du nom du parcours. --run le rejoue par hurl --test, variables neuves : le texte passe
 * par l'entrée standard et les secrets du projet par un tube (--secrets-file /dev/fd/3), ni sur le disque ni dans les arguments.
 */
async function hurlText() {
  const { values, positionals } = parseArgs({
    args: rest,
    allowPositionals: true,
    options: {
      project: { type: 'string' },
      run: { type: 'boolean' },
      apply: { type: 'boolean' },
      restore: { type: 'string' },
      unit: { type: 'string' },
      title: { type: 'string' },
      vars: { type: 'string' },
      nature: { type: 'string' },
      intent: { type: 'string' },
      by: { type: 'string' },
      reason: { type: 'string' },
      'propose-only': { type: 'boolean' },
      'force-loss': { type: 'string' },
      json: { type: 'boolean' },
      check: { type: 'string' },
      exclusive: { type: 'boolean' },
      group: { type: 'string' },
    },
  });
  if (values.check !== undefined) return hurlCheckCommand(values, positionals[0]);
  const target = positionals[0];
  if (!target) {
    throw new UsageError(
      'Usage : ctb hurl <parcours@compte | proposition> [--project <nom>] [--run]\n' +
        '        ctb hurl <parcours[@compte]> --apply [<fichier.hurl | ->] [--project <nom>] [--unit <unité>] [--title <titre>] [--vars \'<json>\'] [--nature nominal|other] [--intent "..."] [--by <acteur>] [--reason "..."] [--propose-only] [--force-loss "<raison>"]',
    );
  }
  if (values.apply) {
    const src = positionals[1];
    const hurl = !src || src === '-' ? fs.readFileSync(0, 'utf8') : fs.readFileSync(src, 'utf8');
    let variables: Record<string, { kind: 'unique'; prefix: string }> | undefined;
    if (values.vars) {
      try {
        variables = JSON.parse(values.vars);
      } catch (e) {
        throw new UsageError(`--vars : JSON invalide : ${(e as Error).message}`);
      }
    }
    const res = await callTool('hurl_apply', {
      ...(values.project ? { project: values.project } : {}),
      journey: target,
      hurl,
      agent: values.by || process.env.USER || 'cli',
      ...(values.reason ? { reason: values.reason } : {}),
      ...(values.unit ? { unit: values.unit } : {}),
      ...(values.title ? { title: values.title } : {}),
      ...(variables ? { variables } : {}),
      ...(values.nature ? { nature: values.nature } : {}),
      ...(values.intent ? { intent: values.intent } : {}),
      ...(values['propose-only'] ? { proposeOnly: true } : {}),
      ...(values['force-loss'] ? { forceLoss: values['force-loss'] } : {}),
      ...(values.exclusive ? { exclusive: true } : {}),
      ...(values.group ? { group: values.group } : {}),
      ...(values.restore ? { restore: Number(values.restore) } : {}),
    });
    if (values.json) return console.log(JSON.stringify(res, null, 2));
    if (res.autoApplied) console.log(`${res.journey} : référence ${res.reference} activée (proposition ${res.proposal}, ${res.steps} pas)${res.concurrency ? `, ${res.concurrency}` : ''}${res.restore ? `, ${res.restore}` : ''}.`);
    else {
      console.log(`${res.journey} : proposition ${res.proposal} en attente (${res.steps} pas)${res.pending ? ` : ${res.pending.reason}` : ''}.`);
      if (res.pending) console.log(`  ensuite : ${res.pending.next}`);
    }
    return;
  }
  let proposalId = /^\d+$/.test(target) ? Number(target) : null;
  let p: Registered & { contract: Contract };
  if (proposalId === null) {
    const pool = connect('bench_reader', 1);
    try {
      const scope = values.project ? (await registered()).find((x) => x.name === values.project)?.id ?? null : null;
      const target = await resolveJourneyName(pool, positionals[0], scope);
      const row = await one<{ proposal_id: number }>(
        pool,
        `select r.proposal_id from reference r join journey j on j.id = r.journey_id join project x on x.id = j.project_id
          where j.name = $1 and r.replaced_at is null and x.retired_at is null and ($2::text is null or x.name = $2)`,
        [target, values.project ?? null],
      );
      if (!row) throw new UsageError(`Parcours sans référence${values.project ? ` dans ${values.project}` : ''} : ${target}.`);
      proposalId = row.proposal_id;
    } finally {
      await pool.end();
    }
  }
  const view = await callTool('proposal_read', { proposal: proposalId });
  if (!view.text) throw new UsageError(`Proposition ${proposalId} : parcours de navigateur, sans texte Hurl.`);
  if (view.operator?.refused) throw new UsageError(view.operator.refused);
  const { text, secrets = [], variables = {} } = view.operator ?? { text: view.text };
  if (!values.run) {
    process.stdout.write(text);
    const vars = Object.keys(variables).map((v) => ` --variable ${v}=…`).join('');
    const sec = (secrets as string[]).map((n) => ` --secret ${n}=…`).join('');
    console.error(`# rejouer : ctb hurl ${target} --run, ou hurl --test${vars}${sec} <fichier>`);
    return;
  }
  p = (await registered()).find((r) => r.name === view.proposal.project && r.contract) as Registered & { contract: Contract };
  if (!p) throw new UsageError(`Projet non inscrit : ${view.proposal.project}.`);
  const values_ = readSecrets(p.contract).values;
  const missing = (secrets as string[]).filter((n) => !(n in values_));
  if (missing.length) throw new UsageError(`Secrets absents du fichier du projet et de CTB_SECRET_<nom> : ${missing.join(', ')}.`);
  const bad = (secrets as string[]).filter((n) => /[\r\n]/.test(String(values_[n])));
  if (bad.length) throw new UsageError(`Secret sur plusieurs lignes, hors du format de hurl : ${bad.join(', ')}.`);
  const args = ['--test', ...Object.entries(variables as Record<string, { prefix: string }>).flatMap(([v, spec]) => ['--variable', `${v}=${spec.prefix}-${crypto.randomBytes(4).toString('hex')}`]), ...(secrets.length ? ['--secrets-file', '/dev/fd/3'] : [])];
  const child = spawn('hurl', args, { stdio: ['pipe', 'inherit', 'inherit', 'pipe'] });
  const done = new Promise<number>((resolve, reject) => {
    child.on('error', (e) => reject(new UsageError(`hurl introuvable : ${e.message}`)));
    child.on('close', (code) => resolve(code ?? 1));
  });
  (child.stdio[3] as NodeJS.WritableStream).end((secrets as string[]).map((n) => `${n}=${values_[n]}\n`).join(''));
  child.stdin!.end(text);
  process.exitCode = await done;
}

async function acceptCommand() {
  const { values, positionals } = parseArgs({
    args: rest,
    allowPositionals: true,
    options: {
      project: { type: 'string' },
      journey: { type: 'string', multiple: true },
      by: { type: 'string' },
      reason: { type: 'string' },
      json: { type: 'boolean' },
    },
  });
  const runs = positionals.map((x) => {
    if (!/^\d+$/.test(x)) throw new UsageError(`Numéro de run attendu : ${x}`);
    return Number(x);
  });
  const journeys = values.journey ?? [];
  if (!runs.length && !journeys.length) throw new UsageError('Usage : ctb accept <run_id...> [--journey <parcours...>] [--project <nom>] --by "<acteur>" --reason "<raison>"');
  if (!values.reason?.trim()) throw new UsageError('Une raison est obligatoire (--reason).');
  const res = await callTool('accept_runs', {
    ...(values.project ? { project: values.project } : {}),
    ...(runs.length ? { runs } : {}),
    ...(journeys.length ? { journeys } : {}),
    agent: values.by || process.env.USER || 'cli',
    reason: values.reason,
  });
  if (values.json) return console.log(JSON.stringify(res, null, 2));
  for (const a of res.accepted ?? []) {
    console.log(`run ${a.run} (${a.journey}) : référence ${a.reference} activée (proposition ${a.proposal}).`);
  }
}

/** Tous les refus de lecture d'un fichier Hurl, sans jouer de requête ni écrire en base. */
async function hurlCheckCommand(values: { check?: string; project?: string; vars?: string; json?: boolean }, journey: string | undefined) {
  const hurl = !values.check || values.check === '-' ? fs.readFileSync(0, 'utf8') : fs.readFileSync(values.check, 'utf8');
  let variables: Record<string, { kind: 'unique'; prefix: string }> | undefined;
  if (values.vars) {
    try {
      variables = JSON.parse(values.vars);
    } catch (e) {
      throw new UsageError(`--vars : JSON invalide (${(e as Error).message}).`);
    }
  }
  const r = await callTool('hurl_check', { hurl, ...(journey ? { journey } : {}), ...(values.project ? { project: values.project } : {}), ...(variables ? { variables } : {}) });
  if (values.json) return print(r);
  if (r.ok) return console.log(`${values.check} : lisible, ${r.steps} pas.`);
  for (const f of r.faults) console.log(f);
  if (r.declare) console.log(`Variables uniques à déclarer : ${r.declare.vars}`);
  process.exitCode = 1;
}

/** Détail d'une exécution : pas, échec et son arbre d'accessibilité, écarts par pas, défauts d'affichage par règle et largeur. */
async function runCommand() {
  const { values, positionals } = parseArgs({
    args: rest,
    allowPositionals: true,
    options: { json: { type: 'boolean' }, all: { type: 'boolean' }, trace: { type: 'boolean' }, sheet: { type: 'boolean' }, screen: { type: 'string' }, out: { type: 'string' }, width: { type: 'string' } },
  });
  if (positionals.length !== 1 || !/^\d+$/.test(positionals[0])) throw new UsageError('Usage : ctb run <rejeu> [--json] [--all] [--trace] | ctb run <rejeu> --screen <pas> [--width <px>] [--out <fichier>] | ctb run <rejeu> --sheet [--out <fichier.png>]');
  if (values.sheet) return delegate('run-sheet', [positionals[0], ...(values.out ? ['--out', values.out] : [])]);
  if ((values.out !== undefined || values.width !== undefined) && values.screen === undefined) throw new UsageError('--out et --width vont avec --screen <pas>.');
  if (values.width !== undefined && !/^\d+$/.test(values.width)) throw new UsageError(`--width <px> : largeur en pixels attendue, reçu ${values.width}.`);
  if (values.screen !== undefined) {
    if (!/^\d+$/.test(values.screen)) throw new UsageError(`--screen <pas> : numéro de pas attendu, reçu ${values.screen}.`);
    const shot = await withReader((db) => description.runScreen(db, Number(positionals[0]), Number(values.screen), values.width === undefined ? undefined : Number(values.width)).catch((e: Error) => Promise.reject(new UsageError(e.message))));
    const file = path.resolve(values.out ?? path.join(os.tmpdir(), `ctb-rejeu-${shot.run}-pas-${shot.step}${values.width ? `-${values.width}px` : ''}.jpg`));
    fs.writeFileSync(file, shot.jpeg);
    const { jpeg: _jpeg, ...facts } = shot;
    if (values.json) return print({ ...facts, file });
    return console.log(`${file} · rejeu ${shot.run} · ${shot.journey} · ${shot.project} · pas ${shot.step} · ${shot.width}×${shot.height}`);
  }
  if (values.trace) {
    const t = await callTool('run_trace', { run: Number(positionals[0]) });
    if (values.json) return print(t);
    for (const line of runTraceText(t)) console.log(line);
    return;
  }
  // Le JSON rend tous les éléments de chaque groupe d'affichage ; le texte en montre trois, tous avec --all.
  const r = await callTool('run_read', { run: Number(positionals[0]), ...(values.json || values.all ? { allElements: true } : {}) });
  if (values.json) return print(r);
  for (const line of runText(r)) console.log(line);
}

/** Plages de lignes d'un fichier sans exécution attestée ou au démarrage seulement ; avec --lines, parcours qui les exécutent. */
async function coverageCommand() {
  const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: { project: { type: 'string' }, lines: { type: 'string' }, json: { type: 'boolean' } } });
  if (positionals.length > 1 || (!positionals.length && values.lines)) throw new UsageError('Usage : ctb coverage [<fichier>] [--project <nom>] [--lines <n | a-b>] [--json]');
  if (!positionals.length) {
    const d = await callTool('coverage_read', { summary: true, ...(values.project ? { project: values.project } : {}) });
    if (values.json) return print(d);
    for (const line of coverageDigestText(d)) console.log(line);
    return;
  }
  const r = await callTool('coverage_lines', { file: positionals[0], ...(values.project ? { project: values.project } : {}), ...(values.lines ? { lines: values.lines } : {}) });
  if (values.json) return print(r);
  if (r.script === false) return console.log(`${r.file} : sans lignes mesurées ; chargé par ${r.loadedBy.length ? r.loadedBy.join(', ') : 'aucun parcours'}`);
  const span = (x: { from: number; to: number }) => (x.from === x.to ? `${x.from}` : `${x.from}-${x.to}`);
  const rangeLine = (x: { from: number; to: number; lines: number; function: string | null }) => `  ${span(x).padEnd(11)} ${x.function ?? '(niveau module)'} · ${x.lines} ligne${x.lines > 1 ? 's' : ''}`;
  if (r.notAttributed) {
    console.log(`${r.file} · ${r.side === 'server' ? 'serveur' : 'navigateur'} · ${r.lines} lignes, non rattachables aux pas : ${r.notAttributed} ; classes ci-dessous sans valeur de mesure`);
    for (const x of r.notAttributedScripts ?? []) console.log(`  ${x.url ?? x.file} : ${x.reason}`);
  }
  console.log(`${r.file} · ${r.side === 'server' ? 'serveur' : 'navigateur'} · ${r.lines} lignes : ${r.byStep} par un pas, ${r.startupOnly} au démarrage seulement, ${r.notAttested} sans exécution attestée`);
  if (r.notAttestedRanges.length) console.log('Sans exécution attestée');
  for (const x of r.notAttestedRanges) console.log(rangeLine(x));
  if (r.startupOnlyRanges.length) console.log('Au démarrage seulement');
  for (const x of r.startupOnlyRanges) console.log(rangeLine(x));
  if (r.range) {
    console.log(`Lignes ${span(r.range)}${r.range.function ? ` (${r.range.function})` : ''} : ${r.range.executedBy.length ? 'exécutées par' : 'exécutées par aucun parcours'}`);
    for (const j of r.range.executedBy) console.log(`  ${j.journey} · ${j.lines} ligne${j.lines > 1 ? 's' : ''} · pas ${j.steps.map((s: any) => `${s.step} (${s.action})`).join(', ')}`);
  }
  if (r.seenAtOtherVersion) {
    const o = r.seenAtOtherVersion;
    console.log(`Vu à la version ${String(o.version).slice(0, 12)}, non compté (version en service ${String(r.version).slice(0, 12)}) :`);
    for (const c of o.captures ?? o.journeys.map((journey: string) => ({ journey }))) {
      console.log(`  ${c.journey}${c.capture ? ` · capture ${c.capture} du ${new Date(c.at).toLocaleString('fr-FR')}` : ''}${c.update ? ` · à jour par ${c.update}` : ''}`);
    }
  }
}

/** Taux en clair, ou « sans taux ». */
const rate = (x: number | null | undefined) => (x === null || x === undefined ? 'sans taux' : `${x} %`);

/** Lignes de scripts non rattachables, pour ctb coverage et ctb status. */
function notAttributedLines(n: any, indent = ''): string[] {
  if (!n) return [];
  const lines = [`${indent}${n.files} fichier${n.files > 1 ? 's' : ''} sans taux : lignes non rattachables aux pas`];
  for (const x of n.browserScripts ?? []) lines.push(`${indent}  navigateur ${x.url} : ${x.reason}`);
  for (const x of n.serverScripts ?? []) lines.push(`${indent}  serveur ${x.file} : ${x.reason}`);
  return lines;
}

/** Résumé de couverture d'un projet : global, par côté, par dossier, fichiers aux plus nombreuses lignes sans exécution attestée. */
export function coverageDigestText(d: any): string[] {
  const out = [`Couverture : ${rate(d.exercisedShare)} exercée (${rate(d.byStepShare)} par un pas) sur ${d.lines} lignes ; ${d.notAttested} sans exécution attestée`];
  if (d.measure) out.push(d.measure);
  for (const w of d.withoutDetail ?? []) out.push(`  ${w.file} : capture ${w.capture} (${w.journey}) ; ${w.repair}`);
  out.push(...notAttributedLines(d.notAttributed));
  for (const [label, side] of [['serveur', d.server], ['navigateur', d.browser]] as const) {
    if (side?.files) out.push(`  ${label.padEnd(11)} ${rate(side.exercisedShare).padStart(8)} · ${side.files} fichiers · ${side.lines} lignes · ${side.byStep} par un pas`);
  }
  if (d.byDirectory?.length) out.push('Par dossier');
  for (const x of d.byDirectory ?? []) out.push(`  ${rate(x.exercisedShare).padStart(8)}  ${x.dir} · ${x.files} fichiers · ${x.lines} lignes · ${x.notAttested} sans exécution attestée`);
  if (d.mostNotAttested?.length) out.push(`Les ${d.mostNotAttested.length} fichiers aux plus nombreuses lignes sans exécution attestée`);
  for (const f of d.mostNotAttested ?? []) out.push(`  ${String(f.notAttested).padStart(5)} / ${String(f.lines).padEnd(5)} ${f.file}`);
  return out;
}

/** Lignes des pas des parcours actifs qui contiennent un texte. */
async function searchCommand() {
  const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: { project: { type: 'string' }, json: { type: 'boolean' } } });
  if (positionals.length !== 1) throw new UsageError('Usage : ctb search "<texte>" [--project <nom>] [--json]');
  const r = await callTool('journey_search', { text: positionals[0], ...(values.project ? { project: values.project } : {}) });
  if (values.json) return print(r);
  for (const f of r.found) console.log(`${f.journey} · pas ${f.step} · ${f.line}`);
  console.log(`${r.found.length} ligne${r.found.length > 1 ? 's' : ''} dans ${r.journeys} parcours sur ${r.searched}`);
  if (!r.observed) return;
  const o = r.observed;
  if (o.found.length) console.log(`\nValeurs observées (${o.searched} dernières exécutions, plus récentes d'abord) :`);
  for (const h of o.found) console.log(`  ${observedLine(h)}`);
  console.log(`${o.total} valeur${o.total > 1 ? 's' : ''} observée${o.total > 1 ? 's' : ''} dans ${o.journeys} parcours${o.total > o.found.length ? `, ${o.found.length} montrées (--json pour le détail)` : ''}`);
}

/** Texte de tous les parcours actifs d'un projet, affiché ou écrit un fichier par parcours. */
async function textsCommand() {
  const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: { project: { type: 'string' }, out: { type: 'string' }, json: { type: 'boolean' } } });
  if (positionals.length) throw new UsageError('Usage : ctb texts [--project <nom>] [--out <dossier>] [--json]');
  const r = await callTool('journey_texts', { project: (await pickProject(values.project)).name });
  if (values.json) return print(r);
  if (!values.out) {
    for (const j of r.journeys) process.stdout.write(`# parcours : ${j.journey}\n${j.text}\n`);
    return;
  }
  fs.mkdirSync(values.out, { recursive: true });
  for (const j of r.journeys) fs.writeFileSync(path.join(values.out, `${j.journey}.${j.kind === 'http' ? 'hurl' : 'txt'}`), j.text);
  console.log(`${r.journeys.length} parcours écrits dans ${path.resolve(values.out)}`);
}

async function displayRules() {
  const { values } = parseArgs({ args: rest, options: { project: { type: 'string' }, json: { type: 'boolean' } } });
  const config = loadDisplay((await pickProject(values.project)).contract);
  if (!config) return console.log("aucune configuration d'affichage dans le contrat");
  console.log(values.json ? JSON.stringify(rulesInForce(config), null, 2) : rulesText(config));
}

/** Lignes d'un résultat, une valeur par ligne : « colonne : valeur », objets en JSON, lignes séparées par leur numéro. */
export function verticalRows(rows: Record<string, unknown>[]): string[] {
  const width = Math.max(0, ...rows.flatMap((r) => Object.keys(r).map((k) => k.length)));
  const text = (v: unknown) => (v === null || v === undefined ? 'null' : v instanceof Date ? v.toISOString() : typeof v === 'object' ? JSON.stringify(v) : String(v));
  return rows.flatMap((r, i) => [`── ligne ${i + 1}`, ...Object.entries(r).map(([k, v]) => `${k.padEnd(width)} : ${text(v)}`)]);
}

/** Deux formes d'une requête sur la base du banc, en lecture seule : mêmes paramètres, égalité des lignes, durées. */
async function queryCompare() {
  const { values, positionals } = parseArgs({
    args: rest,
    allowPositionals: true,
    options: { params: { type: 'string' }, runs: { type: 'string' }, ordered: { type: 'boolean' }, json: { type: 'boolean' } },
  });
  if (positionals.length !== 2) throw new UsageError("Usage : ctb query-compare <avant.sql> <après.sql> [--params '<json>'] [--runs <n>] [--ordered] [--json]");
  const params = values.params ? JSON.parse(values.params) : [];
  if (!Array.isArray(params)) throw new UsageError('--params attend un tableau JSON : \'[1, "atelier"]\'.');
  const runs = values.runs ? Number(values.runs) : 3;
  if (!Number.isInteger(runs) || runs < 1 || runs > 20) throw new UsageError('--runs : de 1 à 20.');
  const [before, after] = positionals.map((f) => fs.readFileSync(f, 'utf8'));
  const pool = connect('bench_reader', 1);
  try {
    const r = await compareQueries(pool, before, after, { params, runs, ordered: values.ordered });
    if (values.json) print(r);
    else console.log(compareText(r).join('\n'));
    if (!r.equal) process.exitCode = 1;
  } finally {
    await pool.end();
  }
}

async function sql() {
  const flags = new Set<string>(rest.filter((a) => a === '--lines' || a === '-x' || a === '--json'));
  const query = rest.filter((a) => !flags.has(a)).join(' ');
  const pool = connect('bench_reader', 1);
  try {
    const { rows } = await readOnlyQuery(pool, query, 500);
    if (flags.has('--json')) print(rows);
    else if (flags.has('--lines') || flags.has('-x')) console.log(verticalRows(rows as Record<string, unknown>[]).join('\n'));
    else console.table(rows);
  } finally {
    await pool.end();
  }
}

const usage = `ctb up | down | status   base, banc, API, applications et écran
ctb status <projet> [--json]   bilan des parcours actifs d'après leur dernier rejeu : non propres avec premier pas fautif et cause, causes partagées ; code 1 si un parcours n'est pas propre
ctb status --wait-ready [--timeout <s>]   rend la main quand le banc et les applications répondent (120 s au plus par défaut) ; code 2 sinon
ctb --version | config | doctor   version du banc et du schéma ; configuration effective et origine de chaque valeur ; prérequis
ctb config check <dossier de projet>… [--product <fichier>] [--json]   vérifie les fichiers de projets et d'un produit
ctb project add <dossier>   inscrit le projet du dossier (bench/contract.json) et lance son application
ctb project remove <nom>    retire le projet ; son historique reste en base
ctb project init <dossier> [--name <nom>] [--port <port> | --url <adresse>]   écrit un contrat, des règles et des invariants conformes ; --url : site public externe
ctb mission create | list | show | stop | kit …   missions d'agents (ctb mission pour l'aide)
ctb api create --label <nom> [--scopes …] | list | revoke <id>   jetons de l'API d'intégration
ctb ws connect <ws://…|wss://…> [--token-env <VAR>] [--scopes …]   connecteur WebSocket JSON-RPC 2.0 sortant (uplink)
ctb ws attach <projet> --url <http://…> --token <jeton> --dir <dossier> [--state <S>] [--read-only] [--once]   dossier POSIX local synchronisé (ou :ro)
ctb ws sh <projet> --url <http://…> --token <jeton> [--state <S>] -- <commande>   commande shell réelle à distance sur le pod CTB
ctb report …                rapports d'exécution (ctb report pour l'aide)
ctb site audit|report <projet>   site public externe : relevé des pages et des liens, puis rapport complet ; rapport seul, sans appeler le site
ctb finish <contrat.json> …   rapport de finition d'un jeu et sa planche de captures (ctb finish --help)
ctb perf …                  performance de la base, purge de rétention, maintenance (ctb perf --help)
ctb product add <fichier> | remove <nom>
ctb journeys [--product <nom>] [--project <nom>] [--json]   parcours par unité : nominaux (action de l'utilisateur, pas lisibles), puis autres
ctb restore <parcours[@compte]> [--project <nom>] [--last <n> --by "<nom>"]   lit ou pose la remise en état : les n derniers pas, toujours joués même après un échec ; --last 0 la retire
ctb journey <parcours[@compte]> [--project <nom>] [--json]   texte de la référence active : description, pas avec leur libellé, remise en état, concurrence, dernier rejeu propre
ctb describe <parcours[@compte]> [--project <nom>] --nature nominal|other [--intent "Pour …, l'utilisateur …"] [--step "<n>=<libellé>"]… --by "<nom>"   change la description d'un parcours
ctb watch [pause | resume] [<projet>] [--minutes <n>] [--by "<nom>"]   suspend les rejeux sur changement le temps d'un diagnostic (reprise automatique, 30 min par défaut, 240 au plus), les reprend, ou dit leur état
ctb concurrency <parcours> [--project <nom>] [--exclusive | --group <nom> | --parallel] [--by "<nom>"]   lit ou pose la concurrence d'un parcours : exclusif, groupe d'état, parallèle
ctb baseline <produit>
ctb replay <parcours | parcours@compte> [--project <nom>] [--json]   rejoue le parcours contre sa référence active ; code 0 si propre ; au plafond, attend sa place (CTB_PLACE_WAIT_MS)
ctb replay --product <produit> [--json]   rejoue chaque parcours à référence active du produit ; aucune baseline
ctb commit <projet | produit> <commit> [--json]   ce que le banc sait de l'état que livre ce commit ; lecture seule
ctb state <projet> [état [autre état]] [--json]   état courant, fichiers d'un état, ou fichiers qui diffèrent entre deux états
ctb app restart <projet> [--force]   relit le contrat, annonce la relance, attend les rejeux et sessions du projet (sauf --force), relance l'application lancée par le banc et attend qu'elle réponde
ctb restart-bench [--force] relance le banc, l'écran et l'API (base et application restent en marche), rend la main quand le banc, les applications et l'écran répondent, et nomme les commandes ouvertes restées sur le code d'avant ; attend d'abord la fin des sessions d'enregistrement actives (action depuis moins de 5 min) sans en laisser s'ouvrir, les rejeux continuant, puis la fin des rejeux en cours sans en laisser démarrer, sauf --force ; un rejeu coupé joue sa remise en état avant l'arrêt du banc ; une application mesurée dès son démarrage reste en marche quand son porteur de mesure tient sa session
ctb screen                  écran de suivi en premier plan (lancé aussi par ctb up)
ctb proposals [--json] [--wait <ms> [--after <id>]] | proposal <id> [--json] [--full] [--wait <ms>] | proposal <id> --screen <pas> [--out <fichier.jpg>] | proposal <id> --screens <dossier>
ctb validate <id> --by "<nom>" --reason "<raison>" [--nature nominal|other] [--intent "…"] [--step "<n>=<libellé>"]…
ctb reject <id> --by "<nom>" --reason "<raison>"
ctb withdraw <id> --by "<nom>"   retire une proposition en attente (son proposant seulement)
ctb retire <parcours[@compte]> [--project <nom>] --by "<nom>" --reason "<raison>"   retire un parcours : plus listé, rejoué ni projeté ; son historique reste en base
ctb feedbacks [--all] [--json]   retours ouverts (--all : tous, avec leur suite)
ctb follow-up <retour> (--fixed <commit> | --dismissed "<raison>" | --reopen) --by "<nom>"
ctb feedback-withdraw <retour> --by "<nom de son auteur>"   retire un retour d'essai et ses événements"
ctb criteria <projet> [--json]   critères qualitatifs au regard desquels le produit est jugé
ctb judge <projet> --criterion <critère> --verdict … --says "<constat>" --by "<nom>" --role …   enregistre un jugement sur un écran, une image ou une unité (ctb judge --help)
ctb judge <projet> --recheck <jugement> …   revérifie un jugement corrigé : autre auteur que la correction, rejeu ou image postérieurs à elle
ctb judgments [<projet>] [--all] [--criterion <critère>] [--state <état>] [--json]   jugements ouverts puis corrigés à revérifier, comptés à part, du plus prioritaire au moins prioritaire
ctb judgment <jugement> [--image <fichier> [--screen <écran>]] [--json]   un jugement, ses écrans, sa preuve et sa suite ; --image écrit l'image jugée
ctb judgment-screen <jugement> (--run <rejeu> --step <pas> | --journey <parcours> --step <pas> | --image <fichier>) [--zone …] [--note "…"] --by "<nom>"   rattache un écran de plus : un défaut vu sur plusieurs écrans est un seul jugement
ctb judgment-merge <jugement gardé> <jugement>… [--says "<constat commun>"] --by "<nom>"   réunit des jugements du même défaut en un seul, écrans et suite compris
ctb judgment-follow-up <jugement> [--started | --fixed "<commit ou changement>" | --dismissed "<raison>" | --reopen "<raison>"] [--measured-by <mesure>] --by "<nom>"
ctb judgment-withdraw <jugement> --by "<nom de son auteur>"   retire un jugement d'essai et ses événements
ctb mcp [--list | <outil> '<arguments JSON>' [--time]]   sortie : le JSON seul ; durée sur la sortie d'erreur au terminal ou avec --time
ctb mcp <outil> - <<'JSON' … JSON   arguments lus sur l'entrée standard (libellés avec apostrophe)
ctb display-check [--project <nom>] [parcours…]   rejoue les parcours de navigateur nommés, ou tous, et résume leurs défauts d'affichage
  --summary : sans rejouer, synthèse par règle du dernier rejeu de chaque parcours ; --runs <n,n…> : synthèse de ces rejeux ; --json
ctb hurl <parcours[@compte] | proposition> [--project <nom>] [--run]   texte Hurl rejouable seul ; --run le rejoue par hurl --test
ctb hurl [<parcours[@compte]>] --check <fichier.hurl | -> [--project <nom>] [--vars '<json>']   tous les refus de lecture, sans jouer ni écrire
ctb hurl <parcours[@compte]> --apply [<fichier.hurl | ->] [--project <nom>] [--unit <unité>] [--title <titre>] [--vars '<json>'] [--nature nominal|other] [--intent "…"] [--exclusive | --group <nom>] [--restore <n>] [--by <acteur>] [--reason "..."] [--propose-only]   injecte et active un parcours Hurl en 1 étape ; --unit : unité d'un nouveau parcours
ctb accept <run_id...> [--journey <parcours...>] [--project <nom>] --by "<acteur>" --reason "<raison>"   accepte en lot les runs en écart sans défaut d'affichage
ctb run <rejeu> [--json] [--all]   détail d'un rejeu : pas, échec et son arbre, écarts par pas, temps de mesure d'affichage, défauts d'affichage (trois éléments par groupe, tous avec --all ou --json)
ctb run <rejeu> --screen <pas> [--width <px>] [--out <fichier>] [--json]   écrit l'écran du pas (JPEG) et affiche son chemin ; le banc garde les écrans du dernier rejeu propre et des trois derniers rejeux non propres de chaque parcours ; --width : image de la mesure d'affichage à cette largeur, gardée aux largeurs en défaut
ctb run <rejeu> --sheet [--out <fichier.png>]   tous les écrans du rejeu en une planche, avec le libellé de chaque pas et ses jugements
ctb coverage [<fichier>] [--project <nom>] [--lines <n | a-b>] [--json]   sans fichier : résumé du projet ; avec : lignes non couvertes par fonction ; --lines : parcours qui les exécutent
ctb search "<texte>" [--project <nom>] [--json]   lignes des pas des parcours actifs qui contiennent le texte, puis valeurs observées par les dernières exécutions (variables, arbre, textes, HTTP) : parcours, rejeu, pas
ctb texts [--project <nom>] [--out <dossier>] [--json]   texte de tous les parcours actifs ; --out : un fichier par parcours
ctb display-rules [--project <nom>] [--json]  règles d'affichage en vigueur pour le projet, avec leurs valeurs et exceptions
ctb query "<requête SQL>"   ou   ctb query <<'SQL' … SQL   (outil MCP query, lecture seule)
ctb sql [--lines | --json] "<requête en lecture seule>"   --lines (-x) : une valeur par ligne, sans tableau
ctb query-compare <avant.sql> <après.sql> [--params '<json>'] [--runs <n>] [--ordered] [--json]   deux formes d'une requête sur la base réelle, en lecture seule : mêmes lignes, durées
Un parcours se nomme sans son @compte quand un seul parcours porte ce nom ; sinon le banc liste les candidats.`;

/** Commandes de ctb, celles que l'aiguillage ci-dessous reconnaît. */
export const commandNames = [
  'accept', 'api', 'app', 'baseline', 'commit', 'concurrency', 'config', 'coverage', 'criteria', 'describe', 'display-check', 'display-rules', 'doctor', 'down', 'feedback-withdraw', 'feedbacks',
  'finish', 'follow-up', 'hurl', 'journey', 'journeys', 'judge', 'judgment', 'judgment-follow-up', 'judgment-merge', 'judgment-screen', 'judgment-withdraw', 'judgments', 'mcp', 'mission', 'perf', 'product', 'project', 'proposal', 'proposals', 'query', 'query-compare', 'reject', 'replay', 'report', 'restart-bench', 'restore', 'retire', 'run', 'screen',
  'search', 'site', 'sql', 'state', 'status', 'texts', 'up', 'validate', 'version', 'watch', 'withdraw', 'ws',
] as const;

/** Refus d'une commande inconnue : son nom et les commandes proches. */
export function unknownCommandText(name: string): string {
  const near = manual.nearNames(name, commandNames);
  return `Commande inconnue : ${name}.${near.length ? ` Commandes proches : ${near.join(', ')}.` : ''} ctb sans argument donne l'aide.`;
}

const withoutConfig = new Set(['--version', 'version', 'config', 'doctor', 'finish', undefined, 'help', '--help']);
if (import.meta.main) {
  try {
    if (configFault && !withoutConfig.has(command) && !(command === 'project' && rest[0] === 'init') && !(command === 'ws' && (rest[0] === 'attach' || rest[0] === 'sh'))) throw new UsageError(configFault.message);
    if (command === '--version' || command === 'version') await versionCommand();
    else if (command === 'config') await configCommand();
    else if (command === 'mission') await delegate('mission', rest);
    else if (command === 'api') await delegate('api-token', rest);
    else if (command === 'ws') await delegate('ws', rest);
    else if (command === 'report') await delegate('report', rest);
    else if (command === 'finish') await delegate('finish', rest);
    else if (command === 'site') await delegate('site', rest);
    else if (command === 'perf') await delegate('perf', rest);
    else if (command === 'criteria') await delegate('judgment', process.argv.slice(2));
    else if (command === 'judge') await delegate('judgment', process.argv.slice(2));
    else if (command === 'judgment') await delegate('judgment', process.argv.slice(2));
    else if (command === 'judgment-follow-up') await delegate('judgment', process.argv.slice(2));
    else if (command === 'judgment-withdraw') await delegate('judgment', process.argv.slice(2));
    else if (command === 'judgment-screen') await delegate('judgment', process.argv.slice(2));
    else if (command === 'judgment-merge') await delegate('judgment', process.argv.slice(2));
    else if (command === 'judgments') await delegate('judgment', process.argv.slice(2));
    else if (command === 'doctor') await doctorCommand();
    else if (command === 'up') await up();
    else if (command === 'down') await down();
    else if (command === 'status') await status();
    else if (command === 'restart-bench') await restartBench();
    else if (command === 'app') await appCommand();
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
    else if (command === 'query-compare') await queryCompare();
    else if (command === 'query') await query();
    else if (command === 'screen') await screen();
    else if (command === 'display-rules') await displayRules();
    else if (command === 'coverage') await coverageCommand();
    else if (command === 'run') await runCommand();
    else if (command === 'search') await searchCommand();
    else if (command === 'texts') await textsCommand();
    else if (command === 'project') await project();
    else if (command === 'product') await productCommand();
    else if (command === 'journeys') await journeysCommand();
    else if (command === 'journey') await journeyCommand();
    else if (command === 'describe') await describeCommand();
    else if (command === 'concurrency') await concurrencyCommand();
    else if (command === 'restore') await restoreCommand();
    else if (command === 'watch') await watchCommand();
    else if (command === 'baseline') await baselineCommand();
    else if (command === 'replay') await replayCommand();
    else if (command === 'commit') await commitCommand();
    else if (command === 'state') await stateCommand();
    else if (command === 'display-check') await displayCheck();
    else if (command === 'hurl') await hurlText();
    else if (command === 'accept') await acceptCommand();
    else if (command === 'retire') await retireCommand();
    else if (command === undefined || command === 'help' || command === '--help') console.log(usage);
    else throw new UsageError(unknownCommandText(command));
  } catch (error) {
    console.error(argsFault(error));
    process.exitCode = 1;
  }
}
