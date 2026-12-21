import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Répertoire d'état à part : l'annonce écrite ici ne touche pas un banc en marche.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctb-restart-'));
process.env.CTB_STATE_DIR = dir;

test('une relance annoncée refuse les nouvelles sessions et laisse les rejeux ; l arrêt laisse au banc le temps des remises en état', async (t) => {
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { startDrain, endDrain, restartFile, draining } = await import('../src/drain.ts');
  const { openSession } = await import('../src/sessions.ts');
  const { stopGraceMs } = await import('../src/engine.ts');
  const { limits, runTimeoutMs } = await import('../src/config.ts');
  assert.ok(restartFile().startsWith(dir));
  startDrain(process.pid, restartFile());
  try {
    assert.equal(draining(), false, 'première phase : les rejeux ne sont pas retenus');
    await assert.rejects(openSession({} as never, { agent: 'a', journey: 'j' } as never), /^BenchError: Relance du banc annoncée : aucune session ne s'ouvre avant elle/);
  } finally {
    endDrain(restartFile());
  }
  assert.equal(stopGraceMs(), Math.max(0, limits.stopTimeoutMs - 3000) + runTimeoutMs());
});
