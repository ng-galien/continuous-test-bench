import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { tokenHash, type Token, type TokenStore } from '../src/api/auth.ts';
import type { ApiDb } from '../src/api/db.ts';
import { jsonRpcProtocol } from '../src/api/jsonrpc.ts';
import { routes } from '../src/api/routes.ts';
import { apiServer } from '../src/api/server.ts';
import { startUplink } from '../src/api/uplink.ts';
import { connectWebSocket, upgradeWebSocket, type WsConnection } from '../src/api/ws.ts';
import type { Report } from '../src/report/index.ts';

function sampleReport(): Report {
  return {
    format: 'ctb-report/1',
    subject: { kind: 'run', run: 42, project: 'demo', journey: 'accueil' },
    identity: {
      bench: { name: 'continuous-test-bench', version: '0.1.0' },
      generatedAt: '2026-12-03T00:00:00.000Z',
      rules: [],
      projects: [{ project: 'demo', fingerprints: [{ name: 'sources', algorithm: 'sha256', value: 'aa' }] }],
    },
    summary: { journeys: 1, clean: 1, deviations: 0, failed: 0, interrupted: 0, error: 0, notReplayed: 0 },
    journeys: [
      {
        project: 'demo',
        name: 'accueil',
        title: 'Accueil',
        unit: null,
        outcome: 'clean',
        run: { id: 42, trigger: 'change', by: null, change: 1, reference: 1, startedAt: '2026-12-03T00:00:00.000Z', finishedAt: '2026-12-03T00:00:01.000Z', error: null },
        reference: 1,
        capture: 10,
        durationMs: 250,
        steps: [],
        deviations: [],
        link: 'http://127.0.0.1:4472/#/demo/parcours/accueil',
        nature: 'other',
        intent: null,
        walkthrough: [],
      },
    ],
    causes: [],
    coverage: {
      captures: [10],
      totals: { lines: 10, byStep: 6, startupOnly: 2, notAttested: 2, exercised: 8, exercisedShare: 80, byStepShare: 60 },
      files: [
        {
          project: 'demo',
          file: 'demo/server.js',
          side: 'server',
          version: 'v1',
          lines: 10,
          byStep: 6,
          startupOnly: 2,
          notAttested: 2,
          exercised: 8,
          classes: { byStep: [1, 2, 3, 4, 5, 6], startupOnly: [7, 8], notAttested: [9, 10] },
          functions: [{ name: 'main', start: 1, end: 10, lines: 10, exercised: 8, journeys: ['accueil'] }],
          link: 'http://127.0.0.1:4472/#/demo/couverture/server.js',
        },
      ],
      otherFiles: [],
      note: 'note',
    },
    links: { screen: 'http://127.0.0.1:4472/#/demo/boucle/rejeu-42', publicUrl: 'http://127.0.0.1:4472/' },
  };
}

function makeMessageQueue(conn: WsConnection) {
  const notifications: any[] = [];
  const notifWaiters: ((msg: any) => void)[] = [];
  const responses = new Map<number, any>();
  const respWaiters = new Map<number, (msg: any) => void>();
  conn.on('message', (text: string) => {
    const parsed = JSON.parse(text);
    if (typeof parsed.id === 'number') {
      const w = respWaiters.get(parsed.id);
      if (w) {
        respWaiters.delete(parsed.id);
        w(parsed);
      } else {
        responses.set(parsed.id, parsed);
      }
      return;
    }
    const nw = notifWaiters.shift();
    if (nw) nw(parsed);
    else notifications.push(parsed);
  });
  const next = (timeoutMs = 3000): Promise<any> => {
    if (notifications.length) return Promise.resolve(notifications.shift()!);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Délai dépassé en attente d\'un message WebSocket')), timeoutMs);
      notifWaiters.push((msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
    });
  };
  const rpc = (id: number, method: string, params?: unknown, timeoutMs = 3000): Promise<any> => {
    conn.sendText(JSON.stringify({ jsonrpc: '2.0', id, method, ...(params === undefined ? {} : { params }) }));
    if (responses.has(id)) {
      const hit = responses.get(id)!;
      responses.delete(id);
      return Promise.resolve(hit);
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        respWaiters.delete(id);
        reject(new Error(`Délai dépassé sur RPC ${method} (#${id})`));
      }, timeoutMs);
      respWaiters.set(id, (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
    });
  };
  return { next, rpc };
}

function makeMockDb(projectDir: string) {
  const events: any[] = [
    { id: 10, at: new Date('2026-12-03T00:00:00Z'), kind: 'change-detected', change_id: 1, run_id: null, proposal_id: null, journey_name: null, actor: null, detail: {}, project: 'demo' },
    { id: 11, at: new Date('2026-12-03T00:00:01Z'), kind: 'run-finished', change_id: 1, run_id: 42, proposal_id: null, journey_name: 'accueil', actor: null, detail: {}, project: 'demo' },
  ];
  const jobs: any[] = [];
  const proposals: any[] = [
    {
      id: 21,
      journey_name: 'paiement',
      kind: 'replacement',
      status: 'pending',
      run_id: 43,
      proposed_by: 'agent-a',
      reason: 'nouveau flux',
      created_at: new Date('2026-12-03T00:00:05Z'),
      withdrawn_by: null,
      withdrawn_at: null,
      project: 'demo',
      decision: null,
      validated_by: null,
      decision_reason: null,
      decided_at: null,
    },
    {
      id: 20,
      journey_name: 'accueil',
      kind: 'reference',
      status: 'validated',
      run_id: 42,
      proposed_by: 'agent-a',
      reason: 'initial',
      created_at: new Date('2026-12-03T00:00:01Z'),
      withdrawn_by: null,
      withdrawn_at: null,
      project: 'demo',
      decision: 'validated',
      validated_by: 'humain',
      decision_reason: 'ok',
      decided_at: new Date('2026-12-03T00:00:02Z'),
    },
  ];
  const report = sampleReport();

  const pool = {
    query: async (sql: string, params: any[] = []) => {
      if (sql === 'select 1') return { rows: [{ '?column?': 1 }] };
      if (sql.includes('select max(id) as id from loop_event')) {
        return { rows: [{ id: events.length ? events[events.length - 1]!.id : null }] };
      }
      if (sql.includes('from loop_event e')) {
        const after = Number(params[0] ?? 0);
        const kinds = params[1] as string[] | null;
        const proj = params[2] as string | null;
        const filtered = events.filter((e) => e.id > after && (!kinds || kinds.includes(e.kind)) && (!proj || e.project === proj));
        return { rows: filtered };
      }
      if (sql.includes('from job j') && sql.includes('where j.id = $1')) {
        const found = jobs.find((j) => j.id === params[0]);
        return { rows: found ? [found] : [] };
      }
      if (sql.includes('from proposal p')) {
        const [proj, journey, states, before, limit] = params as [string | null, string | null, string[] | null, number | null, number];
        const filtered = proposals
          .filter((p) => (!proj || p.project === proj) && (!journey || p.journey_name === journey) && (!states || states.includes(p.status)) && (before === null || p.id < before))
          .sort((a, b) => b.id - a.id)
          .slice(0, limit);
        return { rows: filtered };
      }
      if (sql.includes('select finished_at from run where id = $1')) {
        return { rows: params[0] === 42 ? [{ finished_at: new Date('2026-12-03T00:00:01Z') }] : [] };
      }
      if (sql.includes('from project where name = $1')) {
        return { rows: params[0] === 'demo' ? [{ id: 1, name: 'demo', dir: projectDir, retired_at: null }] : [] };
      }
      if (sql.includes('from journey j where j.project_id = $1 and j.name = $2')) {
        return { rows: params[1] === 'accueil' ? [{ reference: 1 }] : [] };
      }
      if (sql.includes('from source_head where path like $1')) {
        return { rows: [{ path: 'demo/app.js', hash: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' }] };
      }
      if (sql.includes('from source_blob where hash = $1')) {
        return { rows: params[0] === 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' ? [{ hash: params[0], content: 'console.log(1);\n' }] : [] };
      }
      return { rows: [] };
    },
  };

  const writer = {
    query: async (sql: string, params: any[] = []) => {
      if (sql.includes('where j.id = $1')) {
        const found = jobs.find((j) => j.id === params[0]);
        return { rows: found ? [found] : [] };
      }
      if (sql.includes('from job where idempotency_key')) {
        const existing = jobs.find((j) => j.idempotency_key === params[0]);
        return { rows: existing ? [existing] : [] };
      }
      return { rows: [] };
    },
    connect: async () => ({
      query: async (sql: string, params: any[] = []) => {
        if (sql === 'begin' || sql === 'commit' || sql === 'rollback' || sql.startsWith('select pg_advisory_xact_lock')) return { rows: [] };
        if (sql.includes('from job') && sql.includes('idempotency_key')) {
          const found = jobs.find((j) => j.idempotency_key === params[1]);
          return { rows: found ? [found] : [] };
        }
        if (sql.includes('insert into job')) {
          const row = {
            id: jobs.length + 1,
            kind: params[0],
            state: 'queued',
            project_id: params[1],
            project: 'demo',
            journey: params[2],
            account: params[3],
            product_id: params[4],
            product: null,
            requested_by: params[5],
            requestedBy: params[5],
            token_id: params[6],
            idempotency_key: params[7],
            request_hash: params[8],
            created_at: new Date('2026-12-03T00:00:02Z'),
            createdAt: new Date('2026-12-03T00:00:02Z'),
            started_at: null,
            startedAt: null,
            finished_at: null,
            finishedAt: null,
            run_id: null,
            run: null,
            baseline_id: null,
            baseline: null,
            error: null,
          };
          jobs.push(row);
          return { rows: [{ id: row.id }] };
        }
        if (sql.includes('from job j') && sql.includes('where j.id = $1')) {
          const found = jobs.find((j) => j.id === params[0]);
          return { rows: found ? [found] : [] };
        }
        return { rows: [] };
      },
      release: () => {},
    }),
  };

  // Remplace reportFor en fournissant un ReportContext factice via db.reports + une surcharge de pool pour runReport
  const db = {
    pool,
    writer,
    rulesOf: async () => ({}),
    reports: async () => ({
      pool: {
        query: async (sql: string) => {
          if (sql.includes('from run r join journey j')) {
            return {
              rows: [{
                id: 42, trigger: 'change', requested_by: null, change_id: 1, reference_id: 1, capture_id: 10,
                started_at: new Date('2026-12-03T00:00:00Z'), finished_at: new Date('2026-12-03T00:00:01Z'),
                outcome: 'clean', error: null, project: 'demo', name: 'accueil', title: 'Accueil',
                unit_name: null, unit_label: null, unit_ci: null,
              }],
            };
          }
          if (sql.includes('from project')) return { rows: [{ name: 'demo', dir: projectDir }] };
          if (sql.includes('from bench_state')) return { rows: [] };
          return { rows: [] };
        },
      },
      publicUrl: report.links.publicUrl,
      contractOf: () => undefined,
    }),
  } as unknown as ApiDb;

  return { db, events };
}

test('serveur WebSocket JSON-RPC 2.0 : handshake, portées, abonnement temps réel, rapports, sources et schémas', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctb-ws-test-'));
  try {
    fs.writeFileSync(path.join(dir, 'app.js'), 'export const hello = "world";\n');
    const { db, events } = makeMockDb(dir);
    const tokens: Record<string, Token> = {
      [tokenHash('ctb_read')]: { id: 1, label: 'read', scopes: ['bench:read'], revokedAt: null },
      [tokenHash('ctb_events_only')]: { id: 4, label: 'events', scopes: ['events:read'], revokedAt: null },
      [tokenHash('ctb_full')]: { id: 2, label: 'full', scopes: ['bench:read', 'events:read', 'jobs:run', 'sources:read'], revokedAt: null },
      [tokenHash('ctb_revoked')]: { id: 3, label: 'old', scopes: ['bench:read'], revokedAt: new Date() },
    };
    const store: TokenStore = { byHash: async (h) => tokens[h], activeCount: async () => 2 };

    const server = apiServer(routes({ pollMs: 40 }), db, store, () => {}, { pollMs: 40 });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    const wsUrl = `ws://127.0.0.1:${port}/api/v1/ws`;

    try {
      // Schémas publics publiés sans jeton
      const schemasRes = await fetch(`http://127.0.0.1:${port}/api/v1/schemas`).then((r) => r.json() as Promise<any>);
      assert.ok(schemasRes.items.includes('ctrf'));
      assert.ok(schemasRes.items.includes('coverage-summary'));
      assert.ok(schemasRes.items.includes('jsonrpc'));
      const ctrfSchemaRes = await fetch(`http://127.0.0.1:${port}/api/v1/schemas/ctrf`).then((r) => r.json() as Promise<any>);
      assert.equal(ctrfSchemaRes.title, 'ctrf');
      const rpcSchemaRes = await fetch(`http://127.0.0.1:${port}/api/v1/schemas/jsonrpc`).then((r) => r.json() as Promise<any>);
      assert.ok(rpcSchemaRes.properties.method.enum.includes('job.get'));
      assert.ok(rpcSchemaRes.properties.method.enum.includes('proposals.list'));

      // Refus handshake sans jeton ou jeton révoqué (HTTP 401)
      await assert.rejects(() => connectWebSocket(wsUrl), /HTTP 401/);
      await assert.rejects(() => connectWebSocket(wsUrl, { headers: { Authorization: 'Bearer ctb_revoked' } }), /HTTP 401/);
      await assert.rejects(() => connectWebSocket(`ws://127.0.0.1:${port}/api/v1/wrong`, { headers: { Authorization: 'Bearer ctb_full' } }), /HTTP 404/);

      // Session lecture seule : session.info OK, job.replay et source.read refusés (-32003 forbidden)
      const readConn = await connectWebSocket(wsUrl, { headers: { Authorization: 'Bearer ctb_read' } });
      const readQ = makeMessageQueue(readConn);
      const info = await readQ.rpc(1, 'session.info');
      assert.equal(info.result.protocol, jsonRpcProtocol);
      assert.deepEqual(info.result.token.scopes, ['bench:read']);
      const noJob = await readQ.rpc(2, 'job.replay', { project: 'demo', journey: 'accueil' });
      assert.equal(noJob.error.code, -32003);
      assert.match(noJob.error.message, /jobs:run/);
      const noSrc = await readQ.rpc(3, 'source.read', { project: 'demo', path: 'app.js' });
      assert.equal(noSrc.error.code, -32003);
      assert.match(noSrc.error.message, /sources:read/);
      // Objet JSON-RPC invalide sans champ id -> erreur -32600 avec id: null
      const badRespPromise = new Promise<any>((resolve) => {
        const handler = (raw: string) => {
          const parsed = JSON.parse(raw);
          if (parsed.id === null && parsed.error?.code === -32600) {
            readConn.off('message', handler);
            resolve(parsed);
          }
        };
        readConn.on('message', handler);
      });
      readConn.sendText(JSON.stringify({ foo: 1 }));
      const badResp = await badRespPromise;
      assert.equal(badResp.error.code, -32600);
      assert.equal(badResp.id, null);
      readConn.close();

      // Session complète : abonnement avec curseur, diffusion temps réel, source.read, report.get, coverage.get
      const fullConn = await connectWebSocket(wsUrl, { headers: { Authorization: 'Bearer ctb_full' } });
      const fullQ = makeMessageQueue(fullConn);

      const subRes = await fullQ.rpc(10, 'events.subscribe', { after: 10 });
      assert.deepEqual(subRes.result, { subscribed: true, after: 10 });
      const ev11 = await fullQ.next();
      assert.equal(ev11.method, 'bench.event');
      assert.equal(ev11.params.id, 11);
      assert.equal(ev11.params.kind, 'run-finished');

      // Nouvel événement inséré après abonnement
      events.push({ id: 12, at: new Date('2026-12-03T00:00:03Z'), kind: 'change-detected', change_id: 2, run_id: null, proposal_id: null, journey_name: null, actor: null, detail: {}, project: 'demo' });
      const ev12 = await fullQ.next();
      assert.equal(ev12.method, 'bench.event');
      assert.equal(ev12.params.id, 12);

      // Lecture source via JSON-RPC 2.0
      const src = await fullQ.rpc(11, 'source.read', { project: 'demo', path: 'app.js' });
      assert.equal(src.result.content, 'export const hello = "world";\n');

      // Rapport CTRF via JSON-RPC 2.0
      const rep = await fullQ.rpc(12, 'report.get', { run: 42, format: 'ctrf' });
      assert.equal(rep.error, undefined, JSON.stringify(rep.error));
      assert.equal(rep.result.reportFormat, 'CTRF');
      assert.equal(rep.result.results.summary.tests, 1);
      assert.equal(ev11.params.summary?.ctrfSummary?.passed, 1);

      // Couverture coverage-summary via JSON-RPC 2.0
      const cov = await fullQ.rpc(13, 'coverage.get', { project: 'demo', format: 'coverage-summary' });
      assert.ok(cov.result.total);
      assert.equal(typeof cov.result.total.lines.pct, 'number');

      // Rejeu via JSON-RPC 2.0 avec idempotencyKey
      const job1 = await fullQ.rpc(15, 'job.replay', { project: 'demo', journey: 'accueil', idempotencyKey: 'ws-key-1' });
      assert.equal(job1.error, undefined, JSON.stringify(job1.error));
      assert.equal(job1.result.state, 'queued');
      assert.equal(job1.result.request.journey, 'accueil');

      // Lecture d'une tâche via job.get (valide, inconnue, invalide)
      const gotJob = await fullQ.rpc(16, 'job.get', { id: job1.result.id });
      assert.equal(gotJob.error, undefined, JSON.stringify(gotJob.error));
      assert.equal(gotJob.result.id, job1.result.id);
      assert.equal(gotJob.result.state, 'queued');
      assert.equal(gotJob.result.links.self, `/api/v1/jobs/${job1.result.id}`);
      const missingJob = await fullQ.rpc(17, 'job.get', { id: 9999 });
      assert.equal(missingJob.error.code, -32004);
      const badJobId = await fullQ.rpc(18, 'job.get', { id: 0 });
      assert.equal(badJobId.error.code, -32602);

      // Liste des propositions via proposals.list (filtres, limite, validation)
      const allProps = await fullQ.rpc(19, 'proposals.list', { project: 'demo', limit: 1 });
      assert.equal(allProps.error, undefined, JSON.stringify(allProps.error));
      assert.equal(allProps.result.items.length, 1);
      assert.equal(allProps.result.items[0].id, 21);
      assert.equal(allProps.result.items[0].state, 'pending');
      assert.ok(allProps.result.next);

      const pendingProps = await fullQ.rpc(20, 'proposals.list', { project: 'demo', journey: 'accueil', state: 'validated' });
      assert.equal(pendingProps.error, undefined, JSON.stringify(pendingProps.error));
      assert.equal(pendingProps.result.items.length, 1);
      assert.equal(pendingProps.result.items[0].id, 20);
      assert.equal(pendingProps.result.next, null);

      const badPropJourney = await fullQ.rpc(21, 'proposals.list', { journey: 'accueil' });
      assert.equal(badPropJourney.error.code, -32602);
      const badPropState = await fullQ.rpc(22, 'proposals.list', { state: 'unknown' });
      assert.equal(badPropState.error.code, -32602);

      // Vérification portée bench:read exigée pour job.get et proposals.list
      const evOnlyConn = await connectWebSocket(wsUrl, { headers: { Authorization: 'Bearer ctb_events_only' } });
      const evOnlyQ = makeMessageQueue(evOnlyConn);
      const noJobGet = await evOnlyQ.rpc(1, 'job.get', { id: job1.result.id });
      assert.equal(noJobGet.error.code, -32003);
      assert.match(noJobGet.error.message, /bench:read/);
      const noPropsList = await evOnlyQ.rpc(2, 'proposals.list', {});
      assert.equal(noPropsList.error.code, -32003);
      assert.match(noPropsList.error.message, /bench:read/);
      evOnlyConn.close();

      // Désabonnement
      const unsub = await fullQ.rpc(14, 'events.unsubscribe');
      assert.deepEqual(unsub.result, { unsubscribed: true });
      fullConn.close();
    } finally {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('connecteur sortant uplink : connexion initiée par CTB, requêtes inversées et reconnexion avec reprise', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctb-uplink-test-'));
  try {
    fs.writeFileSync(path.join(dir, 'app.js'), 'export const uplink = true;\n');
    const { db, events } = makeMockDb(dir);

    const receivedEvents: number[] = [];
    const authHeaders: (string | undefined)[] = [];
    let activePeer: WsConnection | null = null;
    let connections = 0;

    let onConnected!: () => void;
    let connectedPromise = new Promise<void>((r) => (onConnected = r));
    let onEventCount!: () => void;
    let targetEventCount = 1;
    let eventPromise = new Promise<void>((r) => (onEventCount = r));
    const pendingRpc = new Map<number, (msg: any) => void>();

    const remote = http.createServer();
    remote.on('upgrade', (req, socket, head) => {
      authHeaders.push(req.headers.authorization);
      const conn = upgradeWebSocket(req, socket, head);
      if (!conn) return;
      connections++;
      activePeer = conn;
      conn.on('message', (text: string) => {
        const msg = JSON.parse(text);
        if (msg.method === 'bench.event') {
          receivedEvents.push(msg.params.id);
          if (receivedEvents.length >= targetEventCount) onEventCount();
        } else if (msg.method === 'uplink.hello') {
          onConnected();
        } else if (msg.id !== undefined && pendingRpc.has(msg.id)) {
          pendingRpc.get(msg.id)!(msg);
          pendingRpc.delete(msg.id);
        }
      });
    });

    await new Promise<void>((resolve) => remote.listen(0, '127.0.0.1', resolve));
    const { port } = remote.address() as AddressInfo;

    const handle = startUplink({
      url: `ws://127.0.0.1:${port}/ingest`,
      token: 'remote-secret-token',
      db,
      scopes: ['bench:read', 'events:read', 'sources:read'],
      pollMs: 30,
      after: 10,
      reconnectMinMs: 30,
      reconnectMaxMs: 120,
    });

    try {
      await connectedPromise;
      await eventPromise;
      assert.equal(authHeaders[0], 'Bearer remote-secret-token');
      assert.deepEqual(receivedEvents, [11]);

      // Le pair distant envoie une requête JSON-RPC inversée (source.read) vers CTB sur la même connexion !
      const reverseResp = await new Promise<any>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('Délai dépassé sur requête inversée')), 3000);
        pendingRpc.set(99, (msg) => {
          clearTimeout(timer);
          resolve(msg);
        });
        activePeer!.sendText(JSON.stringify({ jsonrpc: '2.0', id: 99, method: 'source.read', params: { project: 'demo', path: 'app.js' } }));
      });
      assert.equal(reverseResp.result.content, 'export const uplink = true;\n');

      // Coupure de la connexion par le pair distant + insertion d'un nouvel événement 12 -> reconnexion avec reprise sans doublon !
      connectedPromise = new Promise<void>((r) => (onConnected = r));
      targetEventCount = 2;
      eventPromise = new Promise<void>((r) => (onEventCount = r));
      events.push({ id: 12, at: new Date('2026-12-03T00:00:04Z'), kind: 'change-detected', change_id: 2, run_id: null, proposal_id: null, journey_name: null, actor: null, detail: {}, project: 'demo' });
      activePeer!.close(1012, 'restart');

      await connectedPromise;
      await eventPromise;
      assert.ok(connections >= 2);
      assert.deepEqual(receivedEvents, [11, 12]);
      assert.equal(handle.state().lastEventId, 12);
    } finally {
      await handle.stop();
      remote.closeAllConnections();
      await new Promise((resolve) => remote.close(resolve));
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
