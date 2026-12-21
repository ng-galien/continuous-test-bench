import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { Browsers } from '../src/browser.ts';
import { coarselyExecuted, executedLines, type V8Script } from '../src/coverage.ts';

/**
 * Parcours qui charge deux fois le même script dans le même onglet : chaque chargement exécute une autre branche, et le
 * navigateur du banc rend les blocs des deux chargements, lignes attestées exactes.
 */

const app = [
  'function pick(mode) {', // 1
  "  if (mode === 'a') {", // 2
  "    document.title = 'A';", // 3
  '  } else {', // 4
  "    document.title = 'B';", // 5
  '  }', // 6
  '}', // 7
  "pick(new URLSearchParams(location.search).get('m'));", // 8
  '',
].join('\n');

test('script rechargé dans le même onglet : blocs de chaque chargement, branche exécutée seule attestée', async () => {
  const server = http
    .createServer((req, res) => {
      if (req.url?.startsWith('/app.js')) {
        res.setHeader('content-type', 'text/javascript');
        res.setHeader('cache-control', 'max-age=3600');
        res.end(app);
        return;
      }
      res.setHeader('content-type', 'text/html');
      res.end('<script src="/app.js"></script>');
    })
    .listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const browsers = new Browsers();
  try {
    const page = await (await (await browsers.get(false)).newContext()).newPage();
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Profiler.enable');
    await cdp.send('Profiler.startPreciseCoverage', { callCount: true, detailed: true });
    const take = async () => {
      const { result } = (await cdp.send('Profiler.takePreciseCoverage')) as unknown as { result: V8Script[] };
      const scripts = result.filter((s) => s.url.endsWith('/app.js'));
      assert.ok(scripts.length, 'script mesuré');
      for (const s of scripts) assert.ok(!s.functions.some(coarselyExecuted), 'aucune fonction connue seulement par son appel');
      return new Set(scripts.flatMap((s) => executedLines(app, s.functions).lines));
    };
    await page.goto(`${base}/?m=a`);
    const first = await take();
    await page.goto(`${base}/?m=b`);
    const second = await take();
    for (const l of [2, 3, 8]) assert.ok(first.has(l), `premier chargement, ligne ${l} : ${[...first]}`);
    assert.ok(!first.has(5), `premier chargement, ligne 5 non exécutée : ${[...first]}`);
    for (const l of [2, 5, 8]) assert.ok(second.has(l), `second chargement, ligne ${l} : ${[...second]}`);
    assert.ok(!second.has(3), `second chargement, ligne 3 non exécutée : ${[...second]}`);
  } finally {
    await browsers.close();
    server.close();
  }
});
