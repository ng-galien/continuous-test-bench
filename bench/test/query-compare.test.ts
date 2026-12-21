import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compareQueries, compareRows, compareText } from '../src/query-compare.ts';

test('deux formes d une requête rendent les mêmes lignes en multiensemble, ou au même rang avec ordered', () => {
  assert.equal(compareRows([{ a: 1 }, { a: 2 }], [{ a: 2 }, { a: 1 }]).equal, true);
  assert.deepEqual(compareRows([{ a: 1 }, { a: 1 }], [{ a: 1 }, { a: 3 }]), { equal: false, onlyBefore: [{ a: 1 }], onlyAfter: [{ a: 3 }] });
  assert.deepEqual(compareRows([{ a: 1 }, { a: 2 }], [{ a: 2 }, { a: 1 }], true), { equal: false, firstDifference: 1, onlyBefore: [], onlyAfter: [] });
});

test('la comparaison passe chaque forme en lecture seule, en alternance, avec les mêmes paramètres', async () => {
  const seen: string[] = [];
  const client = {
    query: async (sql: string, params?: unknown[]) => {
      seen.push(params?.length ? `${sql} ${JSON.stringify(params)}` : sql);
      return { rows: sql === 'avant' ? [{ n: 1 }, { n: 2 }] : sql === 'après' ? [{ n: 2 }, { n: 1 }] : [] };
    },
    release: () => {},
  };
  const r = await compareQueries({ connect: async () => client } as any, 'avant', 'après', { params: [7], runs: 2 });
  assert.equal(r.equal, true);
  assert.deepEqual(seen.filter((s) => !s.startsWith('set local')), [
    'begin transaction read only', 'avant [7]', 'rollback', 'begin transaction read only', 'après [7]', 'rollback',
    'begin transaction read only', 'avant [7]', 'rollback', 'begin transaction read only', 'après [7]', 'rollback',
  ]);
  assert.match(compareText(r).join('\n'), /^mêmes lignes : 2\ndurée médiane : avant \d+ ms, après \d+ ms/);
});
