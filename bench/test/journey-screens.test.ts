import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import pg from 'pg';
import { pgBin } from '../src/cluster.ts';
import { listMigrations } from '../src/db.ts';
import { keepScreens, readings, saveScreen, screenOf } from '../src/journey-description.ts';
import { proposalScreens } from '../src/proposal-screens.ts';
import { decide } from '../src/review.ts';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctb-screens-'));
const data = path.join(dir, 'pg');
const port = 58000 + Math.floor(Math.random() * 1500);
const env = { ...process.env, LC_ALL: 'C', LANG: 'C' };
let pool: pg.Pool;
let project: number;
let unit: number;

const intent = "Pour retrouver une opération, l'utilisateur cherche son libellé dans le journal";
const labels = ['Ouvrir le journal', 'Chercher « Pharmacie »'];
const q = (sql: string, params: unknown[] = []) => pool.query(sql, params).then((r) => r.rows[0]);
const definition = (name: string, steps: number) => ({ name, title: `Parcours ${name}`, variables: {}, actions: Array.from({ length: steps }, (_, i) => (i ? { click: { role: 'button', name: `B${i}` } } : { goto: '/' })) });

async function journey(name: string, steps = 2) {
  return (await q("insert into journey (name, title, definition, project_id, unit_id, nature, intent, step_labels) values ($1, $2, $3, $4, $5, 'nominal', $6, $7) returning id", [
    name, `Parcours ${name}`, definition(name, steps), project, unit, intent, JSON.stringify(labels),
  ])).id as number;
}

async function capture(journeyId: number | null, name: string) {
  return (await q("insert into capture (journey_id, journey_name, origin, rules_hash, project_id) values ($1, $2, 'session', 'r1', $3) returning id", [journeyId, name, project])).id as number;
}

async function proposal(name: string, steps: number, declared: { nature: string; intent: string | null; labels: (string | null)[] } | null) {
  const c = await capture(null, name);
  return (await q(
    "insert into proposal (journey_name, kind, capture_id, proposed_by, reason, definition, project_id, unit_id, nature, intent, step_labels, described) values ($1, 'reference', $2, 'proposant', 'essai', $3, $4, $5, $6, $7, $8, $9) returning id",
    [name, c, definition(name, steps), project, unit, declared?.nature ?? 'other', declared?.intent ?? null, JSON.stringify(declared?.labels ?? Array(steps).fill(null)), declared !== null],
  )).id as number;
}

async function reference(journeyId: number, name: string) {
  const c = await capture(journeyId, name);
  const p = (await q("insert into proposal (journey_name, kind, capture_id, proposed_by, reason, definition, status, project_id, unit_id) values ($1, 'reference', $2, 'a', 'r', '{}', 'validated', $3, $4) returning id", [name, c, project, unit])).id;
  const v = (await q("insert into validation (proposal_id, decision, validated_by, reason) values ($1, 'validated', 'b', 'ok') returning id", [p])).id;
  await q('update reference set replaced_at = now() where journey_id = $1 and replaced_at is null', [journeyId]);
  return (await q('insert into reference (journey_id, capture_id, proposal_id, validation_id, selection_capture_id, project_id) values ($1, $2, $3, $4, $2, $5) returning id', [journeyId, c, p, v, project])).id as number;
}

/** Rejeu commencé : capture et exécution en cours, un écran par pas. */
async function replay(journeyId: number, name: string, referenceId: number, steps = 2) {
  const c = await capture(journeyId, name);
  const run = (await q("insert into run (journey_id, reference_id, capture_id, trigger, project_id) values ($1, $2, $3, 'agent', $4) returning id", [journeyId, referenceId, c, project])).id;
  for (let i = 1; i <= steps; i++) await saveScreen(pool, c, i, { jpeg: new Uint8Array([0xff, 0xd8, i]), width: 100, height: 80 });
  return {
    capture: c,
    finish: async (outcome: 'clean' | 'deviations') => {
      await q('update run set outcome = $2, finished_at = now() where id = $1', [run, outcome]);
      await keepScreens(pool, journeyId, c, outcome === 'clean');
    },
  };
}

const shown = async (journeyId: number) => (await readings(pool, [journeyId])).get(journeyId)!.walkthrough.map((s) => s.screen?.capture ?? null);

before(async () => {
  const bin = pgBin();
  execFileSync(path.join(bin, 'initdb'), ['-D', data, '-U', 'bench', '--auth=trust', '-E', 'UTF8', '--no-locale'], { stdio: 'ignore', env });
  execFileSync(path.join(bin, 'pg_ctl'), ['start', '-D', data, '-l', path.join(dir, 'log'), '-w', '-s', '-o', `-p ${port} -k ${dir} -c listen_addresses=''`], { stdio: 'ignore', env });
  execFileSync(path.join(bin, 'createdb'), ['-h', dir, '-p', String(port), '-U', 'bench', 'bench'], { stdio: 'ignore', env });
  pool = new pg.Pool({ host: dir, port, user: 'bench', database: 'bench', max: 4 });
  for (const m of listMigrations()) await pool.query(fs.readFileSync(m.file, 'utf8'));
  await q("insert into ruleset (hash, kind, content) values ('r1', 'rules', '{}')");
  project = (await q("insert into project (name, dir, registered_at) values ('journal', '/srv/journal', now()) returning id")).id;
  const product = (await q("insert into product (name, label, repository, projection) values ('compta', 'Compta', '/srv/compta', 'bench') returning id")).id;
  await q('insert into product_project (product_id, project_id) values ($1, $2)', [product, project]);
  unit = (await q("insert into product_unit (product_id, name, label, ci, position) values ($1, 'journal', 'Journal', true, 0) returning id", [product])).id;
});

after(async () => {
  await pool?.end();
  try {
    execFileSync(path.join(pgBin(), 'pg_ctl'), ['stop', '-D', data, '-m', 'immediate', '-s'], { stdio: 'ignore', env });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('valider une proposition sans description déclarée garde celle du parcours, passé nominal entre-temps', async () => {
  const id = await journey('chercher');
  await q("update journey set nature = 'other', intent = null, step_labels = '[null, null]' where id = $1", [id]);
  const p = await proposal('chercher', 2, null);
  await q("update journey set nature = 'nominal', intent = $2, step_labels = $3 where id = $1", [id, intent, JSON.stringify(labels)]);
  await decide(pool, p, 'validated', 'validateur', 'ok');
  assert.deepEqual(await q('select nature, intent, step_labels from journey where id = $1', [id]), { nature: 'nominal', intent, step_labels: labels });
});

test('valider une proposition qui déclare sa description l\'applique au parcours', async () => {
  const id = await journey('chercher-2');
  const p = await proposal('chercher-2', 2, { nature: 'other', intent: null, labels: ['Ouvrir', null] });
  await decide(pool, p, 'validated', 'validateur', 'ok');
  assert.deepEqual(await q('select nature, intent, step_labels from journey where id = $1', [id]), { nature: 'other', intent: null, step_labels: ['Ouvrir', null] });
});

test('une proposition sans description d\'un autre nombre de pas que le nominal courant est refusée à la validation', async () => {
  const id = await journey('chercher-3');
  const p = await proposal('chercher-3', 3, null);
  await assert.rejects(decide(pool, p, 'validated', 'validateur', 'ok'), (e: Error) => {
    assert.match(e.message, /passe de 2 à 3 pas/);
    assert.match(e.message, new RegExp(`ctb validate ${p} .*--step "1=<libellé>" --step "2=<libellé>" --step "3=<libellé>"`));
    assert.match(e.message, /--nature other/);
    return true;
  });
  assert.equal((await q('select status from proposal where id = $1', [p])).status, 'pending');
  assert.equal((await q('select nature from journey where id = $1', [id])).nature, 'nominal');
});

test('le validateur sort du refus en déclarant les libellés ou en repassant le parcours en other', async () => {
  const a = await journey('chercher-4');
  const pa = await proposal('chercher-4', 3, null);
  await decide(pool, pa, 'validated', 'validateur', 'ok', { labels: ['Ouvrir', 'Saisir', 'Chercher'] });
  assert.deepEqual(await q('select nature, intent, step_labels from journey where id = $1', [a]), { nature: 'nominal', intent, step_labels: ['Ouvrir', 'Saisir', 'Chercher'] });
  const b = await journey('chercher-5');
  const pb = await proposal('chercher-5', 3, null);
  await decide(pool, pb, 'validated', 'validateur', 'ok', { nature: 'other' });
  assert.deepEqual(await q('select nature, step_labels from journey where id = $1', [b]), { nature: 'other', step_labels: [null, null, null] });
  const event = await q("select detail from loop_event where kind = 'journey-described' and proposal_id = $1", [pb]);
  assert.equal(event.detail.nature, 'other');
});

test('0082 : une proposition en attente qui recopie la description de son parcours n\'est pas tenue pour déclarée', async () => {
  await journey('recopie');
  const copy = await proposal('recopie', 2, { nature: 'nominal', intent, labels });
  const own = await proposal('recopie', 2, { nature: 'nominal', intent, labels: ['Ouvrir', 'Chercher'] });
  const file = listMigrations().find((m) => /0082-/.test(m.file))!.file;
  await pool.query(fs.readFileSync(file, 'utf8'));
  assert.equal((await q('select described from proposal where id = $1', [copy])).described, false);
  assert.equal((await q('select described from proposal where id = $1', [own])).described, true);
});

test('seuls les écrans du dernier rejeu propre de la référence active se montrent', async () => {
  const id = await journey('ecrans');
  const r1 = await reference(id, 'ecrans');
  const a = await replay(id, 'ecrans', r1);
  assert.deepEqual(await shown(id), [null, null], 'rejeu en cours : aucun écran');
  await a.finish('clean');
  assert.deepEqual(await shown(id), [a.capture, a.capture]);

  const running = await replay(id, 'ecrans', r1);
  assert.deepEqual(await shown(id), [a.capture, a.capture], 'un rejeu en cours ne remplace pas les écrans');
  assert.equal((await screenOf(pool, 'journal', 'ecrans', 1))!.capture, a.capture);

  const deviating = await replay(id, 'ecrans', r1);
  await deviating.finish('deviations');
  assert.deepEqual(await shown(id), [a.capture, a.capture], 'un rejeu en écart ne remplace pas les écrans');
  assert.equal((await q('select count(*)::int as n from step_screen where capture_id = $1', [deviating.capture])).n, 2, 'les écrans d\'un rejeu en écart restent, pour être regardés');

  const later = await replay(id, 'ecrans', r1);
  await later.finish('clean');
  assert.deepEqual(await shown(id), [later.capture, later.capture]);
  assert.equal((await q('select count(*)::int as n from step_screen where capture_id = $1', [running.capture])).n, 2, 'le rejeu parallèle encore en cours garde ses écrans');
  await running.finish('clean');
  assert.deepEqual(await shown(id), [later.capture, later.capture], 'le rejeu parallèle plus ancien, fini après, ne prend pas la place du plus récent');
  assert.equal((await q('select count(*)::int as n from step_screen where capture_id = $1', [later.capture])).n, 2, 'ni ne détruit ses écrans');

  await reference(id, 'ecrans');
  assert.deepEqual(await shown(id), [null, null], 'référence remplacée : les écrans de l\'ancienne ne se montrent plus');
  assert.equal(await screenOf(pool, 'journal', 'ecrans', 1), null);
});

test('les écrans d’un enregistrement se lisent par sa proposition jusqu’à sa décision', async () => {
  const id = await proposal('ecrans-proposition', 2, { nature: 'nominal', intent, labels });
  const { capture_id: taken } = await q('update capture k set finished_at = now() from proposal p where p.id = $1 and k.id = p.capture_id returning k.id as capture_id', [id]);
  for (const [i, action] of [{ goto: '/' }, { click: { role: 'button', name: 'B1' } }].entries()) {
    await q("insert into capture_step (capture_id, ordinal, action, outcome, measures, breaches, coverage, trace_id, started_at, duration_ms) values ($1, $2, $3, 'done', '{}', '[]', '{}', 't', now(), 1)", [taken, i + 1, action]);
  }
  await assert.rejects(proposalScreens(pool, id), /aucun écran/);
  await saveScreen(pool, taken, 2, { jpeg: Buffer.from('écran'), width: 390, height: 844 });
  const read = await proposalScreens(pool, id);
  assert.deepEqual([read.steps, read.screens.map(({ step, label, width }) => [step, label, width])], [2, [[2, labels[1], 390]]]);
  await decide(pool, id, 'rejected', 'relecteur', 'essai');
  await assert.rejects(proposalScreens(pool, id), /jusqu’à la décision/);
});
