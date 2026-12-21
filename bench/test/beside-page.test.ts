import { test } from 'node:test';
import assert from 'node:assert/strict';
import { besidePage, type Runner, type StepResult } from '../src/driver.ts';

const file = (lines: number[]) => ({ hash: 'h', side: 'browser' as const, lines, functions: [] });

test('un pas HTTP joué à côté de la page prend la couverture de la réaction de la page ; un pas échoué ne la prend pas', async () => {
  const order: string[] = [];
  let outcome: StepResult['outcome'] = 'done';
  const client = {
    kind: 'http',
    step: async () => (order.push('requête'), { outcome, coverage: { 'srv/live.ts': { ...file([3]), side: 'server' } } }) as unknown as StepResult,
    frames: () => null,
    observe: async () => ({}),
    restore: async () => null,
    close: async () => {},
  } as Runner;
  const page = { kind: 'browser', reactionCoverage: async () => (order.push('réaction'), { 'web/watch.ts': file([10, 11]) }) } as unknown as Runner;
  const beside = besidePage(client, page);
  const done = await beside.step({ contract: {}, pool: {} } as never);
  assert.deepEqual(order, ['requête', 'réaction']);
  assert.deepEqual(Object.keys(done.coverage).sort(), ['srv/live.ts', 'web/watch.ts']);
  assert.deepEqual(done.coverage['web/watch.ts'].lines, [10, 11]);
  outcome = 'failed';
  const failed = await beside.step({ contract: {}, pool: {} } as never);
  assert.deepEqual(Object.keys(failed.coverage), ['srv/live.ts']);
  assert.equal(beside.kind, 'http');
});
