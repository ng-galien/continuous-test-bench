import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { chooseJourneys, carriedBases, type SelectionStep } from '../src/selection.ts';
import { replaceSelection } from '../src/selection-capture.ts';
import type { StepCoverage } from '../src/coverage.ts';
import { startBenchDb, type BenchDb } from './support/bench-db.ts';

/**
 * Un module découpé après l'enregistrement : le rejeu propre mesuré en partie (couverture serveur absente au pas 2)
 * remplace la mesure de sélection ; le lien parcours → sources suit les fichiers en service, pour la sélection.
 */
let db: BenchDb;
before(async () => {
  db = await startBenchDb('ctb-selection-');
});
after(async () => {
  await db?.close();
});

const contract = { name: 'boutique', sources: [{ dir: 'boutique/store/lib', side: 'server' }, { dir: 'boutique/store/browser', side: 'browser', urlPrefix: '/static/' }] } as any;
const dictation = 'export function listen() {\n  return 1;\n}\nexport function refuse() {\n  return 2;\n}\n';

test('un rejeu propre mesuré en partie remplace la mesure de sélection, reprend les fichiers inchangés, et la sélection suit le module découpé', async () => {
  const { pool, seed } = db;
  const project = await seed.project('boutique');
  const { journey, capture: old, reference } = await seed.activeJourney('player-dictee-refus@eve', project);
  const big = (n: number) => Array.from({ length: n }, (_, i) => i + 1);
  // Mesure de la référence : player.ts entier (1 298 lignes), deux fichiers serveur au pas 2.
  const before: Record<number, StepCoverage> = {
    1: { 'boutique/store/browser/player.ts': { hash: 'p0', side: 'browser', lines: big(1298), functions: [{ name: 'refuse', start: 900, end: 950 }] } },
    2: {
      'boutique/store/lib/api.ts': { hash: 'a0', side: 'server', lines: [1, 2], functions: [{ name: 'save', start: 1, end: 2 }] },
      'boutique/store/lib/old.ts': { hash: 'o0', side: 'server', lines: [1], functions: [{ name: 'gone', start: 1, end: 1 }] },
    },
  };
  for (const [ordinal, coverage] of Object.entries(before)) await seed.step(old, Number(ordinal), { coverage });
  // Rejeu après le découpage : player.ts réduit, player/dictation.ts nouveau ; pas 2 sans couverture serveur.
  const fresh = await seed.capture(journey, 'player-dictee-refus@eve', project, { origin: 'run' });
  await seed.step(fresh, 1, {
    coverage: {
      'boutique/store/browser/player.ts': { hash: 'p1', side: 'browser', lines: big(181), functions: [] },
      'boutique/store/browser/player/dictation.ts': { hash: 'd1', side: 'browser', lines: [1, 2, 3, 4, 5, 6], functions: [{ name: 'listen', start: 1, end: 3 }, { name: 'refuse', start: 4, end: 6 }] },
    },
  });
  await seed.step(fresh, 2, { coverage: {} });
  for (const [path, hash] of [['boutique/store/browser/player.ts', 'p1'], ['boutique/store/browser/player/dictation.ts', 'd1'], ['boutique/store/lib/api.ts', 'a0'], ['boutique/store/lib/old.ts', 'o1']]) {
    await pool.query("insert into source_blob (hash, path, content) values ($1, $2, '') on conflict do nothing", [hash, path]);
    await pool.query('insert into source_head (path, hash) values ($1, $2)', [path, hash]);
  }

  const note = await replaceSelection(pool, reference, old, fresh, new Set([2]));
  assert.equal(note, 'mesure de sélection remplacée, complétée par la capture ' + old + ' (1 entrée de fichiers inchangés) ; non reprises, fichiers modifiés depuis : boutique/store/lib/old.ts');
  assert.equal((await pool.query('select selection_capture_id as s from reference where id = $1', [reference])).rows[0].s, fresh);
  const steps = (await pool.query<{ ordinal: number; coverage: StepCoverage }>('select ordinal, coverage from capture_step where capture_id = $1 order by ordinal', [fresh])).rows;
  assert.deepEqual(Object.keys(steps[0]!.coverage).sort(), ['boutique/store/browser/player.ts', 'boutique/store/browser/player/dictation.ts']);
  assert.equal(steps[0]!.coverage['boutique/store/browser/player.ts']!.lines.length, 181, 'réduit à sa taille réelle');
  assert.deepEqual(Object.keys(steps[1]!.coverage), ['boutique/store/lib/api.ts']);
  assert.equal((steps[1]!.coverage['boutique/store/lib/api.ts'] as { carriedFrom?: number }).carriedFrom, old);

  // Modification d'essai de player/dictation.ts, fonction refuse : le parcours est sélectionné.
  const selection: SelectionStep[] = steps.map((s) => ({ name: 'player-dictee-refus@eve', ordinal: s.ordinal, coverage: s.coverage, network: [] }));
  const file = { path: 'boutique/store/browser/player/dictation.ts', side: 'browser' as const, fromHash: 'd1', toHash: 'd2', newChanged: [5], functions: ['refuse'] };
  const blobs: Record<string, string> = { d1: dictation, d2: dictation.replace('return 2', 'return 3') };
  assert.deepEqual(chooseJourneys(contract, [file], selection, (h) => blobs[h] ?? '').selected.map((s) => s.journey), ['player-dictee-refus@eve']);
});

test('un changement reporté mesure son écart depuis la version d avant le premier changement interrompu', async () => {
  const { pool, seed } = db;
  const project = await seed.project('reporte');
  const change = async (files: object[]) =>
    (await pool.query<{ id: number }>("insert into code_change (detected_at, files, origin, includes, project_id) values (now(), $1, 'watch', '[]', $2) returning id", [JSON.stringify(files), project])).rows[0]!.id;
  const first = await change([{ path: 'reporte/a.ts', fromHash: 'a0', toHash: 'a1' }]);
  const second = await change([{ path: 'reporte/a.ts', fromHash: 'a1', toHash: 'a2' }, { path: 'reporte/b.ts', fromHash: null, toHash: 'b1' }]);
  const bases = await carriedBases({ pool } as any, [second, first]);
  assert.deepEqual([...bases], [['reporte/a.ts', 'a0'], ['reporte/b.ts', null]]);
  assert.deepEqual([...(await carriedBases({ pool } as any, []))], []);
});
