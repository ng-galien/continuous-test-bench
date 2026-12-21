import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import type pg from 'pg';
import { loadProject } from '../src/config.ts';
import { initProject } from '../src/settings/init.ts';
import { projectBrowser } from '../src/playwright-projection.ts';
import { restoreFrom, restoreText, setRestore, stepsToRestore } from '../src/restore.ts';
import { restoreLine, restoreState } from '../src/run-reading.ts';
import { validateJourney } from '../src/common.ts';

const actions = [{ goto: '/a' }, { goto: '/b' }, { goto: '/c' }, { goto: '/d' }] as any[];
const steps = [1, 2, 3, 4].map((ordinal) => ({ ordinal }));

test('les derniers pas de remise en état sont joués après l’arrêt, à partir du premier d’entre eux', () => {
  assert.equal(restoreFrom({ actions }), null);
  assert.equal(restoreFrom({ actions, restore: 2 }), 3);
  assert.deepEqual(stepsToRestore(steps, 3, 1).map((s) => s.ordinal), [3, 4]);
  assert.deepEqual(stepsToRestore(steps, 3, 3).map((s) => s.ordinal), [4]);
  assert.deepEqual(stepsToRestore(steps, null, 1), []);
  assert.deepEqual(stepsToRestore(steps, 3, 0), []);
  assert.equal(restoreText({ actions, restore: 2 }), 'remise en état : pas 3 à 4, toujours joués');
  assert.equal(restoreText({ actions, restore: 1 }), 'remise en état : pas 4, toujours joué');
  assert.equal(validateJourney({ name: 'x', title: 'X', variables: {}, actions, restore: 2 }), true);
  assert.equal(validateJourney({ name: 'x', title: 'X', variables: {}, actions, restore: 0 }), false);
});

test('ctb run dit si la remise en état a été jouée après l’échec', () => {
  const run = (o: string[]) => o.map((outcome, i) => ({ step: i + 1, outcome: outcome as 'done' | 'failed' | 'not-played' }));
  const after = restoreState(3, run(['failed', 'not-played', 'done', 'done']), 1);
  assert.equal(restoreLine(after), "Remise en état (pas 3 à 4) : jouée après l'échec");
  assert.equal(restoreLine(restoreState(3, run(['done', 'done', 'done', 'done']), null)), 'Remise en état (pas 3 à 4) : jouée');
  assert.equal(restoreLine(restoreState(3, run(['done', 'not-played', 'done', 'not-played']), null)), "Remise en état (pas 3 à 4) : jouée en partie (pas 3) après l'échec");
  assert.equal(restoreLine(restoreState(3, run(['done', 'failed', 'not-played', 'not-played']), 2)), 'Remise en état (pas 3 à 4) : non jouée');
});

test('la pose vérifie le nombre de pas et garde le reste de la définition', async () => {
  let saved: any;
  const pool = {
    query: async (sql: string, p: unknown[]) => {
      if (sql.startsWith('select')) return { rows: [{ id: 7, definition: { name: 'x', title: 'X', variables: {}, actions } }] };
      if (sql.startsWith('update')) saved = p[1];
      return { rows: [] };
    },
  } as unknown as pg.Pool;
  const set = await setRestore(pool, { id: 1, name: 'maket' }, 'x', 2, 'agent');
  assert.equal(set.text, 'remise en état : pas 3 à 4, toujours joués');
  assert.equal(saved.restore, 2);
  assert.equal(saved.actions.length, 4);
  await assert.rejects(setRestore(pool, { id: 1, name: 'maket' }, 'x', 4, 'agent'), /au moins un pas doit la précéder/);
});

test('la projection Playwright joue la remise en état après un échec, puis rend cet échec', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctb-restore-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  initProject(dir, { port: 4690 });
  const measures = { url: 'http://127.0.0.1:4690/a', aria: ['- main'], text: ['A'], console: [], network: [] };
  const db = {
    async query(sql: string) {
      if (sql.includes('c.variables')) return { rows: [{ variables: {}, spec: {}, account: null, restore: 1 }] };
      return { rows: actions.slice(0, 3).map((action, i) => ({ ordinal: i + 1, action, measures })) };
    },
  } as unknown as pg.PoolClient;
  const { text } = await projectBrowser(db, { name: 'reglage', reference: 1 }, loadProject(dir));
  assert.match(text, /let failure: unknown;\n  try \{\n    await runner\.step\(1,/);
  assert.match(text, /\} catch \(error\) \{\n    failure = error;\n  \}\n  if \(failure === undefined\) \{\n    await runner\.step\(3,/);
  assert.match(text, /\} else \{\n    try \{\n      await runner\.step\(3,[\s\S]*\} catch \{\}\n    throw failure;\n  \}\n\}\);/);
  assert.equal(text.match(/runner\.step\(2,/g)?.length, 1);
});
