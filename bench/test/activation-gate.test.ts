import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import pg from 'pg';
import { pgBin } from '../src/cluster.ts';
import { migrate } from '../src/db.ts';
import { activationRefusal, decide } from '../src/review.ts';

/** Activation d'une référence sur une base PostgreSQL jetable : refusée quand l'enregistrement viole un invariant global. */

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctb-activation-'));
const pgData = path.join(tmpDir, 'pg');
const pgPort = 59900 + Math.floor(Math.random() * 90);
const pgEnv = { ...process.env, LC_ALL: 'C', LANG: 'C' };
let started = false;
let pool: pg.Pool;
let project: number;
let unit: number;

/** Proposition en attente d'un parcours HTTP d'un pas, dont l'enregistrement porte ces violations d'invariant. */
async function pending(name: string, breaches: unknown[]) {
  const c = (await pool.query("insert into capture (journey_name, origin, project_id) values ($1, 'session', $2) returning id", [name, project])).rows[0].id;
  const action = { alias: 'Payer', request: { method: 'POST', path: '/api/pay' }, status: 503 };
  await pool.query(
    `insert into capture_step (capture_id, ordinal, action, outcome, measures, breaches, coverage, trace_id, started_at, duration_ms)
     values ($1, 1, $2, 'done', '{}', $3, '{}', 't', now(), 3)`,
    [c, action, JSON.stringify(breaches)],
  );
  const definition = { name, title: name, actions: [action] };
  return (
    await pool.query("insert into proposal (journey_name, kind, capture_id, proposed_by, reason, definition, status, project_id, unit_id) values ($1, 'reference', $2, 'agent', 'essai', $3, 'pending', $4, $5) returning id", [name, c, definition, project, unit])
  ).rows[0].id as number;
}

before(async () => {
  const bin = pgBin();
  execFileSync(path.join(bin, 'initdb'), ['-D', pgData, '-U', 'bench', '--auth=trust', '-E', 'UTF8', '--no-locale'], { stdio: 'ignore', env: pgEnv });
  execFileSync(path.join(bin, 'pg_ctl'), ['start', '-D', pgData, '-l', path.join(tmpDir, 'pg.log'), '-w', '-s', '-o', `-p ${pgPort} -k ${tmpDir} -c listen_addresses=''`], { stdio: 'ignore', env: pgEnv });
  started = true;
  execFileSync(path.join(bin, 'createdb'), ['-h', tmpDir, '-p', String(pgPort), '-U', 'bench', 'bench'], { stdio: 'ignore', env: pgEnv });
  pool = new pg.Pool({ host: tmpDir, port: pgPort, user: 'bench', database: 'bench', max: 4 });
  await migrate(pool);
  project = (await pool.query("insert into project (name, dir, registered_at) values ('essai', $1, now()) returning id", [tmpDir])).rows[0].id;
  const product = (await pool.query("insert into product (name, label, repository, projection) values ('essai', 'Essai', $1, 'bench/ci') returning id", [tmpDir])).rows[0].id;
  await pool.query('insert into product_project (product_id, project_id) values ($1, $2)', [product, project]);
  unit = (await pool.query("insert into product_unit (product_id, name, label, ci, position) values ($1, 'paiement', 'Paiement', true, 0) returning id", [product])).rows[0].id;
});

after(async () => {
  await pool?.end();
  try {
    if (started) execFileSync(path.join(pgBin(), 'pg_ctl'), ['stop', '-D', pgData, '-m', 'immediate', '-s'], { stdio: 'ignore', env: pgEnv });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('un 5xx non écrit par l auteur bloque l activation ; la proposition reste en attente', async () => {
  const breach = { measure: 'network', class: 'invariant', kind: 'failed-request', reference: 'aucune requête', observed: ['POST /api/pay → 503'] };
  const id = await pending('paiement-refuse', [breach]);
  const capture = (await pool.query('select capture_id from proposal where id = $1', [id])).rows[0].capture_id;
  assert.match((await activationRefusal(pool, capture)) ?? '', /pas 1 : POST \/api\/pay → 503.*HTTP 503/);
  await assert.rejects(decide(pool, id, 'validated', 'agent', 'essai'), /Référence non activée : invariant global violé/);
  assert.equal((await pool.query('select status from proposal where id = $1', [id])).rows[0].status, 'pending');
  assert.equal((await pool.query('select count(*)::int as n from reference')).rows[0].n, 0);
});

test('un enregistrement sans violation, ou avec un dépassement de budget seulement, s active', async () => {
  const budget = { measure: 'latencyMs', class: 'invariant', kind: 'budget', reference: 'au plus 8000', observed: 9000 };
  const id = await pending('paiement-attendu', [budget]);
  const applied = await decide(pool, id, 'validated', 'agent', 'essai');
  assert.equal(typeof applied.reference, 'number');
});

test('une proposition qui hérite d une remise en état visant d autres gestes reste en attente, avec les numéros ; mêmes gestes, elle s active et la garde', async () => {
  const name = 'langue-remise';
  const remettre = { alias: 'Remettre', request: { method: 'PUT', path: '/api/langue' }, status: 200 };
  const lire = { alias: 'Lire', request: { method: 'GET', path: '/api/langue' }, status: 200 };
  const changer = { alias: 'Changer', request: { method: 'POST', path: '/api/langue' }, status: 200 };
  await pool.query('insert into journey (name, title, definition, project_id, unit_id) values ($1, $1, $2, $3, $4)', [name, { name, title: name, actions: [changer, remettre], restore: 1 }, project, unit]);
  const propose = async (actions: object[]) => {
    const c = (await pool.query("insert into capture (journey_name, origin, project_id) values ($1, 'session', $2) returning id", [name, project])).rows[0].id;
    for (const [i, action] of actions.entries()) {
      await pool.query(`insert into capture_step (capture_id, ordinal, action, outcome, measures, breaches, coverage, trace_id, started_at, duration_ms) values ($1, $2, $3, 'done', '{}', '[]', '{}', 't', now(), 3)`, [c, i + 1, action]);
    }
    return (await pool.query("insert into proposal (journey_name, kind, capture_id, proposed_by, reason, definition, status, project_id, unit_id) values ($1, 'reference', $2, 'agent', 'essai', $3, 'pending', $4, $5) returning id", [name, c, { name, title: name, actions }, project, unit])).rows[0].id as number;
  };
  const shifted = await propose([changer, remettre, lire]);
  await assert.rejects(decide(pool, shifted, 'validated', 'agent', 'essai'), new RegExp(`^BenchError: Remise en état héritée refusée, proposition ${shifted} laissée en attente : .*son dernier pas \\(pas 2 à 2 : 2\\. Remettre \\(PUT /api/langue\\)\\) ; sur ses 3 pas, elle viserait les pas 3 à 3 \\(3\\. Lire \\(GET /api/langue\\)\\)\\. Redéclarez-la`));
  assert.equal((await pool.query('select status from proposal where id = $1', [shifted])).rows[0].status, 'pending');
  const same = await propose([changer, lire, remettre]);
  await decide(pool, same, 'validated', 'agent', 'essai');
  assert.equal((await pool.query("select definition->>'restore' as restore from journey where name = $1", [name])).rows[0].restore, '1');
  const redeclared = await propose([changer, remettre, lire]);
  await decide(pool, redeclared, 'validated', 'agent', 'essai', {}, { restoreDeclared: true });
  assert.equal((await pool.query('select status from proposal where id = $1', [redeclared])).rows[0].status, 'validated', 'remise en état redéclarée par l appelant : pas d héritage contrôlé');
});
