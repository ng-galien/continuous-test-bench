import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { launchGameBrowser, type Browser } from '../src/browser.ts';
import { playRuleInverses, playRules } from '../src/finish/play-rules.ts';
import { loadGame, type GameFiles } from '../src/finish/rules.ts';

/** Page témoin : une liste qui défile au doigt, ou bloquée ; une commande qui change de couleur quand elle est active. */
const page = (locked: boolean): string => `<!doctype html><meta name="viewport" content="width=device-width"><style>
body{margin:0;background:#fff;height:100vh;overflow:hidden} #list{position:absolute;left:0;top:0;width:300px;height:300px;overflow:${locked ? 'hidden' : 'auto'}}
#list button{display:block;width:280px;height:60px} #mode{position:absolute;left:20px;top:400px;width:80px;height:60px;border:0;background:oklch(0.6 0.1 250)} #mode[aria-pressed=true]{background:oklch(0.9 0.05 250)}
#under{position:absolute;left:150px;top:400px;width:60px;height:60px} #over{position:absolute;left:140px;top:390px;width:90px;height:90px;background:#ccc}
</style><div id="list">${Array.from({ length: 12 }, (_, i) => `<button id="row${i}">Choix ${i}</button>`).join('')}</div>
<button id="mode" aria-pressed="false">Mode</button><button id="under">Sous</button><div id="over"></div><script>
document.getElementById('mode').onclick = (e) => e.target.setAttribute('aria-pressed', e.target.getAttribute('aria-pressed') !== 'true');
document.getElementById('row11').onclick = (e) => { e.target.dataset.on = ''; };
</script>`;

const drag = [[0.3, 0.45], [0.3, 0.35], [0.3, 0.2], [0.3, 0.05]].map((at) => ({ finger: 1, at }));
const swipe = [...drag, { lift: 1 }, { run: 100 }, ...drag, { lift: 1 }];
const last = { kind: 'count', target: { element: 'last', with: '[data-on]' } };
const once = { atLeast: 1 };
const scenes = {
  open: { screen: 'phone', framed: false, steps: [] },
  tapped: { screen: 'phone', framed: false, steps: [{ tap: 'last' }] },
  touched: { screen: 'phone', framed: false, steps: [{ touch: 'last' }] },
  swiped: { screen: 'phone', framed: false, steps: [...swipe, { until: { kind: 'reachable', target: 'last' }, expected: once, within: 3000 }, { touch: 'last' }] },
  covered: { screen: 'phone', framed: false, steps: [{ touch: 'under' }] },
  pressed: { screen: 'phone', framed: false, steps: [{ keep: 'idle', of: 'mode' }, { touch: 'mode' }] },
};
const against = { to: { kept: 'idle' }, read: 'distance' };
const checks: Record<string, { scene: string; measure: object; expected: object; inverse?: object }> = {
  tapped: { scene: 'tapped', measure: last, expected: once },
  touched: { scene: 'touched', measure: last, expected: once },
  swiped: { scene: 'swiped', measure: last, expected: once },
  covered: { scene: 'covered', measure: last, expected: once },
  reachable: { scene: 'open', measure: { kind: 'reachable', target: 'both' }, expected: once },
  state: { scene: 'pressed', measure: { kind: 'color', target: 'mode', ...against }, expected: { atLeast: 10 }, inverse: { scene: 'open' } },
  changed: { scene: 'pressed', measure: { kind: 'changed', target: 'mode', since: 'idle' }, expected: { atLeast: 0.5 }, inverse: { steps: [{ touch: 'mode' }] } },
  contrast: { scene: 'open', measure: { kind: 'color', target: 'mode', to: { target: 'page' }, read: 'contrast' }, expected: { atLeast: 3 }, inverse: { steps: [{ restyle: 'mode', css: { background: '#eee' } }] } },
  blind: { scene: 'open', measure: { kind: 'box', target: 'mode', read: 'touch' }, expected: { atLeast: 10 }, inverse: { steps: [{ restyle: 'mode', css: { width: '30px' } }], absent: { atMost: 24 } } },
};
const host = { sandbox: 'allow-scripts', onLoad: [], replies: [], save: { match: {}, path: 'state' } };
const elements = { last: '#row11', mode: '#mode', under: '#under', page: 'body', both: '#mode, #under' };

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctb-inverse-'));
let server: http.Server;
let origin = '';
let browser: Browser;

function sheet(name: string, asked = checks): string {
  const entries = Object.entries(asked).map(([id, check]) => ({ id, label: 'Règle témoin', level: 'essential', description: 'Règle.', checks: [{ label: id, ...check }] }));
  fs.writeFileSync(path.join(dir, 'display.json'), JSON.stringify({ version: 1, widths: [360], heights: { touch: 640, pointer: 640 }, touchBelow: 768, thresholds: false, rules: {} }));
  fs.writeFileSync(path.join(dir, `${name}.rules.json`), JSON.stringify({ version: 1, label: 'Témoins', traits: {}, display: 'display.json', host, screens: { phone: { width: 360, height: 640, touch: true } }, elements: {}, moves: {}, scenes, entries }));
  const file = path.join(dir, `${name}.json`);
  fs.writeFileSync(file, JSON.stringify({ version: 1, game: 'toy', label: 'Jeu témoin', rules: `${name}.rules.json`, page: { url: `${origin}/${name}` }, traits: [], elements, moves: {} }));
  return file;
}

function loaded(file: string): GameFiles {
  const files = loadGame(file);
  assert.ok(!('faults' in files), JSON.stringify(files));
  return files;
}

before(async () => {
  server = http.createServer((request, response) => void response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(page(request.url === '/locked')));
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const address = server.address();
  origin = `http://127.0.0.1:${address && typeof address === 'object' ? address.port : 0}`;
  browser = await launchGameBrowser();
});

after(async () => {
  await browser.close();
  server.close();
  fs.rmSync(dir, { recursive: true });
});

test('toucher sans défilement échoue sur un défilement cassé, que tap masque ; deux couleurs et deux états se comparent', async () => {
  const judged = async (name: string) => {
    const files = loaded(sheet(name));
    const results = await playRules(browser, { files, url: files.game.page.url, entries: files.rules.entries, told: () => {} });
    return Object.fromEntries(results.map(({ id, verdict, checks: [check] }) => [id, { verdict, detail: check?.detail ?? '' }]));
  };
  const [open, locked] = [await judged('open'), await judged('locked')];
  assert.deepEqual([open['tapped']?.verdict, locked['tapped']?.verdict], ['respected', 'respected']);
  assert.match(open['touched']?.detail ?? '', /commande 1, touch : #row11 hors de la vue/);
  assert.equal(open['swiped']?.verdict, 'respected', open['swiped']?.detail);
  assert.equal(locked['swiped']?.verdict, 'unproven');
  assert.match(open['covered']?.detail ?? '', /#under recouvert par #over/);
  assert.deepEqual(open['reachable'], { verdict: 'broken', detail: '#under recouvert par #over' });
  assert.deepEqual([open['state']?.verdict, open['changed']?.verdict, open['contrast']?.verdict], ['respected', 'respected', 'respected'], JSON.stringify(open));
});

test('la contre-épreuve d une règle commune dit si son seuil sépare', async () => {
  const files = loaded(sheet('open'));
  const results = await playRuleInverses(browser, { files, url: files.game.page.url, told: () => {} });
  assert.deepEqual(results.map(({ id, verdict }) => [id, verdict]), [['state', 'separates'], ['changed', 'separates'], ['contrast', 'separates'], ['blind', 'blind']], JSON.stringify(results));
});

test('ctb finish --inverse joue la contre-épreuve d une fiche ; un seuil aveugle rend 1', async () => {
  const run = async (point: string) => {
    const child = spawn(process.execPath, ['bench/bin/finish.ts', sheet('open'), '--inverse', '--point', point], { stdio: ['ignore', 'pipe', 'pipe'] });
    let text = '';
    for (const out of [child.stdout, child.stderr]) out.on('data', (part) => (text += part));
    const code = await new Promise((done) => child.on('close', done));
    return { code, text };
  };
  const [good, blind, none] = [await run('contrast'), await run('blind'), await run('tapped')];
  assert.equal(good.code, 0, good.text);
  assert.match(good.text, /sépare +contrast/);
  assert.equal(blind.code, 1, blind.text);
  assert.match(blind.text, /ne sépare pas +blind/);
  assert.equal(none.code, 2);
  assert.match(none.text, /ne déclare de contre-épreuve/);
});

test('une contre-épreuve vers une scène inconnue, ou sur une mesure sans scène, est refusée', () => {
  const refused = (check: object): string => {
    const files = loadGame(sheet('refused', { only: { ...checks['blind'], ...check } as (typeof checks)[string] }));
    return 'faults' in files ? files.faults.map(({ message }) => message).join('\n') : '';
  };
  assert.match(refused({ inverse: { scene: 'nulle' } }), /scène de contre-épreuve inconnue : nulle/);
  assert.match(refused({ scene: undefined, measure: { kind: 'weight' } }), /n’a pas de contre-épreuve/);
});
