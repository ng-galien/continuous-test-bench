import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { Browsers, Tab } from '../src/browser.ts';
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

/**
 * Pas dont le clic exécute du code puis recharge la page : la couverture du document qui part est relevée avant la
 * navigation et rendue avec celle du pas. Le test précédent relève entre deux navigations et ne voyait pas ce cas.
 */
test('document rechargé pendant un pas : la couverture du document sortant est rendue avec le pas', async () => {
  const source = ['function act() {', "  document.title = 'clicked';", '  location.reload();', '}', "document.querySelector('button').onclick = act;", ''].join('\n');
  const server = http
    .createServer((req, res) => {
      if (req.url?.startsWith('/act.js')) {
        res.setHeader('content-type', 'text/javascript');
        res.end(source);
        return;
      }
      res.setHeader('content-type', 'text/html');
      res.end('<button>go</button><script src="/act.js"></script>');
    })
    .listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const browsers = new Browsers();
  const tab = await Tab.open(await browsers.get(false));
  try {
    const pool = { query: async () => ({ rows: [{ n: 0 }] }) } as any;
    const coverage = { hold: async () => {}, release: async () => [] } as any;
    const contract = { name: 'essai', dir: '/nulle-part', baseUrl: base, health: '/', sources: [{ dir: 'web', side: 'browser' }], coverage: {} } as any;
    await tab.step({ action: { goto: '/' }, contract, pool, server: coverage, variables: {} });
    await Promise.all([tab.page.waitForEvent('load'), tab.page.click('button')]);
    const scripts = (await tab.takeBrowserCoverage(contract)).filter((s) => s.url.endsWith('/act.js'));
    const counts = scripts.map((s) => s.functions.find((f) => f.functionName === 'act')?.ranges[0].count ?? 0);
    assert.deepEqual(counts.sort(), [0, 1], 'le document sortant (act exécutée) et le nouveau (non exécutée)');
    const departed = scripts.find((s) => s.functions.some((f) => f.functionName === 'act' && f.ranges[0].count === 1))!;
    assert.equal(departed.source, source, 'source du document sortant lue avant son départ');
    assert.deepEqual(executedLines(source, departed.functions).lines.filter((l) => l <= 4), [1, 2, 3, 4]);
  } finally {
    await tab.close();
    await browsers.close();
    server.close();
  }
});

/** Script assez gros et en cache HTTP chargé plusieurs fois : Chromium le servirait depuis son cache de code, sans détail de blocs. */
test('script rechargé plusieurs fois depuis le cache : chaque chargement garde le détail de ses blocs', async () => {
  const filler = Array.from({ length: 400 }, (_, i) => `function f${i}(x) { if (x > ${i}) { return x * ${i}; } return x + ${i}; }`).join('\n');
  const source = `${filler}\nfunction boot(m) {\n  if (m) { document.title = 'a'; } else { document.title = 'b'; }\n}\nboot(location.search.length > 3);\n`;
  const server = http
    .createServer((req, res) => {
      if (req.url?.startsWith('/big.js')) {
        res.setHeader('content-type', 'text/javascript');
        res.setHeader('cache-control', 'max-age=3600');
        res.end(source);
        return;
      }
      res.setHeader('content-type', 'text/html');
      res.end('<script src="/big.js"></script>');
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
    for (let i = 0; i < 4; i++) {
      await page.goto(`${base}/?m=${i}`);
      const { result } = (await cdp.send('Profiler.takePreciseCoverage')) as unknown as { result: V8Script[] };
      const boot = result.find((s) => s.url.endsWith('/big.js'))!.functions.find((f) => f.functionName === 'boot')!;
      assert.notEqual(boot.isBlockCoverage, false, `chargement ${i + 1} : boot connue seulement par son appel`);
    }
  } finally {
    await browsers.close();
    server.close();
  }
});
