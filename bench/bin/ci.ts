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
import { fileOf, loadProject, root, type Contract } from '../src/config.ts';
import { executedLines, type V8Script } from '../src/coverage.ts';
import { loadProductSpec, projectionDir } from '../src/product-spec.ts';
import { isBrowserProjection, verifiedProjection, type ProjectedJourney } from '../src/projection.ts';
import { listSources, significantLines, sourceDirOf, urlToSource } from '../src/sources.ts';

type TestResult = { test: ProjectedJourney; ok: boolean; seconds: number };
const taskEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
  !/^(CTB_SECRET_|HURL_|PG|NODE_V8_COVERAGE|CTB_SECRETS_JSON|PWDEBUG)/.test(key),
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

async function waitHealthy(contract: Contract, processDone: Promise<number>) {
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    const closed = await Promise.race([processDone.then(() => true), sleep(100, false)]);
    if (closed) break;
    const response = await fetch(contract.baseUrl + contract.health, { signal: AbortSignal.timeout(700) }).catch(() => null);
    if (response?.ok) return;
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

async function replay(dir: string, test: ProjectedJourney, secrets: Record<string, string>, playwrightConfig: string) {
  const env = { ...taskEnv };
  const browser = isBrowserProjection(test);
  const file = path.join(dir, test.file);
  let command: string;
  let args: string[];
  if (browser) {
    for (const name of test.secrets) env[`CTB_SECRET_${name}`] = secrets[name];
    const cli = createRequire(import.meta.url).resolve('@playwright/test/cli');
    command = process.execPath;
    args = [cli, 'test', '--config', playwrightConfig, '^' + file.replace(/[.*+?^$(){}|[\]\\]/g, '\\$&') + '$'];
  } else {
    for (const name of test.secrets) env[`HURL_SECRET_${name}`] = secrets[name];
    for (const [name, spec] of Object.entries(test.variables)) {
      env[`HURL_VARIABLE_${name}`] = `${spec.prefix}-${crypto.randomBytes(6).toString('hex')}`;
    }
    command = 'hurl';
    args = ['--test', '--max-time', '20', '--', file];
  }
  const start = performance.now();
  const child = spawn(command, args, { env, stdio: 'ignore' });
  const ok = await completed(child) === 0;
  console.log(`${ok ? 'Parcours propre' : 'Parcours en échec'} · ${test.journey}`);
  return { test, ok, seconds: (performance.now() - start) / 1000 };
}

function junit(product: string, results: TestResult[]) {
  const items = results.map(({ test, ok, seconds }) =>
    `  <testcase classname="${xml(test.project)}" name="${xml(test.journey)}" time="${seconds.toFixed(3)}">${ok ? '' : `<failure message="Échec ${isBrowserProjection(test) ? 'Playwright' : 'Hurl'}"/>`}</testcase>`,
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

async function run() {
  if (process.argv.length !== 3) throw new Error('Usage : node bench/bin/ci.ts <déclaration du produit>');
  const product = loadProductSpec(process.argv[2]);
  const dir = projectionDir(root, product.projection);
  const report = path.join(root, 'test-results', product.name);
  for (const file of ['junit.xml', 'lcov.info']) fs.rmSync(path.join(report, file), { force: true });
  const tests = verifiedProjection(dir, product.name);
  if (tests.some((test) => !product.projects.includes(test.project))) throw new Error('Projet hors produit.');
  const contracts = product.projects.map((name) => {
    const contract = loadProject(path.join(root, name));
    if (contract.name !== name) throw new Error(`Contrat de projet invalide · ${name}`);
    return contract;
  });
  if (!tests.length) throw new Error(`Aucun parcours projeté · ${product.name}`);
  const secrets = Object.fromEntries(Object.entries(process.env).flatMap(([name, value]) =>
    name.startsWith('CTB_SECRET_') && value ? [[name.slice('CTB_SECRET_'.length), value]] : [],
  ));
  const required = new Set([...tests.flatMap((test) => test.secrets), ...contracts.flatMap((contract) => contract.ciSecrets ?? [])]);
  const missing = [...required].filter((name) => !secrets[name]);
  if (missing.length) throw new Error(`Secrets manquants · ${missing.join(', ')}`);
  try {
    if (tests.some((test) => !isBrowserProjection(test))) execFileSync('hurl', ['--version'], { stdio: 'ignore' });
  } catch {
    throw new Error('Hurl introuvable.');
  }
  for (const contract of contracts) await assertPortFree(new URL(contract.baseUrl), contract.name);
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'ctb-ci-'));
  const coverageDir = path.join(work, 'coverage');
  const postgres = startPostgres(work, contracts);
  const apps: { child: ChildProcess; done: Promise<number> }[] = [];
  const results: TestResult[] = [];
  const stop = async () => {
    await Promise.all(apps.splice(0).map(stopApp));
    postgres.stop();
  };
  const interrupt = () => {
    void stop().then(() => fs.rmSync(work, { recursive: true, force: true })).finally(() => process.exit(130));
  };
  process.once('SIGINT', interrupt);
  process.once('SIGTERM', interrupt);
  try {
    fs.mkdirSync(coverageDir);
    await postgres.start();
    for (const contract of contracts) {
      const [command, ...args] = contract.start.command;
      if (command !== 'node') throw new Error(`Démarrage Node requis · ${contract.name}`);
      const declared = Object.fromEntries(Object.entries(contract.start.env).map(([key, value]) =>
        [key, value.replace(/\$\{(\w+)\}/g, (_, variable: string) => postgres.env[variable] ?? '')],
      ));
      const app = spawn(process.execPath, [
        '--import', 'data:text/javascript,process.on("SIGTERM"%2C()=>process.exit(0))',
        ...args.filter((arg) => arg !== '--watch' && !arg.startsWith('--inspect')),
      ], {
        cwd: contract.start.cwd,
        env: {
          ...postgres.env, ...declared, NODE_V8_COVERAGE: coverageDir,
          CTB_SECRETS_JSON: JSON.stringify(secrets), OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: '',
        },
        stdio: 'ignore',
      });
      apps.push({ child: app, done: completed(app) });
    }
    await Promise.all(contracts.map((contract, index) => waitHealthy(contract, apps[index].done)));
    const playwrightConfig = path.join(work, 'playwright.config.mjs');
    if (tests.some(isBrowserProjection)) {
      fs.writeFileSync(playwrightConfig, 'export default ' + JSON.stringify({
        testDir: dir,
        outputDir: path.join(work, 'playwright'),
        workers: 1,
        reporter: 'dot',
      }));
    }
    for (const test of tests) results.push(await replay(dir, test, secrets, playwrightConfig));
    await stop();
    fs.mkdirSync(report, { recursive: true });
    fs.writeFileSync(path.join(report, 'junit.xml'), junit(product.name, results));
    const coverage = lcov(contracts, coverageDir);
    if (!/^DA:\d+,1$/m.test(coverage)) throw new Error('Couverture serveur absente.');
    fs.writeFileSync(path.join(report, 'lcov.info'), coverage);
    if (results.some((result) => !result.ok)) process.exitCode = 1;
  } finally {
    process.removeListener('SIGINT', interrupt);
    process.removeListener('SIGTERM', interrupt);
    await stop();
    fs.rmSync(work, { recursive: true, force: true });
  }
}

try {
  await run();
} catch (error) {
  console.error((error as Error).message);
  process.exitCode = 1;
}
