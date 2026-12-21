import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import { browserProjection } from '../bin/browser-projection-runtime.ts';
import { Browsers, Tab, describeBrowserAction, type BrowserAction } from '../src/browser.ts';
import { validateAction } from '../src/common.ts';

/**
 * Lecteur qui affiche une page publiée dans un iframe sandboxé d'origine opaque : le banc lit son contenu, agit dedans,
 * compte ses requêtes et ses scripts, et la projection Playwright fait de même.
 */

const game = `<!doctype html><html lang="fr"><body><main><h2>Carnet</h2>
<label>Invité <input id="guest"></label><button id="dictate">Dicter Invité</button><p id="out">vide</p></main>
<script>
function dictate() { document.getElementById('out').textContent = 'dicté : ' + document.getElementById('guest').value; fetch('/api/score'); }
document.getElementById('dictate').addEventListener('click', dictate);
</script></body></html>`;

const player = `<!doctype html><html lang="fr"><body><main><h1>Lecteur</h1><iframe title="Jeu" sandbox="allow-scripts" src="/raw/jeu"></iframe><button>Quitter</button></main></body></html>`;
const twice = (port: number) => `<!doctype html><html lang="fr"><body><main><h1>Deux</h1>
<iframe title="Jeu" sandbox="allow-scripts" src="/raw/jeu"></iframe>
<iframe title="Autre" name="autre" src="http://localhost:${port}/raw/jeu"></iframe></main></body></html>`;

let server: http.Server;
let origin: string;
let port: number;
const browsers = new Browsers();

before(async () => {
  server = http.createServer((req, res) => {
    if (req.url?.startsWith('/api/')) {
      // Page publiée d'origine opaque : l'application lui ouvre son API.
      res.setHeader('access-control-allow-origin', '*');
      res.setHeader('content-type', 'application/json');
      return res.end('{"ok":true}');
    }
    res.setHeader('content-type', 'text/html; charset=utf-8');
    res.end(req.url === '/raw/jeu' ? game : req.url === '/deux' ? twice(port) : player);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  port = (server.address() as { port: number }).port;
  origin = `http://127.0.0.1:${port}`;
});

after(async () => {
  await browsers.close();
  server.close();
});

const pool = { query: async () => ({ rows: [{ n: 0 }] }) } as any;
const coverage = { hold: async () => {}, release: async () => [] } as any;
const contract = () => ({ name: 'essai', dir: '/nulle-part', baseUrl: origin, health: '/', sources: [], coverage: {} }) as any;

const journey: BrowserAction[] = [
  { goto: '/' },
  { fill: { label: 'Invité', value: 'Alice' } },
  { click: { role: 'button', name: 'Dicter Invité' } },
];

async function record(tab: Tab, actions: BrowserAction[], expect?: string[][]) {
  const steps = [];
  for (const [i, action] of actions.entries()) {
    const aria = expect?.[i];
    steps.push(await tab.step({ action, contract: contract(), pool, server: coverage, variables: {}, ...(aria ? { expectScreen: (s) => JSON.stringify(s.aria) === JSON.stringify(aria) } : {}) }));
  }
  return steps;
}

test('l arbre d un pas imbrique le contenu de l iframe sandboxée, l action y trouve sa cible et le rejeu retrouve le même écran', async () => {
  const tab = await Tab.open(await browsers.get(false));
  let recorded;
  try {
    recorded = await record(tab, journey);
  } finally {
    await tab.close();
  }
  assert.deepEqual(recorded.map((s) => s.error), [null, null, null]);
  assert.deepEqual(recorded[0]!.measures.aria, [
    '- main:',
    '  - heading "Lecteur" [level=1]',
    '  - iframe:',
    '    - main:',
    '      - heading "Carnet" [level=2]',
    '      - text: Invité',
    '      - textbox "Invité"',
    '      - button "Dicter Invité"',
    '      - paragraph: vide',
    '  - button "Quitter"',
  ]);
  assert.ok(recorded[2]!.measures.aria.includes('      - paragraph: "dicté : Alice"'), recorded[2]!.measures.aria.join('\n'));
  assert.deepEqual(recorded[2]!.measures.network.map((n) => `${n.method} ${n.path} ${n.status}`), ['GET /api/score 200']);

  const replay = await Tab.open(await browsers.get(false));
  try {
    const again = await record(replay, journey, recorded.map((s) => s.measures.aria));
    assert.deepEqual(again.map((s) => s.screen?.matched), [true, true, true]);
    assert.deepEqual(again.map((s) => s.measures.aria), recorded.map((s) => s.measures.aria));
  } finally {
    await replay.close();
  }
});

test('une cible présente dans plusieurs cadres est refusée avec la liste ; le titre, le nom ou le rang désigne le cadre', async () => {
  const tab = await Tab.open(await browsers.get(false));
  try {
    await record(tab, [{ goto: '/deux' }]);
    const [ambiguous] = await record(tab, [{ click: { role: 'button', name: 'Dicter Invité' } }]);
    assert.equal(ambiguous!.outcome, 'failed');
    assert.equal(ambiguous!.error, 'cible présente dans plusieurs cadres : cadre « Jeu » (rang 1), cadre « Autre » (rang 2) ; précisez le cadre par "frame" (titre, nom ou rang)');
    const designated = await record(tab, [
      { fill: { label: 'Invité', value: 'Bob', frame: 'Autre' } },
      { click: { role: 'button', name: 'Dicter Invité', frame: 'autre' } },
      { fill: { label: 'Invité', value: 'Eve', frame: 1 } },
      { press: { key: 'Enter', label: 'Invité', frame: 1 } },
    ]);
    assert.deepEqual(designated.map((s) => s.error), [null, null, null, null]);
    const aria = designated[1]!.measures.aria;
    assert.ok(aria.includes('      - paragraph: "dicté : Bob"') && aria.includes('      - paragraph: vide'), aria.join('\n'));
    const [absent] = await record(tab, [{ click: { role: 'button', name: 'Dicter Invité', frame: 'Nulle' } }]);
    assert.match(absent!.error!, /^aucun cadre « Nulle » après 5000 ms ; cadres : page \(rang 0\), cadre « Jeu » \(rang 1\), cadre « Autre » \(rang 2\)$/);
  } finally {
    await tab.close();
  }
});

test('le pas avec cadre est une action valide et décrite ; un cadre vide ou négatif est refusé', () => {
  assert.ok(validateAction({ click: { role: 'button', name: 'Dicter Invité', frame: 'Jeu' } }));
  assert.ok(validateAction({ fill: { label: 'Invité', value: 'x', frame: 0 } }));
  assert.ok(validateAction({ click: { role: 'button', name: 'Dicter Invité' } }));
  assert.ok(!validateAction({ click: { role: 'button', name: 'Dicter Invité', frame: '' } }));
  assert.ok(!validateAction({ click: { role: 'button', name: 'Dicter Invité', frame: -1 } }));
  assert.equal(describeBrowserAction({ click: { role: 'button', name: 'Dicter Invité', frame: 'Jeu' } }), 'cliquer sur button « Dicter Invité » (cadre « Jeu »)');
});

test('la collecte V8 du navigateur compte les scripts de l iframe servie par l application', async () => {
  const tab = await Tab.open(await browsers.get(false));
  try {
    await tab.page.goto(origin + '/');
    await tab.page.frameLocator('iframe').getByRole('button', { name: 'Dicter Invité' }).click();
    const scripts = await tab.takeBrowserCoverage({ ...contract(), sources: [{ dir: '.', side: 'browser' }] });
    const own = scripts.find((s) => s.url === `${origin}/raw/jeu`);
    assert.ok(own?.source?.includes('function dictate'), JSON.stringify(scripts.map((s) => s.url)));
  } finally {
    await tab.close();
  }
});

test('une iframe exécutée dans un autre processus a sa propre collecte V8', async () => {
  const { chromium } = await import('playwright');
  const isolated = await chromium.launch({ headless: true, args: ['--site-per-process', '--mute-audio'] });
  try {
    const tab = await Tab.open(isolated);
    await tab.page.goto(origin + '/');
    await tab.page.frameLocator('iframe').getByRole('button', { name: 'Dicter Invité' }).click();
    for (let i = 0; i < 50 && !tab.frameSessions.size; i++) await new Promise((r) => setTimeout(r, 20));
    assert.equal(tab.frameSessions.size, 1);
    await tab.page.frameLocator('iframe').getByRole('button', { name: 'Dicter Invité' }).click();
    const scripts = await tab.takeBrowserCoverage({ ...contract(), sources: [{ dir: '.', side: 'browser' }] });
    const own = scripts.find((s) => s.url === `${origin}/raw/jeu`);
    assert.ok(own?.source?.includes('function dictate'), JSON.stringify(scripts.map((s) => s.url)));
    assert.ok(own!.functions.some((f) => f.functionName === 'dictate' && f.ranges[0]!.count > 0));
    await tab.close();
  } finally {
    await isolated.close();
  }
});

test('la projection Playwright agit dans l iframe et lit le même arbre que le banc', async () => {
  const tab = await Tab.open(await browsers.get(false));
  let recorded;
  try {
    recorded = await record(tab, journey);
  } finally {
    await tab.close();
  }
  const browser = await browsers.get(false);
  const context = await browser.newContext({ viewport: { width: 1100, height: 800 }, locale: 'fr-FR' });
  try {
    const page = await context.newPage();
    const runner = await browserProjection(page, browser, { variables: {}, rules: [], screenWaitMs: 2000 });
    const performs = [
      () => page.goto(origin + '/'),
      () => runner.inFrames(page, (root) => root.getByLabel(runner.value('Invité'), { exact: true })).then((target) => target.fill(runner.value('Alice'))),
      () => runner.inFrames(page, (root) => root.getByRole('button', { name: runner.value('Dicter Invité'), exact: true })).then((target) => target.click()),
    ];
    for (const [i, step] of recorded.entries()) {
      await runner.step(i + 1, performs[i]!, {
        url: step.measures.url,
        aria: step.measures.aria,
        text: step.measures.text,
        network: step.measures.network.map((n) => `${n.method} ${n.path} → ${n.status}`).sort(),
      });
    }
  } finally {
    await context.close();
  }
});

test('la projection porte à l identique les fonctions de cadres du banc', () => {
  const bench = fs.readFileSync(new URL('../src/frames.ts', import.meta.url), 'utf8').split('\n').slice(2).join('\n');
  const runtime = fs.readFileSync(new URL('../bin/browser-projection-runtime.ts', import.meta.url), 'utf8');
  const block = /\/\/ <cadres>\n([\s\S]*?)\/\/ <\/cadres>\n/.exec(runtime)?.[1];
  assert.equal(block, bench);
});
