import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { servedStamp, sourcesHash, stampFile, stampLines, type BuildStamp } from '../src/build-stamp.ts';

test('ctb status dit la version servie par le banc et avertit quand elle diffère des sources du dépôt', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctb-stamp-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bench = path.join(dir, 'bench');
  fs.mkdirSync(path.join(bench, 'src'), { recursive: true });
  fs.mkdirSync(path.join(bench, 'test'));
  fs.writeFileSync(path.join(bench, 'src', 'a.ts'), 'export const a = 1;\n');
  const first = sourcesHash(bench);
  fs.writeFileSync(path.join(bench, 'test', 'a.test.ts'), 'test');
  assert.equal(sourcesHash(bench), first, 'les tests ne comptent pas');
  fs.writeFileSync(path.join(bench, 'src', 'a.ts'), 'export const a = 2;\n');
  const second = sourcesHash(bench);
  assert.notEqual(second, first);

  const served: BuildStamp = { sources: first, commit: 'abc1234', dirty: true, builtAt: '2026-12-21T18:00:00.000Z' };
  const repo: BuildStamp = { sources: second, commit: 'abc1234', dirty: true, builtAt: '2026-12-21T19:00:00.000Z' };
  const lines = stampLines(served, repo);
  assert.match(lines[0]!, /^version      abc1234 \+ modifications locales, sources [0-9a-f]{16}, construite le /);
  assert.match(lines[1]!, /le banc ne sert pas le code du dépôt \(sources [0-9a-f]{16}, abc1234 \+ modifications locales\) : npm run build puis ctb restart-bench/);
  assert.equal(stampLines({ ...served, sources: second }, repo).length, 1);
  assert.match(stampLines(undefined, repo)[0]!, /inconnue/);

  const dist = path.join(dir, 'dist');
  fs.mkdirSync(dist);
  fs.writeFileSync(stampFile(dist), JSON.stringify(served));
  assert.deepEqual(servedStamp(dist, dir), served);
  assert.equal(servedStamp(bench, dir).sources, second, 'lancé depuis les sources : leur version');
});
