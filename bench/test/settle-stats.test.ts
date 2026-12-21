import { test } from 'node:test';
import assert from 'node:assert/strict';
import { settleDurations, settleLine } from '../src/settle-stats.ts';

test('la ligne d’attente de stabilisation juge la part des pas plafonnés', async () => {
  const seen: unknown[] = [];
  const pool = { query: async (_sql: string, params: unknown[]) => (seen.push(params), { rows: [{ n: 200, capped: 3, networkP50: 120, networkP95: 640, renderingP50: 40, renderingP95: 2004 }] }) } as any;
  const d = await settleDurations(pool, 15);
  assert.deepEqual(seen, [['15 minutes']]);
  const line = settleLine(d, 15);
  assert.equal(line.verdict, 'à surveiller');
  assert.equal(line.value, '200 pas ; réseau médiane 120 ms, 95e centile 640 ms ; rendu médiane 40 ms, 95e centile 2004 ms ; plafond atteint 3');
  assert.equal(settleLine({ ...d, n: 0, capped: 0 }, 15).verdict, 'relevé');
});
