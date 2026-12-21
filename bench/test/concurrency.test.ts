import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import pg from 'pg';
import { pgBin } from '../src/cluster.ts';
import { applyConcurrency, checkConcurrency, conflicts, JourneyLocks, readConcurrency, type Concurrency, type Place } from '../src/concurrency.ts';
import { listMigrations } from '../src/db.ts';
import { runByAccount } from '../src/selection.ts';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const P: Concurrency = { exclusive: false, group: null };
const X: Concurrency = { exclusive: true, group: null };
const G = (group: string): Concurrency => ({ exclusive: false, group });

/** Lot rejoué comme le banc : au plus `limit` à la fois, sérialisé par compte, chaque rejeu sous le verrou de son projet. */
async function schedule(items: { name: string; want: Concurrency; ms: number }[], limit = 4) {
  const locks = new JourneyLocks();
  const spans = new Map<string, { start: number; end: number }>();
  const t0 = Date.now();
  await runByAccount(items, limit, () => null, async (item) => {
    const release = await locks.take(item.want);
    try {
      const start = Date.now() - t0;
      await sleep(item.ms);
      spans.set(item.name, { start, end: Date.now() - t0 });
    } finally {
      release();
    }
  });
  const overlap = (a: string, b: string) => spans.get(a)!.start < spans.get(b)!.end && spans.get(b)!.start < spans.get(a)!.end;
  return { spans, overlap };
}

test('un parcours exclusif ne chevauche aucun parcours de son projet', async () => {
  const { overlap } = await schedule([
    { name: 'a', want: P, ms: 60 },
    { name: 'langue', want: X, ms: 60 },
    { name: 'b', want: P, ms: 60 },
    { name: 'c', want: G('reglages'), ms: 60 },
  ]);
  for (const other of ['a', 'b', 'c']) assert.equal(overlap('langue', other), false, other);
});

test('les parcours d un groupe d état ne se chevauchent pas entre eux et tournent avec le reste', async () => {
  const { overlap } = await schedule([
    { name: 'theme', want: G('reglages'), ms: 80 },
    { name: 'barre', want: G('reglages'), ms: 80 },
    { name: 'libre', want: P, ms: 80 },
    { name: 'autre', want: G('panier'), ms: 80 },
  ]);
  assert.equal(overlap('theme', 'barre'), false);
  assert.equal(overlap('theme', 'libre'), true);
  assert.equal(overlap('theme', 'autre'), true);
});

test('un parcours exclusif en attente passe avant les parcours arrivés après lui', async () => {
  const locks = new JourneyLocks();
  const order: string[] = [];
  const first = await locks.take(P);
  const exclusive = locks.take(X).then((release) => { order.push('exclusif'); return release; });
  const later = locks.take(P).then((release) => { order.push('suivant'); return release; });
  await sleep(10);
  assert.deepEqual(order, []);
  first();
  (await exclusive)();
  (await later)();
  assert.deepEqual(order, ['exclusif', 'suivant']);
  assert.deepEqual(locks.state, { running: 0, waiting: 0 });
});

test('un rejeu demandé hors de la boucle de changement attend la fin du rejeu du même compte, pas celui d un autre compte', async () => {
  const locks = new JourneyLocks();
  const carole = (account: string | null): Place => ({ ...P, account });
  const loop = await locks.take(carole('carole'), 'rejeu de api-jetons-agent@carole');
  assert.equal(locks.blocked(carole('carole')), true);
  assert.deepEqual(locks.holders(carole('carole')), ['rejeu de api-jetons-agent@carole']);
  assert.equal(locks.blocked(carole('admin')), false);
  assert.equal(locks.blocked(carole(null)), false);
  await assert.rejects(locks.take(carole('carole'), 'rejeu de pages-jeton-agent@carole', 20), /parallèle, compte carole\) non libérée en 1 s, tenue par rejeu de api-jetons-agent@carole/);
  const cli = locks.take(carole('carole'), 'rejeu de pages-jeton-agent@carole');
  let started = false;
  void cli.then(() => (started = true));
  await sleep(10);
  assert.equal(started, false);
  loop();
  (await cli)();
  assert.deepEqual(locks.state, { running: 0, waiting: 0 });
});

test('conflits et refus de déclaration', () => {
  assert.equal(conflicts(P, P), false);
  assert.equal(conflicts(P, G('a')), false);
  assert.equal(conflicts(G('a'), G('b')), false);
  assert.equal(conflicts(G('a'), G('a')), true);
  assert.equal(conflicts(X, P), true);
  assert.deepEqual(checkConcurrency({ exclusive: false }), P);
  assert.deepEqual(checkConcurrency({ group: 'reglages' }), G('reglages'));
  assert.throws(() => checkConcurrency({ exclusive: true, group: 'reglages' }), /pas les deux/);
  assert.throws(() => checkConcurrency({ group: 'Réglages' }), /minuscules/);
  assert.throws(() => checkConcurrency({ exclusive: 'oui' }), /true ou false/);
});

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctb-concurrency-'));
const data = path.join(dir, 'pg');
const port = 59500 + Math.floor(Math.random() * 400);
const env = { ...process.env, LC_ALL: 'C', LANG: 'C' };
let pool: pg.Pool;
let project: { id: number; name: string };

before(async () => {
  const bin = pgBin();
  execFileSync(path.join(bin, 'initdb'), ['-D', data, '-U', 'bench', '--auth=trust', '-E', 'UTF8', '--no-locale'], { stdio: 'ignore', env });
  execFileSync(path.join(bin, 'pg_ctl'), ['start', '-D', data, '-l', path.join(dir, 'log'), '-w', '-s', '-o', `-p ${port} -k ${dir} -c listen_addresses=''`], { stdio: 'ignore', env });
  execFileSync(path.join(bin, 'createdb'), ['-h', dir, '-p', String(port), '-U', 'bench', 'bench'], { stdio: 'ignore', env });
  pool = new pg.Pool({ host: dir, port, user: 'bench', database: 'bench', max: 2 });
  for (const m of listMigrations()) await pool.query(fs.readFileSync(m.file, 'utf8'));
  const id = (await pool.query("insert into project (name, dir, registered_at) values ('maket', '/srv/maket', now()) returning id")).rows[0].id;
  project = { id, name: 'maket' };
  await pool.query("insert into journey (name, title, definition, project_id) values ('langue', 'Langue', '{}', $1)", [id]);
});

after(async () => {
  await pool?.end();
  try {
    execFileSync(path.join(pgBin(), 'pg_ctl'), ['stop', '-D', data, '-m', 'immediate', '-s'], { stdio: 'ignore', env });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('la déclaration se pose et se lit sur un parcours existant, avec son auteur consigné', async () => {
  assert.equal((await readConcurrency(pool, project, 'langue')).text, 'parallèle');
  assert.equal((await applyConcurrency(pool, project, 'langue', { exclusive: true }, 'agent-1', 'cli')).text, 'exclusif');
  assert.deepEqual(await readConcurrency(pool, project, 'langue'), { journey: 'langue', project: 'maket', exclusive: true, group: null, text: 'exclusif' });
  await applyConcurrency(pool, project, 'langue', { group: 'reglages' }, 'agent-1', 'mcp');
  assert.equal((await readConcurrency(pool, project, 'langue')).text, 'groupe reglages');
  const ev = (await pool.query("select actor, detail from loop_event where kind = 'journey-concurrency' order by id desc limit 1")).rows[0];
  assert.equal(ev.actor, 'agent-1');
  assert.deepEqual(ev.detail.previous, { exclusive: true, group: null });
  await assert.rejects(applyConcurrency(pool, project, 'absent', { exclusive: true }, 'agent-1', 'cli'), /Parcours inconnu/);
  await assert.rejects(pool.query("update journey set exclusive = true, state_group = 'x' where name = 'langue'"), /journey_concurrency_check/);
});

test('une session d enregistrement tient la place de son parcours : un rejeu en conflit l attend, une session en conflit est refusée en la nommant', async () => {
  const locks = new JourneyLocks();
  const releaseSession = await locks.take(X, 'session s1 (vue-en-direct-spectateur@bob, agent-v)');
  let replayed = false;
  const replay = locks.take(P, 'rejeu de player-balltrap-partie@bob').then((release) => {
    replayed = true;
    release();
  });
  await assert.rejects(locks.take(P, 'session s2 (player-balltrap-partie@bob, agent-l)', 100), (e: Error) => {
    assert.match(e.message, /^session s2 \(player-balltrap-partie@bob, agent-l\) : place de concurrence \(parallèle\) non libérée en 1 s, tenue par session s1 \(vue-en-direct-spectateur@bob, agent-v\)\.$/);
    return true;
  });
  assert.equal(replayed, false);
  assert.deepEqual(locks.holders(G('cercles')), ['session s1 (vue-en-direct-spectateur@bob, agent-v)']);
  releaseSession();
  await replay;
  assert.equal(replayed, true);
  assert.deepEqual(locks.state, { running: 0, waiting: 0 });
});
