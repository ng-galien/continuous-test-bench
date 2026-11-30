import assert from 'node:assert/strict';
import { test } from 'node:test';
import type pg from 'pg';
import { overlappingProjections } from '../src/product-spec.ts';
import { registerProduct } from '../src/products.ts';

test('deux dossiers générés identiques ou emboîtés se recouvrent', () => {
  assert.equal(overlappingProjections('/depot/a/ci', '/depot/a/ci/x'), true);
  assert.equal(overlappingProjections('/depot/a/ci/x', '/depot/a/ci'), true);
  assert.equal(overlappingProjections('/depot/a/ci', '/depot/a/ci/'), true);
  assert.equal(overlappingProjections('/depot/a/ci', '/depot/a/cible'), false);
  assert.equal(overlappingProjections('/depot/a/ci', '/autre/a/ci'), false);
});

function pool(others: { name: string; repository: string; projection: string }[]) {
  const statements: string[] = [];
  const client = {
    async query(sql: string) {
      statements.push(sql);
      if (sql.includes('from project x left join')) return { rows: [{ id: 1, name: 'app', owner: null }] };
      if (sql.includes('select name, repository, projection from product')) return { rows: others };
      if (sql.startsWith('insert into product ')) throw new Error('inscription inattendue');
      return { rows: [] };
    },
    release() {},
  };
  return { statements, pool: { connect: async () => client } as unknown as pg.Pool };
}

const spec = { name: 'nouveau', label: 'Nouveau', projects: ['app'], units: [{ name: 'u', label: 'Unité de test', ci: true }], projection: 'a/ci' };

for (const [label, projection] of [['contient', 'a/ci/x'], ['est contenu dans', 'a']] as const) {
  test(`l’inscription est refusée quand le dossier généré ${label} celui d’un autre produit`, async () => {
    const { statements, pool: db } = pool([{ name: 'ancien', repository: '/depot', projection }]);
    await assert.rejects(registerProduct(db, spec, '/depot'), /Dossier de projection emboîté avec le produit ancien\./);
    assert.equal(statements.at(-1), 'rollback');
  });
}
