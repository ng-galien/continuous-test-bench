import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import pg from 'pg';
import { dbTokenStore, defaultScopes, newTokenSecret, tokenHash } from '../src/api/auth.ts';
import { apiDb } from '../src/api/db.ts';
import { routes } from '../src/api/routes.ts';
import { apiServer } from '../src/api/server.ts';
import { pgBin } from '../src/cluster.ts';
import { migrate } from '../src/db.ts';
import { claimJob, executeJob, failOrphanJobs, orphanReason } from '../src/jobs.ts';
import { validateReport } from '../src/report/index.ts';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctb-jobs-'));
const data = path.join(dir, 'pg');
const port = 58000 + Math.floor(Math.random() * 1500);
const env = { ...process.env, LC_ALL: 'C', LANG: 'C' };
let pool: pg.Pool;
let server: http.Server;
let base = '';
const secrets: Record<string, string> = {};
const ids: Record<string, number> = {};

async function seed() {
  const q = (sql: string, params: unknown[] = []) => pool.query(sql, params).then((r) => r.rows[0]);
  await q("insert into ruleset (hash, kind, content) values ('r1', 'rules', '{}')");
  const project = (await q("insert into project (name, dir, registered_at) values ('notes', '/srv/notes-absent', now()) returning id")).id;
  const product = (await q("insert into product (name, label, repository, projection) values ('carnets', 'Carnets', '/srv/carnets', 'bench') returning id")).id;
  await q('insert into product_project (product_id, project_id) values ($1, $2)', [product, project]);
  const unit = (await q("insert into product_unit (product_id, name, label, ci, position) values ($1, 'saisie', 'Saisie', true, 0) returning id", [product])).id;
  const definition = { name: 'creation', title: 'Création', variables: {}, actions: [{ goto: '/' }] };
  const journey = (await q("insert into journey (name, title, definition, project_id, unit_id) values ('creation', 'Création', $1, $2, $3) returning id", [definition, project, unit])).id;
  const capture = async () => (await q("insert into capture (journey_id, journey_name, origin, rules_hash, project_id, finished_at) values ($1, 'creation', 'session', 'r1', $2, now()) returning id", [journey, project])).id;
  const step = (c: number, display: unknown) =>
    q("insert into capture_step (capture_id, ordinal, action, outcome, measures, coverage, trace_id, started_at, duration_ms, display) values ($1, 1, $2, 'done', $3, '{}', 't', now(), 120, $4)", [
      c,
      { goto: '/' },
      { url: '/', aria: [], text: [], network: [], console: [], pageHeight: 0, durationMs: 120 },
      display,
    ]);
  const refCapture = await capture();
  await step(refCapture, null);
  const proposal = (await q("insert into proposal (journey_name, kind, capture_id, proposed_by, reason, definition, status, project_id, unit_id) values ('creation', 'reference', $1, 'agent', 'premier', '{}', 'validated', $2, $3) returning id", [refCapture, project, unit])).id;
  const validation = (await q("insert into validation (proposal_id, decision, validated_by, reason) values ($1, 'validated', 'humain', 'ok') returning id", [proposal])).id;
  const reference = (await q('insert into reference (journey_id, capture_id, proposal_id, validation_id, selection_capture_id, project_id) values ($1, $2, $3, $4, $2, $5) returning id', [journey, refCapture, proposal, validation, project])).id;
  const runCapture = await capture();
  await step(runCapture, { widths: [390], durationMs: 10, defects: [{ rule: 'overflow', width: 390 }, { rule: 'overlap', width: 390 }, { rule: 'text-size', width: 390, severity: 'indicator' }] });
  const run = (await q("insert into run (journey_id, reference_id, capture_id, trigger, outcome, finished_at, project_id) values ($1, $2, $3, 'agent', 'deviations', now(), $4) returning id", [journey, reference, runCapture, project])).id;
  const pending = (await q("insert into run (journey_id, reference_id, capture_id, trigger, project_id) values ($1, $2, $3, 'agent', $4) returning id", [journey, reference, runCapture, project])).id;
  const baseline = (await q("insert into baseline (product_id, requested_by, finished_at, outcome, reason) values ($1, 'ci', now(), 'refused', 'Baseline refusée : creation (deviations).') returning id", [product])).id;
  await q("insert into baseline_run (baseline_id, project, journey, run_id) values ($1, 'notes', 'creation', $2)", [baseline, run]);
  Object.assign(ids, { project, product, run, pending, baseline });
}

async function token(label: string, scopes: string[]) {
  const secret = newTokenSecret();
  await pool.query('insert into api_token (label, token_hash, scopes) values ($1, $2, $3)', [label, tokenHash(secret), scopes]);
  secrets[label] = secret;
}

before(async () => {
  const bin = pgBin();
  execFileSync(path.join(bin, 'initdb'), ['-D', data, '-U', 'bench', '--auth=trust', '-E', 'UTF8', '--no-locale'], { stdio: 'ignore', env });
  execFileSync(path.join(bin, 'pg_ctl'), ['start', '-D', data, '-l', path.join(dir, 'log'), '-w', '-s', '-o', `-p ${port} -k ${dir} -c listen_addresses=''`], { stdio: 'ignore', env });
  execFileSync(path.join(bin, 'createdb'), ['-h', dir, '-p', String(port), '-U', 'bench', 'bench'], { stdio: 'ignore', env });
  pool = new pg.Pool({ host: dir, port, user: 'bench', database: 'bench', max: 6 });
  await migrate(pool);
  await seed();
  await token('lecture', [...defaultScopes]);
  await token('ci', ['bench:read', 'jobs:run']);
  await token('declencheur', ['jobs:run']);
  await token('missions', ['missions:manage']);
  server = apiServer(routes({ pollMs: 50 }), apiDb(pool, 60000, { writer: pool, publicUrl: 'https://banc.example/' }), dbTokenStore(pool));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1`;
});

after(async () => {
  server?.closeAllConnections();
  await new Promise((resolve) => (server ? server.close(resolve) : resolve(undefined)));
  await pool?.end();
  try {
    execFileSync(path.join(pgBin(), 'pg_ctl'), ['stop', '-D', data, '-m', 'immediate', '-s'], { stdio: 'ignore', env });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

async function call(method: string, url: string, who: string, body?: unknown, headers: Record<string, string> = {}) {
  const res = await fetch(base + url, {
    method,
    headers: { authorization: `Bearer ${secrets[who]}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {}
  return { status: res.status, type: res.headers.get('content-type') ?? '', location: res.headers.get('location'), text, body: json };
}

async function rowCounts(): Promise<Record<string, number>> {
  const { rows } = await pool.query<{ table_name: string }>("select table_name from information_schema.tables where table_schema = 'public' and table_type = 'BASE TABLE'");
  const out: Record<string, number> = {};
  for (const { table_name } of rows) out[table_name] = (await pool.query(`select count(*)::int as n from "${table_name}"`)).rows[0].n;
  return out;
}

test('un jeton créé sans portée nommée ne lit que : ni tâche ni mission', async () => {
  assert.deepEqual([...defaultScopes], ['bench:read', 'events:read']);
  assert.equal((await call('POST', '/jobs/replay', 'lecture', { project: 'notes', journey: 'creation' })).status, 403);
  assert.equal((await call('POST', '/jobs/baseline', 'lecture', { product: 'carnets' })).status, 403);
  assert.equal((await call('GET', '/missions', 'lecture')).status, 403);
  assert.equal((await call('POST', '/missions', 'lecture', { role: 'proposer', objective: 'x', agent: 'a' })).status, 403);
});

test('jobs:run seul ne gère pas les missions, missions:manage seul ne déclenche pas', async () => {
  assert.equal((await call('GET', '/missions', 'declencheur')).status, 403);
  assert.equal((await call('POST', '/missions', 'declencheur', { role: 'proposer', objective: 'x', agent: 'a' })).status, 403);
  assert.equal((await call('POST', '/jobs/replay', 'missions', { project: 'notes', journey: 'creation' })).status, 403);
  assert.equal((await call('POST', '/jobs/baseline', 'missions', { product: 'carnets' })).status, 403);
  assert.equal((await call('GET', '/jobs', 'missions')).status, 403);
});

test('un rejeu demandé inscrit une seule ligne job, rendue avec son adresse ; la même clé rend la même tâche', async () => {
  const before = await rowCounts();
  const first = await call('POST', '/jobs/replay', 'ci', { project: 'notes', journey: 'creation' }, { 'idempotency-key': 'k1' });
  assert.equal(first.status, 202);
  assert.equal(first.body.state, 'queued');
  assert.equal(first.location, `/api/v1/jobs/${first.body.id}`);
  assert.deepEqual(first.body.request, { project: 'notes', journey: 'creation', account: null });
  assert.equal(first.body.requestedBy, 'ci');
  const changed = Object.entries(await rowCounts()).filter(([t, n]) => before[t] !== n).map(([t]) => t);
  assert.deepEqual(changed, ['job']);
  const again = await call('POST', '/jobs/replay', 'ci', { project: 'notes', journey: 'creation' }, { 'idempotency-key': 'k1' });
  assert.equal(again.status, 200);
  assert.equal(again.body.id, first.body.id);
  const other = await call('POST', '/jobs/baseline', 'ci', { product: 'carnets' }, { 'idempotency-key': 'k1' });
  assert.equal(other.status, 409);
  assert.equal(other.body.error.code, 'idempotency_conflict');
  const read = await call('GET', `/jobs/${first.body.id}`, 'declencheur');
  assert.equal(read.status, 200);
  assert.equal(read.body.id, first.body.id);
  assert.equal((await call('POST', '/jobs/replay', 'ci', { project: 'notes', journey: 'inconnu' })).status, 404);
});

test('une baseline en attente refuse une seconde demande et donne son lien', async () => {
  const first = await call('POST', '/jobs/baseline', 'ci', { product: 'carnets' });
  assert.equal(first.status, 202);
  const second = await call('POST', '/jobs/baseline', 'ci', { product: 'carnets' });
  assert.equal(second.status, 409);
  assert.equal(second.body.error.code, 'baseline_running');
  assert.equal(second.body.error.details.job, first.body.id);
});

test('le banc prend les tâches et clôt celles qu un arrêt a laissées', async () => {
  const job = await claimJob(pool, ['replay']);
  assert.ok(job);
  assert.equal(job.state, 'running');
  await executeJob({ shared: { pool }, projects: new Map() }, job);
  const done = await call('GET', `/jobs/${job.id}`, 'ci');
  assert.equal(done.body.state, 'failed');
  assert.match(done.body.error, /Projet non observé par le banc : notes/);

  const replayEvents = await pool.query<{ kind: string; project_id: number | null; journey_name: string | null; actor: string | null; detail: any }>(
    "select kind, project_id, journey_name, actor, detail from loop_event where kind = 'job-failed' and (detail->>'job')::int = $1",
    [job.id],
  );
  assert.equal(replayEvents.rows.length, 1);
  assert.equal(replayEvents.rows[0].project_id, ids.project);
  assert.equal(replayEvents.rows[0].journey_name, 'creation');
  assert.equal(replayEvents.rows[0].actor, 'ci');
  assert.deepEqual(replayEvents.rows[0].detail, {
    job: job.id,
    kind: 'replay',
    product: null,
    project: 'notes',
    journey: 'creation',
    baseline: null,
    error: done.body.error,
  });

  const baselineJob = await claimJob(pool, ['baseline']);
  assert.ok(baselineJob);
  assert.deepEqual(await failOrphanJobs(pool), [baselineJob.id]);
  const orphan = await call('GET', `/jobs/${baselineJob.id}`, 'ci');
  assert.equal(orphan.body.state, 'failed');
  assert.equal(orphan.body.error, orphanReason);

  const orphanEvents = await pool.query<{ kind: string; project_id: number | null; journey_name: string | null; actor: string | null; detail: any }>(
    "select kind, project_id, journey_name, actor, detail from loop_event where kind = 'job-failed' and (detail->>'job')::int = $1",
    [baselineJob.id],
  );
  assert.equal(orphanEvents.rows.length, 1);
  assert.equal(orphanEvents.rows[0].project_id, null);
  assert.equal(orphanEvents.rows[0].journey_name, null);
  assert.equal(orphanEvents.rows[0].actor, 'ci');
  assert.deepEqual(orphanEvents.rows[0].detail, {
    job: baselineJob.id,
    kind: 'baseline',
    product: 'carnets',
    project: null,
    journey: null,
    baseline: null,
    error: orphanReason,
  });
});

test('rapports par l API : exécution, baseline, produit, formats et couverture', async () => {
  const runs = await call('GET', `/runs/${ids.run}`, 'ci');
  assert.equal(runs.body.displayDefectCount, 2);
  assert.equal(runs.body.links.report, `/api/v1/runs/${ids.run}/report`);
  const report = await call('GET', `/runs/${ids.run}/report`, 'ci');
  assert.equal(report.status, 200);
  assert.deepEqual(validateReport(report.body), []);
  assert.deepEqual(report.body.journeys[0].display, { defects: 2, steps: [1] });
  const junit = await call('GET', `/runs/${ids.run}/report?format=junit`, 'ci');
  assert.match(junit.type, /application\/xml/);
  assert.match(junit.text, /<failure type="display" message="2 défauts d&apos;affichage · pas 1"/);
  assert.match((await call('GET', `/runs/${ids.run}/report?format=lcov`, 'ci')).type, /text\/plain/);
  assert.match((await call('GET', `/runs/${ids.run}/report?format=cobertura`, 'ci')).text, /<coverage/);
  const pending = await call('GET', `/runs/${ids.pending}/report`, 'ci');
  assert.equal(pending.status, 409);
  assert.equal(pending.body.error.code, 'run_in_progress');
  const baseline = await call('GET', `/baselines/${ids.baseline}/report`, 'ci');
  assert.deepEqual(validateReport(baseline.body), []);
  assert.deepEqual(baseline.body.subject, { kind: 'baseline', baseline: ids.baseline, product: 'carnets' });
  assert.equal(baseline.body.baseline.outcome, 'refused');
  const product = await call('GET', '/products/carnets/report', 'ci');
  assert.deepEqual(validateReport(product.body), []);
  assert.equal((await call('GET', '/products/carnets', 'ci')).body.links.report, '/api/v1/products/carnets/report');
  const coverage = await call('GET', '/projects/notes/coverage', 'ci');
  assert.equal(coverage.status, 200);
  assert.ok(coverage.body.coverage.captures.length === 1);
  assert.equal((await call('GET', '/products/carnets/coverage', 'ci')).status, 200);
  const lcov = await call('GET', '/projects/notes/coverage?format=lcov', 'ci');
  assert.match(lcov.type, /text\/plain/);
  assert.equal(lcov.status, 200);
  assert.ok(lcov.text === '' || lcov.text.startsWith('TN:project\n'), lcov.text);
  const cobertura = await call('GET', '/products/carnets/coverage?format=cobertura', 'ci');
  assert.match(cobertura.type, /application\/xml/);
  assert.match(cobertura.text, /<coverage line-rate=/);
  const ctrf = await call('GET', '/products/carnets/report?format=ctrf', 'ci');
  assert.equal(ctrf.status, 200);
  assert.equal(ctrf.body.reportFormat, 'CTRF');
  const covSummary = await call('GET', '/projects/notes/coverage?format=coverage-summary', 'ci');
  assert.equal(covSummary.status, 200);
  assert.ok(covSummary.body.total);
  const { rows: srcTok } = await pool.query<{ id: number }>(
    "insert into api_token (label, token_hash, scopes) values ('src-check', $1, array['sources:read']) returning id",
    [tokenHash('ctb_src_check')],
  );
  assert.ok(srcTok[0]!.id > 0);
  const junitCoverage = await call('GET', '/projects/notes/coverage?format=junit', 'ci');
  assert.equal(junitCoverage.status, 400);
  assert.match(junitCoverage.body.error.message, /json, coverage-summary, lcov, cobertura/);
  const openapi = await call('GET', '/openapi.json', 'ci');
  const params = openapi.body.paths['/api/v1/projects/{project}/coverage'].get.parameters.map((x: any) => x.name);
  assert.ok(params.includes('format'), params.join(','));
  assert.equal((await call('GET', '/runs/1/report?format=pdf', 'ci')).status, 400);
});

test('baselines d un produit : liste, dernière, fiche', async () => {
  const list = await call('GET', '/products/carnets/baselines', 'ci');
  assert.equal(list.body.items[0].id, ids.baseline);
  assert.equal(list.body.items[0].state, 'refused');
  const latest = await call('GET', '/products/carnets/baselines/latest', 'ci');
  assert.equal(latest.body.id, ids.baseline);
  assert.deepEqual(latest.body.runs.map((r: any) => r.run), [ids.run]);
  assert.equal((await call('GET', `/baselines/${ids.baseline}`, 'ci')).body.links.report, `/api/v1/baselines/${ids.baseline}/report`);
});

test('une mission se crée, se lit sans secret, rend un kit neuf et s arrête', async () => {
  const created = await call('POST', '/missions', 'missions', { role: 'proposer', objective: 'Enregistrer la création', agent: 'agent-api', project: 'notes' });
  assert.equal(created.status, 201);
  const token = created.body.kit.env.CTB_MISSION_TOKEN;
  assert.match(token, /^ctbm_/);
  assert.equal(created.body.mission.createdBy, 'missions');
  assert.match(created.body.kit.mcpConfig.mcpServers['continuous-test-bench'].url, /^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
  const id = created.body.mission.id;
  const read = await call('GET', `/missions/${id}`, 'missions');
  assert.equal(read.status, 200);
  assert.ok(!read.text.includes('ctbm_') && !('kit' in read.body));
  const list = await call('GET', '/missions', 'missions');
  assert.ok(!list.text.includes('ctbm_'));
  const renewed = await call('POST', `/missions/${id}/kit`, 'missions');
  assert.notEqual(renewed.body.kit.env.CTB_MISSION_TOKEN, token);
  const { rows } = await pool.query('select revoked_at from mission_token where hash = $1', [tokenHash(token)]);
  assert.ok(rows[0].revoked_at);
  const stopped = await call('POST', `/missions/${id}/stop`, 'missions', { reason: 'fin d essai' });
  assert.equal(stopped.body.state, 'stopped');
  assert.equal(stopped.body.stoppedBy, 'missions');
  assert.equal((await call('POST', `/missions/${id}/kit`, 'missions')).status, 409);
});

test('le document OpenAPI décrit les routes d écriture et leurs portées', async () => {
  const doc = await (await fetch(base + '/openapi.json')).json();
  assert.deepEqual(doc.paths['/api/v1/jobs/replay'].post.security, [{ bearer: ['jobs:run'] }]);
  assert.ok(doc.paths['/api/v1/jobs/replay'].post.responses['202']);
  assert.ok(doc.paths['/api/v1/jobs/replay'].post.requestBody);
  assert.deepEqual(doc.paths['/api/v1/missions'].get.security, [{ bearer: ['missions:manage'] }]);
  assert.equal((await (await fetch(base + '/schemas/ctb-report')).json()).title, 'ctb-report/1');
});

test('une baseline refusée via executeJob publie un événement job-failed avec son baseline_id', async () => {
  const queuedBaseline = await call('POST', '/jobs/baseline', 'ci', { product: 'carnets' });
  assert.equal(queuedBaseline.status, 202);
  const claimedBaseline = await claimJob(pool, ['baseline']);
  assert.ok(claimedBaseline);
  await executeJob({ shared: { pool }, projects: new Map() }, claimedBaseline);
  const failedBaseline = await call('GET', `/jobs/${claimedBaseline.id}`, 'ci');
  assert.equal(failedBaseline.body.state, 'failed');
  assert.equal(typeof failedBaseline.body.baseline, 'number');
  assert.match(failedBaseline.body.error, /Version servie non attestable/);

  const baselineEvents = await pool.query<{ kind: string; project_id: number | null; journey_name: string | null; actor: string | null; detail: any }>(
    "select kind, project_id, journey_name, actor, detail from loop_event where kind = 'job-failed' and (detail->>'job')::int = $1",
    [claimedBaseline.id],
  );
  assert.equal(baselineEvents.rows.length, 1);
  assert.equal(baselineEvents.rows[0].project_id, null);
  assert.equal(baselineEvents.rows[0].journey_name, null);
  assert.equal(baselineEvents.rows[0].actor, 'ci');
  assert.deepEqual(baselineEvents.rows[0].detail, {
    job: claimedBaseline.id,
    kind: 'baseline',
    product: 'carnets',
    project: null,
    journey: null,
    baseline: failedBaseline.body.baseline,
    error: failedBaseline.body.error,
  });

  const viaApi = await call('GET', '/events?kind=job-failed', 'lecture');
  assert.equal(viaApi.status, 200);
  const hit = viaApi.body.items.find((e: any) => e.detail?.job === claimedBaseline.id);
  assert.ok(hit);
  assert.equal(hit.kind, 'job-failed');
  assert.equal(hit.project, null);
  assert.equal(hit.journey, null);
  assert.equal(hit.actor, 'ci');
  assert.equal(hit.detail.baseline, failedBaseline.body.baseline);
});
