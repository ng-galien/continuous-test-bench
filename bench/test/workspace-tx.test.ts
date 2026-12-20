import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type pg from 'pg';
import type { ApiDb } from '../src/api/db.ts';
import { JsonRpcSession } from '../src/api/jsonrpc.ts';
import type { WsConnection } from '../src/api/ws.ts';
import type { Contract } from '../src/config.ts';
import { buildServer } from '../src/mcp.ts';
import { keep } from '../src/mission-tools.ts';
import { observeRepository, stateRef } from '../src/repository.ts';
import { commitWorkspaceState, layoutOf } from '../src/states.ts';
import { wsDelete, wsDiff, wsEdit, wsExec, wsGrep, wsList, wsRead, wsWrite } from '../src/workspace-proxy.ts';
import {
  activeTxStates,
  commitTransaction,
  extendTransactionScope,
  finishTransaction,
  openTransaction,
  promoteTransaction,
  reviewTransaction,
  rollbackTransaction,
  transactionStatus,
  writableTxStates,
  type TxCaller,
  type TxOpRow,
  type TxProject,
  type TxRow,
} from '../src/workspace-tx.ts';

/** Store SQL en mémoire couvrant workspace_tx, workspace_tx_op, source_state, mission et loop_event pour exécution autonome. */
function makeMemoryPool(projectInfo: { id: number; name: string; dir: string }) {
  let txSeq = 1;
  let opSeq = 1;
  const states = new Map<string, any>();
  const txs = new Map<number, TxRow>();
  const ops: TxOpRow[] = [];
  const missions = new Map<number, { id: number; state: string }>();

  const toTxRecord = (t: TxRow): TxRow => ({ ...t });

  const pool = {
    missions,
    txs,
    query: async (sql: string, params: any[] = []) => {
      const s = sql.replace(/\s+/g, ' ').trim();

      if (s.includes("to_regclass('public.workspace_tx')")) return { rows: [{ ready: true }] };
      if (s.includes("to_regclass('public.mission')")) return { rows: [{ ready: false }] };

      if (s.startsWith('select id, name, dir from project where name = $1')) {
        return { rows: params[0] === projectInfo.name ? [projectInfo] : [] };
      }
      if (s.startsWith('select id, name from project where name = $1')) {
        return { rows: params[0] === projectInfo.name ? [{ id: projectInfo.id, name: projectInfo.name }] : [] };
      }

      // source_state
      if (s.startsWith('select repository_commit from source_state where project_id = $1 and state = $2')) {
        const st = states.get(`${params[0]}:${params[1]}`);
        return { rows: st ? [{ repository_commit: st.repository_commit }] : [] };
      }
      if (s.startsWith('insert into source_state')) {
        const [projectId, state, algorithm, prefix, files, untracked, repository_commit] = params;
        const key = `${projectId}:${state}`;
        const prev = states.get(key);
        states.set(key, {
          project_id: projectId,
          state,
          algorithm,
          prefix,
          files: JSON.parse(files),
          untracked: JSON.parse(untracked),
          repository_commit: repository_commit ?? prev?.repository_commit ?? null,
          first_seen_at: prev?.first_seen_at ?? new Date(),
        });
        return { rows: [] };
      }
      if (s.startsWith('select state, algorithm, prefix, files, untracked, repository_commit, first_seen_at from source_state')) {
        const [projectId, wanted] = params;
        const matched = [...states.values()].filter(
          (r) => r.project_id === projectId && (r.state === wanted || r.state.startsWith(String(wanted))),
        );
        return { rows: matched.slice(0, 2) };
      }

      // loop_event
      if (s.startsWith('insert into loop_event')) return { rows: [{ id: 1 }] };

      // workspace_tx insert
      if (s.startsWith('insert into workspace_tx (')) {
        const [projectId, taskRef, declaredScope, baseState, baseCommit, baseBranch, holderAgent, holderMissionId, ttlMs] = params;
        const active = [...txs.values()].find((t) => t.projectId === projectId && activeTxStates.includes(t.state));
        if (active) {
          const err: any = new Error('duplicate key value violates unique constraint "workspace_tx_active_project"');
          err.code = '23505';
          throw err;
        }
        const id = txSeq++;
        const now = new Date();
        const row: TxRow = {
          id,
          projectId,
          project: projectInfo.name,
          taskRef,
          declaredScope: JSON.parse(declaredScope),
          state: 'open',
          baseState,
          baseCommit,
          baseBranch,
          currentState: baseState,
          candidateState: null,
          holderAgent,
          holderMissionId,
          writerClosedAt: null,
          reviewVerdict: null,
          reviewState: null,
          reviewedBy: null,
          reviewedMissionId: null,
          reviewReason: null,
          reviewedAt: null,
          announcedVsWritten: null,
          commitSha: null,
          commitTree: null,
          commitMessage: null,
          committedAt: null,
          rolledBackAt: null,
          rollbackReason: null,
          promotedAt: null,
          promotedBranch: null,
          promotedBy: null,
          promotedCommit: null,
          pushedRemote: null,
          expiresAt: new Date(now.getTime() + Number(ttlMs)),
          createdAt: now,
          updatedAt: now,
        };
        txs.set(id, row);
        return { rows: [{ id }] };
      }

      // workspace_tx selects
      if (s.includes('from workspace_tx t join project p') && s.includes('where t.id = $1')) {
        const t = txs.get(params[0]);
        return { rows: t ? [toTxRecord(t)] : [] };
      }
      if (s.includes('from workspace_tx t join project p') && s.includes('where t.project_id = $1 and t.state = any($2)')) {
        const found = [...txs.values()].find((t) => t.projectId === params[0] && params[1].includes(t.state));
        return { rows: found ? [toTxRecord(found)] : [] };
      }
      if (s.includes('from workspace_tx t join project p') && s.includes("t.state = 'committed'") && s.includes('starts_with(t.commit_tree')) {
        const [projectId, wanted] = params;
        const found = [...txs.values()]
          .filter((t) => t.projectId === projectId && t.state === 'committed' && t.commitSha && t.commitTree && (t.commitTree === wanted || t.commitTree.startsWith(wanted)))
          .sort((a, b) => b.id - a.id);
        return { rows: found.slice(0, 2).map(toTxRecord) };
      }
      if (s.includes('from workspace_tx t join project p') && s.includes("t.state = 'committed'") && s.includes('limit 1')) {
        const found = [...txs.values()]
          .filter((t) => t.projectId === params[0] && t.state === 'committed' && t.commitSha)
          .sort((a, b) => b.id - a.id);
        return { rows: found.slice(0, 1).map(toTxRecord) };
      }
      if (s.includes('from workspace_tx t join project p') && s.includes('($2::text is null or t.state = $2)')) {
        const [projectId, stateFilter, limit] = params;
        const found = [...txs.values()]
          .filter((t) => t.projectId === projectId && (!stateFilter || t.state === stateFilter))
          .sort((a, b) => b.id - a.id)
          .slice(0, limit);
        return { rows: found.map(toTxRecord) };
      }
      if (s.includes('from workspace_tx t join project p') && s.includes('order by t.id desc limit 1')) {
        const found = [...txs.values()].filter((t) => t.projectId === params[0]).sort((a, b) => b.id - a.id);
        return { rows: found.slice(0, 1).map(toTxRecord) };
      }
      if (s.includes('left join mission m on m.id = t.holder_mission_id')) {
        const now = Date.now();
        const due: { id: number; project: string; reason: string }[] = [];
        for (const t of [...txs.values()].sort((a, b) => a.id - b.id)) {
          const m = t.holderMissionId !== null ? missions.get(t.holderMissionId) : undefined;
          const ttlDue = activeTxStates.includes(t.state) && t.expiresAt !== null && t.expiresAt.getTime() <= now;
          const missionDue = writableTxStates.includes(t.state) && Boolean(m && (m.state === 'stopped' || m.state === 'expired'));
          if (ttlDue || missionDue) {
            due.push({ id: t.id, project: t.project, reason: ttlDue ? 'bail expiré' : `mission détentrice ${m!.state}` });
          }
        }
        return { rows: due };
      }

      // workspace_tx updates
      if (s.startsWith('update workspace_tx set declared_scope = $2')) {
        const t = txs.get(params[0])!;
        t.declaredScope = JSON.parse(params[1]);
        t.state = 'open';
        t.writerClosedAt = null;
        t.candidateState = null;
        t.reviewVerdict = null;
        t.reviewState = null;
        t.reviewedBy = null;
        t.reviewedMissionId = null;
        t.reviewReason = null;
        t.reviewedAt = null;
        t.updatedAt = new Date();
        return { rows: [] };
      }
      if (s.startsWith('update workspace_tx set current_state = $2')) {
        const t = txs.get(params[0])!;
        t.currentState = params[1];
        t.updatedAt = new Date();
        return { rows: [] };
      }
      if (s.startsWith("update workspace_tx set state = 'open', writer_closed_at = null")) {
        const t = txs.get(params[0])!;
        t.state = 'open';
        t.writerClosedAt = null;
        t.candidateState = null;
        t.reviewVerdict = null;
        t.reviewState = null;
        t.reviewedBy = null;
        t.reviewedMissionId = null;
        t.reviewReason = null;
        t.reviewedAt = null;
        t.updatedAt = new Date();
        return { rows: [] };
      }
      if (s.startsWith("update workspace_tx set state = 'reviewing'")) {
        const t = txs.get(params[0])!;
        t.state = 'reviewing';
        t.currentState = params[1];
        t.candidateState = params[1];
        t.writerClosedAt = new Date();
        t.announcedVsWritten = JSON.parse(params[2]);
        t.reviewVerdict = null;
        t.reviewState = null;
        t.reviewedBy = null;
        t.reviewedMissionId = null;
        t.reviewReason = null;
        t.reviewedAt = null;
        t.updatedAt = new Date();
        return { rows: [] };
      }
      if (s.startsWith('update workspace_tx set state = $2, review_verdict = $3')) {
        const t = txs.get(params[0])!;
        t.state = params[1];
        t.reviewVerdict = params[2];
        t.reviewState = params[3];
        t.reviewedBy = params[4];
        t.reviewedMissionId = params[5];
        t.reviewReason = params[6];
        t.reviewedAt = new Date();
        t.updatedAt = new Date();
        return { rows: [] };
      }
      if (s.startsWith("update workspace_tx set state = 'committed'")) {
        const t = txs.get(params[0])!;
        t.state = 'committed';
        t.commitSha = params[1];
        t.commitTree = params[2];
        t.commitMessage = params[3];
        t.committedAt = new Date();
        t.updatedAt = new Date();
        return { rows: [] };
      }
      if (s.startsWith('update workspace_tx set state = $2, current_state = $3, rolled_back_at = now()')) {
        const t = txs.get(params[0])!;
        t.state = params[1];
        t.currentState = params[2];
        t.rolledBackAt = new Date();
        t.rollbackReason = params[3];
        t.updatedAt = new Date();
        return { rows: [] };
      }
      if (s.startsWith('update workspace_tx set promoted_at = now()')) {
        const t = txs.get(params[0])!;
        t.promotedAt = new Date();
        t.promotedBranch = params[1];
        t.promotedBy = params[2];
        t.promotedCommit = params[3];
        if (params[4]) t.pushedRemote = params[4];
        t.updatedAt = new Date();
        return { rows: [] };
      }

      // workspace_tx_op
      if (s.startsWith('insert into workspace_tx_op')) {
        const [txId, kind, actor, missionId, detail, beforeState, afterState] = params;
        ops.push({
          id: opSeq++,
          txId,
          kind,
          actor,
          missionId,
          detail: JSON.parse(detail),
          beforeState,
          afterState,
          createdAt: new Date(),
        });
        return { rows: [] };
      }
      if (s.startsWith('select detail from workspace_tx_op where tx_id = $1 and kind = \'write\'')) {
        return { rows: ops.filter((o) => o.txId === params[0] && o.kind === 'write').map((o) => ({ detail: o.detail })) };
      }
      if (s.includes('from workspace_tx_op where tx_id = $1 order by id desc')) {
        const found = ops.filter((o) => o.txId === params[0]).sort((a, b) => b.id - a.id).slice(0, params[1]);
        return { rows: found };
      }

      return { rows: [] };
    },
  };

  return pool as unknown as pg.Pool & { missions: Map<number, { id: number; state: string }>; txs: Map<number, TxRow> };
}

class InMemoryWs extends EventEmitter {
  readyState: 'open' | 'closed' = 'open';
  sent: any[] = [];
  sendText(text: string): boolean {
    if (this.readyState !== 'open') return false;
    this.sent.push(JSON.parse(text));
    this.emit('sent', JSON.parse(text));
    return true;
  }
  close() {
    this.readyState = 'closed';
    this.emit('close');
  }
  async rpc(id: number, method: string, params: Record<string, unknown>): Promise<any> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Timeout RPC ${method}`)), 3000);
      const onSent = (msg: any) => {
        if (msg.id === id) {
          clearTimeout(timer);
          this.off('sent', onSent);
          resolve(msg);
        }
      };
      this.on('sent', onSent);
      this.emit('message', JSON.stringify({ jsonrpc: '2.0', id, method, params }));
    });
  }
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctb-ws-tx-'));
const remoteDir = path.join(tmpDir, 'remote.git');
const appDir = path.join(tmpDir, 'app');
const outsideDir = path.join(tmpDir, 'outside');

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

let pool: ReturnType<typeof makeMemoryPool>;
let project: TxProject;

const coder1: TxCaller = { agent: 'coder-1', role: 'coder', missionId: 101 };
const coder2: TxCaller = { agent: 'coder-2', role: 'coder', missionId: 102 };
const reviewer1: TxCaller = { agent: 'reviewer-1', role: 'reviewer', missionId: 201 };
const maintainer1: TxCaller = { agent: 'maintainer-1', role: 'maintainer', missionId: 301 };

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

before(() => {
  fs.mkdirSync(outsideDir, { recursive: true });
  fs.writeFileSync(path.join(outsideDir, 'outside.txt'), 'secret-hors-projet\n');

  fs.mkdirSync(remoteDir, { recursive: true });
  execFileSync('git', ['init', '--bare', '-b', 'main', remoteDir], { env: gitEnv, stdio: 'ignore' });

  fs.mkdirSync(path.join(appDir, 'src'), { recursive: true });
  fs.mkdirSync(path.join(appDir, 'bench'), { recursive: true });
  fs.writeFileSync(path.join(appDir, 'src', 'app.js'), 'export const greeting = () => "hello v0";\n');
  fs.writeFileSync(
    path.join(appDir, 'src', 'app.test.js'),
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { greeting } from './app.js';\ntest('greeting', () => { assert.ok(greeting().startsWith('hello')); });\n",
  );
  fs.writeFileSync(path.join(appDir, 'README.md'), '# Demo\n');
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

  pool = makeMemoryPool({ id: 1, name: 'ws-demo', dir: appDir });
  pool.missions.set(101, { id: 101, state: 'running' });
  pool.missions.set(102, { id: 102, state: 'running' });
  pool.missions.set(201, { id: 201, state: 'running' });
  pool.missions.set(301, { id: 301, state: 'running' });
  project = { id: 1, name: 'ws-demo', contract: makeContract(), pool };
});

after(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('cycle complet : exclusion séquentielle, MVCC concurrent, sécurité proxy, review distincte, commit tree(HEAD)===S1, promotion fast-forward, rollback + archivage, gardien et JSON-RPC', async () => {
  // 1. Vérification du registre MCP selon les rôles
  const makeMission = (id: number, role: 'coder' | 'reviewer' | 'maintainer', agent: string) => ({
    id,
    role,
    projectId: 1,
    project: 'ws-demo',
    productId: null,
    product: null,
    unitId: null,
    unit: null,
    objective: 'obj',
    limits: [],
    agent,
    state: 'running' as const,
    createdBy: null,
    createdAt: new Date(),
    startedAt: null,
    lastSeenAt: null,
    expiresAt: null,
    endedAt: null,
    result: null,
    stoppedBy: null,
  });

  const coderTools = Object.keys((buildServer({} as any, { mode: 'mission', mission: makeMission(101, 'coder', 'coder-1') }) as any)._registeredTools);
  const reviewerTools = Object.keys((buildServer({} as any, { mode: 'mission', mission: makeMission(201, 'reviewer', 'reviewer-1') }) as any)._registeredTools);
  const maintainerTools = Object.keys((buildServer({} as any, { mode: 'mission', mission: makeMission(301, 'maintainer', 'maintainer-1') }) as any)._registeredTools);

  assert.ok(coderTools.includes('tx_open') && coderTools.includes('tx_scope') && coderTools.includes('tx_finish') && coderTools.includes('tx_commit'));
  assert.ok(!coderTools.some((t) => t.startsWith('ws_')) && !coderTools.includes('tx_review') && !coderTools.includes('tx_promote') && !coderTools.includes('product_baseline'));
  assert.ok(reviewerTools.includes('tx_status') && reviewerTools.includes('tx_review'));
  assert.ok(!reviewerTools.some((t) => t.startsWith('ws_')) && !reviewerTools.includes('tx_open') && !reviewerTools.includes('tx_commit') && !reviewerTools.includes('tx_promote'));
  assert.ok(maintainerTools.includes('tx_promote') && maintainerTools.includes('tx_sync') && maintainerTools.includes('tx_rollback') && maintainerTools.includes('tx_status'));
  assert.ok(!maintainerTools.some((t) => t.startsWith('ws_')));

  // 2. Ouverture T1 par coder-1 + exclusion séquentielle de coder-2 + refus reviewer
  const t1 = await openTransaction(project, coder1, { taskRef: 'TASK-1', scope: ['src/app.js', 'src/new-feature.js'] });
  assert.equal(t1.state, 'open');
  assert.equal(t1.baseBranch, 'trunk');
  const S0 = t1.baseState;

  await assert.rejects(() => openTransaction(project, coder2, { taskRef: 'TASK-2' }), /déjà active.*coder-1/);
  await assert.rejects(() => openTransaction(project, reviewer1, { taskRef: 'TASK-R' }), /refusé pour le rôle reviewer/);

  // 3. coder-1 édite, écrit un nouveau fichier dans la portée et exécute ws_exec
  const editRes = await wsEdit(project, coder1, { path: 'src/app.js', oldText: 'hello v0', newText: 'hello v1' });
  assert.notEqual(editRes.state, S0);
  const writeRes = await wsWrite(project, coder1, { path: 'src/new-feature.js', content: 'export const feature = 42;\n' });
  assert.notEqual(writeRes.state, editRes.state);

  // Environnement assaini + rédaction des secrets dans ws_exec
  process.env.CTB_TEST_SECRET_LEAK = 'MUST_NOT_LEAK';
  const execEnv = await wsExec(project, coder1, {
    command: 'node',
    args: ['-e', 'console.log(JSON.stringify({ ctb: process.env.CTB_TEST_SECRET_LEAK ?? null, pg: process.env.PGHOST ?? null }))'],
  });
  delete process.env.CTB_TEST_SECRET_LEAK;
  assert.equal(execEnv.exitCode, 0);
  assert.deepEqual(JSON.parse(execEnv.stdout.trim()), { ctb: null, pg: null });

  const execTest = await wsExec(project, coder1, { command: 'node --test src/app.test.js' });
  assert.equal(execTest.exitCode, 0);
  const S1 = execTest.state;

  // 4. Lecteur concurrent sur état nommé immuable S0 (MVCC) pendant que T1 a modifié le disque
  const readS0 = await wsRead(project, { path: 'src/app.js', state: S0 });
  assert.equal(readS0.origin, 'state');
  assert.equal(readS0.content, 'export const greeting = () => "hello v0";\n');
  const readWorking = await wsRead(project, { path: 'src/app.js' });
  assert.equal(readWorking.content, 'export const greeting = () => "hello v1";\n');
  const listS0 = await wsList(project, { state: S0 });
  assert.ok(!listS0.items.some((i) => i.path === 'src/new-feature.js'));
  const grepS0 = await wsGrep(project, { pattern: 'hello v0', state: S0 });
  assert.equal(grepS0.matches.length, 1);

  // Refus strict des écritures pour reviewer et non-détenteur coder-2 ; ws_exec du reviewer tourne en vue OS :ro
  await assert.rejects(() => wsEdit(project, reviewer1, { path: 'src/app.js', oldText: 'v1', newText: 'v2' }), /refusé pour le rôle reviewer/);
  await assert.rejects(() => wsWrite(project, reviewer1, { path: 'src/x.js', content: 'x' }), /refusé pour le rôle reviewer/);
  await assert.rejects(() => wsDelete(project, reviewer1, { path: 'src/app.js' }), /refusé pour le rôle reviewer/);
  const revExecRo = await wsExec(project, reviewer1, { command: 'touch should-not-write.txt' });
  assert.equal(revExecRo.mode, 'readonly');
  assert.notEqual(revExecRo.exitCode, 0);
  await assert.rejects(() => wsEdit(project, coder2, { path: 'src/app.js', oldText: 'v1', newText: 'v2' }), /détenue par coder-1/);

  // 5. Frontières de sécurité proxy : traversée, .git, symlink, secrets, garde-fous shell
  fs.symlinkSync(path.join(outsideDir, 'outside.txt'), path.join(appDir, 'escape-link.txt'));
  await assert.rejects(() => wsRead(project, { path: '../outside/outside.txt' }), /Traversée/);
  await assert.rejects(() => wsRead(project, { path: '.git/config' }), /\.git/);
  await assert.rejects(() => wsRead(project, { path: 'escape-link.txt' }), /Lien symbolique/);
  await assert.rejects(() => wsRead(project, { path: 'bench/secrets.json' }), /secrets/);
  await assert.rejects(() => wsWrite(project, coder1, { path: 'bench/secrets.json', content: '{}' }), /secrets/);
  await assert.rejects(() => wsExec(project, coder1, { command: 'git commit -m bypass' }), /mutation directe de Git/);
  await assert.rejects(() => wsExec(project, coder1, { command: 'cat .git/config' }), /\.git/);
  await assert.rejects(() => wsExec(project, coder1, { command: 'cat bench/secrets.json' }), /secrets/);
  fs.unlinkSync(path.join(appDir, 'escape-link.txt'));

  // 6. tx_finish -> écriture close, bilan annoncé vs écrit, refus auto-relecture, cycle changes_required -> S1' -> accept
  const finished1 = await finishTransaction(project, coder1, { summary: 'Première passe T1' });
  assert.equal(finished1.state, 'reviewing');
  assert.equal(finished1.candidateState, S1);
  assert.deepEqual(finished1.announcedVsWritten?.inScope, ['src/app.js', 'src/new-feature.js']);
  assert.deepEqual(finished1.announcedVsWritten?.outOfScope, []);
  assert.deepEqual(finished1.announcedVsWritten?.untracked, ['src/new-feature.js']);

  // Écriture refusée pendant reviewing
  await assert.rejects(() => wsEdit(project, coder1, { path: 'src/app.js', oldText: 'v1', newText: 'v2' }), /est close \(état reviewing\)/);
  // Auto-relecture interdite
  await assert.rejects(() => reviewTransaction(project, coder1, { verdict: 'accept', state: S1, reason: 'ok' }), /refusé pour le rôle coder/);
  await assert.rejects(
    () => reviewTransaction(project, { agent: 'coder-1', role: 'operator', missionId: null }, { verdict: 'accept', state: S1, reason: 'ok' }),
    /auto-relecture interdite/,
  );

  // Reviewer inspecte le diff S0 -> S1 et demande une correction
  const diff1 = await wsDiff(project, { fromState: S0, toState: S1 });
  assert.equal(diff1.changed, true);
  assert.deepEqual(diff1.summary.modified, ['src/app.js']);
  assert.deepEqual(diff1.summary.added, ['src/new-feature.js']);

  const revChanges = await reviewTransaction(project, reviewer1, { verdict: 'changes_required', state: S1, reason: 'Passer à v2' });
  assert.equal(revChanges.state, 'changes_required');

  // coder-1 reprend l'édition (rouvre la tx) puis clôt à nouveau -> S1'
  const edit2 = await wsEdit(project, coder1, { path: 'src/app.js', oldText: 'hello v1', newText: 'hello v2' });
  const S1Prime = edit2.state;
  const finished2 = await finishTransaction(project, coder1, { summary: 'Passe finale T1' });
  assert.equal(finished2.candidateState, S1Prime);

  // Relecture d'un état obsolète S1 refusée ; acceptation de S1' réussit
  await assert.rejects(() => reviewTransaction(project, reviewer1, { verdict: 'accept', state: S1, reason: 'stale' }), /différent de l'état candidat/);
  const accepted = await reviewTransaction(project, reviewer1, { verdict: 'accept', state: S1Prime, reason: 'Conforme et tests verts' });
  assert.equal(accepted.state, 'accepted');

  // 7. Garde untracked stricte sur tx_commit (artefact hors contract.sources non créé via ws_write)
  fs.writeFileSync(path.join(appDir, 'stray-artifact.log'), 'leftover\n');
  await assert.rejects(() => commitTransaction(project, coder1, { message: 'T1' }), /stray-artifact\.log/);
  fs.unlinkSync(path.join(appDir, 'stray-artifact.log'));

  // Commit atomique sur trunk + vérification tree(HEAD) === S1' + message/auteur propres (sans trailers d'outil/agent)
  const committed = await commitTransaction(project, coder1, { message: 'feat: greeting v2 and new feature' });
  assert.equal(committed.state, 'committed');
  assert.equal(committed.treeMatchesCandidate, true);
  assert.equal(committed.commit?.tree, S1Prime);
  const { repo } = await layoutOf(project.contract);
  const headCommit = git(appDir, 'rev-parse', 'HEAD');
  assert.equal(committed.commit?.sha, headCommit);
  assert.equal((await commitWorkspaceState(project.contract, repo!, headCommit)).state, S1Prime);
  assert.equal(git(appDir, 'log', '-1', '--format=%B', headCommit), 'feat: greeting v2 and new feature');
  assert.equal(git(appDir, 'log', '-1', '--format=%an <%ae>', headCommit), 'Repo Owner <owner@example.com>');
  assert.equal(git(appDir, 'log', '-1', '--format=%cn <%ce>', headCommit), 'Repo Owner <owner@example.com>');
  const repoView = await observeRepository(appDir);
  assert.equal(repoView.repository && repoView.clean, true);

  // 8. Promotion fast-forward vers main + push vers remote.git (interdite à coder/reviewer, refusée sur snapshot non commité)
  await assert.rejects(() => promoteTransaction(project, coder1, { state: S1Prime }), /refusé pour le rôle coder/);
  await assert.rejects(() => promoteTransaction(project, reviewer1, { state: S1Prime }), /refusé pour le rôle reviewer/);
  await assert.rejects(() => promoteTransaction(project, maintainer1, { state: S1 }), /aucun commit attesté sur trunk/);

  const promoted = await promoteTransaction(project, maintainer1, { state: S1Prime, targetBranch: 'main', remote: 'origin', push: true });
  assert.equal(promoted.fastForward, true);
  assert.equal(promoted.commit, headCommit);
  assert.equal(git(appDir, 'rev-parse', 'refs/heads/main'), headCommit);
  assert.equal(git(remoteDir, 'rev-parse', 'refs/heads/main'), headCommit);
  assert.deepEqual(promoted.pushedRefs, ['main']);

  // 9. Seconde transaction T2 -> édition sale + fichier non suivi -> tx_rollback restaure S1' tout en gardant S2 archivé
  const t2 = await openTransaction(project, coder2, { taskRef: 'TASK-2', scope: ['src/app.js'] });
  assert.equal(t2.baseState, S1Prime);
  await wsEdit(project, coder2, { path: 'src/app.js', oldText: 'hello v2', newText: 'broken edit' });
  // Un fichier hors de la portée déclarée est refusé dès l'écriture (et non plus seulement au commit, après la relecture).
  await assert.rejects(() => wsWrite(project, coder2, { path: 'src/dirty.js', content: 'export const broken = true;\n' }), /hors de la portée déclarée/);
  const widened = await extendTransactionScope(project, coder2, { scope: ['src/dirty.js'] });
  assert.deepEqual(widened.declaredScope, ['src/app.js', 'src/dirty.js']);
  assert.equal(widened.operations?.some((op) => op.kind === 'scope'), true);
  await assert.rejects(() => extendTransactionScope(project, coder2, { scope: ['src/dirty.js'] }), /aucun changement de portée/);
  await assert.rejects(() => extendTransactionScope(project, coder1, { scope: ['src/x.js'] }), /détenue par/);
  const dirtyWrite = await wsWrite(project, coder2, { path: 'src/dirty.js', content: 'export const broken = true;\n' });
  const S2 = dirtyWrite.state;
  // Un fichier hors contract.sources mais dans la portée déclarée (ex. doc, test, config) est désormais admis dans S1.
  await extendTransactionScope(project, coder2, { scope: ['notes.txt'] });
  const noteWrite = await wsWrite(project, coder2, { path: 'notes.txt', content: 'x\n' });
  assert.notEqual(noteWrite.state, S2);
  await wsDelete(project, coder2, { path: 'notes.txt' });

  const rolled = await rollbackTransaction(project, coder2, { reason: 'approche abandonnée' });
  assert.equal(rolled.state, 'rolled_back');
  assert.equal(rolled.archivedState, S2);
  assert.equal(rolled.restoredState, S1Prime);
  assert.equal(fs.existsSync(path.join(appDir, 'src', 'dirty.js')), false);
  assert.equal((await wsRead(project, { path: 'src/app.js' })).content, 'export const greeting = () => "hello v2";\n');
  // S2 reste archivé dans source_state et refs/ctb/states/ws-demo
  const archivedDirty = await wsRead(project, { path: 'src/dirty.js', state: S2 });
  assert.equal(archivedDirty.content, 'export const broken = true;\n');
  assert.ok(git(appDir, 'rev-parse', stateRef('ws-demo')).length >= 40);

  // 10. Gardien keep() : mission stopped en open => rollback ; mission stopped en reviewing => intacte ; bail expiré => rollback
  pool.missions.set(401, { id: 401, state: 'running' });
  const tempOpenCaller: TxCaller = { agent: 'coder-temp-1', role: 'coder', missionId: 401 };
  const t3 = await openTransaction(project, tempOpenCaller, { taskRef: 'TASK-3' });
  await wsEdit(project, tempOpenCaller, { path: 'src/app.js', oldText: 'v2', newText: 'temp-open' });
  pool.missions.set(401, { id: 401, state: 'stopped' });

  const benchView = { shared: { pool } as any, projects: new Map([['ws-demo', { ...project, sessions: new Map() } as any]]) };
  const kept1 = await keep(benchView, 0);
  assert.ok(kept1.expiredTransactions.includes(t3.id));
  assert.equal((await transactionStatus(project, t3.id)).transaction?.state, 'expired');
  assert.equal((await wsRead(project, { path: 'src/app.js' })).content, 'export const greeting = () => "hello v2";\n');

  pool.missions.set(402, { id: 402, state: 'running' });
  const tempRevCaller: TxCaller = { agent: 'coder-temp-2', role: 'coder', missionId: 402 };
  const t4 = await openTransaction(project, tempRevCaller, { taskRef: 'TASK-4', scope: ['src/app.js'] });
  await wsEdit(project, tempRevCaller, { path: 'src/app.js', oldText: 'v2', newText: 'temp-review' });
  await finishTransaction(project, tempRevCaller);
  pool.missions.set(402, { id: 402, state: 'stopped' });

  const kept2 = await keep(benchView, 0);
  assert.ok(!kept2.expiredTransactions.includes(t4.id), 'une transaction en reviewing ne doit pas être annulée par la fin de la mission coder');
  assert.equal((await transactionStatus(project, t4.id)).transaction?.state, 'reviewing');

  // Expiration TTL explicite sur T4 -> rollback propre
  pool.txs.get(t4.id)!.expiresAt = new Date(Date.now() - 1000);
  const kept3 = await keep(benchView, 0);
  assert.ok(kept3.expiredTransactions.includes(t4.id));
  assert.equal((await transactionStatus(project, t4.id)).transaction?.state, 'expired');

  // 11. Exposition uplink JSON-RPC (ctb-jsonrpc/1) : tx.status, tx.list, source.read(state), source.diff(fromState, toState)
  const conn = new InMemoryWs();
  const db = { pool, rulesOf: async () => ({}) } as unknown as ApiDb;
  const session = new JsonRpcSession(conn as unknown as WsConnection, {
    db,
    token: { id: 1, label: 'uplink-test', scopes: ['bench:read', 'sources:read', 'events:read'], revokedAt: null },
    pollMs: 50,
  });
  try {
    const info = await conn.rpc(1, 'session.info', {});
    assert.ok(info.result.methods.some((m: any) => m.name === 'tx.status'));
    assert.ok(info.result.methods.some((m: any) => m.name === 'tx.list'));

    const statusRpc = await conn.rpc(2, 'tx.status', { project: 'ws-demo', tx: t1.id });
    assert.equal(statusRpc.error, undefined);
    assert.equal(statusRpc.result.transaction.id, t1.id);
    assert.equal(statusRpc.result.transaction.state, 'committed');
    assert.deepEqual(statusRpc.result.transaction.announcedVsWritten.inScope, ['src/app.js', 'src/new-feature.js']);

    const listRpc = await conn.rpc(3, 'tx.list', { project: 'ws-demo', limit: 10 });
    assert.equal(listRpc.error, undefined);
    assert.ok(listRpc.result.items.length >= 4);

    const readRpc = await conn.rpc(4, 'source.read', { project: 'ws-demo', path: 'src/app.js', state: S0 });
    assert.equal(readRpc.error, undefined);
    assert.equal(readRpc.result.origin, 'state');
    assert.equal(readRpc.result.state, S0);
    assert.equal(readRpc.result.content, 'export const greeting = () => "hello v0";\n');

    const diffRpc = await conn.rpc(5, 'source.diff', { project: 'ws-demo', path: 'src/app.js', fromState: S0, toState: S1Prime });
    assert.equal(diffRpc.error, undefined);
    assert.equal(diffRpc.result.mode, 'states');
    assert.equal(diffRpc.result.changed, true);
    assert.equal(diffRpc.result.comparisons[0].before, 'export const greeting = () => "hello v0";\n');
    assert.equal(diffRpc.result.comparisons[0].after, 'export const greeting = () => "hello v2";\n');
  } finally {
    session.stop();
    conn.close();
  }

  // 12. Refus d'une promotion non fast-forward (si main diverge de trunk)
  const treeHash = git(appDir, 'rev-parse', 'HEAD^{tree}');
  const divergent = git(appDir, 'commit-tree', treeHash, '-m', 'divergent commit on main');
  git(appDir, 'update-ref', 'refs/heads/main', divergent);
  await assert.rejects(() => promoteTransaction(project, maintainer1, { state: S1Prime, targetBranch: 'main' }), /non fast-forward/);
});
