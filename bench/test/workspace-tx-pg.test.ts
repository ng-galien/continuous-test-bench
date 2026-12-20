import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import pg from 'pg';
import { dbTokenStore, newTokenSecret, tokenHash } from '../src/api/auth.ts';
import { apiDb } from '../src/api/db.ts';
import { jsonRpcProtocol } from '../src/api/jsonrpc.ts';
import { routes } from '../src/api/routes.ts';
import { apiServer } from '../src/api/server.ts';
import { connectWebSocket, type WsConnection } from '../src/api/ws.ts';
import { pgBin } from '../src/cluster.ts';
import type { Contract } from '../src/config.ts';
import { migrate } from '../src/db.ts';
import { keep } from '../src/mission-tools.ts';
import { createMission, stopMission } from '../src/missions.ts';
import { observeRepository, stateRef } from '../src/repository.ts';
import { commitWorkspaceState, layoutOf } from '../src/states.ts';
import { wsDiff, wsEdit, wsExec, wsRead, wsWrite } from '../src/workspace-proxy.ts';
import {
  commitTransaction,
  finishTransaction,
  openTransaction,
  promoteTransaction,
  reviewTransaction,
  rollbackTransaction,
  transactionStatus,
  type TxCaller,
  type TxProject,
} from '../src/workspace-tx.ts';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctb-ws-tx-pg-'));
const pgData = path.join(tmpDir, 'pg');
const remoteDir = path.join(tmpDir, 'remote.git');
const appDir = path.join(tmpDir, 'app');
const pgPort = 58000 + Math.floor(Math.random() * 1500);
const pgEnv = { ...process.env, LC_ALL: 'C', LANG: 'C' };

const gitEnv: NodeJS.ProcessEnv = {
  ...process.env,
  GIT_AUTHOR_NAME: 'test-init',
  GIT_AUTHOR_EMAIL: 'test-init@localhost',
  GIT_COMMITTER_NAME: 'test-init',
  GIT_COMMITTER_EMAIL: 'test-init@localhost',
  LC_ALL: 'C',
};
for (const k of Object.keys(gitEnv)) if (k.startsWith('GIT_') && !k.startsWith('GIT_AUTHOR') && !k.startsWith('GIT_COMMITTER')) delete gitEnv[k];
const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { env: gitEnv, encoding: 'utf8' }).trim();

let pgStarted = false;
let pool: pg.Pool;
let server: http.Server;
let wsUrl = '';
let apiSecret = '';
let project: TxProject;
let coder1: TxCaller;
let coder2: TxCaller;
let reviewer1: TxCaller;
let maintainer1: TxCaller;

function makeContract(): Contract {
  return {
    name: 'ws-demo',
    dir: appDir,
    file: path.join(appDir, 'bench', 'contract.json'),
    baseUrl: 'http://127.0.0.1:4599',
    health: '/health',
    traces: { protocol: 'otlp-http-json', propagation: 'w3c-traceparent' },
    coverage: {},
    sources: [{ dir: 'ws-demo/src', side: 'server' }],
    rules: path.join(appDir, 'bench', 'rules.json'),
    invariants: path.join(appDir, 'bench', 'invariants.json'),
    secrets: path.join(appDir, 'bench', 'secrets.json'),
  };
}

function setupGitFixture() {
  fs.mkdirSync(remoteDir, { recursive: true });
  execFileSync('git', ['init', '--bare', '-b', 'main', remoteDir], { env: gitEnv, stdio: 'ignore' });

  fs.mkdirSync(path.join(appDir, 'src'), { recursive: true });
  fs.mkdirSync(path.join(appDir, 'bench'), { recursive: true });
  fs.writeFileSync(path.join(appDir, 'src', 'app.js'), 'export const greeting = () => "hello v0";\n');
  fs.writeFileSync(
    path.join(appDir, 'src', 'app.test.js'),
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { greeting } from './app.js';\ntest('greeting', () => { assert.ok(greeting().startsWith('hello')); });\n",
  );
  fs.writeFileSync(path.join(appDir, 'bench', 'contract.json'), JSON.stringify({ name: 'ws-demo', secrets: 'bench/secrets.json' }));
  fs.writeFileSync(path.join(appDir, 'bench', 'secrets.json'), JSON.stringify({ api_key: 'SUPER_TOP_SECRET_999' }));
  fs.writeFileSync(path.join(appDir, '.gitignore'), 'bench/secrets.json\n');

  execFileSync('git', ['init', '-b', 'trunk', appDir], { env: gitEnv, stdio: 'ignore' });
  git(appDir, 'config', 'user.name', 'Repo Owner');
  git(appDir, 'config', 'user.email', 'owner@example.com');
  git(appDir, 'remote', 'add', 'origin', remoteDir);
  git(appDir, 'add', '.');
  git(appDir, 'commit', '-m', 'initial commit');
  git(appDir, 'branch', 'main', 'trunk');
  git(appDir, 'push', 'origin', 'trunk', 'main');
}

async function rpcCall(ws: WsConnection, id: number, method: string, params: Record<string, unknown>) {
  return new Promise<any>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Timeout JSON-RPC ${method}`)), 5000);
    const onMsg = (text: string) => {
      const msg = JSON.parse(text);
      if (msg.id === id) {
        clearTimeout(timer);
        ws.off('message', onMsg);
        resolve(msg);
      }
    };
    ws.on('message', onMsg);
    ws.sendText(JSON.stringify({ jsonrpc: '2.0', id, method, params }));
  });
}

before(async () => {
  setupGitFixture();
  const bin = pgBin();
  execFileSync(path.join(bin, 'initdb'), ['-D', pgData, '-U', 'bench', '--auth=trust', '-E', 'UTF8', '--no-locale'], { stdio: 'ignore', env: pgEnv });
  execFileSync(path.join(bin, 'pg_ctl'), ['start', '-D', pgData, '-l', path.join(tmpDir, 'pg.log'), '-w', '-s', '-o', `-p ${pgPort} -k ${tmpDir} -c listen_addresses=''`], { stdio: 'ignore', env: pgEnv });
  pgStarted = true;
  execFileSync(path.join(bin, 'createdb'), ['-h', tmpDir, '-p', String(pgPort), '-U', 'bench', 'bench'], { stdio: 'ignore', env: pgEnv });

  pool = new pg.Pool({ host: tmpDir, port: pgPort, user: 'bench', database: 'bench', max: 6 });
  await migrate(pool);

  const row = (await pool.query<{ id: number }>("insert into project (name, dir, registered_at) values ('ws-demo', $1, now()) returning id", [appDir])).rows[0]!;
  project = { id: row.id, name: 'ws-demo', contract: makeContract(), pool };

  const mCoder1 = await createMission(pool, { role: 'coder', project: 'ws-demo', objective: 'Implement T1', agent: 'coder-1' });
  const mCoder2 = await createMission(pool, { role: 'coder', project: 'ws-demo', objective: 'Implement T2', agent: 'coder-2' });
  const mReviewer = await createMission(pool, { role: 'reviewer', project: 'ws-demo', objective: 'Review T1', agent: 'reviewer-1' });
  const mMaintainer = await createMission(pool, { role: 'maintainer', project: 'ws-demo', objective: 'Promote', agent: 'maintainer-1' });

  coder1 = { agent: mCoder1.mission.agent, role: mCoder1.mission.role, missionId: mCoder1.mission.id };
  coder2 = { agent: mCoder2.mission.agent, role: mCoder2.mission.role, missionId: mCoder2.mission.id };
  reviewer1 = { agent: mReviewer.mission.agent, role: mReviewer.mission.role, missionId: mReviewer.mission.id };
  maintainer1 = { agent: mMaintainer.mission.agent, role: mMaintainer.mission.role, missionId: mMaintainer.mission.id };

  apiSecret = newTokenSecret();
  await pool.query('insert into api_token (label, token_hash, scopes) values ($1, $2, $3)', [
    'uplink-test',
    tokenHash(apiSecret),
    ['bench:read', 'sources:read', 'events:read'],
  ]);

  server = apiServer(routes({ pollMs: 50 }), apiDb(pool, 60000, { writer: pool }), dbTokenStore(pool));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  wsUrl = `ws://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1/ws`;
});

after(async () => {
  server?.closeAllConnections();
  await new Promise((resolve) => (server ? server.close(resolve) : resolve(undefined)));
  await pool?.end();
  try {
    if (pgStarted) execFileSync(path.join(pgBin(), 'pg_ctl'), ['stop', '-D', pgData, '-m', 'immediate', '-s'], { stdio: 'ignore', env: pgEnv });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('intégration PostgreSQL réelle : migration 0090, missions coder/reviewer, cycle complet tx + rollback + keep() + WebSocket JSON-RPC', async () => {
  const t1 = await openTransaction(project, coder1, { taskRef: 'PG-1', scope: ['src/app.js'] });
  const S0 = t1.baseState;
  await assert.rejects(() => openTransaction(project, coder2, { taskRef: 'PG-2' }), /déjà active/);

  await wsEdit(project, coder1, { path: 'src/app.js', oldText: 'hello v0', newText: 'hello pg' });
  const execRes = await wsExec(project, coder1, { command: 'node --test src/app.test.js' });
  assert.equal(execRes.exitCode, 0);
  const S1 = execRes.state;

  // MVCC S0 pendant T1
  assert.equal((await wsRead(project, { path: 'src/app.js', state: S0 })).content, 'export const greeting = () => "hello v0";\n');

  await finishTransaction(project, coder1);
  const diff = await wsDiff(project, { fromState: S0, toState: S1 });
  assert.equal(diff.changed, true);
  await reviewTransaction(project, reviewer1, { verdict: 'accept', state: S1, reason: 'PG OK' });

  const committed = await commitTransaction(project, coder1, { message: 'feat: pg integration' });
  assert.equal(committed.treeMatchesCandidate, true);
  const { repo } = await layoutOf(project.contract);
  const headSha = git(appDir, 'rev-parse', 'HEAD');
  assert.equal((await commitWorkspaceState(project.contract, repo!, headSha)).state, S1);
  assert.equal(git(appDir, 'log', '-1', '--format=%B', headSha), 'feat: pg integration');
  assert.equal(git(appDir, 'log', '-1', '--format=%an <%ae>', headSha), 'Repo Owner <owner@example.com>');

  const promoted = await promoteTransaction(project, maintainer1, { state: S1, targetBranch: 'main', remote: 'origin', push: true });
  assert.equal(promoted.fastForward, true);
  assert.equal(git(remoteDir, 'rev-parse', 'refs/heads/main'), headSha);

  // Rollback + archivage S2
  const t2 = await openTransaction(project, coder2, { taskRef: 'PG-ROLLBACK' });
  const dirty = await wsWrite(project, coder2, { path: 'src/tmp.js', content: 'export const x = 1;\n' });
  const S2 = dirty.state;
  const rolled = await rollbackTransaction(project, coder2, { reason: 'rollback test' });
  assert.equal(rolled.restoredState, S1);
  assert.equal((await wsRead(project, { path: 'src/tmp.js', state: S2 })).content, 'export const x = 1;\n');
  assert.ok(git(appDir, 'rev-parse', stateRef('ws-demo')).length >= 40);
  assert.equal((await observeRepository(appDir)).repository, true);

  // Gardien keep() sur mission stopped
  const mTemp = await createMission(pool, { role: 'coder', project: 'ws-demo', objective: 'Stop me', agent: 'coder-stop' });
  const t3 = await openTransaction(project, { agent: mTemp.mission.agent, role: 'coder', missionId: mTemp.mission.id }, { taskRef: 'PG-STOP' });
  await stopMission(pool, mTemp.mission.id, 'operator');
  const kept = await keep({ shared: { pool } as any, projects: new Map([['ws-demo', { ...project, sessions: new Map() } as any]]) }, 0);
  assert.ok(kept.expiredTransactions.includes(t3.id));
  assert.equal((await transactionStatus(project, t3.id)).transaction?.state, 'expired');

  // WebSocket JSON-RPC
  const ws = await connectWebSocket(wsUrl, {
    headers: { authorization: `Bearer ${apiSecret}`, 'sec-websocket-protocol': jsonRpcProtocol },
  });
  try {
    const st = await rpcCall(ws, 1, 'tx.status', { project: 'ws-demo', tx: t1.id });
    assert.equal(st.result.transaction.state, 'committed');
    const rd = await rpcCall(ws, 2, 'source.read', { project: 'ws-demo', path: 'src/app.js', state: S0 });
    assert.equal(rd.result.origin, 'state');
    assert.equal(rd.result.content, 'export const greeting = () => "hello v0";\n');
    const df = await rpcCall(ws, 3, 'source.diff', { project: 'ws-demo', path: 'src/app.js', fromState: S0, toState: S1 });
    assert.equal(df.result.mode, 'states');
    assert.equal(df.result.changed, true);
  } finally {
    ws.close();
  }
});
