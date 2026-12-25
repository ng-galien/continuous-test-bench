import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Game } from '../src/game.ts';
import { loadFinish, type FinishContract } from '../src/finish/contract.ts';
import { changedShare, gapShare, imagePrint, insideOutline, printDistance, textContrast, type Picture } from '../src/finish/pixels.ts';
import { finishReport, judgedResult, measuredVerdict, type PointResult } from '../src/finish/report.ts';
import { playPoints } from '../src/finish/run.ts';

const plain = (width: number, height: number, color: readonly [number, number, number]): Picture => ({
  width,
  height,
  data: Uint8Array.from({ length: width * height * 4 }, (_, i) => color[i % 4] ?? 255),
});

const painted = (picture: Picture, pixels: readonly number[], color: readonly [number, number, number]): Picture => {
  const data = Uint8Array.from(picture.data);
  for (const at of pixels) data.set(color, at * 4);
  return { ...picture, data };
};

/** Jeu réduit à un canvas : une pièce de 40 pixels, percée ou non, et une lampe qui suit la touche tenue. */
const page = `<!doctype html><canvas id="cv" width="200" height="200"></canvas><b id="speed" style="position:absolute;left:20px;top:20px;font-size:20px;color:#000;background:#fff">42</b><script>
const g = document.getElementById('cv').getContext('2d'); let hole = false, lamp = false, back = '#345', steps = 0;
addEventListener('keydown', (e) => { if (e.key === 'b') lamp = true; }); addEventListener('keyup', (e) => { if (e.key === 'b') lamp = false; });
window.probe = {
  hold() {}, look() {}, step(n) { steps += n; }, async pose(args) { hole = !!args.hole; steps = 0; back = '#345'; },
  only(names, grey, not) { back = names && !not ? (grey ? '#fff' : '#000') : '#345'; },
  draw() { g.fillStyle = back; g.fillRect(0, 0, 200, 200); g.fillStyle = lamp ? '#f33' : '#722'; g.fillRect(80, 80, 40, 40); if (hole) { g.fillStyle = back; g.fillRect(90, 90, 20, 20); } },
  spot: ([x, y]) => [x, y], read: () => ({ engine: '2d', steps, random: Math.random() }),
};</script>`;

const bounds = { present: { atLeast: 0.5 }, absent: { atMost: 0.01 } };
const zone = { rect: [0.4, 0.4, 0.6, 0.6] };
const contractJson = {
  version: 1, game: 'toy', label: 'Jeu témoin', genre: 'genre.json',
  page: { url: `data:text/html,${encodeURIComponent(page)}`, viewport: { width: 200, height: 200 }, canvas: '#cv', probe: 'probe', engine: '2d' },
  seed: 3, stepsPerSecond: 60, pose: {}, tolerance: { level: 0, share: 0 },
  points: [
    { id: 'closed', label: 'Pièce fermée', level: 'expected', covers: ['body'], views: [{ only: ['part'], zone }], measure: { kind: 'gap' }, present: { atMost: 0.01 }, absent: { atLeast: 0.2 } },
    { id: 'pierced', label: 'Pièce percée', level: 'expected', covers: ['body'], views: [{ pose: { hole: true }, only: ['part'], zone }], measure: { kind: 'gap' }, present: { atMost: 0.01 }, absent: { atLeast: 0.2 } },
    { id: 'lamp', label: 'Lampe allumée', level: 'essential', covers: ['lamp'], views: [{ play: [{ press: ['b'], step: 2 }], zone, control: { play: [{ step: 2 }] } }], measure: { kind: 'change', toward: 'redder', delta: 20 }, ...bounds },
    { id: 'speed', label: 'Vitesse affichée', level: 'essential', covers: ['speed'], views: [{ screen: '#speed' }], measure: { kind: 'text', pattern: '^\\d+$' }, present: { atLeast: 18 }, absent: { atMost: 0 } },
    { id: 'contrast', label: 'Vitesse contrastée', level: 'essential', covers: ['speed'], views: [{ screen: '#speed' }], measure: { kind: 'contrast' }, present: { atLeast: 7 }, absent: { atMost: 1 } },
    { id: 'look', label: 'Pièce soignée', level: 'polish', covers: ['body'], views: [{}], question: 'La pièce est-elle rouge ?' },
  ],
};
const genreJson = {
  version: 1, genre: 'toy', label: 'Jeu témoin',
  entries: ['body', 'lamp', 'speed', 'sound'].map((id) => ({ id, label: 'Entrée du genre', level: 'expected', description: 'Entrée.' })),
};

function written(contract: object): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctb-finish-'));
  fs.writeFileSync(path.join(dir, 'genre.json'), JSON.stringify(genreJson));
  fs.writeFileSync(path.join(dir, 'toy.json'), JSON.stringify(contract));
  return path.join(dir, 'toy.json');
}

function loaded(contract: object) {
  const file = written(contract);
  try {
    return loadFinish(file);
  } finally {
    fs.rmSync(path.dirname(file), { recursive: true });
  }
}

test('un contour rend les pixels dont le centre est dedans', () => {
  assert.deepEqual(insideOutline(4, 4, [[1, 1], [3, 1], [3, 3], [1, 3]]), [5, 6, 9, 10]);
});

test('les mesures d image comptent la part de la zone qui change dans le sens demandé', () => {
  const before = plain(4, 1, [40, 40, 40]);
  const now = painted(painted(before, [0], [200, 40, 40]), [1], [0, 0, 0]);
  const zone = [0, 1, 2, 3];
  assert.equal(changedShare(now, before, zone, 'any', 20), 0.5);
  assert.equal(changedShare(now, before, zone, 'redder', 20), 0.25);
  assert.equal(changedShare(now, before, zone, 'darker', 20), 0.25);
  assert.equal(gapShare(plain(4, 1, [0, 0, 0]), painted(plain(4, 1, [0, 0, 0]), [2], [255, 255, 255]), zone), 0.25);
});

test('le contraste d un texte se mesure entre ses traits et ce qu ils recouvrent', () => {
  const bare = plain(4, 1, [255, 255, 255]);
  assert.ok(Math.abs(textContrast(painted(bare, [1], [0, 0, 0]), bare) - 21) < 0.01);
  assert.equal(textContrast(bare, bare), 1);
});

test('un point mesuré est présent, absent, ou défectueux quand ses vues se partagent', () => {
  const present = { atLeast: 0.5 };
  const absent = { atMost: 0.1 };
  assert.equal(measuredVerdict([0.6, 0.9], present, absent), 'present');
  assert.equal(measuredVerdict([0, 0.1], present, absent), 'absent');
  assert.equal(measuredVerdict([0.6, 0], present, absent), 'defective');
  assert.equal(measuredVerdict([0.3], present, absent), 'defective');
});

test('une réponse ne vaut plus quand une petite partie de la capture change', () => {
  const seen = plain(160, 90, [40, 40, 40]);
  const capture = imagePrint(seen);
  const answer = { verdict: 'absent', reason: 'Rien.', by: 'relecture', capture } as const;
  assert.equal(judgedResult(answer, capture).verdict, 'absent');
  assert.equal(judgedResult(undefined, capture).verdict, 'to-judge');
  const changed = imagePrint(painted(seen, [0, 1, 2, 3, 4, 5, 6, 7], [255, 255, 255]));
  assert.ok(printDistance(capture, changed) > 2);
  assert.equal(judgedResult(answer, changed).verdict, 'to-judge');
});

test('un contrat refuse une entrée inconnue du référentiel et une mesure sans témoin', () => {
  const [closed, , lamp] = contractJson.points;
  const result = loaded({ ...contractJson, points: [{ ...closed, covers: ['wings'] }, { ...lamp, views: [{ zone }] }] });
  assert.ok('faults' in result);
  assert.deepEqual(result.faults.map((fault) => fault.key), ['points[0].covers', 'points[1].views[0].control']);
});

test('le pilote de jeu joue un contrat, voit le trou d une pièce et tient les touches', async () => {
  const files = loaded(contractJson);
  assert.ok('contract' in files);
  const contract: FinishContract = files.contract;
  const game = await Game.open(contract);
  let results: PointResult[] = [];
  try {
    const outcomes = await playPoints(game, contract.points, files.answers, () => {});
    results = outcomes.map((outcome) => outcome.result);
    await game.pose({});
    const first = await game.read();
    await game.pose({});
    const [a, b] = [first, await game.read()].map((state) => Reflect.get(Object(state), 'random'));
    assert.ok(Math.abs(a - b) < 1 / 65536 && a !== b, 'hasard repris à la graine, tirages uniques');
  } finally {
    await game.close();
  }
  assert.deepEqual(results.map((point) => [point.id, point.verdict]), [
    ['closed', 'present'], ['pierced', 'absent'], ['lamp', 'present'], ['speed', 'present'], ['contrast', 'present'], ['look', 'to-judge'],
  ]);
  const report = finishReport(contract, files.genre, '2d', results);
  assert.deepEqual(report.uncovered.map((entry) => entry.id), ['sound']);
  assert.equal(report.finish, 69);
});
