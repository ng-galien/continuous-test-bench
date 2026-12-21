import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import type pg from 'pg';
import { productJourneys } from '../src/manual-replay.ts';
import { listJourneys } from '../src/readings.ts';
import { retireJourney } from '../src/review.ts';
import { startBenchDb, type BenchDb } from './support/bench-db.ts';

/** Retrait d'un parcours sur une base PostgreSQL jetable : par la commande, ou déjà fait en base, même état. */

let db: BenchDb;
let pool: pg.Pool;
let project: { id: number; name: string };
let product: number;

/** Parcours validé : capture, proposition, validation et référence active. */
async function activeJourney(name: string) {
  return (await db.seed.activeJourney(name, project.id, { definition: { actions: [{ goto: '/' }] } })).journey;
}

before(async () => {
  db = await startBenchDb('ctb-retrait-');
  pool = db.pool;
  project = { id: await db.seed.project('essai', db.dir), name: 'essai' };
  product = (await db.seed.product('essai', [project.id], { repository: db.dir, projection: 'bench/ci' })).product;
});

after(async () => {
  await db?.close();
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
