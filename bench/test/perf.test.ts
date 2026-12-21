import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import pg from 'pg';
import { pgBin, tuning, tuningText } from '../src/cluster.ts';
import { storeImages } from '../src/common.ts';
import { listMigrations } from '../src/db.ts';
import { historySummary, historyText, ingestFromExposition, purgeRetention, retentionFromExposition, retentionLine, retentionPlan, startCollector, startRetention, type PerfSample } from '../src/perf.ts';
import { exposition, observe, observeStepGap, poolGauges, resetMetrics } from '../src/perf-metrics.ts';
import { projectSelections } from '../src/readings.ts';
import { OutcomeCounts, responseRuns } from '../src/screen.ts';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctb-perf-'));
const data = path.join(dir, 'pg');
const port = 58000 + Math.floor(Math.random() * 1500);
const env = { ...process.env, LC_ALL: 'C', LANG: 'C' };
let pool: pg.Pool;
let project: number;
let other: number;
let unit: number;

const q = (sql: string, params: unknown[] = []) => pool.query(sql, params).then((r) => r.rows[0]);

before(async () => {
  const bin = pgBin();
  execFileSync(path.join(bin, 'initdb'), ['-D', data, '-U', 'bench', '--auth=trust', '-E', 'UTF8', '--no-locale'], { stdio: 'ignore', env });
  execFileSync(path.join(bin, 'pg_ctl'), ['start', '-D', data, '-l', path.join(dir, 'log'), '-w', '-s', '-o', `-p ${port} -k ${dir} -c listen_addresses=''`], { stdio: 'ignore', env });
  execFileSync(path.join(bin, 'createdb'), ['-h', dir, '-p', String(port), '-U', 'bench', 'bench'], { stdio: 'ignore', env });
  pool = new pg.Pool({ host: dir, port, user: 'bench', database: 'bench', max: 4 });
  for (const m of listMigrations()) await pool.query(fs.readFileSync(m.file, 'utf8'));
  await q("insert into ruleset (hash, kind, content) values ('r1', 'rules', '{}')");
  project = (await q("insert into project (name, dir, registered_at) values ('hub', '/srv/hub', now()) returning id")).id;
  other = (await q("insert into project (name, dir, registered_at) values ('idp', '/srv/idp', now()) returning id")).id;
  const product = (await q("insert into product (name, label, repository, projection) values ('hub', 'Hub', '/srv/hub', 'bench') returning id")).id;
  await q('insert into product_project (product_id, project_id) values ($1, $2), ($1, $3)', [product, project, other]);
  unit = (await q("insert into product_unit (product_id, name, label, ci, position) values ($1, 'hub', 'Hub', true, 0) returning id", [product])).id;
});

after(async () => {
  await pool?.end();
  try {
    execFileSync(path.join(pgBin(), 'pg_ctl'), ['stop', '-D', data, '-m', 'immediate', '-s'], { stdio: 'ignore', env });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

async function journey(name: string, projectId = project) {
  return (await q(`insert into journey (name, title, definition, project_id, unit_id) values ($1, $1, '{"actions": []}', $2, $3) returning id`, [name, projectId, unit])).id as number;
}

async function capture(journeyId: number, name: string, origin: 'session' | 'run', finished = true, projectId = project) {
  return (await q(
    `insert into capture (journey_id, journey_name, origin, rules_hash, project_id, finished_at) values ($1, $2, $3, 'r1', $4, ${finished ? 'now()' : 'null'}) returning id`,
    [journeyId, name, origin, projectId],
  )).id as number;
}

async function step(captureId: number, ordinal: number, coverage: object, trace: string, display: object | null = null) {
  await q(
    `insert into capture_step (capture_id, ordinal, action, outcome, measures, coverage, trace_id, started_at, duration_ms, display)
     values ($1, $2, '{"goto": "/"}', 'done', '{"network": [{"path": "/app.js"}]}', $3, $4, now(), 5, $5)`,
    [captureId, ordinal, JSON.stringify(coverage), trace, display && JSON.stringify(display)],
  );
}

async function reference(journeyId: number, captureId: number, name: string, projectId = project) {
  const p = (await q("insert into proposal (journey_name, kind, capture_id, proposed_by, reason, definition, status, project_id, unit_id) values ($1, 'reference', $2, 'a', 'r', '{}', 'validated', $3, $4) returning id", [name, captureId, projectId, unit])).id;
  const v = (await q("insert into validation (proposal_id, decision, validated_by, reason) values ($1, 'validated', 'b', 'ok') returning id", [p])).id;
  await q('update reference set replaced_at = now() where journey_id = $1 and replaced_at is null', [journeyId]);
  return (await q('insert into reference (journey_id, capture_id, proposal_id, validation_id, selection_capture_id, project_id) values ($1, $2, $3, $4, $2, $5) returning id', [journeyId, captureId, p, v, projectId])).id as number;
}

async function run(journeyId: number, referenceId: number, captureId: number, outcome: string | null) {
  return (await q(
    `insert into run (journey_id, reference_id, capture_id, trigger, project_id, outcome, finished_at) values ($1, $2, $3, 'agent', $4, $5, ${outcome ? 'now()' : 'null'}) returning id`,
    [journeyId, referenceId, captureId, project, outcome],
  )).id as number;
}

const jpeg = (n: number) => new Uint8Array([0xff, 0xd8, n, n + 1, 0xff, 0xd9]);
const defects = (ids: number[]) => ({ widths: [], defects: ids.map((id) => ({ rule: 'off-screen', width: 390, image: { id, width: 390, height: 844 } })) });

test("une image d'affichage identique n'est stockée qu'une fois ; les nouvelles d'un pas s'insèrent ensemble", async () => {
  const j = await journey('images');
  const c = await capture(j, 'images', 'session');
  const first = await storeImages(pool, c, 1, [{ width: 390, jpeg: jpeg(1) }, { width: 768, jpeg: jpeg(2) }, { width: 1100, jpeg: jpeg(1) }]);
  assert.equal(first[0], first[2]);
  assert.notEqual(first[0], first[1]);
  const again = await storeImages(pool, c, 2, [{ width: 390, jpeg: jpeg(2) }, { width: 768, jpeg: jpeg(3) }]);
  assert.equal(again[0], first[1]);
  const { n } = await q('select count(*)::int as n from display_image where capture_id = $1', [c]);
  assert.equal(n, 3);
});

test('rétention : garde références actives, dernier rejeu, propositions en attente, captures ouvertes et traces des rejeux de moins de 7 jours ; purge le reste par lots', async () => {
  await pool.query('delete from display_image');
  const j = await journey('retention');
  const oldRef = await capture(j, 'retention', 'session');
  const ref = await capture(j, 'retention', 'session');
  const oldRun = await capture(j, 'retention', 'run');
  const lastRun = await capture(j, 'retention', 'run');
  const open = await capture(j, 'retention', 'session', false);
  const ids = await storeImages(pool, oldRef, 1, [10, 11, 12, 13, 14].map((n) => ({ width: 390, jpeg: jpeg(n) })));
  const [imgOldRef, imgRef, imgOldRun, imgLastRun, imgOpen] = ids;
  await step(oldRef, 1, {}, 't-oldref', defects([imgOldRef]));
  await step(ref, 1, {}, 't-ref', defects([imgRef, imgOldRef]));
  await step(oldRun, 1, {}, 't-oldrun', defects([imgOldRun]));
  await step(lastRun, 1, {}, 't-lastrun', defects([imgLastRun]));
  await step(open, 1, {}, 't-open', defects([imgOpen]));
  await reference(j, oldRef, 'retention');
  const r = await reference(j, ref, 'retention');
  await run(j, r, oldRun, 'clean');
  await run(j, r, lastRun, 'deviations');
  await pool.query("update display_image set created_at = now() - interval '2 hours'");
  const span = (trace: string, age: string) =>
    pool.query(`insert into span (trace_id, span_id, source, name, start_ns, end_ns, received_at) values ($1, 's1', 'server', 'x', 0, 1, now() - $2::interval)`, [trace, age]);
  for (const t of ['t-oldref', 't-ref', 't-oldrun', 't-lastrun', 't-open']) await span(t, '2 hours');
  await span('t-orphan', '2 hours');
  await span('t-fresh', '1 minute');

  // Traces de tous les rejeux gardées traces.runDays jours : la trace de l'ancien rejeu reste ; les images ne sont pas concernées.
  const week = await retentionPlan(pool, undefined, 7);
  assert.deepEqual({ kept: week.images.kept, purged: week.images.purged }, { kept: 4, purged: 1 });
  assert.deepEqual({ purged: week.spans.purged, runDays: week.spans.runDays, keptByRunDays: week.spans.keptByRunDays }, { purged: 2, runDays: 7, keptByRunDays: 1 });
  assert.equal((await retentionPlan(pool, undefined, 0)).spans.purged, 3);
  await pool.query("update run set started_at = now() - interval '8 days' where capture_id = $1", [oldRun]);

  const plan = await retentionPlan(pool);
  assert.equal(plan.spans.keptByRunDays, 0);
  assert.deepEqual({ kept: plan.images.kept, purged: plan.images.purged }, { kept: 4, purged: 1 });
  assert.deepEqual({ purged: plan.spans.purged, orphans: plan.spans.orphans }, { purged: 3, orphans: 1 });

  const done = await purgeRetention(pool, { batch: 1 });
  assert.deepEqual(done, { images: 1, spans: 3 });
  const left = (await pool.query('select id from display_image order by id')).rows.map((x) => x.id);
  assert.deepEqual(left, [imgOldRef, imgRef, imgLastRun, imgOpen].sort((a, b) => a - b));
  const traces = (await pool.query('select trace_id from span order by trace_id')).rows.map((x) => x.trace_id);
  assert.deepEqual(traces, ['t-fresh', 't-lastrun', 't-open', 't-ref']);
});

test("décompte des rejeux par issue : égal au décompte complet, sans relire les rejeux finis sous le plus ancien rejeu ouvert", async () => {
  const j = await journey('counts');
  const c = await capture(j, 'counts', 'session');
  await step(c, 1, {}, 't-counts');
  const r = await reference(j, c, 'counts');
  const counts = new OutcomeCounts();
  const full = async () =>
    (await pool.query('select journey_id, outcome, count(*)::int as n from run where outcome is not null group by journey_id, outcome')).rows
      .map((x) => `${x.journey_id}|${x.outcome}|${x.n}`).sort();
  const mine = async () => (await counts.read(pool)).map((x) => `${x.journey_id}|${x.outcome}|${x.n}`).sort();
  const newRun = async (outcome: string | null) => run(j, r, await capture(j, 'counts', 'run'), outcome);
  await newRun('clean');
  const openRun = await newRun(null);
  await newRun('deviations');
  assert.deepEqual(await mine(), await full());
  await pool.query("update run set outcome = 'clean', finished_at = now() where id = $1", [openRun]);
  await newRun('clean');
  assert.deepEqual(await mine(), await full());
  assert.deepEqual(await mine(), await full());
});

test('numéros des rejeux cités par les réponses des changements', () => {
  assert.deepEqual(responseRuns([{ body: { runs: [{ run: 4 }, { run: 7 }] } }, { body: null }, { body: { runs: 'x' } }, { body: { runs: [{ run: 4 }, {}] } }]), [4, 7]);
});

test('exposition Prometheus : histogramme lu en retour par table, moyenne et borne du 95e centile', () => {
  resetMetrics();
  for (let i = 0; i < 19; i++) observe('ctb_ingest_seconds', 'écritures', 0.004, { table: 'capture_step' });
  observe('ctb_ingest_seconds', 'écritures', 0.3, { table: 'capture_step' });
  const text = exposition();
  assert.match(text, /# TYPE ctb_ingest_seconds histogram/);
  assert.match(text, /ctb_ingest_seconds_bucket\{table="capture_step",le="\+Inf"\} 20/);
  const read = ingestFromExposition(text).capture_step;
  assert.equal(read.count, 20);
  assert.equal(read.p95, 0.005);
  assert.ok(Math.abs(read.mean! - (19 * 0.004 + 0.3) / 20) < 1e-9);
});

test('rétention continue : chaque passe, même vide, est exposée ; une passe en retard ou absente est signalée', async () => {
  const lines: string[] = [];
  const t = startRetention(pool, (l) => lines.push(l), 600000);
  try {
    const before = retentionFromExposition(exposition())!;
    assert.equal(before.lastAt, null);
    assert.equal(retentionLine(before, before.startedAt + 60000).verdict, 'bon');
    assert.match(retentionLine(before, before.startedAt + 1500000).value, /aucune passe/);
    await t.pass();
    const after = retentionFromExposition(exposition())!;
    assert.ok(after.lastAt! >= after.startedAt);
    assert.deepEqual([after.images, after.spans, after.failed], [0, 0, false]);
    assert.match(exposition(), /^ctb_retention_last_purged\{kind="spans"\} 0$/m);
    assert.equal(retentionLine(after, after.lastAt! + 60000).verdict, 'bon');
    assert.match(retentionLine(after, after.lastAt! + 60000).value, /0 images et 0 spans retirés/);
    assert.equal(retentionLine(after, after.lastAt! + 1300000).verdict, 'mauvais');
    assert.deepEqual(lines, []);
  } finally {
    t.stop();
  }
});

test('collecte du banc : un relevé par intervalle, par différence, lu par l’historique avec ses relevés hors limite', async () => {
  resetMetrics();
  poolGauges(pool, 'bench');
  const lines: string[] = [];
  const c = startCollector(pool, 0, (l) => lines.push(l));
  await c.tick();
  assert.equal((await q('select count(*)::int as n from perf_sample')).n, 0);
  observe('ctb_run_seconds', 'rejeux', 4);
  observe('ctb_run_seconds', 'rejeux', 40);
  observe('ctb_ingest_seconds', 'écritures', 0.003, { table: 'span' });
  const t0 = Date.parse('2026-12-21T10:00:00Z');
  observeStepGap(901, 1, t0, 100);
  observeStepGap(901, 2, t0 + 700, 100);
  observeStepGap(901, 4, t0 + 5000, 100);
  await c.tick();
  const { sample } = await q('select sample from perf_sample order by at desc limit 1');
  const s = sample as PerfSample;
  assert.deepEqual([s.runs?.count, s.runs?.p95], [2, 60]);
  assert.deepEqual([s.stepGap?.count, s.stepGap?.p95], [1, 1]);
  assert.equal(s.ingest.span.count, 1);
  assert.ok(s.dbBytes > 0 && s.cacheHit > 0 && s.pools[0].pool === 'bench');
  assert.ok(s.costMs < 500, `coût ${s.costMs} ms`);
  await c.tick();
  const rows = (await pool.query<{ at: Date; sample: PerfSample }>('select at, sample from perf_sample order by at')).rows;
  assert.equal(rows.length, 2);
  assert.equal(rows[1].sample.runs, null);
  const summary = historySummary(rows);
  const run95 = summary.find((l) => l.name === 'rejeu, 95e centile')!;
  assert.deepEqual([run95.n, run95.outside.length], [1, 1]);
  const text = historyText(rows, '1h');
  assert.match(text, /!! rejeu, 95e centile .*\[1 hors limite > 30 s\]/);
  assert.match(text, /Relevés hors limite :\n.*rejeu, 95e centile 60\.00 s/);
  console.log(`coût d'un relevé : ${s.costMs} ms`);
  assert.deepEqual(lines, []);
});

test('réglages du serveur : mémoire, connexions de la configuration, pg_stat_statements seulement si sa bibliothèque existe', () => {
  const t = tuning(60, false);
  assert.equal(t.shared_buffers, '256MB');
  assert.equal(t.max_connections, '60');
  assert.equal(t.shared_preload_libraries, undefined);
  assert.match(tuningText(tuning(60, true)), /^shared_preload_libraries = 'pg_stat_statements'$/m);
});

/** Couverture d'un pas : `files` fichiers du projet `name`. */
const coverageOf = (name: string, files: number, seed: number) =>
  Object.fromEntries(Array.from({ length: files }, (_, f) => [`${name}/src/file${(f * 7 + seed) % 1250}.ts`, { hash: 'h1', side: 'server', lines: [1, 2, 3], functions: [{ name: 'fn', start: 1, end: 3 }] }]));

test('couverture par projet à dix fois Token Hub : mêmes pas que la requête d’origine, lus une fois, puis seule la sélection qui change', async () => {
  const journeys = 690;
  const steps = 8;
  const t0 = performance.now();
  await pool.query(
    `with j as (insert into journey (name, title, definition, project_id, unit_id)
                select 'big-' || g, 'big', '{"actions": []}', $1, $2 from generate_series(1, $3) g returning id, name),
          c as (insert into capture (journey_id, journey_name, origin, rules_hash, project_id, finished_at)
                select id, name, 'run', 'r1', $1, now() from j returning id, journey_id)
     insert into capture_step (capture_id, ordinal, action, outcome, measures, coverage, trace_id, started_at, duration_ms)
     select c.id, s, '{}', 'done', '{"network": []}',
            (select jsonb_object_agg('hub/src/file' || ((f * 7 + c.id + s) % 1250) || '.ts',
                     jsonb_build_object('hash', 'h1', 'side', 'server', 'lines', (select jsonb_agg(l * 3 + f) from generate_series(1, 30) l),
                                        'functions', (select jsonb_agg(jsonb_build_object('name', 'fn' || k, 'start', k * 20, 'end', k * 20 + 15)) from generate_series(0, 4) k)))
               from generate_series(1, 40) f),
            'big-' || c.id || '-' || s, now(), 5
       from c cross join generate_series(0, $4) s`,
    [project, unit, journeys, steps],
  );
  await pool.query(
    `with p as (insert into proposal (journey_name, kind, capture_id, proposed_by, reason, definition, status, project_id, unit_id)
                select c.journey_name, 'reference', c.id, 'a', 'r', '{}', 'validated', $1, $2 from capture c where c.journey_name like 'big-%' returning id, capture_id),
          v as (insert into validation (proposal_id, decision, validated_by, reason) select id, 'validated', 'b', 'ok' from p returning id, proposal_id)
     insert into reference (journey_id, capture_id, proposal_id, validation_id, selection_capture_id, project_id)
     select c.journey_id, c.id, p.id, v.id, c.id, $1 from p join v on v.proposal_id = p.id join capture c on c.id = p.capture_id`,
    [project, unit],
  );
  const idpJourney = await journey('idp-login', other);
  const idpCapture = await capture(idpJourney, 'idp-login', 'run', true, other);
  await step(idpCapture, 1, coverageOf('hub', 2, 1), 't-idp');
  await reference(idpJourney, idpCapture, 'idp-login', other);
  const idpOnly = await journey('idp-only', other);
  const idpOnlyCapture = await capture(idpOnly, 'idp-only', 'run', true, other);
  await step(idpOnlyCapture, 1, coverageOf('idp', 2, 1), 't-idp-only');
  await reference(idpOnly, idpOnlyCapture, 'idp-only', other);
  await pool.query('analyze');
  const populated = performance.now() - t0;
  const ownPaths = Array.from({ length: 1250 }, (_, i) => `hub/src/file${i}.ts`);

  const t1 = performance.now();
  const legacy = await pool.query<{ name: string; coverage: object }>(
    `select j.name, s.coverage from journey j join reference r on r.journey_id = j.id and r.replaced_at is null
       join capture_step s on s.capture_id = r.selection_capture_id and s.ordinal > 0
      where j.project_id = $1 or s.coverage ?| $2::text[]`,
    [project, ownPaths],
  );
  const legacyMs = performance.now() - t1;
  const t2 = performance.now();
  const cold = await projectSelections(pool, project, ownPaths);
  const coldMs = performance.now() - t2;
  const t3 = performance.now();
  const warm = await projectSelections(pool, project, ownPaths);
  const warmMs = performance.now() - t3;

  const key = (rows: { name: string; coverage: object }[]) => rows.map((r) => `${r.name}|${JSON.stringify(r.coverage)}`).sort();
  assert.deepEqual(key(cold.refs), key(legacy.rows));
  assert.ok(cold.refs.some((r) => r.name === 'idp-login'));
  assert.ok(!cold.refs.some((r) => r.name === 'idp-only'));
  assert.equal(warm.key, cold.key);

  const changed = await capture(idpJourney, 'idp-login', 'run', true, other);
  await step(changed, 1, coverageOf('idp', 2, 2), 't-idp-2');
  await pool.query('update reference set selection_capture_id = $1 where journey_id = $2 and replaced_at is null', [changed, idpJourney]);
  const t4 = performance.now();
  const moved = await projectSelections(pool, project, ownPaths);
  const movedMs = performance.now() - t4;
  assert.notEqual(moved.key, cold.key);
  assert.ok(!moved.refs.some((r) => r.name === 'idp-login'));
  console.log(
    `couverture, ${journeys + 2} références et ${legacy.rows.length} pas retenus (base peuplée en ${Math.round(populated)} ms) : ` +
      `requête d'origine ${Math.round(legacyMs)} ms ; lecture à froid ${Math.round(coldMs)} ms ; relecture ${Math.round(warmMs)} ms ; une sélection changée ${Math.round(movedMs)} ms`,
  );
  assert.ok(warmMs < legacyMs);
});
