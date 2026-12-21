import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import pg from 'pg';
import { pgBin } from '../src/cluster.ts';
import { migrate } from '../src/db.ts';
import { productJourneys } from '../src/manual-replay.ts';
import { listJourneys } from '../src/readings.ts';
import { retireJourney } from '../src/review.ts';

/** Retrait d'un parcours sur une base PostgreSQL jetable : par la commande, ou déjà fait en base, même état. */

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctb-retrait-'));
const pgData = path.join(tmpDir, 'pg');
const pgPort = 59600 + Math.floor(Math.random() * 300);
const pgEnv = { ...process.env, LC_ALL: 'C', LANG: 'C' };
let started = false;
let pool: pg.Pool;
let project: { id: number; name: string };
let product: number;

/** Parcours validé : capture, proposition, validation et référence active. */
async function activeJourney(name: string) {
  const j = (await pool.query("insert into journey (name, title, definition, project_id) values ($1, $1, '{\"actions\":[{\"goto\":\"/\"}]}', $2) returning id", [name, project.id])).rows[0].id;
  const c = (await pool.query("insert into capture (journey_id, journey_name, origin, project_id) values ($1, $2, 'session', $3) returning id", [j, name, project.id])).rows[0].id;
  const p = (await pool.query("insert into proposal (journey_name, kind, capture_id, proposed_by, reason, definition, status, project_id) values ($1, 'reference', $2, 'agent', 'essai', '{}', 'validated', $3) returning id", [name, c, project.id])).rows[0].id;
  const v = (await pool.query("insert into validation (proposal_id, decision, validated_by, reason) values ($1, 'validated', 'agent', 'essai') returning id", [p])).rows[0].id;
  await pool.query('insert into reference (journey_id, capture_id, proposal_id, validation_id, selection_capture_id, project_id) values ($1, $2, $3, $4, $2, $5)', [j, c, p, v, project.id]);
  return j;
}

before(async () => {
  const bin = pgBin();
  execFileSync(path.join(bin, 'initdb'), ['-D', pgData, '-U', 'bench', '--auth=trust', '-E', 'UTF8', '--no-locale'], { stdio: 'ignore', env: pgEnv });
  execFileSync(path.join(bin, 'pg_ctl'), ['start', '-D', pgData, '-l', path.join(tmpDir, 'pg.log'), '-w', '-s', '-o', `-p ${pgPort} -k ${tmpDir} -c listen_addresses=''`], { stdio: 'ignore', env: pgEnv });
  started = true;
  execFileSync(path.join(bin, 'createdb'), ['-h', tmpDir, '-p', String(pgPort), '-U', 'bench', 'bench'], { stdio: 'ignore', env: pgEnv });
  pool = new pg.Pool({ host: tmpDir, port: pgPort, user: 'bench', database: 'bench', max: 4 });
  await migrate(pool);
  const id = (await pool.query("insert into project (name, dir, registered_at) values ('essai', $1, now()) returning id", [tmpDir])).rows[0].id;
  project = { id, name: 'essai' };
  product = (await pool.query("insert into product (name, label, repository, projection) values ('essai', 'Essai', $1, 'bench/ci') returning id", [tmpDir])).rows[0].id;
  await pool.query('insert into product_project (product_id, project_id) values ($1, $2)', [product, id]);
});

after(async () => {
  await pool?.end();
  try {
    if (started) execFileSync(path.join(pgBin(), 'pg_ctl'), ['stop', '-D', pgData, '-m', 'immediate', '-s'], { stdio: 'ignore', env: pgEnv });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('un parcours retiré n est plus listé ni rejoué par produit ; son historique et la raison restent en base', async () => {
  await activeJourney('garde');
  const retire = await activeJourney('retire@lecteur');
  const manual = await activeJourney('retire-en-base');
  // Retrait déjà fait à la main dans la base.
  await pool.query('update reference set replaced_at = now() where journey_id = $1 and replaced_at is null', [manual]);

  const done = await retireJourney(pool, project, { journey: 'retire@lecteur', agent: 'agent-parcours', reason: 'parcours remplacé' });
  assert.equal(done.retired, true);
  const event = (await pool.query("select actor, detail, journey_name from loop_event where kind = 'journey-retired'")).rows;
  assert.deepEqual(event, [{ actor: 'agent-parcours', journey_name: 'retire@lecteur', detail: { reason: 'parcours remplacé', reference: done.reference } }]);
  assert.equal((await pool.query('select count(*)::int as n from reference where journey_id = $1', [retire])).rows[0].n, 1, 'référence gardée');

  const listed = (await listJourneys({ id: project.id, pool } as any, true)).map((j) => j.name);
  assert.deepEqual(listed, ['garde']);
  assert.deepEqual((await productJourneys(pool, product)).map((j) => j.name), ['garde']);

  await assert.rejects(retireJourney(pool, project, { journey: 'inconnu', agent: 'a', reason: 'r' }), /Parcours inconnu dans essai : inconnu\. Parcours actifs : garde\./);
  await assert.rejects(retireJourney(pool, project, { journey: 'retire-en-base', agent: 'a', reason: 'r' }), /sans référence active/);
  await assert.rejects(retireJourney(pool, project, { journey: 'garde', agent: 'a', reason: '' }), /raison du retrait/);
});
