import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Game } from '../src/game.ts';
import { loadFinish, type FinishFiles } from '../src/finish/contract.ts';
import { changedPrints, pagePrint } from '../src/finish/prints.ts';
import { finishReport, requiredLevels, unmet, type PointResult } from '../src/finish/report.ts';
import { hasInverse, playInverses, playPoints } from '../src/finish/run.ts';
import { sheetHtml } from '../src/finish/sheet.ts';
import { silenceDb, soundValue } from '../src/finish/sound.ts';

/** Jeu témoin : un mobile qui laisse une trace, deux points de l'état, des compteurs de rendu et un moteur sonore. */
const page = `<!doctype html><canvas id="cv" width="200" height="200"></canvas><script>
const g = document.getElementById('cv').getContext('2d');
let at = 0, speed = 0, trace = [], audio, tone, volume, parts = [];
addEventListener('keydown', (e) => {
  if (e.key !== 'm' || audio) return;
  audio = new AudioContext(); tone = new OscillatorNode(audio, { frequency: 200 }); volume = new GainNode(audio, { gain: 0 });
  tone.connect(volume).connect(audio.destination); tone.start();
});
const tune = () => { if (audio) { tone.frequency.value = 200 + speed * 40; volume.gain.value = speed ? 0.2 : 0; } };
window.probe = {
  hold() {}, look() {}, only(names, grey, not) { parts = not ? names : []; },
  async pose(args) { at = args.at ?? 0; speed = args.speed ?? 0; trace = []; tune(); },
  step(n) { while (n--) { trace.push(at); at += speed / 10; } tune(); },
  draw() { g.fillStyle = '#fff'; g.fillRect(0, 0, 200, 200); g.fillStyle = '#888'; for (const x of trace) g.fillRect(100 + x - at, 100, 4, 10); if (!parts.includes('car')) { g.fillStyle = '#00f'; g.fillRect(100, 60, 20, 60); } },
  spot: ([x, y]) => [x, y], read: () => ({ engine: '2d', at, speed, foot: [0, 0, at], boot: { x: 3, y: 4, z: at } }), render: () => ({ calls: 1 + trace.length, triangles: 12 }),
};</script>`;

const base = { level: 'expected', covers: ['body'] };
const trail = {
  pose: { speed: 20 }, play: [{ step: 20 }], without: ['car'], zone: { rect: [0.3, 0.5, 0.5, 0.55] },
  control: { play: [], poseFrom: { at: 'at' } },
};
const sounding = (speed: number, more: object = {}) => ({ pose: { speed }, play: [{ press: ['m'], step: 1 }], ...more });
const points = [
  { id: 'foot', label: 'Pied chaussé', ...base, views: [{}], measure: { kind: 'distance', from: 'foot', to: 'boot' }, present: { atMost: 5 }, absent: { atLeast: 6 } },
  { id: 'lost', label: 'Situation manquée', ...base, views: [{ expect: [{ path: 'speed', atLeast: 99 }] }], measure: { kind: 'state', path: 'speed' }, present: { atLeast: 0 }, absent: { atMost: -1 } },
  { id: 'trail', label: 'Trace au sol', ...base, views: [{ ...trail, inverse: { pose: { speed: 0 } } }], measure: { kind: 'change', toward: 'darker', delta: 20 }, present: { atLeast: 0.5 }, absent: { atMost: 0.05 } },
  { id: 'calls', label: 'Appels de dessin', ...base, views: [{ play: [{ step: 3 }] }, { play: [{ step: 8 }], present: { atMost: 9 }, absent: { atLeast: 10 } }], measure: { kind: 'render', read: 'calls' }, present: { atMost: 4 }, absent: { atLeast: 5 } },
  { id: 'frame', label: 'Temps d’image', ...base, views: [{}], measure: { kind: 'render', read: 'frame-ms' }, present: { atMost: 16 }, absent: { atLeast: 17 } },
  { id: 'engine', label: 'Son du moteur', ...base, views: [sounding(20, { inverse: { pose: { speed: 0 } } })], measure: { kind: 'sound', read: 'level' }, present: { atLeast: -40 }, absent: { atMost: -80 } },
  { id: 'pitch', label: 'Son selon vitesse', ...base, views: [sounding(40, { control: { pose: { speed: 5 } } })], measure: { kind: 'sound', read: 'centroid', against: 'control' }, present: { atLeast: 800 }, absent: { atMost: 100 } },
  { id: 'blind', label: 'Seuil aveugle', ...base, views: [{ inverse: { pose: { speed: 0 } }, pose: { speed: 20 } }], measure: { kind: 'state', path: 'at' }, present: { atLeast: 0 }, absent: { atMost: -1 } },
];
const contractJson = {
  version: 1, game: 'toy', label: 'Jeu témoin', genre: 'genre.json',
  page: { url: `data:text/html,${encodeURIComponent(page)}`, viewport: { width: 200, height: 200 }, canvas: '#cv', probe: 'probe', engine: '2d' },
  seed: 3, stepsPerSecond: 60, pose: {}, tolerance: { level: 0, share: 0 }, points,
};
const genreJson = { version: 1, genre: 'toy', label: 'Jeu témoin', entries: [{ id: 'body', label: 'Entrée du genre', level: 'expected', description: 'Entrée.' }] };

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctb-finish-measures-'));
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));

function files(contract: object = contractJson, name = 'toy'): FinishFiles {
  fs.writeFileSync(path.join(dir, 'genre.json'), JSON.stringify(genreJson));
  fs.writeFileSync(path.join(dir, `${name}.json`), JSON.stringify(contract));
  const loaded = loadFinish(path.join(dir, `${name}.json`));
  assert.ok('contract' in loaded, JSON.stringify(loaded));
  return loaded;
}

test('une situation non établie le dit sans cacher les points suivants ; chaque mesure rend son verdict', async () => {
  const { contract, genre, answers } = files();
  const game = await Game.open(contract);
  let results: PointResult[] = [];
  try {
    const outcomes = await playPoints(game, contract.points, answers, () => {});
    results = outcomes.map((outcome) => outcome.result);
    const pages = await game.printSheet(sheetHtml(finishReport(contract, genre, '2d', results), outcomes), 800, 700);
    assert.ok(pages.length > 1, 'planche en plusieurs pages');
    const inverses = await playInverses(game, contract.points.filter(hasInverse), () => {});
    assert.deepEqual(inverses.map(({ id, verdict }) => [id, verdict]), [['trail', 'separates'], ['engine', 'separates'], ['blind', 'blind']], JSON.stringify(inverses));
  } finally {
    await game.close();
  }
  assert.deepEqual(
    results.map(({ id, verdict }) => [id, verdict]),
    [['foot', 'present'], ['lost', 'unproven'], ['trail', 'present'], ['calls', 'present'], ['frame', 'unproven'], ['engine', 'present'], ['pitch', 'present'], ['blind', 'present']],
    JSON.stringify(results),
  );
  assert.match(results[1]?.reason ?? '', /situation non établie : speed vaut 0/);
  assert.match(results[4]?.reason ?? '', /ne donne pas frame-ms/);
  const report = finishReport(contract, genre, '2d', results);
  assert.equal(report.levels.expected.unproven, 2);
  assert.deepEqual(unmet(report, requiredLevels('expected')), ['lost (non établi)', 'frame (non établi)']);
  assert.deepEqual(unmet(report, requiredLevels('essential')), []);
});

test('le son se lit en niveau, fréquence et bande ; une sortie en pause ne vaut pas un silence', () => {
  const sound = { outputs: 1, running: 1, power: 0.01, peak: 0.1, spectrum: [0, 3, 1, 0], hertz: 100 };
  assert.equal(Math.round(soundValue(sound, 'level')), -20);
  assert.equal(Math.round(soundValue(sound, 'peak')), -10);
  assert.equal(soundValue(sound, 'centroid'), 175);
  assert.equal(soundValue(sound, 'band', [200, 300]), 0.25);
  assert.equal(soundValue({ ...sound, outputs: 0, running: 0, power: 0 }, 'level'), silenceDb);
  assert.throws(() => soundValue({ ...sound, running: 0 }, 'level'), /en pause/);
});

test('une empreinte change avec la page, pas avec l adresse', async () => {
  const [first, again, other] = await Promise.all(['<p>a', '<p>a', '<p>b'].map((html) => pagePrint(`data:text/html,${encodeURIComponent(html)}`)));
  assert.ok(first && other);
  assert.equal(first, again);
  assert.notEqual(first, other);
  const prints = { page: first, sheet: 'f', reference: 'r' };
  assert.deepEqual(changedPrints(prints, { ...prints, page: other }), ['page']);
  assert.deepEqual(changedPrints(undefined, prints), ['rapport sans empreinte']);
});

test('le code de sortie dit le verdict, sauf en constat ; le rapport garde ses empreintes', () => {
  const pick = (...ids: string[]) => ({ ...contractJson, points: points.filter((point) => ids.includes(point.id)) });
  files(pick('foot'), 'kept');
  files(pick('foot', 'lost'), 'missed');
  const run = (...args: string[]) => spawnSync(process.execPath, ['bench/bin/finish.ts', ...args], { encoding: 'utf8' });
  const kept = run(path.join(dir, 'kept.json'));
  assert.equal(kept.status, 0, kept.stderr);
  assert.match(kept.stdout, /Contrat respecté/);
  const report = JSON.parse(fs.readFileSync(path.join(dir, 'kept.report.json'), 'utf8'));
  assert.deepEqual(Object.keys(report.prints), ['page', 'sheet', 'reference']);
  const missed = run(path.join(dir, 'missed.json'));
  assert.equal(missed.status, 1, missed.stderr);
  assert.match(missed.stdout, /non tenue\(s\) ou non établie\(s\) : lost \(non établi\)/);
  assert.equal(run(path.join(dir, 'missed.json'), '--report-only').status, 0);
  assert.equal(run(path.join(dir, 'missed.json'), '--require', 'essential').status, 0);
  assert.equal(run(path.join(dir, 'absent.json')).status, 2);
});
