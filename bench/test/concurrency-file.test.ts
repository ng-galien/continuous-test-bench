import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import pg from 'pg';
import { pgBin } from '../src/cluster.ts';
import { migrate } from '../src/db.ts';
import { applyConcurrency, readConcurrency } from '../src/concurrency.ts';
import { fileView, productFile } from '../src/concurrency-file.ts';
import { loadProductSpec, productSpecSchema } from '../src/product-spec.ts';
import { registerProduct } from '../src/products.ts';
import { concurrencyAtProposal } from '../src/proposals.ts';

/** Concurrence des parcours déclarée dans le fichier du produit, sur une base PostgreSQL jetable. */

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctb-concurrence-'));
const pgData = path.join(tmpDir, 'pg');
const repo = path.join(tmpDir, 'depot');
const pgPort = 59990 + Math.floor(Math.random() * 9);
const pgEnv = { ...process.env, LC_ALL: 'C', LANG: 'C' };
let started = false;
let pool: pg.Pool;
let project: { id: number; name: string };

const productJson = (concurrency?: Record<string, unknown>) => {
  fs.mkdirSync(path.join(repo, 'bench'), { recursive: true });
  const file = path.join(repo, 'bench', 'product.json');
  fs.writeFileSync(file, JSON.stringify({ name: 'boutique', label: 'Boutique', projects: ['boutique'], units: [{ name: 'panier', label: 'Panier et commande', ci: true }], projection: 'bench/ci', assignments: { 'payer@client': 'panier', 'lister': 'panier', 'reglages@admin': 'panier' }, ...(concurrency ? { concurrency } : {}) }));
  return file;
};

before(async () => {
  const bin = pgBin();
  execFileSync(path.join(bin, 'initdb'), ['-D', pgData, '-U', 'bench', '--auth=trust', '-E', 'UTF8', '--no-locale'], { stdio: 'ignore', env: pgEnv });
  execFileSync(path.join(bin, 'pg_ctl'), ['start', '-D', pgData, '-l', path.join(tmpDir, 'pg.log'), '-w', '-s', '-o', `-p ${pgPort} -k ${tmpDir} -c listen_addresses=''`], { stdio: 'ignore', env: pgEnv });
  started = true;
  execFileSync(path.join(bin, 'createdb'), ['-h', tmpDir, '-p', String(pgPort), '-U', 'bench', 'bench'], { stdio: 'ignore', env: pgEnv });
  pool = new pg.Pool({ host: tmpDir, port: pgPort, user: 'bench', database: 'bench', max: 4 });
  await migrate(pool);
  const id = (await pool.query("insert into project (name, dir, registered_at) values ('boutique', $1, now()) returning id", [repo])).rows[0].id;
  project = { id, name: 'boutique' };
  for (const name of ['payer@client', 'lister', 'reglages@admin']) {
    await pool.query("insert into journey (name, title, definition, project_id) values ($1, $1, '{\"actions\":[{\"goto\":\"/\"}]}', $2)", [name, id]);
  }
});

after(async () => {
  await pool?.end();
  try {
    if (started) execFileSync(path.join(pgBin(), 'pg_ctl'), ['stop', '-D', pgData, '-m', 'immediate', '-s'], { stdio: 'ignore', env: pgEnv });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('ctb product add pose la concurrence que le fichier déclare ; un parcours absent du fichier garde celle de la base', async () => {
  await registerProduct(pool, loadProductSpec(productJson()), repo);
  await applyConcurrency(pool, project, 'lister', { group: 'catalogue' }, 'agent', 'cli');
  const file = productJson({ 'payer@client': 'exclusive', 'reglages@admin': { group: 'reglages' } });
  await registerProduct(pool, loadProductSpec(file), repo);
  assert.equal((await readConcurrency(pool, project, 'payer@client')).text, 'exclusif');
  assert.equal((await readConcurrency(pool, project, 'reglages@admin')).text, 'groupe reglages');
  assert.equal((await readConcurrency(pool, project, 'lister')).text, 'groupe catalogue');
  productJson({ 'payer@client': 'parallel' });
  await registerProduct(pool, loadProductSpec(path.join(repo, 'bench', 'product.json')), repo);
  assert.equal((await readConcurrency(pool, project, 'payer@client')).text, 'parallèle');
  assert.throws(() => loadProductSpec(productJson({ lister: { group: 'Mauvais Nom' } })));
});

test('ctb concurrency dit quand la base et le fichier divergent, avec la ligne à écrire', async () => {
  const file = productJson({ 'payer@client': 'exclusive' });
  assert.equal(productFile(repo, 'boutique'), file);
  assert.equal(productFile(repo, 'autre'), null);
  await applyConcurrency(pool, project, 'payer@client', { exclusive: true }, 'agent', 'cli');
  assert.deepEqual(await fileView(pool, project.id, 'payer@client', { exclusive: true, group: null }), { declaration: 'exclusive', file, inFile: 'exclusive', diverges: false });
  const lister = await fileView(pool, project.id, 'lister', { exclusive: false, group: 'catalogue' });
  assert.equal(lister.diverges, true);
  assert.equal(lister.fileLine, '"concurrency": { "lister": {"group":"catalogue"} }');
  assert.deepEqual(lister.declaration, { group: 'catalogue' });
  assert.equal((await fileView(pool, project.id, 'reglages@admin', { exclusive: false, group: null })).diverges, false, 'parallèle sans déclaration : rien à écrire');
});

test('le fichier du produit refuse la forme de la base { "exclusive": true } en donnant la forme attendue', () => {
  const r = productSpecSchema.safeParse({ concurrency: { 'payer@client': { exclusive: true } } });
  const issue = r.error?.issues.find((i) => i.path[0] === 'concurrency');
  assert.equal(issue?.message, '"exclusive", "parallel" ou { "group": "<nom>" } attendu, pas {"exclusive":true} ; ctb concurrency <parcours> donne la ligne à écrire');
});

test('au dépôt d une proposition, la concurrence se vérifie avant tout pas et se refuse sur une proposition laissée en attente', () => {
  assert.equal(concurrencyAtProposal({}), null);
  assert.deepEqual(concurrencyAtProposal({ group: 'panier' }), { exclusive: false, group: 'panier' });
  assert.deepEqual(concurrencyAtProposal({ exclusive: true }), { exclusive: true, group: null });
  assert.throws(() => concurrencyAtProposal({ exclusive: true, group: 'panier' }), /pas les deux/);
  assert.throws(() => concurrencyAtProposal({ exclusive: true, proposeOnly: true }), /à l'activation de la référence/);
});
