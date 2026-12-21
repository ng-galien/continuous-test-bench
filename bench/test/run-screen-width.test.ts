import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startBenchDb } from './support/bench-db.ts';
import { runScreen } from '../src/journey-description.ts';

test('l écran d un pas à une largeur : image de la mesure d affichage gardée en défaut, sinon refus qui nomme les largeurs', async () => {
  const db = await startBenchDb();
  try {
    const { seed, pool } = db;
    const project = await seed.project('essai');
    const journey = await seed.journey('agent', project);
    const capture = await seed.capture(journey, 'agent', project);
    const { rows: img } = await pool.query("insert into display_image (capture_id, ordinal, width, jpeg, hash) values ($1, 1, 390, '\\xffd8'::bytea, '\\x01'::bytea) returning id", [capture]);
    const display = { widths: [{ width: 390 }, { width: 768 }, { width: 1100 }], defects: [{ rule: 'chrome-height', width: 390, image: { id: img[0].id, width: 390, height: 844 } }] };
    await seed.step(capture, 1, { display });
    await pool.query("insert into step_screen (capture_id, ordinal, jpeg, width, height) values ($1, 1, '\\xffd9'::bytea, 1100, 800)", [capture]);
    const { reference } = await seed.reference(journey, capture, 'agent', project);
    const { rows } = await pool.query("insert into run (journey_id, reference_id, capture_id, trigger, requested_by, outcome, started_at, finished_at, project_id) values ($1, $2, $3, 'agent', 'a', 'clean', now(), now(), $4) returning id", [journey, reference, capture, project]);
    const run = rows[0].id;
    const at390 = await runScreen(pool, run, 1, 390);
    assert.deepEqual([at390.width, at390.height, [...at390.jpeg]], [390, 844, [0xff, 0xd8]]);
    assert.equal((await runScreen(pool, run, 1, 1100)).width, 1100);
    await assert.rejects(runScreen(pool, run, 1, 768), /pas d'image à 768 px ; aucun défaut d'affichage à 768 px, et la mesure ne garde d'image qu'aux largeurs en défaut ; images disponibles : 390, 1100 px/);
    await assert.rejects(runScreen(pool, run, 1, 500), /largeur non mesurée ; largeurs mesurées : 390, 768, 1100 px/);
  } finally {
    await db.close();
  }
});
