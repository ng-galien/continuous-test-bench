import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { pauseState, pauseText, pauseWatch, resumeWatch } from '../src/watch-pause.ts';

const project = () => {
  const events: string[] = [];
  const b: any = {
    id: 1,
    name: 'atelier',
    pool: { query: async (_sql: string, params: unknown[]) => (events.push(String(params[0])), { rows: [{}] }) },
    queuedPaths: [],
    carriedPaths: [],
    changeRunning: true,
    sessions: new Map(),
  };
  return { b, events };
};

test('une pause suspend les rejeux sur changement, garde les fichiers changés et reprend seule au bout de sa durée bornée', async () => {
  mock.timers.enable({ apis: ['setTimeout', 'Date'], now: new Date(2026, 11, 21, 14, 0) });
  try {
    const { b, events } = project();
    const s = await pauseWatch(b, 999, 'Atelier');
    assert.equal(s.paused, true);
    assert.equal(s.paused && new Date(s.until).getTime() - Date.now(), 240 * 60_000);
    b.queuedPaths.push('src/a.ts', 'src/b.ts', 'src/a.ts');
    assert.equal(pauseText('atelier', pauseState(b)), 'atelier : rejeux sur changement suspendus depuis 14:00 par Atelier, reprise automatique à 18:00 ; 2 fichiers changés en attente ; reprise : ctb watch resume atelier');
    mock.timers.tick(240 * 60_000);
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    assert.equal(b.watchPause, undefined);
    assert.deepEqual(pauseState(b), { paused: false });
    assert.ok(events.includes('watch-paused') && events.includes('watch-resumed'), events.join(','));
  } finally {
    mock.timers.reset();
  }
});

test('une reprise demandée dit combien de fichiers changés partent ; sans pause, rien ne change', async () => {
  const { b } = project();
  assert.deepEqual(await resumeWatch(b), { paused: false, resumed: false, queued: 0 });
  await pauseWatch(b, 5);
  b.carriedPaths.push('src/c.ts');
  assert.deepEqual(await resumeWatch(b), { paused: false, resumed: true, queued: 1 });
  assert.equal(pauseText('atelier', pauseState(b)), 'atelier : rejeux sur changement actifs');
});
