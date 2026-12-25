import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import { imageSize } from '../src/image-size.ts';
import { keepScreens, lastRunScreen, saveScreen } from '../src/journey-description.ts';
import {
  attachScreens, followJudgment, judgmentImage, listJudgments, mergeJudgments, openJudgments, pendingStates, recheckJudgment, recordJudgment, staleFault, withdrawJudgment, type NewJudgment,
} from '../src/judgment.ts';
import { judgmentText, openText } from '../src/judgment-text.ts';
import { runSheet, runSheetHtml } from '../src/run-sheet.ts';
import { criteriaSchema, type CriteriaFile } from '../src/settings/criteria.ts';
import { startBenchDb, type BenchDb } from './support/bench-db.ts';

const criteria: CriteriaFile = {
  version: 1,
  families: [{ id: 'usage', label: 'Usage', criteria: [{ id: 'lisibilite', label: 'Lisibilité', look: 'Le texte se lit sans effort.' }] }],
};

/** PNG gris de cette taille. */
function png(width: number, height: number): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const [size, sum] = [Buffer.alloc(4), Buffer.alloc(4)];
    size.writeUInt32BE(data.length);
    sum.writeUInt32BE(zlib.crc32(body));
    return Buffer.concat([size, body, sum]);
  };
  const head = Buffer.alloc(13);
  head.writeUInt32BE(width, 0);
  head.writeUInt32BE(height, 4);
  head[8] = 8;
  const rows = Buffer.alloc((width + 1) * height, 128);
  for (let y = 0; y < height; y++) rows[y * (width + 1)] = 0;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', head), chunk('IDAT', zlib.deflateSync(rows)), chunk('IEND', Buffer.alloc(0))]);
}

let db: BenchDb;
let project: number;
let run: number;
let journey: number;
let reference: number;
const judged = () => ({ project: { id: project, name: 'catalogue' }, criteria });
const finding = (over: Partial<NewJudgment> = {}): NewJudgment => ({
  criterion: 'lisibilite', verdict: 'défaut', severity: 'majeur', priority: 1, observation: 'Le titre est coupé.', author: 'Ada', role: 'critique', run, step: 1, zone: { x: 10, y: 20, width: 100, height: 40 }, ...over,
});

async function played(outcome: string): Promise<{ run: number; capture: number }> {
  const capture = await db.seed.capture(journey, 'chercher', project, { origin: 'run' });
  await db.seed.step(capture, 1);
  await saveScreen(db.pool, capture, 1, { jpeg: Buffer.from([0xff, 0xd8]), width: 800, height: 600 });
  const id = await db.seed.run(journey, reference, capture, project, outcome);
  await keepScreens(db.pool, journey, capture, outcome === 'clean');
  return { run: id, capture };
}

before(async () => {
  db = await startBenchDb();
  project = await db.seed.project('catalogue');
  const { unit } = await db.seed.product('catalogue', [project]);
  ({ journey, reference } = await db.seed.activeJourney('chercher', project, { unit, definition: { actions: [{ goto: '/' }] } }));
  ({ run } = await played('clean'));
});
after(() => db.close());

test('un jugement garde l\'écran jugé, sa zone et ce qui l\'entoure', async () => {
  const { judgment, status } = await recordJudgment(db.pool, judged(), finding({ ownerWords: 'on ne lit rien' }));
  assert.equal(status, 'ouvert');
  const judgedRun = run;
  ({ run } = await played('clean'));
  const [g] = await listJudgments(db.pool, { ids: [judgment] });
  assert.ok(g);
  assert.deepEqual([g.journey, g.run, g.step, g.unit, g.zone, g.image], ['chercher', judgedRun, 1, 'catalogue', { x: 10, y: 20, width: 100, height: 40 }, { width: 800, height: 600 }]);
  assert.equal((await judgmentImage(db.pool, judgment))?.content.length, 2, 'l\'image reste quand le rejeu perd ses écrans');
  assert.match(judgmentText(g, criteria), /Usage, Lisibilité[\s\S]*Mots du propriétaire : « on ne lit rien »/);
});

test('un jugement sans critère connu, sans objet ou hors de l\'image est refusé avec sa raison', async () => {
  const refused: [NewJudgment, RegExp][] = [
    [finding({ criterion: 'inconnu' }), /Critère inconnu : inconnu ; critères du projet : lisibilite/],
    [finding({ severity: undefined }), /porte sa gravité/],
    [finding({ run: undefined, step: undefined, zone: undefined }), /référence ce qu'il juge/],
    [finding({ zone: { x: 750, y: 0, width: 100, height: 10 } }), /hors de l'image jugée, qui fait 800×600/],
    [finding({ run: 999999 }), /Rejeu inconnu/],
    [finding({ run: undefined, step: undefined, zone: undefined, image: Buffer.from('texte') }), /PNG ou JPEG attendu/],
    [finding({ measuredBy: 'au jugé' }), /point:<jeu>\/<point>/],
  ];
  for (const [input, reason] of refused) await assert.rejects(recordJudgment(db.pool, judged(), input), reason);
  await assert.rejects(recordJudgment(db.pool, { ...judged(), criteria: null }, finding()), /ne déclare aucun critère/);
});

test('la suite va de l\'ouverture à la revérification par un autre que celui qui a corrigé', async () => {
  const image = png(40, 30);
  const { judgment } = await recordJudgment(db.pool, judged(), finding({ run: undefined, step: undefined, zone: { x: 0, y: 0, width: 40, height: 30 }, image }));
  const recheck = (author: string, verdict: 'satisfaisant' | 'défaut', on = run) => recheckJudgment(db.pool, judged(), { judgment, author, role: 'relecteur', verdict, observation: 'Vu.', run: on, image: undefined });
  await assert.rejects(recheck('Bob', 'satisfaisant'), /seul un jugement corrigé se revérifie/);
  await followJudgment(db.pool, project, { judgment, status: 'correction lancée', by: 'Bob' });
  await assert.rejects(followJudgment(db.pool, project, { judgment, status: 'corrigé', by: 'Bob' }), /dit ce qui le corrige/);
  await followJudgment(db.pool, project, { judgment, status: 'corrigé', note: 'titre sur deux lignes', measuredBy: 'point:catalogue/titre-entier', by: 'Bob' });
  await assert.rejects(recheck(' bob ', 'satisfaisant'), /un autre auteur le revérifie/);
  await assert.rejects(recheck('Ada', 'satisfaisant'), new RegExp(`rejeu ${run} du .*, antérieur à la correction du`), 'un rejeu d\'avant la correction ne la revérifie pas');
  const old = { judgment, author: 'Ada', role: 'relecteur' as const, verdict: 'satisfaisant' as const, observation: 'Vu.' };
  await assert.rejects(recheckJudgment(db.pool, judged(), { ...old, image, imageAt: new Date(Date.now() - 3600000) }), /image jointe du .*, antérieur à la correction/);
  await assert.rejects(recheckJudgment(db.pool, judged(), { ...old, image }), /image jointe sans date/);
  assert.equal((await recheck('Ada', 'défaut', (await played('deviations')).run)).status, 'ouvert');
  await followJudgment(db.pool, project, { judgment, status: 'corrigé', note: 'titre réduit', by: 'Bob' });
  assert.equal((await recheckJudgment(db.pool, judged(), { ...old, image, imageAt: new Date(Date.now() + 1000) })).status, 'revérifié');
  assert.equal(staleFault(1, null, [{ run: null, seenAt: null }]), undefined, 'sans correction datée, rien à comparer');
  const [g] = await listJudgments(db.pool, { ids: [judgment] });
  assert.deepEqual(g?.history.map((h) => h.status), ['correction lancée', 'corrigé', 'ouvert', 'corrigé', 'revérifié']);
  assert.equal(g?.measuredBy, 'point:catalogue/titre-entier');
});

test('les jugements ouverts se comptent par gravité, le plus grave en tête', async () => {
  const { judgment } = await recordJudgment(db.pool, judged(), finding({ severity: 'bloquant', priority: 2, observation: 'La page est vide.' }));
  await recordJudgment(db.pool, judged(), finding({ verdict: 'satisfaisant', severity: undefined, priority: undefined }));
  const first = (await listJudgments(db.pool, { project, states: ['ouvert'] })).find((g) => g.id !== judgment);
  assert.ok(first);
  const open = openJudgments(await listJudgments(db.pool, { project, states: pendingStates }));
  assert.deepEqual([open.open, open.fixed, open.bySeverity, open.worst?.id], [2, 0, { bloquant: 1, majeur: 1, mineur: 0 }, judgment]);
  assert.equal(openText(open), '2 jugements ouverts : 1 bloquant, 1 majeur');
  await followJudgment(db.pool, project, { judgment: first.id, status: 'corrigé', note: 'titre entier', by: 'Bob' });
  const pending = await listJudgments(db.pool, { project, states: pendingStates });
  const counted = openJudgments(pending);
  assert.deepEqual([counted.open, counted.fixed, counted.bySeverity], [1, 1, { bloquant: 1, majeur: 0, mineur: 0 }], 'un corrigé se compte à part des ouverts');
  assert.equal(openText(counted), '1 jugement ouvert : 1 bloquant ; 1 corrigé à revérifier');
  assert.deepEqual(pending.map((g) => g.id), [judgment, first.id], 'un corrigé de priorité 1 passe après un ouvert de priorité 2');
  assert.equal(openText(openJudgments(pending.filter((g) => g.id === first.id))), 'aucun jugement ouvert ; 1 corrigé à revérifier');
  await followJudgment(db.pool, project, { judgment: first.id, status: 'ouvert', note: 'essai', by: 'Bob' });
  await assert.rejects(withdrawJudgment(db.pool, project, { judgment, by: 'Bob' }), /seul son auteur/);
  await withdrawJudgment(db.pool, project, { judgment, by: 'Ada' });
  assert.deepEqual(await listJudgments(db.pool, { ids: [judgment] }), []);
});

test('la planche d\'un rejeu en écart porte ses écrans, ses libellés et ses jugements', async () => {
  const deviating = await played('deviations');
  const { judgment } = await recordJudgment(db.pool, judged(), finding({ run: deviating.run }));
  const html = runSheetHtml(await runSheet(db.pool, deviating.run));
  assert.match(html, new RegExp(`en écart[\\s\\S]*data:image/jpeg[\\s\\S]*jugement ${judgment}, majeur`));
  const later = [];
  for (let i = 0; i < 3; i++) later.push(await played('deviations'));
  await assert.rejects(runSheet(db.pool, deviating.run), /aucun écran gardé/);
  await played('clean');
  assert.equal((await runSheet(db.pool, later[0]?.run ?? 0)).steps.length, 1, 'un rejeu propre laisse les écrans des derniers rejeux en écart');
});

test('un défaut vu sur plusieurs écrans est un seul jugement, et des jugements du même défaut se réunissent', async () => {
  const other = await played('deviations');
  const image = png(40, 30);
  const { judgment } = await recordJudgment(db.pool, judged(), finding({ run: other.run, more: [{ run: other.run, step: 1, zone: { x: 0, y: 0, width: 50, height: 50 }, note: 'même coupure' }, { image, imageAt: new Date() }] }));
  await assert.rejects(recordJudgment(db.pool, judged(), finding({ more: [{}] })), /Un écran de plus se désigne/);
  const { screens: [added] } = await attachScreens(db.pool, project, { judgment, by: 'Bob', screens: [{ journey: 'chercher', step: 1, note: 'encore au dernier rejeu' }] });
  assert.ok(added);
  await assert.rejects(attachScreens(db.pool, project, { judgment, by: 'Bob', screens: [] }), /Écran attendu/);
  let [g] = await listJudgments(db.pool, { ids: [judgment] });
  assert.deepEqual(g?.screens.map((s) => [s.ref > 0, s.run, s.step, s.note, s.image?.width ?? null]), [
    [false, other.run, 1, null, 800], [true, other.run, 1, 'même coupure', 800], [true, null, null, null, 40], [true, other.run, 1, 'encore au dernier rejeu', 800],
  ]);
  assert.equal((await judgmentImage(db.pool, judgment, added))?.content.length, 2);
  assert.equal((await judgmentImage(db.pool, judgment, 999999)), undefined);
  assert.equal(g?.history.at(-1)?.screen, added, 'la suite dit l\'écran ajouté');
  assert.match(judgmentText(g!, criteria), /Autres écrans \(3\) :[\s\S]*même coupure[\s\S]*image jointe[\s\S]*écran ajouté, Bob/);
  assert.deepEqual((await listJudgments(db.pool, { runs: [other.run] })).map((x) => x.id), [judgment], 'un jugement se retrouve par le rejeu d\'un de ses écrans');

  const second = await recordJudgment(db.pool, judged(), finding({ run: undefined, step: undefined, zone: undefined, image, observation: 'Le titre est coupé, page de résultats.', evidence: 'vu à 390 px', priority: 2 }));
  const third = await recordJudgment(db.pool, judged(), finding({ run: undefined, step: undefined, zone: undefined, journey: 'chercher', observation: 'Le titre est coupé, page d\'accueil.', severity: 'bloquant' }));
  await followJudgment(db.pool, project, { judgment, status: 'corrigé', note: 'titre sur deux lignes', by: 'Bob' });
  await recheckJudgment(db.pool, judged(), { judgment, author: 'Ada', role: 'relecteur', verdict: 'satisfaisant', observation: 'Titre entier.', run: (await played('clean')).run });
  await followJudgment(db.pool, project, { judgment: second.judgment, status: 'corrigé', note: 'titre réduit', by: 'Cléo' });
  const satisfied = await recordJudgment(db.pool, judged(), finding({ run: other.run, verdict: 'satisfaisant', severity: undefined, priority: undefined }));
  await assert.rejects(mergeJudgments(db.pool, project, { judgment, merged: [satisfied.judgment], by: 'Ada' }), /seuls des constats se réunissent/);
  await assert.rejects(mergeJudgments(db.pool, project, { judgment, merged: [judgment], by: 'Ada' }), /au moins un autre/);
  const merged = await mergeJudgments(db.pool, project, { judgment, merged: [third.judgment, second.judgment], by: 'Ada', observation: 'Le titre est coupé.' });
  assert.deepEqual(merged, { judgment, merged: [second.judgment, third.judgment].sort((a, b) => a - b), status: 'ouvert' });
  [g] = await listJudgments(db.pool, { ids: [judgment] });
  assert.ok(g);
  assert.deepEqual([g.status, g.severity, g.priority, g.observation], ['ouvert', 'bloquant', 1, 'Le titre est coupé.'], 'état le moins avancé, gravité la plus forte, priorité la plus haute');
  assert.deepEqual(g.screens.slice(4).map((s) => [s.journey, s.image?.width ?? null, s.note]), [
    [null, 40, 'Le titre est coupé, page de résultats. Preuve : vu à 390 px'], ['chercher', null, 'Le titre est coupé, page d\'accueil.'],
  ]);
  assert.deepEqual(g.history.map((h) => [h.status, h.from]).slice(1), [['corrigé', null], ['revérifié', null], ['corrigé', second.judgment], ['ouvert', null]], 'la suite de chacun est gardée, avec le jugement d\'où elle vient');
  assert.match(g.history.at(-1)?.note ?? '', /Réunit les jugements/);
  assert.deepEqual(await listJudgments(db.pool, { ids: [second.judgment, third.judgment] }), []);
  assert.equal((await listJudgments(db.pool, { project })).filter((x) => x.rechecks === judgment).length, 1, 'la revérification reste avec le jugement gardé');
});

test('un jugement désigné par son parcours montre son dernier rejeu, jamais un rejeu plus ancien', async () => {
  const clean = await played('clean');
  const capture = await db.seed.capture(journey, 'chercher', project, { origin: 'run' });
  await db.seed.step(capture, 1);
  const bare = await db.seed.run(journey, reference, capture, project, 'deviations');
  await assert.rejects(lastRunScreen(db.pool, 'catalogue', 'chercher', 1), new RegExp(`son dernier rejeu \\(${bare}, deviations\\) n'a pas d'écran à ce pas`));
  await assert.rejects(recordJudgment(db.pool, judged(), finding({ run: undefined, journey: 'chercher' })), /rejouez le parcours/);
  const last = await played('deviations');
  assert.equal((await lastRunScreen(db.pool, 'catalogue', 'chercher', 1))?.run, last.run);
  assert.equal(await lastRunScreen(db.pool, 'catalogue', 'inconnu', 1), null);
  const empty = await db.seed.capture(journey, 'chercher', project, { origin: 'run' });
  await db.seed.run(journey, reference, empty, project, 'clean');
  await keepScreens(db.pool, journey, empty, true);
  assert.equal((await runSheet(db.pool, clean.run)).steps.filter((step) => step.jpeg).length, 1, 'un rejeu propre sans copie d\'écran ne retire pas ceux du rejeu propre précédent');
});

test('les critères se lisent sans doublon, une image sans en-tête connu n\'a pas de taille', () => {
  assert.ok(criteriaSchema.safeParse(criteria).success);
  assert.match(criteriaSchema.safeParse({ ...criteria, families: [...criteria.families, ...criteria.families] }).error?.issues[0]?.message ?? '', /famille en double/);
  assert.deepEqual(imageSize(png(40, 30)), { mime: 'image/png', width: 40, height: 30 });
  assert.deepEqual(imageSize(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 4, 0, 0, 0xff, 0xc0, 0, 17, 8, 1, 44, 1, 144, 3])), { mime: 'image/jpeg', width: 400, height: 300 });
  assert.equal(imageSize(Buffer.from('x')), undefined);
});
