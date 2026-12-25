import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import pg from 'pg';
import { pgBin } from '../src/cluster.ts';
import { listMigrations } from '../src/db.ts';
import { noRules } from '../src/review.ts';
import { runReading, runText } from '../src/run-reading.ts';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctb-run-reading-'));
const data = path.join(dir, 'pg');
const port = 59100 + Math.floor(Math.random() * 400);
const env = { ...process.env, LC_ALL: 'C', LANG: 'C' };
let pool: pg.Pool;
let runId: number;

const step = (capture: number, ordinal: number, action: unknown, extra: { outcome?: string; error?: string; aria?: string[]; display?: unknown; settle?: unknown; uploaded?: unknown } = {}) =>
  pool.query(
    `insert into capture_step (capture_id, ordinal, action, outcome, error, measures, trace_id, started_at, duration_ms, display)
     values ($1, $2, $3, $4, $5, $6, 't', now(), 120, $7)`,
    [capture, ordinal, action, extra.outcome ?? 'done', extra.error ?? null, { url: '/', aria: extra.aria ?? ['- main'], ...(extra.settle ? { settle: extra.settle } : {}), ...(extra.uploaded ? { uploaded: extra.uploaded } : {}) }, extra.display ?? null],
  );

before(async () => {
  const bin = pgBin();
  execFileSync(path.join(bin, 'initdb'), ['-D', data, '-U', 'bench', '--auth=trust', '-E', 'UTF8', '--no-locale'], { stdio: 'ignore', env });
  execFileSync(path.join(bin, 'pg_ctl'), ['start', '-D', data, '-l', path.join(dir, 'log'), '-w', '-s', '-o', `-p ${port} -k ${dir} -c listen_addresses=''`], { stdio: 'ignore', env });
  execFileSync(path.join(bin, 'createdb'), ['-h', dir, '-p', String(port), '-U', 'bench', 'bench'], { stdio: 'ignore', env });
  pool = new pg.Pool({ host: dir, port, user: 'bench', database: 'bench', max: 2 });
  for (const m of listMigrations()) await pool.query(fs.readFileSync(m.file, 'utf8'));
  const project = (await pool.query("insert into project (name, dir, registered_at) values ('atelier', '/srv/atelier', now()) returning id")).rows[0].id;
  const j = (await pool.query("insert into journey (name, title, definition, project_id) values ('photos', 'Photos', '{}', $1) returning id", [project])).rows[0].id;
  const refCapture = (await pool.query("insert into capture (journey_id, journey_name, origin, project_id) values ($1, 'photos', 'session', $2) returning id", [j, project])).rows[0].id;
  const actions = [{ goto: '/' }, { click: { role: 'button', name: 'Photos' } }, { click: { role: 'button', name: 'Ajouter' } }, { click: { role: 'button', name: 'Fermer' } }];
  for (const [i, a] of actions.entries()) await step(refCapture, i + 1, a);
  const p = (await pool.query("insert into proposal (journey_name, kind, capture_id, proposed_by, reason, definition, status, project_id) values ('photos', 'reference', $1, 'agent', 'essai', '{}', 'validated', $2) returning id", [refCapture, project])).rows[0].id;
  const v = (await pool.query("insert into validation (proposal_id, decision, validated_by, reason) values ($1, 'validated', 'agent', 'essai') returning id", [p])).rows[0].id;
  const ref = (await pool.query('insert into reference (journey_id, capture_id, proposal_id, validation_id, selection_capture_id, project_id) values ($1, $2, $3, $4, $2, $5) returning id', [j, refCapture, p, v, project])).rows[0].id;
  const runCapture = (await pool.query("insert into capture (journey_id, journey_name, origin, project_id) values ($1, 'photos', 'run', $2) returning id", [j, project])).rows[0].id;
  const defect = (rule: string, width: number, element: string) => ({ rule, width, element, title: rule, label: '', value: '48 px', expected: '44 px', input: 'souris' });
  await step(runCapture, 1, actions[0], { display: { error: 'Touch points must be between 1 and 16', defects: [defect('overlap', 1100, 'header › button.close'), defect('overlap', 1100, 'header › button.menu'), defect('icon-size', 390, 'nav › svg')] } });
  await step(runCapture, 2, actions[1], { aria: ['- complementary "Photos"'], settle: { networkMs: 300, renderingMs: 2004, capped: true }, display: { defects: [], settle: { renderingMs: 450, capped: false } }, uploaded: [{ file: 'fixtures/photo.png', size: 2150, type: 'image/png' }] });
  await step(runCapture, 3, actions[2], { outcome: 'failed', error: 'locator.click: Timeout 5000ms exceeded.', aria: ['- complementary "Photos":', '  - button "Add image"'] });
  runId = (await pool.query(
    "insert into run (journey_id, reference_id, capture_id, trigger, requested_by, outcome, project_id, started_at, finished_at) values ($1, $2, $3, 'agent', 'agent-atelier', 'failed', $4, now() - interval '13 seconds', now()) returning id",
    [j, ref, runCapture, project],
  )).rows[0].id;
  for (const [kind, ref_, obs] of [['removed', '- heading "Photos"', null], ['added', null, '- paragraph: vide']]) {
    await pool.query("insert into deviation (run_id, ordinal, measure, class, kind, reference, observed) values ($1, 2, 'aria', 'strict', $2, $3, $4)", [runId, kind, JSON.stringify(ref_), JSON.stringify(obs)]);
  }
});

after(async () => {
  await pool?.end();
  try {
    execFileSync(path.join(pgBin(), 'pg_ctl'), ['stop', '-D', data, '-m', 'immediate', '-s'], { stdio: 'ignore', env });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('un rejeu en échec se lit en une fois : pas, échec avec son arbre, écarts par pas, défauts par règle et largeur', async () => {
  const r = await runReading({ pool, rulesOf: async () => noRules }, runId);
  assert.equal(r.state, 'failed');
  assert.ok(r.durationMs! >= 12000);
  assert.deepEqual(r.steps.map((s) => [s.step, s.outcome, s.deviations, s.displayDefects]), [[1, 'done', 0, 3], [2, 'done', 2, 0], [3, 'failed', 0, 0], [4, 'not-played', 0, 0]]);
  assert.deepEqual(r.steps.map((s) => s.settle?.capped), [undefined, true, undefined, undefined]);
  assert.equal(r.steps[0].displayError, 'Touch points must be between 1 and 16');
  assert.deepEqual(r.failure, { step: 3, action: r.steps[2].action, error: 'locator.click: Timeout 5000ms exceeded.', url: '/', aria: ['- complementary "Photos":', '  - button "Add image"'] });
  assert.deepEqual(r.display.map((g: any) => [g.rule, g.width, g.count, g.elements.map((e: any) => e.element)]), [
    ['overlap', 1100, 2, ['header › button.close', 'header › button.menu']],
    ['icon-size', 390, 1, ['nav › svg']],
  ]);
  const text = runText(r).join('\n');
  assert.match(text, /^Rejeu \d+ · photos · atelier · pas impossible · \d+ ms · demandé par agent-atelier/);
  assert.match(text, /\n +3\. ÉCHEC +.*\n {8}locator\.click: Timeout 5000ms exceeded\./);
  assert.match(text, /\n +4\. non joué/);
  assert.match(text, /\n +2\. fait .*\n {8}fichiers déposés .*\n {8}attente de stabilisation : réseau 300 ms, rendu 2004 ms, plafond atteint, animations avant la mesure d'affichage 450 ms\n/);
  assert.match(text, /\n +2\. fait .*\n {8}fichiers déposés : fixtures\/photo\.png \(2,1 Ko, image\/png\)\n {8}attente de stabilisation/);
  assert.match(text, /Arbre d'accessibilité au moment de l'échec :\n {4}- complementary "Photos":\n {6}- button "Add image"/);
  assert.match(text, /Écarts \(2\), par pas :\n {2}pas 2\n/);
  assert.match(text, /overlap · 1100 px · souris · 2 éléments · attendu 44 px\n {4}header › button\.close : 48 px · pas 1/);
});

test('un rejeu inconnu est refusé', async () => {
  await assert.rejects(runReading({ pool, rulesOf: async () => noRules }, 999999), /Exécution inconnue : 999999/);
});
