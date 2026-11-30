import assert from 'node:assert/strict';
import { test } from 'node:test';
import type pg from 'pg';
import { baseline } from '../src/baseline.ts';

const product = { id: 5, name: 'prod', label: 'Produit', repository: '/depot', projection: 'ci', projects: [{ id: 1, name: 'app', dir: null, active: false }], units: [] };

function bench(options: { locked: boolean; productsInLock?: () => unknown[] }) {
  const writes: { sql: string; params: unknown[] }[] = [];
  const query = async (sql: string, params: unknown[] = []) => {
    if (sql.includes('from product p where p.retired_at is null')) return { rows: [product] };
    if (sql.startsWith('insert into baseline ')) {
      writes.push({ sql, params });
      return { rows: [{ id: 17 }] };
    }
    writes.push({ sql, params });
    return { rows: [] };
  };
  const client = {
    async query(sql: string, params: unknown[] = []) {
      if (sql.includes('pg_try_advisory_lock')) return { rows: [{ locked: options.locked }] };
      if (sql.includes('from product p where p.retired_at is null') && options.productsInLock) return { rows: options.productsInLock() };
      return query(sql, params);
    },
    release() {},
  };
  return { writes, pool: { query, connect: async () => client } as unknown as pg.Pool };
}

const finished = (writes: { sql: string; params: unknown[] }[]) => writes.find((write) => write.sql.startsWith('update baseline set outcome'))?.params;

test('une baseline commence par une ligne avec son produit et son demandeur', async () => {
  const { writes, pool } = bench({ locked: false });
  await assert.rejects(baseline(pool, 'prod', new Map(), undefined, 'outil'));
  assert.deepEqual(writes[0].params, [5, 'outil']);
});

test('une baseline déjà en cours est enregistrée refusée avec sa raison', async () => {
  const { writes, pool } = bench({ locked: false });
  await assert.rejects(baseline(pool, 'prod', new Map()), /Baseline en cours : prod\./);
  assert.deepEqual(writes[0].params, [5, null]);
  assert.deepEqual(finished(writes), [17, 'refused', 'Baseline en cours : prod.']);
});

test('un refus du banc pendant la baseline est enregistré refusé', async () => {
  const { writes, pool } = bench({ locked: true });
  await assert.rejects(baseline(pool, 'prod', new Map()), /Projets retirés : app\./);
  assert.deepEqual(finished(writes), [17, 'refused', 'Projets retirés : app.']);
});

test('une erreur inattendue est enregistrée en erreur', async () => {
  const { writes, pool } = bench({ locked: true, productsInLock: () => { throw new Error('connexion perdue'); } });
  await assert.rejects(baseline(pool, 'prod', new Map()), /connexion perdue/);
  assert.deepEqual(finished(writes), [17, 'error', 'connexion perdue']);
});

test('un produit inconnu n’ouvre aucune baseline', async () => {
  const { writes, pool } = bench({ locked: true });
  await assert.rejects(baseline(pool, 'autre', new Map()), /Produit inconnu : autre/);
  assert.equal(writes.length, 0);
});
