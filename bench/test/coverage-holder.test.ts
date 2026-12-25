import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { startHolder } from '../src/coverage-holder.ts';
import { ServerCoverage } from '../src/inspector.ts';
import { executedLines } from '../src/coverage.ts';

test('par le porteur, un banc relancé garde le détail par bloc et la mesure du chargement ; l arrêt de l application le détache', async () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ctb-holder-')));
  const file = path.join(dir, 'app.cjs');
  const source = [
    'function boot() {', '  return 1;', '}', 'function branch(n) {', '  if (n > 0) {', '    return 1;', '  }', '  return 2;', '}',
    'boot();', "process.on('SIGUSR2', () => process.exit(0));", 'setInterval(() => branch(1), 20);', '',
  ].join('\n');
  fs.writeFileSync(file, source);
  const url = pathToFileURL(file).href;
  const child = spawn(process.execPath, ['--inspect-wait=127.0.0.1:0', file], { stdio: ['ignore', 'ignore', 'pipe'] });
  const exited = new Promise<void>((resolve) => child.on('exit', () => resolve()));
  const holder = await (async () => {
    const address = await new Promise<string>((resolve, reject) => {
      let err = '';
      child.stderr!.on('data', (d) => {
        err += d;
        const m = /ws:\/\/(127\.0\.0\.1:\d+)\//.exec(err);
        if (m) resolve(m[1]);
      });
      setTimeout(() => reject(new Error('inspecteur non ouvert')), 5000);
    });
    return startHolder({ upstream: address });
  })();
  const address = `127.0.0.1:${holder.port}`;
  try {
    const first = new ServerCoverage(address, (u) => u === url);
    await first.ensure();
    assert.equal(first.held, true);
    assert.equal(first.startupPending, true);
    await new Promise((r) => setTimeout(r, 300));
    await first.settleStartup();
    const startup = first.startup?.get(url)?.lines ?? [];
    assert.ok(startup.includes(2), `chargement : ${startup}`);
    const target = first.target;
    first.close();

    // Banc relancé : nouvelle instance, même session tenue par le porteur.
    const second = new ServerCoverage(address, (u) => u === url);
    await second.ensure();
    assert.equal(second.held, true);
    assert.equal(second.joinedLate, false);
    assert.equal(second.startupPending, false);
    assert.equal(second.target, target);
    assert.deepEqual(second.startup?.get(url)?.lines, startup);
    await second.take();
    await new Promise((r) => setTimeout(r, 120));
    const script = (await second.take()).find((s) => s.url === url)!;
    const { lines, functions } = executedLines(source, script.functions);
    assert.deepEqual(functions.filter((f) => f.name === 'branch').map((f) => Boolean(f.coarse)), [false]);
    assert.ok(lines.includes(6) && !lines.includes(8), `branche non prise lisible : ${lines}`);

    let detached = '';
    second.onDetach = (reason) => (detached = reason);
    child.kill('SIGUSR2');
    await Promise.race([exited, new Promise((_, reject) => setTimeout(() => reject(new Error('application retenue par le porteur')), 3000))]);
    assert.match(detached, /executionContext|detached/);
    assert.equal(second.connected, false);
  } finally {
    child.kill('SIGKILL');
    await holder.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ctb status dit si le porteur tient la mesure, et la reprise quand il manque', async () => {
  const { holderLine } = await import('../bin/ctb.ts');
  const { appPrint } = await import('../src/holder-run.ts');
  const contract = { name: 'atelier', start: { command: ['node', '--inspect-wait=127.0.0.1:9339', 'srv.js'], cwd: '.', env: {} }, coverage: { server: { adapter: 'v8-inspector', address: '127.0.0.1:9339' } } } as any;
  const run = { pid: 1, port: 41000, appPrint: appPrint(contract), holderPrint: 'h' };
  assert.equal(holderLine(contract, true, run, 'h'), 'porteur de mesure actif (127.0.0.1:41000) : une relance du banc garde la mesure à la ligne');
  assert.equal(holderLine(contract, true, null, 'h'), "porteur de mesure absent : la prochaine relance du banc relancera l'application ; reprise : ctb app restart atelier");
  assert.match(holderLine(contract, true, { ...run, appPrint: 'autre' }, 'h') ?? '', /lancement de l'application changé/);
  assert.match(holderLine(contract, true, run, 'nouveau') ?? '', /code du porteur changé/);
  assert.equal(holderLine(contract, false, null, 'h'), null);
  assert.equal(holderLine({ ...contract, start: { ...contract.start, command: ['node', 'srv.js'] } }, true, null, 'h'), null);
});
