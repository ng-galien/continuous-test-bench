import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type pg from 'pg';
import type { TokenStore } from '../src/api/auth.ts';
import type { ApiDb } from '../src/api/db.ts';
import { routes } from '../src/api/routes.ts';
import { apiServer } from '../src/api/server.ts';
import type { Contract } from '../src/config.ts';
import { keep } from '../src/mission-tools.ts';
import { tokenHash, type Mission } from '../src/missions.ts';
import { observeRepository } from '../src/repository.ts';
import { commitWorkspaceState, layoutOf } from '../src/states.ts';
import { wsShellExec } from '../src/workspace-shell.ts';
import { attachWorkspace, runRemoteShell } from '../src/workspace-sync.ts';
import {
  activeTxStates,
  commitTransaction,
  finishTransaction,
  openTransaction,
  reviewTransaction,
  rollbackTransaction,
  writableTxStates,
  type TxCaller,
  type TxOpRow,
  type TxProject,
  type TxRow,
} from '../src/workspace-tx.ts';
import { listActiveViews, removeReadOnlyDir, viewClose, viewOpen } from '../src/workspace-views.ts';

/** Store SQL en mémoire couvrant workspace_tx, workspace_tx_op, source_state, mission, mission_token et project. */
function makeMemoryPool(projectInfo: { id: number; name: string; dir: string }) {
  let txSeq = 1;
  let opSeq = 1;
  const states = new Map<string, any>();
  const txs = new Map<number, TxRow>();
  const ops: TxOpRow[] = [];
  const missions = new Map<number, Mission>();
  const missionTokens = new Map<string, { mission_id: number; revoked_at: Date | null }>();

  const registerMission = (m: Mission, rawToken: string) => {
    missions.set(m.id, m);
    missionTokens.set(tokenHash(rawToken), { mission_id: m.id, revoked_at: null });
  };

  const pool = {
    missions,
    missionTokens,
    txs,
    registerMission,
    query: async (sql: string, params: any[] = []) => {
      const s = sql.replace(/\s+/g, ' ').trim();

      if (s.includes("to_regclass('public.workspace_tx')")) return { rows: [{ ready: true }] };
      if (s.includes("to_regclass('public.mission')")) return { rows: [{ ready: true }] };

      if (s.startsWith('select id, name, dir from project where name = $1')) {
        return { rows: params[0] === projectInfo.name ? [projectInfo] : [] };
      }

      // mission_token & mission
      if (s.startsWith('select mission_id, revoked_at from mission_token where hash = $1')) {
        const hit = missionTokens.get(params[0]);
        return { rows: hit ? [hit] : [] };
      }
      if (s.includes('from mission m') && s.includes('where m.id = $1')) {
        const m = missions.get(params[0]);
        return { rows: m ? [{ ...m }] : [] };
      }
      if (s.startsWith('update mission set last_seen_at = now()')) {
        const m = missions.get(params[0]);
        if (m && (m.state === 'created' || m.state === 'running')) {
          m.lastSeenAt = new Date();
          if (!m.startedAt) m.startedAt = m.lastSeenAt;
          m.state = 'running';
          return { rows: [{ started: false }] };
        }
        return { rows: [] };
      }
      if (s.startsWith('select id from mission where state in')) {
        const expired = [...missions.values()]
          .filter((m) => (m.state === 'created' || m.state === 'running') && m.expiresAt && m.expiresAt.getTime() <= Date.now())
          .map((m) => ({ id: m.id }));
        return { rows: expired };
      }
      if (s.startsWith('select id from mission where id = any($1) and state not in')) {
        const ids = new Set<number>(params[0] ?? []);
        const rows = [...missions.values()]
          .filter((m) => ids.has(m.id) && m.state !== 'created' && m.state !== 'running')
          .map((m) => ({ id: m.id }));
        return { rows };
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
      if (s.startsWith('select state from source_state where project_id = $1 order by first_seen_at desc limit 1')) {
        const list = [...states.values()]
          .filter((r) => r.project_id === params[0])
          .sort((a, b) => b.first_seen_at.getTime() - a.first_seen_at.getTime());
        return { rows: list[0] ? [{ state: list[0].state }] : [] };
      }

      // loop_event
      if (s.startsWith('insert into loop_event')) return { rows: [{ id: 1 }] };

      // workspace_tx
      if (s.startsWith('insert into workspace_tx (')) {
        const [projectId, taskRef, declaredScope, baseState, baseCommit, baseBranch, holderAgent, holderMissionId, ttlMs] = params;
        const active = [...txs.values()].find((t) => t.projectId === projectId && activeTxStates.includes(t.state));
        if (active) {
          const err: any = new Error('duplicate active tx');
          err.code = '23505';
          throw err;
        }
        const id = txSeq++;
        const now = new Date();
        txs.set(id, {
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
        });
        return { rows: [{ id }] };
      }

      if (s.includes('from workspace_tx t') && s.includes('where t.id = $1')) {
        const tx = txs.get(params[0]);
        return { rows: tx ? [{ ...tx }] : [] };
      }
      if (s.includes('from workspace_tx t') && s.includes('where t.project_id = $1 and t.state = any($2)')) {
        const [projectId, wanted] = params;
        const tx = [...txs.values()].find((t) => t.projectId === projectId && wanted.includes(t.state));
        return { rows: tx ? [{ ...tx }] : [] };
      }
      if (s.startsWith('select t.id, p.name as project, case when t.expires_at')) {
        const now = Date.now();
        const due: { id: number; project: string; reason: string }[] = [];
        for (const t of txs.values()) {
          const expiredByTtl = activeTxStates.includes(t.state) && t.expiresAt && t.expiresAt.getTime() <= now;
          const m = t.holderMissionId ? missions.get(t.holderMissionId) : undefined;
          const expiredByMission = writableTxStates.includes(t.state) && m && (m.state === 'stopped' || m.state === 'expired');
          if (expiredByTtl || expiredByMission) {
            due.push({ id: t.id, project: t.project, reason: expiredByTtl ? 'bail expiré' : `mission détentrice ${m!.state}` });
          }
        }
        return { rows: due };
      }

      if (s.startsWith('update workspace_tx set current_state = $2')) {
        const tx = txs.get(params[0])!;
        tx.currentState = params[1];
        tx.updatedAt = new Date();
        return { rows: [] };
      }
      if (s.startsWith("update workspace_tx set state = 'open'")) {
        const tx = txs.get(params[0])!;
        tx.state = 'open';
        tx.writerClosedAt = null;
        tx.candidateState = null;
        tx.reviewVerdict = null;
        tx.reviewState = null;
        tx.reviewedBy = null;
        tx.reviewedMissionId = null;
        tx.reviewReason = null;
        tx.reviewedAt = null;
        tx.updatedAt = new Date();
        return { rows: [] };
      }
      if (s.startsWith("update workspace_tx set state = 'reviewing'")) {
        const tx = txs.get(params[0])!;
        tx.state = 'reviewing';
        tx.currentState = params[1];
        tx.candidateState = params[1];
        tx.writerClosedAt = new Date();
        tx.announcedVsWritten = JSON.parse(params[2]);
        tx.updatedAt = new Date();
        return { rows: [] };
      }
      if (s.startsWith('update workspace_tx set state = $2, review_verdict = $3')) {
        const tx = txs.get(params[0])!;
        tx.state = params[1];
        tx.reviewVerdict = params[2];
        tx.reviewState = params[3];
        tx.reviewedBy = params[4];
        tx.reviewedMissionId = params[5];
        tx.reviewReason = params[6];
        tx.reviewedAt = new Date();
        tx.updatedAt = new Date();
        return { rows: [] };
      }
      if (s.startsWith("update workspace_tx set state = 'committed'")) {
        const tx = txs.get(params[0])!;
        tx.state = 'committed';
        tx.commitSha = params[1];
        tx.commitTree = params[2];
        tx.commitMessage = params[3];
        tx.committedAt = new Date();
        tx.updatedAt = new Date();
        return { rows: [] };
      }
      if (s.startsWith('update workspace_tx set state = $2, current_state = $3, rolled_back_at = now()')) {
        const tx = txs.get(params[0])!;
        tx.state = params[1];
        tx.currentState = params[2];
        tx.rolledBackAt = new Date();
        tx.rollbackReason = params[3];
        tx.updatedAt = new Date();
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
      if (s.includes('from workspace_tx_op where tx_id = $1 order by id desc limit $2')) {
        const [txId, limit] = params;
        return { rows: ops.filter((o) => o.txId === txId).slice(-limit).reverse() };
      }
      if (s.startsWith("select detail from workspace_tx_op where tx_id = $1 and kind = 'write'")) {
        return { rows: ops.filter((o) => o.txId === params[0] && o.kind === 'write').map((o) => ({ detail: o.detail })) };
      }

      throw new Error(`Requête SQL non gérée dans le store mémoire : ${s}`);
    },
  };

  return pool as unknown as pg.Pool & {
    missions: Map<number, Mission>;
    txs: Map<number, TxRow>;
    registerMission: (m: Mission, rawToken: string) => void;
  };
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctb-ws-posix-'));
const appDir = path.join(tmpDir, 'app');
const viewsDir = path.join(tmpDir, 'views');
const coderLocalDir = path.join(tmpDir, 'coder-local');
const reviewerLocalDir = path.join(tmpDir, 'reviewer-local');

const gitEnv: NodeJS.ProcessEnv = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Repo Owner',
  GIT_AUTHOR_EMAIL: 'owner@example.com',
  GIT_COMMITTER_NAME: 'Repo Owner',
  GIT_COMMITTER_EMAIL: 'owner@example.com',
  LC_ALL: 'C',
};
for (const k of Object.keys(gitEnv)) if (k.startsWith('GIT_') && !k.startsWith('GIT_AUTHOR') && !k.startsWith('GIT_COMMITTER')) delete gitEnv[k];
const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { env: gitEnv, encoding: 'utf8' }).trim();

const coderToken = 'ctbm_coder_token_posix_v2_test_0001';
const reviewerToken = 'ctbm_reviewer_token_posix_v2_test_0002';

let pool: ReturnType<typeof makeMemoryPool>;
let project: TxProject;
let server: http.Server;
let apiBaseUrl = '';

const coderMission: Mission = {
  id: 501,
  role: 'coder',
  projectId: 1,
  project: 'posix-demo',
  productId: null,
  product: null,
  unitId: null,
  unit: null,
  objective: 'Coder mission',
  limits: [],
  agent: 'coder-posix',
  state: 'running',
  createdBy: 'test',
  createdAt: new Date(),
  startedAt: new Date(),
  lastSeenAt: new Date(),
  expiresAt: null,
  endedAt: null,
  result: null,
  stoppedBy: null,
};

const reviewerMission: Mission = {
  ...coderMission,
  id: 502,
  role: 'reviewer',
  objective: 'Reviewer mission',
  agent: 'reviewer-posix',
};

const coderCaller: TxCaller = { agent: coderMission.agent, role: 'coder', missionId: coderMission.id };
const reviewerCaller: TxCaller = { agent: reviewerMission.agent, role: 'reviewer', missionId: reviewerMission.id };

function makeContract(): Contract {
  return {
    name: 'posix-demo',
    dir: appDir,
    file: path.join(appDir, 'bench', 'contract.json'),
    baseUrl: 'http://127.0.0.1:4598',
    health: '/health',
    traces: { protocol: 'otlp-http-json', propagation: 'w3c-traceparent' },
    coverage: {},
    sources: [{ dir: 'posix-demo/src', side: 'server' }],
    rules: path.join(appDir, 'bench', 'rules.json'),
    invariants: path.join(appDir, 'bench', 'invariants.json'),
    secrets: path.join(appDir, 'bench', 'secrets.json'),
  };
}

before(async () => {
  fs.mkdirSync(path.join(appDir, 'src'), { recursive: true });
  fs.mkdirSync(path.join(appDir, 'bench'), { recursive: true });
  fs.writeFileSync(path.join(appDir, 'src', 'app.js'), 'export const greeting = () => "hello v0";\n');
  fs.writeFileSync(
    path.join(appDir, 'bench', 'contract.json'),
    JSON.stringify(
      {
        version: 1,
        name: 'posix-demo',
        baseUrl: 'http://127.0.0.1:4598',
        health: '/health',
        traces: { protocol: 'otlp-http-json', propagation: 'w3c-traceparent' },
        coverage: {},
        sources: [{ dir: 'src', side: 'server' }],
        rules: 'bench/rules.json',
        invariants: 'bench/invariants.json',
        secrets: 'bench/secrets.json',
      },
      null,
      2,
    ),
  );
  fs.writeFileSync(path.join(appDir, 'bench', 'rules.json'), JSON.stringify({ version: 1, volatile: [], budgets: { requests: { ratio: 1, absolute: 1 }, latencyMs: { ratio: 1, absolute: 100 }, pageHeight: { ratio: 1, absolute: 100 } } }));
  fs.writeFileSync(path.join(appDir, 'bench', 'invariants.json'), JSON.stringify({ version: 1, consoleErrors: { max: 0 }, failedRequests: { minStatus: 500 }, requestsPerStep: { max: 20 }, latencyPerStepMs: { max: 5000 } }));
  fs.writeFileSync(path.join(appDir, 'bench', 'secrets.json'), JSON.stringify({ api_key: 'TOP_SECRET_VALUE_4242' }));
  fs.writeFileSync(path.join(appDir, '.gitignore'), 'bench/secrets.json\n');

  execFileSync('git', ['init', '-b', 'trunk', appDir], { env: gitEnv, stdio: 'ignore' });
  git(appDir, 'config', 'user.name', 'Repo Owner');
  git(appDir, 'config', 'user.email', 'owner@example.com');
  git(appDir, 'add', '.');
  git(appDir, 'commit', '-m', 'initial commit');
  git(appDir, 'branch', 'main', 'trunk');

  pool = makeMemoryPool({ id: 1, name: 'posix-demo', dir: appDir });
  pool.registerMission({ ...coderMission }, coderToken);
  pool.registerMission({ ...reviewerMission }, reviewerToken);
  project = { id: 1, name: 'posix-demo', contract: makeContract(), pool };

  const db = { pool, writer: pool, rulesOf: async () => ({}) } as unknown as ApiDb;
  const tokens: TokenStore = { byHash: async () => undefined, activeCount: async () => 0 };
  server = apiServer(routes({ pollMs: 100 }), db, tokens);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as AddressInfo;
  apiBaseUrl = `http://127.0.0.1:${addr.port}`;
});

after(async () => {
  for (const v of listActiveViews()) await viewClose(v.viewId).catch(() => {});
  await new Promise<void>((resolve) => server.close(() => resolve()));
  removeReadOnlyDir(reviewerLocalDir);
  removeReadOnlyDir(viewsDir);
  removeReadOnlyDir(tmpDir);
});

test('1. Vue OS :ro : reviewer lit S0 par grep et python3 open() pendant mutation concurrente, toute écriture échoue EACCES/PermissionError, keep() nettoie à la fin de mission', async () => {
  const tx = await openTransaction(project, coderCaller, { taskRef: 'POSIX-1', scope: ['src'] });
  const S0 = tx.baseState;

  // Le coder modifie /workspace sur disque
  fs.writeFileSync(path.join(appDir, 'src', 'app.js'), 'export const greeting = () => "hello mutated";\n');

  // Vue OS :ro explicite sur S0 rattachée à la mission reviewer (zéro git worktree)
  const view = await viewOpen(project, { state: S0, missionId: reviewerMission.id, baseDir: viewsDir });
  assert.ok(fs.existsSync(view.path));
  assert.equal(fs.existsSync(path.join(view.path, '.git')), false);
  assert.equal(fs.existsSync(path.join(view.path, 'bench', 'secrets.json')), false);
  assert.equal(fs.readFileSync(path.join(view.path, 'src', 'app.js'), 'utf8'), 'export const greeting = () => "hello v0";\n');

  // Reviewer exécute grep et python3 open(..., 'r') sur S0 via le vrai proxy shell -> succès MVCC
  const grepRes = await wsShellExec(project, reviewerCaller, {
    state: S0,
    command: 'grep -n "hello v0" src/app.js',
    viewsBaseDir: viewsDir,
  });
  assert.equal(grepRes.mode, 'readonly');
  assert.equal(grepRes.exitCode, 0);
  assert.match(grepRes.stdout, /1:export const greeting = \(\) => "hello v0";/);

  const pyRead = await wsShellExec(project, reviewerCaller, {
    state: S0,
    command: `python3 -c "print(open('src/app.js').read().strip())"`,
    viewsBaseDir: viewsDir,
  });
  assert.equal(pyRead.exitCode, 0);
  assert.equal(pyRead.stdout.trim(), 'export const greeting = () => "hello v0";');

  // Toute tentative d'écriture (python3 open(..., 'w'), touch) échoue au niveau OS (PermissionError / EACCES)
  const pyWrite = await wsShellExec(project, reviewerCaller, {
    state: S0,
    command: `python3 -c "open('src/app.js', 'w').write('hacked')"`,
    viewsBaseDir: viewsDir,
  });
  assert.notEqual(pyWrite.exitCode, 0);
  assert.match(pyWrite.stderr, /PermissionError|Permission denied|Read-only/i);

  const touchWrite = await wsShellExec(project, reviewerCaller, {
    state: S0,
    command: 'touch forbidden.txt',
    viewsBaseDir: viewsDir,
  });
  assert.notEqual(touchWrite.exitCode, 0);

  // Vérification que keep() nettoie automatiquement les vues quand la mission reviewer s'arrête
  const savedState = pool.missions.get(reviewerMission.id)!.state;
  pool.missions.get(reviewerMission.id)!.state = 'stopped';
  const benchView = { shared: { pool } as any, projects: new Map([['posix-demo', { ...project, sessions: new Map() } as any]]) };
  const kept = await keep(benchView, 0);
  assert.ok(kept.closedViews.includes(view.viewId));
  assert.equal(fs.existsSync(view.path), false);
  pool.missions.get(reviewerMission.id)!.state = savedState;

  await rollbackTransaction(project, coderCaller, { reason: 'reset after test 1' });
});

test('2. Proxy shell réel (/bin/sh -c) + garde tx_commit : Python crée un fichier in-scope + pipe grep|wc, capture S1 auto, refus out-of-scope, commit propre accepte in-scope', async () => {
  const tx = await openTransaction(project, coderCaller, { taskRef: 'POSIX-2', scope: ['src'] });
  const S0 = tx.baseState;

  // Environnement assaini (zéro CTB_* / PG*) et rédaction des secrets
  process.env.CTB_LEAK_CHECK = 'SHOULD_NOT_APPEAR';
  process.env.PGHOST = '/tmp/should-not-appear';
  const envCheck = await wsShellExec(project, coderCaller, {
    command: `python3 -c "import os, json; print(json.dumps({'ctb': os.environ.get('CTB_LEAK_CHECK'), 'pg': os.environ.get('PGHOST'), 'secret': 'TOP_SECRET_VALUE_4242'}))"`,
  });
  delete process.env.CTB_LEAK_CHECK;
  delete process.env.PGHOST;
  assert.equal(envCheck.mode, 'writable');
  assert.equal(envCheck.exitCode, 0);
  assert.deepEqual(JSON.parse(envCheck.stdout.trim()), { ctb: null, pg: null, secret: '[REDACTED]' });

  // Garde-fous : mutation .git directe et accès secrets bloqués
  await assert.rejects(() => wsShellExec(project, coderCaller, { command: 'git commit --allow-empty -m nope' }), /mutation directe de Git/);
  await assert.rejects(() => wsShellExec(project, coderCaller, { command: 'cat .git/HEAD' }), /\.git/);
  await assert.rejects(() => wsShellExec(project, coderCaller, { command: 'cat bench/secrets.json' }), /secrets/);

  // Timeout + SIGKILL sur processus lent
  const timed = await wsShellExec(project, coderCaller, { command: 'sleep 5', timeoutMs: 200 });
  assert.equal(timed.timedOut, true);

  // Script Python créant un nouveau fichier dans la portée déclarée + modifiant src/app.js
  const pyMutate = await wsShellExec(project, coderCaller, {
    command: `python3 -c "open('src/app.js', 'w').write('export const greeting = () => \\"hello posix v1\\";\\n'); open('src/py-helper.js', 'w').write('export const answer = 42;\\n')"`,
  });
  assert.equal(pyMutate.exitCode, 0);
  assert.notEqual(pyMutate.state, S0);

  // Pipe shell natif grep | wc -l
  const pipeRes = await wsShellExec(project, coderCaller, {
    command: 'grep -n "hello posix v1" src/app.js | wc -l',
  });
  assert.equal(pipeRes.exitCode, 0);
  assert.equal(pipeRes.stdout.trim(), '1');
  const S1 = pipeRes.state;

  // Fin d'édition + revue distincte en vue OS :ro sur S1
  const finished = await finishTransaction(project, coderCaller, { summary: 'Création native Python in-scope' });
  assert.equal(finished.candidateState, S1);
  const revCheck = await wsShellExec(project, reviewerCaller, {
    command: 'grep -n "answer = 42" src/py-helper.js',
    viewsBaseDir: viewsDir,
  });
  assert.equal(revCheck.mode, 'readonly');
  assert.equal(revCheck.exitCode, 0);
  assert.match(revCheck.stdout, /answer = 42/);

  await reviewTransaction(project, reviewerCaller, { verdict: 'accept', state: S1, reason: 'In-scope Python changes verified' });

  // Un fichier non suivi HORS portée déclarée est refusé par tx_commit
  fs.writeFileSync(path.join(appDir, 'stray-outside.log'), 'temp\n');
  await assert.rejects(() => commitTransaction(project, coderCaller, { message: 'feat: native python helper' }), /stray-outside\.log/);
  fs.unlinkSync(path.join(appDir, 'stray-outside.log'));

  // Le fichier non suivi DANS la portée déclarée (src/py-helper.js) créé par Python est commité proprement
  const committed = await commitTransaction(project, coderCaller, { message: 'feat: native python helper' });
  assert.equal(committed.state, 'committed');
  assert.equal(committed.treeMatchesCandidate, true);
  assert.equal(committed.commit?.tree, S1);
  const { repo } = await layoutOf(project.contract);
  const head = git(appDir, 'rev-parse', 'HEAD');
  assert.equal((await commitWorkspaceState(project.contract, repo!, head)).state, S1);
  assert.equal(git(appDir, 'log', '-1', '--format=%B', head), 'feat: native python helper');
  const obs = await observeRepository(appDir);
  assert.equal(obs.repository && obs.clean, true);
});

test('3. Synchronisation locale<->distante (ctb ws attach + /ws/snapshot + /ws/apply + /ws/exec) sur vrai serveur HTTP', async () => {
  // Refus sans jeton de mission (401)
  const unauth = await fetch(`${apiBaseUrl}/api/v1/projects/posix-demo/ws/snapshot`);
  assert.equal(unauth.status, 401);

  const tx = await openTransaction(project, coderCaller, { taskRef: 'POSIX-3', scope: ['src'] });
  const S0 = tx.baseState;

  // Reviewer attache un dossier local POSIX en lecture seule OS (:ro) sur S0
  const revAttach = await attachWorkspace({
    project: 'posix-demo',
    url: apiBaseUrl,
    token: reviewerToken,
    dir: reviewerLocalDir,
    state: S0,
    once: true,
  });
  assert.equal(revAttach.readOnly, true);
  assert.equal(revAttach.state, S0);
  assert.equal(fs.existsSync(path.join(reviewerLocalDir, 'bench', 'secrets.json')), false);
  assert.equal(fs.existsSync(path.join(reviewerLocalDir, '.git')), false);
  assert.match(fs.readFileSync(path.join(reviewerLocalDir, 'src', 'app.js'), 'utf8'), /hello posix v1/);
  // Écriture OS bloquée sur le dossier attaché du reviewer
  assert.throws(() => fs.writeFileSync(path.join(reviewerLocalDir, 'src', 'app.js'), 'hacked'), /EACCES|EPERM/);

  // Reviewer refusé sur POST /ws/apply ; autorisé sur POST /ws/exec en mode :ro
  const revApply = await fetch(`${apiBaseUrl}/api/v1/projects/posix-demo/ws/apply`, {
    method: 'POST',
    headers: { authorization: `Bearer ${reviewerToken}`, 'content-type': 'application/json' },
    body: JSON.stringify({ changes: [{ op: 'upsert', path: 'src/x.js', contentBase64: Buffer.from('x').toString('base64') }] }),
  });
  assert.equal(revApply.status, 403);

  const revRemoteSh = await runRemoteShell({
    project: 'posix-demo',
    url: apiBaseUrl,
    token: reviewerToken,
    state: S0,
    command: `python3 -c "open('src/app.js', 'w').write('no')"`,
  });
  assert.equal(revRemoteSh.mode, 'readonly');
  assert.notEqual(revRemoteSh.exitCode, 0);
  assert.match(revRemoteSh.stderr, /PermissionError|Permission denied|Read-only/i);

  // Coder attache un dossier POSIX local en synchronisation bidirectionnelle temps réel
  const syncEvents: { direction: 'push' | 'pull'; count: number; state: string }[] = [];
  const coderAttach = await attachWorkspace({
    project: 'posix-demo',
    url: apiBaseUrl,
    token: coderToken,
    dir: coderLocalDir,
    pollMs: 40,
    onSync: (ev) => syncEvents.push(ev),
  });

  try {
    assert.equal(coderAttach.readOnly, false);
    assert.match(fs.readFileSync(path.join(coderLocalDir, 'src', 'app.js'), 'utf8'), /hello posix v1/);

    // 1) Édition et création locales -> reflétées sur le pod (/workspace) sans boucle d'écho
    fs.writeFileSync(path.join(coderLocalDir, 'src', 'app.js'), 'export const greeting = () => "hello synced local";\n');
    fs.writeFileSync(path.join(coderLocalDir, 'src', 'local-created.js'), 'export const synced = true;\n');

    const deadline1 = Date.now() + 2000;
    while (Date.now() < deadline1) {
      if (
        syncEvents.some((e) => e.direction === 'push') &&
        fs.existsSync(path.join(appDir, 'src', 'local-created.js')) &&
        fs.readFileSync(path.join(appDir, 'src', 'app.js'), 'utf8').includes('hello synced local')
      ) {
        break;
      }
      await new Promise((r) => setTimeout(r, 30));
    }
    assert.equal(fs.readFileSync(path.join(appDir, 'src', 'app.js'), 'utf8'), 'export const greeting = () => "hello synced local";\n');
    assert.equal(fs.readFileSync(path.join(appDir, 'src', 'local-created.js'), 'utf8'), 'export const synced = true;\n');

    // Attente de quelques cycles : suppression d'écho SHA-256 -> zéro ré-écriture supplémentaire
    assert.ok(syncEvents.some((e) => e.direction === 'push'), 'un événement push doit avoir été émis');
    const countAfterPush = syncEvents.length;
    await new Promise((r) => setTimeout(r, 180));
    assert.equal(syncEvents.length, countAfterPush, 'aucune boucle d\'écho ne doit se produire après un push');

    // 2) Mutation distante sur le pod via `ctb ws sh` (POST /ws/exec) -> rapatriée dans le dossier local
    const remoteExec = await runRemoteShell({
      project: 'posix-demo',
      url: apiBaseUrl,
      token: coderToken,
      command: `python3 -c "open('src/from-pod.js', 'w').write('export const pod = 99;\\n')"`,
    });
    assert.equal(remoteExec.mode, 'writable');
    assert.equal(remoteExec.exitCode, 0);

    const deadline2 = Date.now() + 2000;
    while (Date.now() < deadline2) {
      if (
        syncEvents.some((e) => e.direction === 'pull') &&
        fs.existsSync(path.join(coderLocalDir, 'src', 'from-pod.js'))
      ) {
        break;
      }
      await new Promise((r) => setTimeout(r, 30));
    }
    assert.equal(fs.readFileSync(path.join(coderLocalDir, 'src', 'from-pod.js'), 'utf8'), 'export const pod = 99;\n');

    // Suppression d'écho après pull distant
    assert.ok(syncEvents.some((e) => e.direction === 'pull'), 'un événement pull doit avoir été émis');
    const countAfterPull = syncEvents.length;
    await new Promise((r) => setTimeout(r, 180));
    assert.equal(syncEvents.length, countAfterPull, 'aucun écho retour après un pull distant');

    // 3) Suppression locale -> supprimée sur le pod
    fs.unlinkSync(path.join(coderLocalDir, 'src', 'local-created.js'));
    const deadline3 = Date.now() + 2000;
    while (Date.now() < deadline3) {
      if (!fs.existsSync(path.join(appDir, 'src', 'local-created.js'))) break;
      await new Promise((r) => setTimeout(r, 30));
    }
    assert.equal(fs.existsSync(path.join(appDir, 'src', 'local-created.js')), false);

    // Pendant tout ce temps, le dossier local :ro du reviewer reste intact sur S0
    assert.match(fs.readFileSync(path.join(reviewerLocalDir, 'src', 'app.js'), 'utf8'), /hello posix v1/);
    assert.equal(fs.existsSync(path.join(reviewerLocalDir, 'src', 'from-pod.js')), false);
  } finally {
    await coderAttach.stop();
    await revAttach.stop();
    await rollbackTransaction(project, coderCaller, { reason: 'cleanup after sync test' }).catch(() => {});
  }
});

test('POSIX v2 (4) : symétrie polyglotte des règles d\'exclusion (.gitignore, .git/info/exclude, tracked, édition à chaud, /ws/apply)', async () => {
  // Prépare un dépôt avec règles polyglottes (Java/Maven `target/`, Python `.venv/` + `__pycache__/` + `*.pyc`, Node `dist/` + `coverage/`)
  // ainsi qu'un fichier déjà suivi par Git dans un dossier ignoré (`dist/committed.txt`) et une règle `.git/info/exclude`.
  fs.writeFileSync(
    path.join(appDir, '.gitignore'),
    ['bench/secrets.json', 'target/', '.venv/', '__pycache__/', '*.pyc', 'dist/', 'coverage/', ''].join('\n'),
    'utf8',
  );
  fs.mkdirSync(path.join(appDir, 'dist'), { recursive: true });
  fs.writeFileSync(path.join(appDir, 'dist', 'committed.txt'), 'tracked-v1\n', 'utf8');
  git(appDir, 'add', '.gitignore');
  git(appDir, 'add', '-f', 'dist/committed.txt');
  git(appDir, 'commit', '-m', 'chore: add polyglot gitignore and tracked dist file');
  fs.writeFileSync(path.join(appDir, '.git', 'info', 'exclude'), '*.local-scratch\n', 'utf8');

  const opened = await openTransaction(project, coderCaller, {
    taskRef: 'TASK-POSIX-IGNORE-SYMMETRY',
    scope: ['src/', 'dist/', '.gitignore', 'generated-hot/', 'coverage/'],
  });

  // Vérifie que GET /ws/snapshot relaie `ignoreRules` (`.git/info/exclude`) et `tracked: true` sur `dist/committed.txt`
  const snapRes = await fetch(`${apiBaseUrl}/api/v1/projects/posix-demo/ws/snapshot`, {
    headers: { authorization: `Bearer ${coderToken}` },
  });
  assert.equal(snapRes.status, 200);
  const snap = (await snapRes.json()) as {
    ignoreRules?: { base: string; patterns: string[] }[];
    files: { path: string; tracked?: boolean }[];
  };
  assert.ok(
    (snap.ignoreRules ?? []).some((g) => g.patterns.includes('*.local-scratch')),
    'GET /ws/snapshot doit relayer `.git/info/exclude` dans `ignoreRules`',
  );
  const trackedDist = snap.files.find((f) => f.path === 'dist/committed.txt');
  assert.equal(trackedDist?.tracked, true, 'un fichier suivi dans un dossier ignoré doit porter `tracked: true`');

  // Pré-crée un artefact local ignoré AVANT l'attachement pour prouver que `preExisting` ne le détruit pas
  const polyglotCoderDir = path.join(tmpDir, 'local-polyglot-coder');
  fs.mkdirSync(path.join(polyglotCoderDir, 'target'), { recursive: true });
  fs.writeFileSync(path.join(polyglotCoderDir, 'target', 'preexisting.jar'), 'keep-me');

  const syncEvents: { direction: 'push' | 'pull'; count: number; state: string }[] = [];
  const syncErrors: Error[] = [];
  const coderAttach = await attachWorkspace({
    project: 'posix-demo',
    url: apiBaseUrl,
    token: coderToken,
    dir: polyglotCoderDir,
    pollMs: 40,
    onSync: (ev) => syncEvents.push(ev),
    onError: (err) => syncErrors.push(err),
  });

  try {
    // 1) L'artefact local ignoré pré-existant est préservé après l'attachement initial
    assert.equal(fs.readFileSync(path.join(polyglotCoderDir, 'target', 'preexisting.jar'), 'utf8'), 'keep-me');
    assert.equal(fs.existsSync(path.join(appDir, 'target', 'preexisting.jar')), false);

    // 2) Création locale d'artefacts polyglottes ignorés (Java, Python, Node, `.git/info/exclude`) -> jamais poussés ni en erreur
    const countBeforeArtifacts = syncEvents.length;
    fs.mkdirSync(path.join(polyglotCoderDir, '.venv', 'bin'), { recursive: true });
    fs.writeFileSync(path.join(polyglotCoderDir, '.venv', 'bin', 'python'), 'venv-bin');
    fs.mkdirSync(path.join(polyglotCoderDir, 'src', '__pycache__'), { recursive: true });
    fs.writeFileSync(path.join(polyglotCoderDir, 'src', '__pycache__', 'mod.pyc'), 'pyc-bytes');
    fs.writeFileSync(path.join(polyglotCoderDir, 'dist', 'generated.js'), 'built-bundle');
    fs.writeFileSync(path.join(polyglotCoderDir, 'src', 'notes.local-scratch'), 'info-exclude');
    await coderAttach.syncNow();
    await new Promise((r) => setTimeout(r, 140));

    assert.equal(syncEvents.length, countBeforeArtifacts, 'les artefacts ignorés ne doivent déclencher aucun push');
    assert.equal(syncErrors.length, 0);
    assert.equal(fs.existsSync(path.join(appDir, '.venv', 'bin', 'python')), false);
    assert.equal(fs.existsSync(path.join(appDir, 'src', '__pycache__', 'mod.pyc')), false);
    assert.equal(fs.existsSync(path.join(appDir, 'dist', 'generated.js')), false);
    assert.equal(fs.existsSync(path.join(appDir, 'src', 'notes.local-scratch')), false);

    // 3) Fichier déjà suivi dans un dossier ignoré (`dist/committed.txt`) -> reste synchronisé !
    fs.writeFileSync(path.join(polyglotCoderDir, 'dist', 'committed.txt'), 'tracked-v2\n', 'utf8');
    await coderAttach.syncNow();
    assert.equal(fs.readFileSync(path.join(appDir, 'dist', 'committed.txt'), 'utf8'), 'tracked-v2\n');
    // L'artefact non suivi voisin (`dist/generated.js`) reste ignoré et intact localement
    assert.equal(fs.existsSync(path.join(appDir, 'dist', 'generated.js')), false);
    assert.equal(fs.existsSync(path.join(polyglotCoderDir, 'dist', 'generated.js')), true);

    // 4) Défense en profondeur POST /ws/apply : refuse un chemin untracked ignoré avant toute écriture
    const refusedApply = await fetch(`${apiBaseUrl}/api/v1/projects/posix-demo/ws/apply`, {
      method: 'POST',
      headers: { authorization: `Bearer ${coderToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        changes: [
          { op: 'upsert', path: 'target/forbidden.jar', contentBase64: Buffer.from('bad').toString('base64') },
        ],
      }),
    });
    assert.equal(refusedApply.status, 409);
    assert.equal(fs.existsSync(path.join(appDir, 'target', 'forbidden.jar')), false);

    // 5) Édition à chaud de `.gitignore` :
    // 5a) Ajout d'une nouvelle règle `generated-hot/` alors qu'un fichier non suivi a déjà été poussé -> retiré de `known` sans `delete` ni erreur
    fs.mkdirSync(path.join(polyglotCoderDir, 'generated-hot'), { recursive: true });
    fs.writeFileSync(path.join(polyglotCoderDir, 'generated-hot', 'out.txt'), 'hot-v1\n', 'utf8');
    await coderAttach.syncNow();
    assert.equal(fs.existsSync(path.join(appDir, 'generated-hot', 'out.txt')), true);

    fs.appendFileSync(path.join(polyglotCoderDir, '.gitignore'), 'generated-hot/\n', 'utf8');
    await coderAttach.syncNow();
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(syncErrors.length, 0, 'ignorer à chaud un fichier déjà poussé ne doit provoquer aucune erreur 409');
    assert.equal(fs.readFileSync(path.join(polyglotCoderDir, 'generated-hot', 'out.txt'), 'utf8'), 'hot-v1\n');
    // Une nouvelle écriture dans `generated-hot/` n'est plus poussée
    fs.writeFileSync(path.join(polyglotCoderDir, 'generated-hot', 'out.txt'), 'hot-v2-local-only\n', 'utf8');
    await coderAttach.syncNow();
    assert.equal(fs.readFileSync(path.join(appDir, 'generated-hot', 'out.txt'), 'utf8'), 'hot-v1\n');

    // 5b) Retrait de `coverage/` dans `.gitignore` + création d'un fichier `coverage/report.txt` dans le même tick -> overlay `.gitignore` accepté atomiquement par `POST /ws/apply`
    const updatedGitignore = fs
      .readFileSync(path.join(polyglotCoderDir, '.gitignore'), 'utf8')
      .replace('coverage/\n', '');
    fs.writeFileSync(path.join(polyglotCoderDir, '.gitignore'), updatedGitignore, 'utf8');
    fs.mkdirSync(path.join(polyglotCoderDir, 'coverage'), { recursive: true });
    fs.writeFileSync(path.join(polyglotCoderDir, 'coverage', 'report.txt'), 'now-tracked-ok\n', 'utf8');
    await coderAttach.syncNow();
    assert.equal(fs.readFileSync(path.join(appDir, 'coverage', 'report.txt'), 'utf8'), 'now-tracked-ok\n');
    assert.equal(syncErrors.length, 0);

    // 6) Pull distant suite à une édition de `.gitignore` via `ctb ws sh` : ne détruit pas l'artefact local ignoré
    const shRes = await runRemoteShell({
      project: 'posix-demo',
      url: apiBaseUrl,
      token: coderToken,
      command: `python3 -c "open('.gitignore', 'a').write('coverage/\\n')"`,
    });
    assert.equal(shRes.exitCode, 0);
    await coderAttach.syncNow();
    assert.match(fs.readFileSync(path.join(polyglotCoderDir, '.gitignore'), 'utf8'), /coverage\//);
    assert.equal(
      fs.readFileSync(path.join(polyglotCoderDir, 'coverage', 'report.txt'), 'utf8'),
      'now-tracked-ok\n',
      'le pull distant après mise à jour de .gitignore ne doit pas supprimer l\'artefact local devenu ignoré',
    );
  } finally {
    await coderAttach.stop();
  }

  assert.ok(opened.id > 0);
  await rollbackTransaction(project, coderCaller, { reason: 'cleanup after polyglot ignore symmetry test' });
  // Restaure le dépôt au commit avant le test polyglotte (clean) et retire les artefacts non suivis de ce test
  fs.rmSync(path.join(appDir, 'generated-hot'), { recursive: true, force: true });
  fs.rmSync(path.join(appDir, 'coverage'), { recursive: true, force: true });
  fs.writeFileSync(path.join(appDir, '.git', 'info', 'exclude'), '', 'utf8');
});
