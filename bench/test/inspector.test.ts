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
