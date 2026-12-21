import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import pg from 'pg';
import { pgBin } from '../src/cluster.ts';
import { resolveJourneyName } from '../src/common.ts';
import { migrate } from '../src/db.ts';
import { journeysNamed } from '../src/manual-replay.ts';
import { proposalUnit } from '../src/products.ts';

/** Nom d'un parcours sans son compte et unité d'un parcours existant, sur une base PostgreSQL jetable. */

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctb-noms-'));
const pgData = path.join(tmpDir, 'pg');
const pgPort = 59900 + Math.floor(Math.random() * 90);
const pgEnv = { ...process.env, LC_ALL: 'C', LANG: 'C' };
let started = false;
let pool: pg.Pool;
let one: number;
let two: number;
const units: Record<string, number> = {};

const journey = (name: string, project: number, unit: number | null = null) =>
  pool.query("insert into journey (name, title, definition, project_id, unit_id) values ($1, $1, '{\"actions\":[{\"goto\":\"/\"}]}', $2, $3)", [name, project, unit]);

before(async () => {
  const bin = pgBin();
  execFileSync(path.join(bin, 'initdb'), ['-D', pgData, '-U', 'bench', '--auth=trust', '-E', 'UTF8', '--no-locale'], { stdio: 'ignore', env: pgEnv });
  execFileSync(path.join(bin, 'pg_ctl'), ['start', '-D', pgData, '-l', path.join(tmpDir, 'pg.log'), '-w', '-s', '-o', `-p ${pgPort} -k ${tmpDir} -c listen_addresses=''`], { stdio: 'ignore', env: pgEnv });
  started = true;
  execFileSync(path.join(bin, 'createdb'), ['-h', tmpDir, '-p', String(pgPort), '-U', 'bench', 'bench'], { stdio: 'ignore', env: pgEnv });
  pool = new pg.Pool({ host: tmpDir, port: pgPort, user: 'bench', database: 'bench', max: 4 });
  await migrate(pool);
  one = (await pool.query("insert into project (name, dir, registered_at) values ('un', $1, now()) returning id", [tmpDir])).rows[0].id;
  two = (await pool.query("insert into project (name, dir, registered_at) values ('deux', $1, now()) returning id", [tmpDir])).rows[0].id;
  const product = (await pool.query("insert into product (name, label, repository, projection) values ('essai', 'Essai', $1, 'bench/ci') returning id", [tmpDir])).rows[0].id;
  await pool.query('insert into product_project (product_id, project_id) values ($1, $2)', [product, one]);
  for (const [i, name] of ['catalogue', 'compte'].entries()) {
    units[name] = (await pool.query('insert into product_unit (product_id, name, label, ci, position) values ($1, $2, $2, true, $3) returning id', [product, name, i])).rows[0].id;
  }
  await journey('api-sante', one, units.catalogue);
  await journey('panier@client', one, units.catalogue);
  await journey('profil@client', one);
  await journey('profil@admin', one);
  await journey('export@admin', two);
});

after(async () => {
  await pool?.end();
  try {
    if (started) execFileSync(path.join(pgBin(), 'pg_ctl'), ['stop', '-D', pgData, '-m', 'immediate', '-s'], { stdio: 'ignore', env: pgEnv });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('un parcours se nomme sans son compte quand un seul parcours@compte porte ce nom ; sinon les candidats sont listés', async () => {
  assert.equal(await resolveJourneyName(pool, 'api-sante', one), 'api-sante');
  assert.equal(await resolveJourneyName(pool, 'panier', one), 'panier@client');
  assert.equal(await resolveJourneyName(pool, 'panier'), 'panier@client');
  assert.equal(await resolveJourneyName(pool, 'panier@client', one), 'panier@client');
  await assert.rejects(resolveJourneyName(pool, 'profil', one), /Parcours ambigu : profil\. Précisez le compte : profil@admin, profil@client\./);
  assert.equal(await resolveJourneyName(pool, 'export', one), 'export', 'un parcours d un autre projet ne compte pas');
  assert.equal(await resolveJourneyName(pool, 'export'), 'export@admin');
  assert.equal(await resolveJourneyName(pool, 'inconnu', one), 'inconnu');
});

test('la même règle choisit les parcours d une liste pour ctb replay et ctb display-check', () => {
  const list = [{ name: 'api-sante', project: 'un' }, { name: 'profil@client', project: 'un' }, { name: 'profil@admin', project: 'un' }, { name: 'panier@client', project: 'un' }];
  assert.deepEqual(journeysNamed('panier', list).map((j) => j.name), ['panier@client']);
  assert.deepEqual(journeysNamed('profil', list).map((j) => j.name), ['profil@client', 'profil@admin']);
  assert.deepEqual(journeysNamed('api-sante', list).map((j) => j.name), ['api-sante']);
  assert.deepEqual(journeysNamed('panier@admin', list), []);
});

test('--unit affecte un nouveau parcours, garde l unité d un parcours existant et refuse d en changer en donnant la ligne du produit', async () => {
  assert.equal((await proposalUnit(pool, one, 'nouveau', 'compte')).id, units.compte);
  await assert.rejects(proposalUnit(pool, one, 'nouveau', undefined), /Unité requise · Unités du produit : catalogue, compte/);
  await assert.rejects(proposalUnit(pool, one, 'nouveau', 'autre'), /Unité inconnue : autre/);
  assert.equal((await proposalUnit(pool, one, 'api-sante', undefined)).id, units.catalogue);
  assert.equal((await proposalUnit(pool, one, 'api-sante', 'catalogue')).id, units.catalogue);
  await assert.rejects(
    proposalUnit(pool, one, 'api-sante', 'compte'),
    (e: Error) => e.message.includes('"assignments": { "api-sante": "compte" }, puis ctb product add <fichier>') && e.message.includes('relancez sans --unit pour garder catalogue'),
  );
  assert.equal((await proposalUnit(pool, one, 'profil@admin', 'compte')).id, units.compte, 'un parcours sans unité la reçoit');
});
