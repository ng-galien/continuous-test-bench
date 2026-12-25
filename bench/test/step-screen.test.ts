import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startBenchDb } from './support/bench-db.ts';
import { deviatingRunsKept, keepScreens, runScreen, saveScreen } from '../src/journey-description.ts';
import { listJourneys } from '../src/readings.ts';

const shot = (byte: number) => ({ jpeg: new Uint8Array([0xff, 0xd8, byte]), width: 1100, height: 700 });

test('l écran d un pas se lit par son rejeu ; un rejeu sans écran dit pourquoi et nomme le dernier rejeu propre', async () => {
  const db = await startBenchDb();
  try {
    const { pool, seed } = db;
    const project = await seed.project('essai');
    const { journey, reference } = await seed.activeJourney('photos', project);
    const play = async (outcome: string) => {
      const capture = await seed.capture(journey, 'photos', project, { origin: 'run' });
      await seed.step(capture, 1);
      await seed.step(capture, 2);
      await saveScreen(pool, capture, 1, shot(1));
      const run = await seed.run(journey, reference, capture, project, outcome);
      await keepScreens(pool, journey, capture, outcome === 'clean');
      return { run, capture };
    };
    const first = await play('clean');
    const second = await play('clean');
    const deviant = await play('deviations');

    const read = await runScreen(pool, second.run, 1);
    assert.deepEqual({ ...read, jpeg: [...read.jpeg] }, { run: second.run, capture: second.capture, journey: 'photos', project: 'essai', step: 1, jpeg: [0xff, 0xd8, 1], width: 1100, height: 700 });
    await assert.rejects(runScreen(pool, first.run, 1), new RegExp(`écrans remplacés par ceux d'un rejeu propre plus récent ; le rejeu propre ${second.run}, plus récent, a ses écrans : ctb run ${second.run} --screen 1\\.$`));
    assert.equal((await runScreen(pool, deviant.run, 1)).run, deviant.run, 'un rejeu non propre garde ses écrans');
    for (let i = 0; i < deviatingRunsKept; i++) await play('deviations');
    await assert.rejects(runScreen(pool, deviant.run, 1), new RegExp(`rejeu deviations ; le banc garde les écrans des ${deviatingRunsKept} derniers rejeux non propres du parcours, .* ; le rejeu propre ${second.run}, antérieur, a ses écrans : ctb run ${second.run} --screen 1\\.$`));
    await assert.rejects(runScreen(pool, second.run, 2), /pas 2 : pas d'écran ; aucun écran pour ce pas/);
    await assert.rejects(runScreen(pool, second.run, 3), /pas 3 hors du rejeu, qui a 2 pas joués/);
    await assert.rejects(runScreen(pool, 999999, 1), /Rejeu inconnu : 999999/);

    const [listed] = await listJourneys({ id: project, pool } as never);
    assert.equal(listed.last_clean_replay?.run, second.run);
    assert.equal(listed.last_clean_replay?.capture, second.capture);
  } finally {
    await db.close();
  }
});
