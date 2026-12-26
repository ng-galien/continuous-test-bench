import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { launchGameBrowser, type Browser } from '../src/browser.ts';
import { carries } from '../src/finish/hosted.ts';
import { boxReading, messageReading, numberIn, sameWords } from '../src/finish/measures.ts';
import { playRules } from '../src/finish/play-rules.ts';
import type { SeenElement } from '../src/finish/reading.ts';
import { gameReport, idleRules, type RuleResult } from '../src/finish/rules-report.ts';
import { loadGame } from '../src/finish/rules.ts';

/** Jeu témoin : un chronomètre, deux commandes au doigt, une sauvegarde ; la même page, fautive, viole chaque règle. */
const page = (faulty: boolean): string => `<!doctype html><html><head><meta name="viewport" content="width=device-width"><style>
html,body{margin:0;height:100%;overflow:${faulty ? 'visible' : 'hidden'};overscroll-behavior:${faulty ? 'auto' : 'none'}} body{background:#fff;${faulty ? 'min-height:140%' : ''}}
canvas{position:absolute;inset:0;width:${faulty ? '50%' : '100%'};height:100%;touch-action:none} button{position:absolute;width:${faulty ? 20 : 60}px;height:60px;padding:0;border-radius:20px}
#go{left:120px;top:100px;width:20px} #go::after{content:'';position:absolute;inset:0 ${faulty ? 0 : -15}px} #left{left:${faulty ? 2 : 30}px;bottom:30px} #right{left:${faulty ? 10 : 120}px;bottom:30px} b{position:absolute;left:10px;top:10px;color:${faulty ? '#ccc' : '#000'}}
</style></head><body><canvas></canvas><b id="clock">0</b><button id="go">Go</button><button id="left"${faulty ? '' : ' aria-label="Gauche"'}></button><button id="right" aria-label="Droite"></button><div id="drawer" style="position:absolute;left:10px;top:200px;width:120px;height:24px;overflow:auto"><p style="margin:0;height:24px;color:${faulty ? '#ccc' : '#000'}">Son</p><p style="margin:0;height:24px">Langue</p></div><i style="position:absolute;left:10px;top:224px;width:120px;height:24px;background:#000"></i><script>
let playing = false, ticks = 0; const faulty = ${faulty}, clock = document.getElementById('clock'), canvas = document.querySelector('canvas');
const fit = () => { canvas.width = innerWidth; canvas.height = innerHeight; }; fit(); if (!faulty) addEventListener('resize', fit);
const beep = () => { const audio = new AudioContext(), tone = new OscillatorNode(audio, { frequency: 440 }); tone.connect(new GainNode(audio, { gain: 0.1 })).connect(audio.destination); tone.start(); tone.stop(audio.currentTime + 0.15); };
const say = (message) => parent.postMessage(message, '*');
const loop = () => { if (playing) clock.textContent = String(++ticks); requestAnimationFrame(loop); }; loop();
document.getElementById('go').onclick = () => { playing = true; if (!faulty) beep(); say({ kind: 'save', state: { ticks, pad: faulty ? 'x'.repeat(500) : '' } }); };
addEventListener('message', ({ data }) => { if (data.kind === 'pause' && !faulty) { playing = false; say({ kind: 'save', state: { ticks } }); } if (data.kind === 'state' && data.state && !faulty) { ticks = data.state.ticks; clock.textContent = String(ticks); } });
document.addEventListener('visibilitychange', () => { if (document.hidden && !faulty) playing = false; });
const held = new Map();
addEventListener('pointerdown', (e) => { if (e.target.id) { held.set(e.pointerId, e.target); e.target.dataset.on = ''; } });
addEventListener('pointerup', (e) => { for (const [id, el] of held) if (faulty || id === e.pointerId) { delete el.dataset.on; held.delete(id); } });
addEventListener('touchmove', (e) => { if (!faulty) e.preventDefault(); }, { passive: false });
say({ kind: faulty ? 'late' : 'ready' }); if (faulty) { console.error('panne'); fetch('/absent').catch(() => {}); }
</script></body></html>`;

const count = (target: object | string) => ({ kind: 'count', target });
const scenes = {
  play: { screen: 'phone', steps: [{ tap: 'go' }, { run: 300 }] },
  swipe: { after: 'play', steps: [{ finger: 1, at: [0.1, 0.5] }, { finger: 1, at: [0.5, 0.5] }, { lift: 1 }] },
  fingers: { after: 'swipe', steps: [{ finger: 1, at: { on: 'left' } }, { finger: 2, at: { on: 'right' } }, { lift: 1 }] },
  paused: { after: 'fingers', steps: [{ lift: 2 }, { send: { kind: 'pause' } }, { run: 200 }, { note: 'left', of: 'clock' }] },
  turned: { after: 'paused', steps: [{ resize: [700, 300] }] },
  restored: { screen: 'phone', saved: { scene: 'paused' }, steps: [{ run: 300 }] },
  hidden: { screen: 'phone', steps: [{ tap: 'go' }, { run: 200 }, { hidden: true }, { hidden: false }, { run: 100 }] },
};
const checks: Record<string, object> = {
  ready: { scene: 'play', measure: { kind: 'message', match: { kind: 'ready' }, read: 'count' }, expected: { atLeast: 1 } },
  size: { scene: 'paused', measure: { kind: 'message', match: { kind: 'save' }, read: 'bytes' }, expected: { atLeast: 1, atMost: 200 } },
  swipe: { scene: 'swipe', measure: { kind: 'unblocked' }, expected: { atMost: 0 } },
  overscroll: { scene: 'play', measure: { kind: 'style', target: 'root', property: 'overscroll-behavior-x', pattern: '^none$' }, expected: { atMost: 0 } },
  cover: { scene: 'play', measure: { kind: 'box', target: 'canvas', read: 'cover' }, expected: { atLeast: 0.99 } },
  side: { scene: 'play', measure: { kind: 'box', target: 'pads', read: 'side' }, expected: { atLeast: 44 } },
  touch: { scene: 'play', measure: { kind: 'box', target: 'go', read: 'touch' }, expected: { atLeast: 44 } },
  gap: { scene: 'play', measure: { kind: 'box', target: 'pads', read: 'gap' }, expected: { atLeast: 8 } },
  aside: { scene: 'play', measure: { kind: 'box', target: 'pads', read: 'aside' }, expected: { atLeast: 24 } },
  scroll: { scene: 'play', measure: { kind: 'scroll' }, expected: { atMost: 1 } },
  contrast: { scene: 'play', measure: { kind: 'contrast', target: 'clock' }, expected: { atLeast: 4.5 } },
  // Le second choix est sorti de la zone défilante, sous un aplat : seul le premier se mesure.
  drawer: { scene: 'play', measure: { kind: 'contrast', target: 'options' }, expected: { atLeast: 4.5 } },
  names: { scene: 'play', measure: { kind: 'unnamed' }, expected: { atMost: 0 } },
  fingers: { scene: 'fingers', measure: count({ element: 'right', with: '[data-on]' }), expected: { atLeast: 1 } },
  pause: { scene: 'paused', measure: { kind: 'moves', target: 'clock', during: 300 }, expected: { atMost: 0 } },
  turned: { scene: 'turned', measure: { kind: 'box', target: 'canvas', read: 'stretch' }, expected: { atMost: 0.02 } },
  restored: { scene: 'restored', measure: { kind: 'number', target: 'clock', minus: 'left' }, expected: { atLeast: 0, atMost: 0 } },
  hidden: { scene: 'hidden', measure: { kind: 'moves', target: 'clock', during: 300 }, expected: { atMost: 0 } },
  // Une commande arrondie, posée sur le canvas, n'est pas recouverte par lui.
  covered: { scene: 'play', measure: { kind: 'display', rules: ['covered-target'] }, expected: { atMost: 0 } },
  // Un son bref après un geste s'entend encore quand la scène est finie.
  beep: { scene: 'play', measure: { kind: 'sound', read: 'peak' }, expected: { atLeast: -40 } },
  console: { measure: { kind: 'faults', of: 'console' }, expected: { atMost: 0 } },
  network: { measure: { kind: 'faults', of: 'network' }, expected: { atMost: 0 } },
};
const rulesJson = {
  version: 1, label: 'Jeux témoins', traits: { voice: 'jeu parlé' }, display: 'display.json',
  host: { sandbox: 'allow-scripts', onLoad: [{ kind: 'state', state: '$saved' }], replies: [], save: { match: { kind: 'save' }, path: 'state' } },
  screens: { phone: { width: 360, height: 640, touch: true } },
  elements: { root: 'html, body', canvas: 'canvas' }, moves: {}, scenes,
  entries: [
    ...Object.entries(checks).map(([id, check]) => ({ id, label: 'Règle témoin', level: 'essential', description: 'Règle.', checks: [{ label: id, ...check }] })),
    { id: 'spoken', label: 'Règle parlée', level: 'polish', description: 'Règle.', traits: ['voice'], checks: [{ label: 'mots', scene: 'play', measure: count('go'), expected: { atLeast: 1 } }] },
    { id: 'sound', label: 'Règle sonore', level: 'polish', description: 'Règle.', unmeasured: 'banc muet' },
  ],
};
const elements = { go: '#go', clock: '#clock', left: '#left', right: '#right', pads: '#left, #right', options: '#drawer p' };

let server: http.Server;
let origin = '';
let browser: Browser;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctb-rules-'));

function sheet(name: string, changes: { game?: object; rules?: object } = {}): string {
  fs.writeFileSync(path.join(dir, 'display.json'), JSON.stringify({ version: 1, widths: [360], heights: { touch: 640, pointer: 640 }, touchBelow: 768, thresholds: false, rules: {} }));
  fs.writeFileSync(path.join(dir, 'rules.json'), JSON.stringify({ ...rulesJson, ...changes.rules }));
  const file = path.join(dir, `${name}.json`);
  fs.writeFileSync(file, JSON.stringify({ version: 1, game: 'toy', label: 'Jeu témoin', rules: 'rules.json', page: { url: `${origin}/${name}` }, traits: [], elements, moves: {}, ...changes.game }));
  return file;
}

async function played(name: string): Promise<RuleResult[]> {
  const files = loadGame(sheet(name));
  assert.ok(!('faults' in files), JSON.stringify(files));
  return playRules(browser, { files, url: files.game.page.url, entries: files.rules.entries, told: () => {} });
}

before(async () => {
  server = http.createServer((request, response) => {
    const known = request.url === '/sound' || request.url === '/faulty';
    response.writeHead(known ? 200 : 404, { 'content-type': 'text/html; charset=utf-8' }).end(known ? page(request.url === '/faulty') : '');
  });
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

const box = (x: number, y: number, width: number, height: number): SeenElement => ({ name: `${x}`, text: '', shown: true, x, y, width, height, alpha: 1, style: '', ratio: 0 });

test('la place des éléments se lit au pire d entre eux', () => {
  const seen = { width: 300, height: 600, elements: [box(30, 500, 60, 50), box(98, 500, 40, 50), { ...box(0, 0, 5, 5), shown: false }] };
  assert.deepEqual(boxReading(seen, 'side'), { value: 40, detail: '98' });
  assert.equal(boxReading(seen, 'gap').value, 8);
  assert.equal(boxReading(seen, 'aside').value, 30);
  assert.equal(boxReading(seen, 'outside').value, 0);
  assert.throws(() => boxReading({ ...seen, elements: [] }, 'side'), /aucun élément visible/);
});

test('les messages se comptent, se pèsent et se vérifient', () => {
  const heard = [{ kind: 'score', score: 12 }, { kind: 'score', score: 1.5 }, 'autre'];
  const score = { kind: 'message', match: { kind: 'score' } } as const;
  assert.equal(messageReading(heard, { ...score, read: 'count' }).value, 2);
  assert.equal(messageReading(heard, { ...score, read: 'bytes', path: 'score' }).value, 3);
  assert.deepEqual(messageReading(heard, { ...score, read: 'odd', path: 'score', pattern: '^\\d+$' }), { value: 1, detail: '1.5' });
  assert.ok(carries({ a: { b: 1, c: 2 } }, { a: { b: 1 } }));
  assert.ok(!carries({ a: 1 }, { a: 2 }));
});

test('un nombre affiché se lit en secondes, une langue par ses textes', () => {
  assert.equal(numberIn('01:02,5'), 62.5);
  assert.equal(numberIn('85 km/h'), 85);
  assert.throws(() => numberIn('--:--'), /aucun nombre/);
  assert.equal(sameWords(['Play', 'Settings', '12'], ['Jouer', 'Settings']).value, 0.5);
});

test('une page conforme respecte chaque règle, la même page fautive les viole toutes', async () => {
  const [sound, faulty] = [await played('sound'), await played('faulty')];
  const verdicts = (results: RuleResult[]) => Object.fromEntries(results.map(({ id, verdict }) => [id, verdict]));
  const same = (verdict: string) => ({ ...Object.fromEntries(Object.keys(checks).map((id) => [id, verdict])), spoken: 'not-applicable', sound: 'unmeasured' });
  assert.deepEqual(verdicts(sound), same('respected'), JSON.stringify(sound, null, 1));
  assert.deepEqual(verdicts(faulty), same('broken'), JSON.stringify(faulty, null, 1));
});

test('une règle de fautes demandée seule joue les scènes, et ne se dit pas respectée sans elles', async () => {
  const alone = async (name: string, elementsOf: object = {}) => {
    const files = loadGame(sheet(name, { game: { elements: { ...elements, ...elementsOf } } }));
    assert.ok(!('faults' in files));
    const told: string[] = [];
    const [rule] = await playRules(browser, { files, url: files.game.page.url, entries: files.rules.entries.filter(({ id }) => id === 'console'), told: (scene) => told.push(scene) });
    return { verdict: rule?.verdict, detail: rule?.checks[0]?.detail ?? '', told };
  };
  const [sound, faulty, unseen] = [await alone('sound'), await alone('faulty'), await alone('sound', { go: '#absent' })];
  assert.deepEqual(sound.told, Object.keys(scenes));
  assert.equal(sound.verdict, 'respected');
  assert.equal(faulty.verdict, 'broken');
  assert.equal(unseen.verdict, 'unproven');
  assert.match(unseen.detail, /scène non établie, play : commande 1, tap/);
});

test('une règle demandée par son nom dont rien ne se joue est nommée non tenue', async () => {
  const files = loadGame(sheet('sound'));
  assert.ok(!('faults' in files));
  const results = await playRules(browser, { files, url: files.game.page.url, entries: files.rules.entries.filter(({ id }) => id === 'sound' || id === 'spoken'), told: () => {} });
  assert.deepEqual(idleRules(results), ['spoken (rien joué : sans objet)', 'sound (rien joué : non mesuré)']);
});

test('une scène non établie laisse la règle non établie, avec sa raison', async () => {
  const files = loadGame(sheet('sound', { game: { elements: { ...elements, go: '#absent' } } }));
  assert.ok(!('faults' in files));
  const results = await playRules(browser, { files, url: files.game.page.url, entries: files.rules.entries.filter(({ id }) => id === 'cover'), told: () => {} });
  assert.equal(results[0]?.verdict, 'unproven');
  assert.match(results[0]?.checks[0]?.detail ?? '', /commande 1, tap/);
  assert.equal(gameReport(files.game, results, undefined).common.respected, 0);
});

test('une fiche incomplète ou un référentiel fautif est refusé avec sa clé', () => {
  const faults = (changes: Parameters<typeof sheet>[1]): string => {
    const files = loadGame(sheet('refused', changes));
    return 'faults' in files ? files.faults.map(({ key, message }) => `${key} : ${message}`).join('\n') : '';
  };
  assert.match(faults({ game: { elements: { go: '#go' } } }), /elements\.clock : élément attendu par/);
  assert.match(faults({ game: { traits: ['fast'] } }), /nature inconnue : fast/);
  assert.match(faults({ rules: { host: undefined } }), /^host : page hôte attendue par la scène play/);
  assert.match(faults({ rules: { scenes: { ...scenes, play: { screen: 'tv' } } } }), /écran inconnu : tv/);
  assert.match(faults({ rules: { scenes: { fingers: scenes.fingers, play: scenes.play, swipe: scenes.swipe } } }), /scenes\.fingers\.after/);
});
