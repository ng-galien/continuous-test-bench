import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import pg from 'pg';
import { pgBin } from '../src/cluster.ts';
import { listMigrations } from '../src/db.ts';
import { coverageMap } from '../src/readings.ts';
import { BenchSourceProvider } from '../src/source-provider.ts';
import { hashOf } from '../src/sources.ts';
import { changeReport, cumulatedCoverage, productReport, runReport, toLcov, validateReport, type ReportContext } from '../src/report/index.ts';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctb-report-'));
const data = path.join(dir, 'pg');
const port = 56000 + Math.floor(Math.random() * 2000);
let pool: pg.Pool;
const env = { ...process.env, LC_ALL: 'C', LANG: 'C' };

const contract: any = {
  name: 'notes',
  dir: '/srv/notes',
  file: '/srv/notes/bench/contract.json',
  sources: [
    { dir: 'notes/server', side: 'server' },
    { dir: 'notes/public', side: 'browser' },
  ],
};
const ctx = (): ReportContext => ({ pool, publicUrl: 'https://banc.example/', contractOf: (p) => (p === 'notes' ? contract : undefined) });

const appV1 = ['const store = [];', 'function add(x) {', '  store.push(x);', '  return x;', '}', 'module.exports = { add };'].join('\n');
const appV2 = ['const store = [];', 'const limit = 10;', 'function add(x) {', '  store.push(x);', '  return x;', '}', 'module.exports = { add };'].join('\n');
const boot = ['const port = 3000;', 'function start() {', '  return port;', '}', 'start();'].join('\n');
const unused = ['const x = 1;', 'function never() {', '  return x;', '}'].join('\n');
const front = ['const list = document.body;', 'function show(n) {', '  list.textContent = n;', '}', 'show(1);'].join('\n');
const css = 'body { margin: 0; }';

async function seed() {
  const q = (sql: string, params: unknown[] = []) => pool.query(sql, params).then((r) => r.rows[0]);
  const blobs: [string, string][] = [['notes/server/app.js', appV1], ['notes/server/app.js', appV2], ['notes/server/boot.js', boot], ['notes/server/unused.js', unused], ['notes/public/app.js', front], ['notes/public/app.css', css]];
  for (const [p, c] of blobs) await q('insert into source_blob (hash, path, content) values ($1, $2, $3)', [hashOf(c), p, c]);
  for (const [p, c] of blobs.slice(1)) await q('insert into source_head (path, hash) values ($1, $2)', [p, hashOf(c)]);
  const rules = { version: 1, volatile: [], budgets: { requests: { ratio: 0, absolute: 0 }, latencyMs: { ratio: 1, absolute: 100 }, pageHeight: { ratio: 0, absolute: 0 } } };
  await q("insert into ruleset (hash, kind, content) values ('r1', 'rules', $1)", [rules]);
  const project = (await q("insert into project (name, dir, registered_at) values ('notes', '/srv/notes', now()) returning id")).id;
  const product = (await q("insert into product (name, label, repository, projection) values ('carnets', 'Carnets', '/srv/carnets', 'bench') returning id")).id;
  await q('insert into product_project (product_id, project_id) values ($1, $2)', [product, project]);
  const unit = (await q("insert into product_unit (product_id, name, label, ci, position) values ($1, 'saisie', 'Saisie', true, 0) returning id", [product])).id;
  const definition = { name: 'x', title: 'x', variables: {}, actions: [{ goto: '/' }, { click: { role: 'button', name: 'Ajouter' } }] };
  const journey = async (name: string) => (await q('insert into journey (name, title, definition, project_id, unit_id) values ($1, $2, $3, $4, $5) returning id', [name, `Parcours ${name}`, definition, project, unit])).id;
  const capture = async (journeyId: number, name: string, origin: string) =>
    (await q("insert into capture (journey_id, journey_name, origin, rules_hash, project_id, finished_at) values ($1, $2, $3, 'r1', $4, now()) returning id", [journeyId, name, origin, project])).id;
  const step = (c: number, ordinal: number, action: unknown, coverage: unknown, outcome = 'done') =>
    q("insert into capture_step (capture_id, ordinal, action, outcome, measures, coverage, trace_id, started_at, duration_ms) values ($1, $2, $3, $4, $5, $6, 't', now(), 250)", [
      c,
      ordinal,
      action,
      outcome,
      { url: '/', aria: [], text: [], network: [], console: [], pageHeight: 0, durationMs: 250 },
      coverage,
    ]);
  const reference = async (journeyId: number, name: string, c: number) => {
    const proposal = (await q("insert into proposal (journey_name, kind, capture_id, proposed_by, reason, definition, status, project_id, unit_id) values ($1, 'reference', $2, 'agent', 'premier', '{}', 'validated', $3, $4) returning id", [name, c, project, unit])).id;
    const validation = (await q("insert into validation (proposal_id, decision, validated_by, reason) values ($1, 'validated', 'humain', 'ok') returning id", [proposal])).id;
    return (await q('insert into reference (journey_id, capture_id, proposal_id, validation_id, selection_capture_id, project_id) values ($1, $2, $3, $4, $2, $5) returning id', [journeyId, c, proposal, validation, project])).id;
  };
  const cov = (file: string, content: string, lines: number[], functions: { name: string; start: number; end: number }[], side = 'server') => ({ [file]: { hash: hashOf(content), side, lines, functions } });

  const creation = await journey('creation-note');
  const refCapture = await capture(creation, 'creation-note', 'session');
  await step(refCapture, 1, { goto: '/' }, cov('notes/public/app.js', front, [3], [{ name: 'show', start: 2, end: 4 }], 'browser'));
  await step(refCapture, 2, { click: { role: 'button', name: 'Ajouter' } }, cov('notes/server/app.js', appV1, [3, 4], [{ name: 'add', start: 2, end: 5 }]));
  const refId = await reference(creation, 'creation-note', refCapture);

  const liste = await journey('liste');
  const listeCapture = await capture(liste, 'liste', 'session');
  await step(listeCapture, 1, { goto: '/liste' }, cov('notes/server/boot.js', boot, [3], [{ name: 'start', start: 2, end: 4 }]));
  await reference(liste, 'liste', listeCapture);

  const change = (await q("insert into code_change (detected_at, files, ready_at, project_id) values (now(), $1, now(), $2) returning id", [JSON.stringify([{ path: 'notes/server/app.js', functions: ['add'], newChanged: [2] }]), project])).id;
  const runCapture = await capture(creation, 'creation-note', 'run');
  await step(runCapture, 1, { goto: '/' }, cov('notes/public/app.js', front, [3], [{ name: 'show', start: 2, end: 4 }], 'browser'));
  await step(runCapture, 2, { click: { role: 'button', name: 'Ajouter' } }, cov('notes/server/app.js', appV2, [4], [{ name: 'add', start: 3, end: 6 }]));
  const run = (await q("insert into run (journey_id, reference_id, capture_id, change_id, trigger, outcome, finished_at, project_id) values ($1, $2, $3, $4, 'change', 'deviations', now(), $5) returning id", [creation, refId, runCapture, change, project])).id;
  await q("insert into run_step (run_id, ordinal, volatile_ignored) values ($1, 1, $2)", [run, JSON.stringify([{ measure: 'text', rules: ['date'], reference: '1 janv.', observed: '2 janv.' }])]);
  for (let i = 0; i < 2; i++) {
    await q("insert into deviation (run_id, ordinal, measure, class, kind, reference, observed, trace_id, changed_functions) values ($1, 2, 'aria', 'strict', 'changed', '\"button Ajouter\"', '\"button Ajout\"', 't', $2)", [run, JSON.stringify([{ file: 'notes/server/app.js', function: 'add', lines: [4] }])]);
  }
  await q("insert into response (change_id, delay_ms, body) values ($1, 900, $2)", [change, { change: { id: change, files: [{ path: 'notes/server/app.js', functions: ['add'], lines: [2] }] }, replayed: ['creation-note'], notReplayed: ['liste'], uncovered: [] }]);
  const loaded = { generation: 1, pid: 42, scripts: { 'notes/server/boot.js': hashOf(boot), 'notes/server/app.js': hashOf(appV1) } };
  await q("insert into bench_state (id, phase, phase_since, app_reachable, app_since, projects) values (1, 'idle', now(), true, now(), $1)", [JSON.stringify([{ project: 'notes', serverLoaded: loaded }])]);
  return { project, run, change, references: [refCapture, listeCapture] };
}

let ids: Awaited<ReturnType<typeof seed>>;

before(async () => {
  const bin = pgBin();
  execFileSync(path.join(bin, 'initdb'), ['-D', data, '-U', 'bench', '--auth=trust', '-E', 'UTF8', '--no-locale'], { stdio: 'ignore', env });
  execFileSync(path.join(bin, 'pg_ctl'), ['start', '-D', data, '-l', path.join(dir, 'log'), '-w', '-s', '-o', `-p ${port} -k ${dir} -c listen_addresses=''`], { stdio: 'ignore', env });
  execFileSync(path.join(bin, 'createdb'), ['-h', dir, '-p', String(port), '-U', 'bench', 'bench'], { stdio: 'ignore', env });
  pool = new pg.Pool({ host: dir, port, user: 'bench', database: 'bench', max: 4 });
  for (const m of listMigrations()) await pool.query(fs.readFileSync(m.file, 'utf8'));
  ids = await seed();
});

after(async () => {
  await pool?.end();
  try {
    execFileSync(path.join(pgBin(), 'pg_ctl'), ['stop', '-D', data, '-m', 'immediate', '-s'], { stdio: 'ignore', env });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('le rapport d une exécution porte ses pas, ses valeurs ignorées, ses écarts regroupés et leurs adresses', async () => {
  const r = await runReport(ctx(), ids.run);
  assert.deepEqual(validateReport(r), []);
  assert.deepEqual(r.subject, { kind: 'run', run: ids.run, project: 'notes', journey: 'creation-note' });
  assert.equal(r.summary.deviations, 1);
  const j = r.journeys[0];
  assert.deepEqual(j.unit, { name: 'saisie', label: 'Saisie', ci: true });
  assert.deepEqual(j.steps.map((s) => s.action), ['aller à /', 'cliquer sur button « Ajouter »']);
  assert.equal(j.steps[0].volatileIgnored[0].rules[0], 'date');
  assert.equal(j.deviations.length, 1);
  assert.equal(j.deviations[0].ids.length, 2);
  assert.match(j.deviations[0].summary, /^2 écarts · pas 2 · aria · strict · changed/);
  assert.equal(j.deviations[0].link, `https://banc.example/#/notes/boucle/rejeu-${ids.run}?ecart=${j.deviations[0].ids[0]}`);
  assert.equal(r.links.screen, `https://banc.example/#/notes/boucle/rejeu-${ids.run}`);
  assert.equal(r.identity.rules[0].value, 'r1');
  assert.equal(r.identity.projects[0].fingerprints[0].name, 'sources');
});

test('les rapports d un changement et d un produit sont valides ; le produit rend le parcours non rejoué par sa référence', async () => {
  const c = await changeReport(ctx(), ids.change);
  assert.deepEqual(validateReport(c), []);
  assert.deepEqual(c.change?.response?.notReplayed, ['liste']);
  assert.equal(c.journeys.length, 1);
  const p = await productReport(ctx(), 'carnets');
  assert.deepEqual(validateReport(p), []);
  assert.deepEqual([p.summary.journeys, p.summary.deviations, p.summary.notReplayed], [2, 1, 1]);
  const liste = p.journeys.find((j) => j.name === 'liste')!;
  assert.deepEqual([liste.outcome, liste.run, liste.capture], ['notReplayed', null, ids.references[1]]);
  assert.deepEqual([liste.nature, liste.intent, liste.walkthrough.map((w) => w.label)], ['other', null, [null, null]]);
});

test('un parcours nominal porte dans le rapport son action et ses pas lisibles, avec l écran d un pas', async () => {
  const intent = "Pour ajouter une note, l'utilisateur ouvre le carnet puis choisit Ajouter";
  await pool.query("update journey set nature = 'nominal', intent = $1, step_labels = $2 where name = 'creation-note'", [intent, JSON.stringify(['Ouvrir le carnet', 'Ajouter une note'])]);
  // Écran du rejeu en écart : jamais montré ; écran du dernier rejeu propre de la référence active : montré.
  await pool.query("insert into step_screen (capture_id, ordinal, jpeg, width, height) select r.capture_id, 1, '\\xffd8'::bytea, 1100, 800 from run r where r.id = $1", [ids.run]);
  const clean = (await pool.query(
    "insert into capture (journey_id, journey_name, origin, rules_hash, project_id, finished_at) select journey_id, 'creation-note', 'run', 'r1', project_id, now() from run where id = $1 returning id", [ids.run],
  )).rows[0].id;
  await pool.query("insert into run (journey_id, reference_id, capture_id, trigger, outcome, finished_at, project_id) select journey_id, reference_id, $2, 'agent', 'clean', now(), project_id from run where id = $1", [ids.run, clean]);
  await pool.query("insert into step_screen (capture_id, ordinal, jpeg, width, height) values ($1, 2, '\\xffd8'::bytea, 1100, 800)", [clean]);
  const r = await runReport(ctx(), ids.run);
  assert.deepEqual(validateReport(r), []);
  const j = r.journeys[0];
  assert.deepEqual([j.nature, j.intent], ['nominal', intent]);
  assert.deepEqual(j.walkthrough.map((w) => [w.ordinal, w.label, w.action]), [[1, 'Ouvrir le carnet', 'aller à /'], [2, 'Ajouter une note', 'cliquer sur button « Ajouter »']]);
  assert.equal(j.walkthrough[0].screen, null);
  assert.equal(j.walkthrough[1].screen?.link, '/api/v1/projects/notes/journeys/creation-note/steps/2/screen');
});

test('couverture cumulée : trois classes, script jamais chargé compté, ligne d une version antérieure reportée', async () => {
  const cov = await cumulatedCoverage(ctx(), ids.references);
  const by = Object.fromEntries(cov.files.map((f) => [f.file, f]));
  assert.deepEqual(Object.keys(by).sort(), ['notes/public/app.js', 'notes/server/app.js', 'notes/server/boot.js', 'notes/server/unused.js']);
  assert.deepEqual(cov.otherFiles.map((f) => f.file), ['notes/public/app.css']);
  assert.deepEqual(by['notes/server/app.js'].classes, { byStep: [3, 4, 5], startupOnly: [], notAttested: [1, 2, 7] });
  assert.deepEqual(by['notes/server/boot.js'].classes, { byStep: [2, 3], startupOnly: [1, 5], notAttested: [] });
  assert.equal(by['notes/server/unused.js'].exercised, 0);
  assert.equal(by['notes/public/app.js'].startupOnly, 0);
});

test('pour les captures des références actives, le rapport et le LCOV donnent les chiffres de coverageMap', async () => {
  const map = await coverageMap({ id: ids.project, pool, contract, sources: new BenchSourceProvider(pool, contract) } as any);
  const cov = await cumulatedCoverage(ctx(), ids.references);
  const pick = (f: any) => [f.file, f.lines, f.byStep, f.startupOnly, f.notAttested, f.exercised];
  assert.deepEqual(cov.files.map(pick).sort(), map.files.map(pick).sort());
  assert.equal(cov.totals.exercisedShare, map.exercisedShare);
  const lcov = toLcov({ coverage: cov, subject: { kind: 'product' } } as any);
  for (const f of map.files) {
    const record = lcov.split('end_of_record\n').find((r) => r.includes(`SF:${f.file}\n`))!;
    assert.deepEqual([Number(/LF:(\d+)/.exec(record)![1]), Number(/LH:(\d+)/.exec(record)![1])], [f.lines, f.exercised]);
  }
});

test('le rapport d un produit et son LCOV classent chaque ligne comme coverageMap, même quand la dernière exécution n est pas la référence', async () => {
  const map = await coverageMap({ id: ids.project, pool, contract, sources: new BenchSourceProvider(pool, contract) } as any);
  const p = await productReport(ctx(), 'carnets');
  const pick = (f: any) => [f.file, f.lines, f.byStep, f.startupOnly, f.notAttested, f.exercised];
  assert.deepEqual(p.coverage.files.map(pick).sort(), map.files.map(pick).sort());
  assert.deepEqual(p.coverage.files.find((f) => f.file === 'notes/server/app.js')!.classes.byStep, [3, 4, 5]);
  const lcov = toLcov(p);
  for (const f of map.files) {
    const record = lcov.split('end_of_record\n').find((r) => r.includes(`SF:${f.file}\n`))!;
    assert.deepEqual([Number(/LF:(\d+)/.exec(record)![1]), Number(/LH:(\d+)/.exec(record)![1])], [f.lines, f.exercised]);
  }
});
