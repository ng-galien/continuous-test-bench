import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startBenchDb } from './support/bench-db.ts';
import { coverageLoss, lossText } from '../src/proposals.ts';

test('un remplacement de référence qui ne couvre plus des lignes de l active les nomme, fichiers et pas', async () => {
  const db = await startBenchDb();
  try {
    const { seed } = db;
    const project = await seed.project('essai');
    const { journey, capture } = await seed.activeJourney('portefeuille', project);
    const wallet = (lines: number[], hash = 'h1') => ({ 'essai/browser/wallet.ts': { hash, side: 'browser', lines, functions: [] } });
    await seed.step(capture, 1, { action: { goto: '/wallet' }, coverage: wallet([1, 2, 3]) });
    await seed.step(capture, 2, { action: { click: { role: 'button', name: 'Daylight theme' } }, coverage: wallet([10, 11]) });

    const shorter = await seed.capture(journey, 'portefeuille', project);
    await seed.step(shorter, 1, { action: { goto: '/wallet' }, coverage: wallet([1, 2, 3]) });
    const loss = await coverageLoss(db.pool, project, 'portefeuille', shorter);
    assert.deepEqual(loss, { files: [{ file: 'essai/browser/wallet.ts', lines: 2 }], steps: ['pas 2 (cliquer sur button « Daylight theme »)'] });
    assert.match(lossText(loss!), /^essai\/browser\/wallet\.ts \(2 lignes\) ; pas de la référence active qui les couvraient : pas 2/);

    const complete = await seed.capture(journey, 'portefeuille', project);
    await seed.step(complete, 1, { coverage: wallet([1, 2, 3, 10, 11, 12]) });
    assert.equal(await coverageLoss(db.pool, project, 'portefeuille', complete), null);

    // Ligne exercée aussi par un autre parcours actif (code partagé, démarrage paresseux) : le taux du projet ne baisse pas.
    const other = await seed.activeJourney('profil', project);
    await seed.step(other.capture, 1, { coverage: wallet([10]) });
    assert.deepEqual(await coverageLoss(db.pool, project, 'portefeuille', shorter), { files: [{ file: 'essai/browser/wallet.ts', lines: 1 }], steps: ['pas 2 (cliquer sur button « Daylight theme »)'] });
    await seed.step(other.capture, 2, { coverage: wallet([11]) });
    assert.equal(await coverageLoss(db.pool, project, 'portefeuille', shorter), null);

    const changed = await seed.capture(journey, 'portefeuille', project);
    await seed.step(changed, 1, { coverage: wallet([1], 'h2') });
    assert.equal(await coverageLoss(db.pool, project, 'portefeuille', changed), null, 'fichier modifié depuis : ses lignes ne se comparent pas');
  } finally {
    await db.close();
  }
});
