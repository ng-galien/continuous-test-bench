import { test } from 'node:test';
import assert from 'node:assert/strict';
import { awaitResponse } from '../src/response.ts';

function fakeBench(rows: (sql: string, params: unknown[]) => any[]) {
  const calls: { sql: string; params: unknown[] }[] = [];
  return {
    calls,
    bench: {
      pool: {
        query: async (sql: string, params: unknown[] = []) => {
          calls.push({ sql, params });
          return { rows: rows(sql, params) };
        },
      },
      state: () => ({ phase: 'au repos' }),
      responseWaiters: [],
    } as any,
  };
}

const body = (id: number, paths: string[]) => ({ change: { id, files: paths.map((path) => ({ path, functions: [], lines: [] })) }, replayed: [], notReplayed: [], runs: [], uncovered: [], unlinked: [] });

test('change_response avec paths cherche le premier changement qui porte ces fichiers', async () => {
  const { bench, calls } = fakeBench((sql) => (sql.includes('starts_with') ? [{ change_id: 172, ready_at: new Date(), delay_ms: 900, body: body(172, ['sample-app/features/shelf/routes.js']) }] : []));
  const r: any = await awaitResponse(bench, 165, 100, undefined, ['features/shelf']);
  assert.equal(r.changeId, 172);
  assert.match(calls[0].sql, /change_id > \$1/);
  assert.deepEqual(calls[0].params, [165, ['features/shelf']]);
});

test('change_response avec paths sans réponse dit ce qu il attendait', async () => {
  const { bench } = fakeBench((sql) => (sql.includes('max(change_id)') ? [{ id: 180 }] : []));
  const r: any = await awaitResponse(bench, 165, 50, undefined, ['features/shelf']);
  assert.equal(r.pending, true);
  assert.equal(r.lastChange, 180);
  assert.match(r.note, /features\/shelf après le changement 165/);
});

test('paths et change s excluent', async () => {
  const { bench } = fakeBench(() => []);
  await assert.rejects(awaitResponse(bench, undefined, 50, 172, ['features/shelf']), /paths et change s'excluent/);
});
