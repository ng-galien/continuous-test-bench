#!/usr/bin/env node
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { pgBin } from '../src/cluster.ts';
import { contractFileOf, fileOf, loadProject, reportsDir, type Contract } from '../src/config.ts';
import { executedLines, type V8Script } from '../src/coverage.ts';
import { loadProductSpec, projectionDir } from '../src/product-spec.ts';
import { browserRuntimeFile, isBrowserProjection, readManifest, verifiedProjection, type ProjectedJourney } from '../src/projection.ts';
import { attestedLines, compareToAttested, trackedNow } from '../src/states.ts';
import { readSecrets, secretEnvPrefix } from '../src/settings/secrets.ts';
import { listSources, significantLines, sourceDirOf, urlToSource } from '../src/sources.ts';

type TestResult = { test: ProjectedJourney; ok: boolean; seconds: number; failure?: string };
const taskEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
  !key.startsWith(secretEnvPrefix) && !/^(HURL_|PG|NODE_V8_COVERAGE|CTB_SECRETS_JSON|PWDEBUG)/.test(key),
));
const quote = (word: string) => "'" + word.replaceAll("'", "'\\''") + "'";
const xml = (text: string) => text.replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[char]!);

function startPostgres(work: string, contracts: Contract[]) {
  const bin = pgBin();
  const data = path.join(work, 'pg');
  const env: NodeJS.ProcessEnv = { ...taskEnv, PGHOST: work, PGPORT: '5432', PGUSER: 'bench' };
  const run = (command: string, args: string[]) => {
    const result = spawn(path.join(bin, command), args, { env, stdio: 'ignore' });
    return completed(result);
  };
  const control = (args: string[]) => {
    try {
      execFileSync(path.join(bin, 'pg_ctl'), ['-D', data, ...args], { env, stdio: 'ignore', timeout: 25000 });
    } catch {
      throw new Error('PostgreSQL indisponible.');
    }
  };
  const start = async () => {
    if (await run('initdb', ['-D', data, '-U', 'bench', '--auth=trust', '-E', 'UTF8', '--no-locale'])) throw new Error('Initialisation PostgreSQL refusée.');
    control(['start', '-l', path.join(work, 'postgres.log'), '-o', `-k ${quote(work)} -c listen_addresses= -p ${env.PGPORT}`, '-w', '-t', '15']);
    for (const database of new Set(contracts.map((contract) => contract.database).filter((name): name is string => !!name))) {
      if (!/^[a-z_][a-z0-9_]*$/.test(database) || await run('createdb', ['--', database])) throw new Error('Création de base refusée.');
    }
  };
  const stop = () => {
    if (fs.existsSync(path.join(data, 'postmaster.pid'))) control(['stop', '-m', 'fast', '-w', '-t', '15']);
  };
  return { env, start, stop };
}

function completed(child: ChildProcess): Promise<number> {
  return new Promise((resolve) => {
    child.once('error', () => resolve(1));
    child.once('close', (code) => resolve(code ?? 1));
  });
}

async function assertPortFree(url: URL, name: string) {
  const server = net.createServer();
  await new Promise<void>((resolve, reject) => {
    server.once('error', () => reject(new Error(`Port occupé · ${name}`)));
    server.listen(Number(url.port) || 80, url.hostname, () => server.close(() => resolve()));
  });
}

async function waitHealthy(contract: Contract, processDone?: Promise<number>, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (processDone) {
      const closed = await Promise.race([processDone.then(() => true), sleep(100, false)]);
      if (closed) break;
    }
    const response = await fetch(contract.baseUrl + contract.health, { signal: AbortSignal.timeout(700) }).catch(() => null);
    if (response?.ok) return;
    if (!processDone) await sleep(100);
  }
  throw new Error(`Application indisponible · ${contract.name}`);
}

async function stopApp(app: { child: ChildProcess; done: Promise<number> }) {
  app.child.kill('SIGTERM');
  const timeout = AbortSignal.timeout(5000);
  const closed = await Promise.race([app.done.then(() => true), sleep(5000, false, { signal: timeout, ref: false }).catch(() => false)]);
  if (!closed) {
    app.child.kill('SIGKILL');
    await app.done;
  }
}

type HurlEntry = { index: number; line: number; asserts?: { line: number; success: boolean }[] };

/** Pas et mesure en défaut d'un rapport JSON de Hurl, lus sur le fichier projeté ; aucune valeur observée. */
export function hurlFailure(source: string, report: unknown): string {
  const entries = (Array.isArray(report) ? report[0]?.entries : undefined) as HurlEntry[] | undefined;
  const failed = entries?.find((entry) => entry.asserts?.some((assert) => !assert.success)) ?? entries?.at(-1);
  if (!failed) return 'rapport Hurl illisible';
  const lines = source.split('\n');
  const comments: string[] = [];
  for (let line = failed.line - 2; line >= 0 && lines[line].startsWith('#'); line--) comments.unshift(lines[line].replace(/^#+\s*/, ''));
  const title = comments.filter((text) => text && !text.startsWith('Généré par le banc')).join(' ');
  const step = 'pas ' + failed.index + (title ? ' (' + title + ')' : '');
  const assert = failed.asserts?.find((item) => !item.success);
  if (!assert) return step + ' · requête en échec';
  const text = (lines[assert.line - 1] ?? '').trim();
  if (/^HTTP(\/[\d.]+)?\s/.test(text)) return step + ' · statut HTTP';
  const query = /^[a-zA-Z]+(\s+"(?:[^"\\]|\\.)*")?/.exec(text)?.[0];
  return step + ' · ' + (query ?? 'assertion ligne ' + assert.line);
}

/** Pas et mesure en défaut d'un rapport JSON de Playwright, d'après les messages bornés de l'exécution projetée. */
export function playwrightFailure(report: unknown): string {
  const messages: string[] = [];
  const walk = (node: unknown) => {
    if (Array.isArray(node)) node.forEach(walk);
    else if (node && typeof node === 'object') {
      for (const [key, value] of Object.entries(node)) {
        if (key === 'message' && typeof value === 'string') messages.push(value);
        else walk(value);
      }
    }
  };
  walk(report);
  for (const message of messages) {
    const found = /(Pas \d+|Connexion du compte) · ([^\n]+)/.exec(message);
    if (found) return found[1].replace(/^Pas/, 'pas').replace(/^Connexion/, 'connexion') + ' · ' + found[2];
  }
  if (messages.some((message) => /Test timeout of \d+ms exceeded/.test(message))) return 'délai du test dépassé';
  return 'exécution Playwright en échec';
}

/** Retire toute valeur de secret d'un texte destiné à la console ou au rapport. */
export function withoutSecrets(text: string, secrets: Record<string, string>) {
  for (const value of Object.values(secrets)) if (value) text = text.split(value).join('***');
  return text;
}

function readReport(file: string): unknown {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

/**
 * Résout le CLI `@playwright/test` depuis la projection afin que le lanceur utilise la même instance
 * que les fichiers `.spec.ts` ; se replie sur celle du banc si le dépôt cible ne l'installe pas.
 */
export function resolvePlaywrightCli(dir: string): { cli: string; nodePath?: string } {
  try {
    return { cli: createRequire(path.resolve(dir, browserRuntimeFile)).resolve('@playwright/test/cli') };
  } catch {
    const cli = createRequire(import.meta.url).resolve('@playwright/test/cli');
    return { cli, nodePath: path.resolve(path.dirname(cli), '..', '..') };
  }
}

async function replay(dir: string, test: ProjectedJourney, secrets: Record<string, string>, playwrightConfig: string, reports: string) {
  const env = { ...taskEnv };
  const browser = isBrowserProjection(test);
  const file = path.join(dir, test.file);
  const report = fs.mkdtempSync(path.join(reports, 'test-'));
  let command: string;
  let args: string[];
  if (browser) {
    for (const name of test.secrets) env[`${secretEnvPrefix}${name}`] = secrets[name];
    env.PLAYWRIGHT_JSON_OUTPUT_FILE = path.join(report, 'report.json');
    const { cli, nodePath } = resolvePlaywrightCli(dir);
    if (nodePath) env.NODE_PATH = env.NODE_PATH ? `${nodePath}${path.delimiter}${env.NODE_PATH}` : nodePath;
    command = process.execPath;
    args = [cli, 'test', '--config', playwrightConfig, '^' + file.replace(/[.*+?^$(){}|[\]\\]/g, '\\$&') + '$'];
  } else {
    for (const name of test.secrets) env[`HURL_SECRET_${name}`] = secrets[name];
    for (const [name, spec] of Object.entries(test.variables)) {
      env[`HURL_VARIABLE_${name}`] = `${spec.prefix}-${crypto.randomBytes(6).toString('hex')}`;
    }
    command = 'hurl';
    // Remise en état : Hurl joue la suite du fichier après un échec, jusqu'à ses derniers pas.
    args = ['--test', '--max-time', '20', ...(test.restore ? ['--continue-on-error'] : []), '--report-json', report, '--', file];
  }
  const start = performance.now();
  const child = spawn(command, args, { env, stdio: 'ignore' });
  const ok = await completed(child) === 0;
  const seconds = (performance.now() - start) / 1000;
  if (ok) {
    console.log(`Parcours propre · ${test.journey}`);
    return { test, ok, seconds };
  }
  const json = readReport(path.join(report, 'report.json'));
  const failure = withoutSecrets(browser ? playwrightFailure(json) : hurlFailure(fs.readFileSync(file, 'utf8'), json), secrets);
  console.log(`Parcours en échec · ${test.journey} · ${failure}`);
  return { test, ok, seconds, failure };
}

export function junit(product: string, results: TestResult[]) {
  const items = results.map(({ test, ok, seconds, failure }) =>
    `  <testcase classname="${xml(test.project)}" name="${xml(test.journey)}" time="${seconds.toFixed(3)}">${ok ? '' : `<failure message="${xml(`Échec ${isBrowserProjection(test) ? 'Playwright' : 'Hurl'} · ${failure ?? 'cause inconnue'}`)}"/>`}</testcase>`,
  );
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<testsuite name="${xml(product)}" tests="${items.length}" failures="${results.filter((r) => !r.ok).length}">`,
    ...items, '</testsuite>', '',
  ].join('\n');
}

function lcov(contracts: Contract[], coverageDir: string) {
  const covered = new Map<string, Set<number>>();
  const projectSources = new Map<string, string>();
  for (const contract of contracts) {
    for (const file of listSources(contract)) {
      if (/\.(?:[cm]?[jt]s)$/.test(file) && sourceDirOf(contract, file)?.side === 'server') {
        projectSources.set(file, fs.readFileSync(fileOf(contract, file), 'utf8'));
      }
    }
  }
  for (const file of fs.readdirSync(coverageDir)) {
    if (!file.endsWith('.json')) continue;
    const { result }: { result: V8Script[] } = JSON.parse(fs.readFileSync(path.join(coverageDir, file), 'utf8'));
    for (const script of result) {
      if (!script.url.startsWith('file://')) continue;
      const sourceFile = contracts.map((contract) => urlToSource(contract, script.url)).find((hit) => hit && projectSources.has(hit.path));
      if (!sourceFile) continue;
      const set = covered.get(sourceFile.path) ?? new Set<number>();
      for (const line of executedLines(projectSources.get(sourceFile.path)!, script.functions).lines) set.add(line);
      covered.set(sourceFile.path, set);
    }
  }
  return [...projectSources].map(([file, source]) => {
    const hits = covered.get(file) ?? new Set<number>();
    const lines = significantLines(source, source.split('\n').map((_, index) => index + 1));
    return [
      'TN:', `SF:${file}`, ...lines.map((line) => `DA:${line},${hits.has(line) ? 1 : 0}`),
      `LF:${lines.length}`, `LH:${lines.filter((line) => hits.has(line)).length}`, 'end_of_record', '',
    ].join('\n');
  }).join('');
}

/** Dit, pour chaque projet, si les sources reçues sont l'état attesté par la baseline ; sans effet sur l'issue de la CI. */
async function reportSourceStates(manifest: ReturnType<typeof readManifest>, contracts: Contract[]) {
  if (!manifest.states) {
    console.log(`Manifeste version ${manifest.version} : sans état des sources, aucune comparaison.`);
    return;
  }
  for (const attested of manifest.states) {
    const contract = contracts.find((c) => c.name === attested.project);
    if (!contract) {
      console.log(`Sources de ${attested.project} absentes du produit : comparaison impossible.`);
      continue;
    }
    const gap = compareToAttested(contract, attested);
    const tracked = gap.untrackedMissing.length ? await trackedNow(contract.dir) : null;
    for (const line of attestedLines(attested.project, manifest.baseline, attested, gap, tracked)) console.log(line);
  }
}

const ciUsage = 'Usage : node bench/bin/ci.ts [--external] <déclaration du produit>';

/** Parse les arguments CLI de la CI (`--external` + chemin de déclaration du produit). */
export function parseCiArgs(argv: string[]): { external: boolean; productFile: string } {
  let external = false;
  const positional: string[] = [];
  for (const arg of argv) {
    if (arg === '--external') external = true;
    else if (arg.startsWith('-')) throw new Error(ciUsage);
    else positional.push(arg);
  }
  if (positional.length !== 1) throw new Error(ciUsage);
  return { external, productFile: positional[0] };
}

export type RunCiOptions = {
  external?: boolean;
  rootDir?: string;
  reportsDir?: string;
  healthTimeoutMs?: number;
};

function resolveProductRoot(productFile: string): string {
  const dir = path.dirname(path.resolve(productFile));
  try {
    return execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() || dir;
  } catch {
    return dir;
  }
}

export async function runCi(productFile: string, options: RunCiOptions = {}) {
  const external = Boolean(options.external);
  const product = loadProductSpec(productFile);
  const baseRoot = options.rootDir ?? resolveProductRoot(productFile);
  const baseReports = options.reportsDir ?? reportsDir;
  const healthTimeoutMs = options.healthTimeoutMs ?? 15000;
  const dir = projectionDir(baseRoot, product.projection);
  const report = path.join(baseReports, product.name);
  for (const file of ['junit.xml', 'lcov.info']) fs.rmSync(path.join(report, file), { force: true });
  const tests = verifiedProjection(dir, product.name);
  if (tests.some((test) => !product.projects.includes(test.project))) throw new Error('Projet hors produit.');
  const contracts = product.projects.map((name) => {
    const subDir = path.join(baseRoot, name);
    const projectDir = fs.existsSync(contractFileOf(subDir)) ? subDir : baseRoot;
    const contract = loadProject(projectDir);
    if (contract.name !== name) throw new Error(`Contrat de projet invalide · ${name}`);
    return contract;
  });
  if (!tests.length) throw new Error(`Aucun parcours projeté · ${product.name}`);
  await reportSourceStates(readManifest(dir), contracts);
  const secrets: Record<string, string> = Object.assign({}, ...contracts.map((contract) => readSecrets(contract).values));
  const required = new Set([...tests.flatMap((test) => test.secrets), ...contracts.flatMap((contract) => contract.ciSecrets ?? [])]);
  const missing = [...required].filter((name) => !secrets[name]);
  if (missing.length) throw new Error(`Secrets manquants · ${missing.join(', ')}`);
  if (!external) {
    for (const contract of contracts) {
      if (!contract.start) throw new Error(`Contrat sans bloc start · ${contract.name} : utilisez --external pour une cible déjà démarrée.`);
      await assertPortFree(new URL(contract.baseUrl), contract.name);
    }
  }
  try {
    if (tests.some((test) => !isBrowserProjection(test))) execFileSync('hurl', ['--version'], { stdio: 'ignore' });
  } catch {
    throw new Error('Hurl introuvable.');
  }
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'ctb-ci-'));
  const coverageDir = path.join(work, 'coverage');
  const postgres = external ? null : startPostgres(work, contracts);
  const apps: { child: ChildProcess; done: Promise<number> }[] = [];
  const results: TestResult[] = [];
  const stop = async () => {
    await Promise.all(apps.splice(0).map(stopApp));
    postgres?.stop();
  };
  const interrupt = () => {
    void stop().then(() => fs.rmSync(work, { recursive: true, force: true })).finally(() => process.exit(130));
  };
  process.once('SIGINT', interrupt);
  process.once('SIGTERM', interrupt);
  try {
    if (external) {
      await Promise.all(contracts.map((contract) => waitHealthy(contract, undefined, healthTimeoutMs)));
    } else {
      fs.mkdirSync(coverageDir);
      await postgres!.start();
      for (const contract of contracts) {
        const [command, ...args] = contract.start!.command;
        if (command !== 'node') throw new Error(`Démarrage Node requis · ${contract.name}`);
        const declared = Object.fromEntries(Object.entries(contract.start!.env ?? {}).map(([key, value]) =>
          [key, value.replace(/\$\{(\w+)\}/g, (_, variable: string) => postgres!.env[variable] ?? '')],
        ));
        const app = spawn(process.execPath, [
          '--import', 'data:text/javascript,process.on("SIGTERM"%2C()=>process.exit(0))',
          ...args.filter((arg) => arg !== '--watch' && !arg.startsWith('--inspect')),
        ], {
          cwd: contract.start!.cwd,
          env: {
            ...postgres!.env, ...declared, NODE_V8_COVERAGE: coverageDir,
            CTB_SECRETS_JSON: JSON.stringify(secrets), OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: '',
          },
          stdio: 'ignore',
        });
        apps.push({ child: app, done: completed(app) });
      }
      await Promise.all(contracts.map((contract, index) => waitHealthy(contract, apps[index].done, healthTimeoutMs)));
    }
    const playwrightConfig = path.join(work, 'playwright.config.mjs');
    if (tests.some(isBrowserProjection)) {
      fs.writeFileSync(playwrightConfig, 'export default ' + JSON.stringify({
        testDir: dir,
        outputDir: path.join(work, 'playwright'),
        workers: 1,
        reporter: 'json',
      }));
    }
    const reports = path.join(work, 'reports');
    fs.mkdirSync(reports);
    for (const test of tests) results.push(await replay(dir, test, secrets, playwrightConfig, reports));
    await stop();
    fs.mkdirSync(report, { recursive: true });
    const junitFile = path.join(report, 'junit.xml');
    fs.writeFileSync(junitFile, junit(product.name, results));
    let lcovFile: string | null = null;
    if (!external) {
      const coverage = lcov(contracts, coverageDir);
      if (!/^DA:\d+,1$/m.test(coverage)) throw new Error('Couverture serveur absente.');
      lcovFile = path.join(report, 'lcov.info');
      fs.writeFileSync(lcovFile, coverage);
    }
    const ok = results.every((result) => result.ok);
    return { ok, results, junitFile, lcovFile };
  } finally {
    process.removeListener('SIGINT', interrupt);
    process.removeListener('SIGTERM', interrupt);
    await stop();
    fs.rmSync(work, { recursive: true, force: true });
  }
}

async function run() {
  const { external, productFile } = parseCiArgs(process.argv.slice(2));
  const { ok } = await runCi(productFile, { external });
  if (!ok) process.exitCode = 1;
}

if (import.meta.main) {
  try {
    await run();
  } catch (error) {
    console.error((error as Error).message);
    process.exitCode = 1;
  }
}
