import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { ServerCoverage } from '../src/inspector.ts';

test('sans inspecteur, la couverture prise est vide et dit pourquoi', async () => {
  const inspector = new ServerCoverage('127.0.0.1:9');
  const scripts = await inspector.take();
  assert.deepEqual([...scripts], []);
  assert.match(scripts.missed ?? '', /^inspecteur non joint \(/);
  assert.equal(await inspector.targetId(), null);
  inspector.suspend(10000);
  assert.match((await inspector.take()).missed ?? '', /suspendu/);
  assert.equal((await inspector.release({})).missed, 'fenêtre du serveur non détenue');
});

test('l\'identifiant de la cible se lit sans se joindre et change avec le processus', async () => {
  const start = async () => {
    const child = spawn(process.execPath, ['--inspect=127.0.0.1:0', '-e', 'setInterval(() => {}, 1000)'], { stdio: ['ignore', 'ignore', 'pipe'] });
    const address = await new Promise<string>((resolve, reject) => {
      let err = '';
      child.stderr!.on('data', (d) => {
        err += d;
        const m = /ws:\/\/(127\.0\.0\.1:\d+)\//.exec(err);
        if (m) resolve(m[1]);
      });
      setTimeout(() => reject(new Error('inspecteur non ouvert')), 5000);
    });
    return { child, address };
  };
  const first = await start();
  const second = await start();
  try {
    const inspector = new ServerCoverage(first.address);
    const before = await inspector.targetId();
    assert.ok(before);
    assert.equal(inspector.connected, false);
    await inspector.ensure();
    assert.equal(inspector.target, before);
    const scripts = await inspector.take();
    assert.equal(scripts.missed, undefined);
    inspector.close();
    inspector.address = second.address;
    const after = await inspector.targetId();
    assert.ok(after && after !== before);
  } finally {
    first.child.kill('SIGKILL');
    second.child.kill('SIGKILL');
  }
});

test('jointe à un processus en --inspect-wait, la couverture du chargement compte le corps d\'une fonction d\'amorçage', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const { pathToFileURL } = await import('node:url');
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ctb-boot-')));
  const file = path.join(dir, 'boot.cjs');
  fs.writeFileSync(file, ['const state = [];', 'function boot() {', '  state.push(1);', '  return state.length;', '}', 'function later() {', '  return 2;', '}', 'boot();', 'setInterval(() => {}, 1000);', ''].join('\n'));
  const url = pathToFileURL(file).href;
  const child = spawn(process.execPath, ['--inspect-wait=127.0.0.1:0', file], { stdio: ['ignore', 'ignore', 'pipe'] });
  try {
    const address = await new Promise<string>((resolve, reject) => {
      let err = '';
      child.stderr!.on('data', (d) => {
        err += d;
        const m = /ws:\/\/(127\.0\.0\.1:\d+)\//.exec(err);
        if (m) resolve(m[1]);
      });
      setTimeout(() => reject(new Error('inspecteur non ouvert')), 5000);
    });
    const inspector = new ServerCoverage(address, (u) => u === url);
    await inspector.ensure();
    assert.equal(inspector.startupPending, true);
    assert.equal(inspector.joinedLate, false);
    assert.equal(inspector.pid, child.pid);
    await new Promise((r) => setTimeout(r, 300));
    await inspector.settleStartup();
    assert.equal(inspector.startupPending, false);
    const lines = inspector.startup?.get(url)?.lines ?? [];
    assert.ok(lines.includes(3) && lines.includes(9), `lignes du chargement : ${lines}`);
    assert.ok(!lines.includes(7), 'corps de later() non exécuté');
    // La prise suivante est une fenêtre ordinaire.
    assert.equal((await inspector.take()).missed, undefined);
    inspector.close();
    // Jointe de nouveau au même processus déjà en marche : le chargement n'est pas mesuré.
    await inspector.ensure();
    assert.equal(inspector.startupPending, false);
    assert.equal(inspector.startup, null);
    assert.equal(inspector.joinedLate, true);
    inspector.close();
  } finally {
    child.kill('SIGKILL');
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('jointe à un processus déjà en marche, V8 ne rend que l appel des fonctions déjà compilées : mesure sans détail', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const { pathToFileURL } = await import('node:url');
  const { executedLines, withoutDetail } = await import('../src/coverage.ts');
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ctb-late-')));
  const file = path.join(dir, 'late.cjs');
  fs.writeFileSync(file, ['function tick(n) {', '  if (n > 0) {', '    return n;', '  }', '  return 0;', '}', 'setInterval(() => tick(1), 20);', ''].join('\n'));
  const url = pathToFileURL(file).href;
  const child = spawn(process.execPath, ['--inspect=127.0.0.1:0', file], { stdio: ['ignore', 'ignore', 'pipe'] });
  try {
    const address = await new Promise<string>((resolve, reject) => {
      let err = '';
      child.stderr!.on('data', (d) => {
        err += d;
        const m = /ws:\/\/(127\.0\.0\.1:\d+)\//.exec(err);
        if (m) resolve(m[1]);
      });
      setTimeout(() => reject(new Error('inspecteur non ouvert')), 5000);
    });
    await new Promise((r) => setTimeout(r, 200));
    const inspector = new ServerCoverage(address, (u) => u === url);
    await inspector.ensure();
    assert.equal(inspector.joinedLate, true);
    await inspector.take();
    await new Promise((r) => setTimeout(r, 150));
    const script = (await inspector.take()).find((s) => s.url === url)!;
    const { lines, functions } = executedLines(fs.readFileSync(file, 'utf8'), script.functions);
    assert.deepEqual(functions.filter((f) => f.name === 'tick').map((f) => f.coarse), [true]);
    assert.ok(!lines.includes(3), 'aucune ligne attestée dans une fonction sans détail');
    assert.equal(withoutDetail({ [file]: { hash: 'h', side: 'server', lines, functions } }), true);
    inspector.close();
  } finally {
    child.kill('SIGKILL');
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
