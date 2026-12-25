import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type pg from 'pg';
import type { Contract } from '../src/config.ts';
import { commitWorkspaceState, layoutOf, skipWorktreePaths } from '../src/states.ts';
import { wsDelete, wsDiff, wsEdit, wsExec, wsList, wsMkdir, wsMove, wsRead, wsWrite } from '../src/workspace-proxy.ts';
import {
  commitTransaction,
  extendTransactionScope,
  finishTransaction,
  openTransaction,
  promoteTransaction,
  reviewTransaction,
  rollbackTransaction,
  syncTransactionBranch,
  type TxCaller,
  type TxProject,
} from '../src/workspace-tx.ts';
import { viewClose, viewOpen } from '../src/workspace-views.ts';

function git(dir: string, ...args: string[]): string {
  return execFileSync('git', ['-C', dir, ...args], {
    encoding: 'utf8',
    env: { ...process.env, GIT_AUTHOR_NAME: 'Dev', GIT_AUTHOR_EMAIL: 'dev@example.com', GIT_COMMITTER_NAME: 'Dev', GIT_COMMITTER_EMAIL: 'dev@example.com' },
  }).trim();
}

/** Pool en mémoire minimal pour les tests réels sur vrais dépôts Git et vrais exécutables OS. */
function makeMemoryPool(projectInfo: { id: number; name: string; dir: string }) {
  const states = new Map<string, any>();
  const txs = new Map<number, any>();
  const ops: any[] = [];
  let nextTxId = 1;
  let nextOpId = 1;

  const pool = {
    query: async (sql: string, params: any[] = []) => {
      const s = sql.replace(/\s+/g, ' ').trim().toLowerCase();
      if (s.includes("to_regclass('public.workspace_tx')")) return { rows: [{ ready: true }] };
      if (s.startsWith('select repository_commit from source_state')) {
        const st = states.get(params[1]);
        return { rows: st ? [{ repository_commit: st.repository_commit }] : [] };
      }
      if (s.startsWith('insert into source_state')) {
        const [, state, algorithm, prefix, files, untracked, commit] = params;
        const prev = states.get(state);
        states.set(state, {
          state,
          algorithm,
          prefix,
          files: JSON.parse(files),
          untracked: JSON.parse(untracked),
          repository_commit: commit ?? prev?.repository_commit ?? null,
          first_seen_at: prev?.first_seen_at ?? new Date(),
        });
        return { rows: [] };
      }
      if (s.startsWith('select state, algorithm, prefix, files, untracked, repository_commit, first_seen_at from source_state')) {
        const wanted = String(params[1]);
        const hits = [...states.values()].filter((r) => r.state === wanted || r.state.startsWith(wanted));
        return { rows: hits.slice(0, 2) };
      }
      if (s.startsWith('insert into workspace_tx (')) {
        const [projectId, taskRef, scopeJson, baseState, baseCommit, baseBranch, holderAgent, holderMissionId, ttlMs] = params;
        const id = nextTxId++;
        const now = new Date();
        txs.set(id, {
          id,
          projectId,
          project: projectInfo.name,
          taskRef,
          declaredScope: JSON.parse(scopeJson),
          state: 'open',
          baseState,
          baseCommit,
          baseBranch,
          currentState: baseState,
          candidateState: null,
          holderAgent,
          holderMissionId,
          expiresAt: new Date(now.getTime() + Number(ttlMs)),
          writerClosedAt: null,
          announcedVsWritten: null,
          reviewVerdict: null,
          reviewState: null,
          reviewedBy: null,
          reviewedMissionId: null,
          reviewReason: null,
          reviewedAt: null,
          commitSha: null,
          commitTree: null,
          commitMessage: null,
          committedAt: null,
          promotedAt: null,
          promotedBranch: null,
          promotedBy: null,
          promotedCommit: null,
          pushedRemote: null,
          rolledBackAt: null,
          rollbackReason: null,
          createdAt: now,
          updatedAt: now,
        });
        return { rows: [{ id }] };
      }
      if (s.includes('from workspace_tx t join project p on p.id = t.project_id where t.project_id = $1 and t.state = any($2)')) {
        const active = [...txs.values()].filter((t) => t.projectId === params[0] && params[1].includes(t.state));
        return { rows: active.slice(0, 1) };
      }
      if (s.includes('from workspace_tx t join project p on p.id = t.project_id where t.id = $1')) {
        const t = txs.get(params[0]);
        return { rows: t ? [t] : [] };
      }
      if (s.includes('from workspace_tx t join project p on p.id = t.project_id where t.project_id = $1 and t.state = \'committed\'')) {
        const rows = [...txs.values()].filter(
          (t) => t.projectId === params[0] && t.state === 'committed' && t.commitSha && (!params[1] || t.commitTree === params[1] || t.commitTree.startsWith(params[1])),
        );
        return { rows };
      }
      if (s.startsWith('insert into workspace_tx_op')) {
        ops.push({
          id: nextOpId++,
          txId: params[0],
          kind: params[1],
          actor: params[2],
          missionId: params[3],
          detail: JSON.parse(params[4]),
          beforeState: params[5],
          afterState: params[6],
          createdAt: new Date(),
        });
        return { rows: [] };
      }
      if (s.includes('from workspace_tx_op where tx_id = $1')) {
        return { rows: ops.filter((o) => o.txId === params[0]) };
      }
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
        return { rows: [] };
      }
      if (s.startsWith('update workspace_tx set current_state = $2')) {
        txs.get(params[0])!.currentState = params[1];
        return { rows: [] };
      }
      if (s.startsWith("update workspace_tx set state = 'reviewing'")) {
        const t = txs.get(params[0])!;
        t.state = 'reviewing';
        t.currentState = params[1];
        t.candidateState = params[1];
        t.announcedVsWritten = JSON.parse(params[2]);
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
        return { rows: [] };
      }
      if (s.startsWith("update workspace_tx set state = 'committed'")) {
        const t = txs.get(params[0])!;
        t.state = 'committed';
        t.commitSha = params[1];
        t.commitTree = params[2];
        t.commitMessage = params[3];
        t.committedAt = new Date();
        return { rows: [] };
      }
      if (s.startsWith('update workspace_tx set state = $2, current_state = $3, rolled_back_at = now()')) {
        const t = txs.get(params[0])!;
        t.state = params[1];
        t.currentState = params[2];
        t.rollbackReason = params[3];
        return { rows: [] };
      }
      if (s.startsWith('update workspace_tx set promoted_at = now()')) {
        const t = txs.get(params[0])!;
        t.promotedBranch = params[1];
        t.promotedBy = params[2];
        t.promotedCommit = params[3];
        t.pushedRemote = params[4];
        return { rows: [] };
      }
      if (s.startsWith('insert into event')) return { rows: [] };
      return { rows: [] };
    },
  } as unknown as pg.Pool;

  return { pool };
}

let tmpRoot: string;

before(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ctb-real-lifecycle-'));
});

after(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

test('Cycle complet réel sur projet Node.js : ajout code + test + CSS + binaire PNG + script exécutable + rename/move/rmdir + node --test en coder et en vue reviewer :ro + promote + sync', async () => {
  const remoteDir = path.join(tmpRoot, 'node-origin.git');
  const appDir = path.join(tmpRoot, 'node-app');
  const peerDir = path.join(tmpRoot, 'node-peer');
  fs.mkdirSync(remoteDir, { recursive: true });
  fs.mkdirSync(path.join(appDir, 'src'), { recursive: true });
  fs.mkdirSync(path.join(appDir, 'bench'), { recursive: true });

  git(remoteDir, 'init', '--bare', '-b', 'main');
  git(appDir, 'init', '-b', 'trunk');
  fs.writeFileSync(path.join(appDir, '.gitignore'), 'node_modules/\n*.log\n');
  fs.writeFileSync(path.join(appDir, 'package.json'), JSON.stringify({ name: 'real-node-app', type: 'module', scripts: { test: 'node --test' } }, null, 2) + '\n');
  fs.writeFileSync(path.join(appDir, 'src/math.mjs'), 'export const add = (a, b) => a + b;\n');
  fs.writeFileSync(
    path.join(appDir, 'bench/contract.json'),
    JSON.stringify({ version: 1, name: 'real-node', baseUrl: 'http://127.0.0.1:4999', health: '/', traces: { protocol: 'otlp-http-json', propagation: 'w3c-traceparent' }, coverage: {}, sources: [{ dir: 'src', side: 'server', extensions: ['.mjs'] }], rules: 'bench/rules.json', invariants: 'bench/invariants.json' }, null, 2) + '\n',
  );
  git(appDir, 'add', '.');
  git(appDir, 'commit', '-m', 'init');
  git(appDir, 'remote', 'add', 'origin', remoteDir);
  git(appDir, 'branch', 'main');
  git(appDir, 'push', '-u', 'origin', 'main');

  const contract: Contract = {
    name: 'real-node',
    dir: appDir,
    file: path.join(appDir, 'bench/contract.json'),
    baseUrl: 'http://127.0.0.1:4999',
    health: '/',
    traces: { protocol: 'otlp-http-json', propagation: 'w3c-traceparent' },
    coverage: {},
    sources: [{ dir: 'real-node/src', side: 'server', extensions: ['.mjs'] }],
    rules: path.join(appDir, 'bench/rules.json'),
    invariants: path.join(appDir, 'bench/invariants.json'),
  };
  const { pool } = makeMemoryPool({ id: 1, name: 'real-node', dir: appDir });
  const project: TxProject = { id: 1, name: 'real-node', contract, pool };
  const coder: TxCaller = { agent: 'coder-1', role: 'coder', missionId: 10 };
  const reviewer: TxCaller = { agent: 'reviewer-1', role: 'reviewer', missionId: 11 };
  const maintainer: TxCaller = { agent: 'maint-1', role: 'maintainer', missionId: 12 };

  // 1. Ouvre transaction avec scope étroit, puis l'étend via tx_scope pour ajouter tests, CSS, binaire PNG, script exécutable, dossiers
  const tx = await openTransaction(project, coder, { taskRef: 'FEAT-REAL-1', scope: ['src/math.mjs'] });
  const S0 = tx.baseState;

  await assert.rejects(() => wsWrite(project, coder, { path: 'test/math.test.mjs', content: '// blocked\n' }), /hors de la portée déclarée/);
  await extendTransactionScope(project, coder, { scope: ['src', 'test', 'styles', 'assets', 'scripts', 'scratch-dir', 'renamed-dir'] });

  // Ajout de nouveaux fichiers de TOUS types (y compris hors contract.sources !)
  await wsEdit(project, coder, { path: 'src/math.mjs', oldText: 'a + b', newText: 'a + b' });
  await wsWrite(project, coder, { path: 'src/multiply.mjs', content: 'export const mul = (a, b) => a * b;\n' });
  await wsWrite(project, coder, {
    path: 'test/math.test.mjs',
    content: "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { add } from '../src/math.mjs';\nimport { mul } from '../src/multiply.mjs';\ntest('real math', () => { assert.equal(add(2, 3), 5); assert.equal(mul(3, 4), 12); });\n",
  });
  await wsWrite(project, coder, { path: 'styles/theme.css', content: ':root { --brand: #17695f; }\n' });

  // Fichier binaire PNG (octets 0x89 0x50 0x4E 0x47 0x0D 0x0A 0x1A 0x0A + 0x00)
  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52]);
  await wsWrite(project, coder, { path: 'assets/logo.png', content: pngBytes.toString('base64'), encoding: 'base64' });

  // Script exécutable 100755
  await wsWrite(project, coder, { path: 'scripts/check.sh', content: '#!/bin/sh\necho "CHECK_OK"\n', mode: '100755' });

  // Création dossier -> écriture -> déplacement/renommage de dossier -> suppression récursive
  await wsMkdir(project, coder, { path: 'scratch-dir/sub' });
  await wsWrite(project, coder, { path: 'scratch-dir/sub/temp.txt', content: 'hello\n' });
  await wsMove(project, coder, { from: 'scratch-dir', to: 'renamed-dir' });
  assert.equal((await wsRead(project, { path: 'renamed-dir/sub/temp.txt' })).content, 'hello\n');
  await assert.rejects(() => wsDelete(project, coder, { path: 'renamed-dir' }), /est un dossier/);
  await wsDelete(project, coder, { path: 'renamed-dir', recursive: true });

  // Exécution réelle des tests + script exécutable par le coder via ws_exec
  const coderRun = await wsExec(project, coder, { command: 'node --test && ./scripts/check.sh' });
  assert.equal(coderRun.exitCode, 0, coderRun.stderr);
  assert.match(coderRun.stdout, /pass 1/);
  assert.match(coderRun.stdout, /CHECK_OK/);

  // Clôture -> diff complet S0 -> S1 inclut tests, CSS, script exécutable et binaire PNG sans crash
  const finished = await finishTransaction(project, coder, { summary: 'Add multiply, tests, CSS, PNG asset and check script' });
  const S1 = finished.candidateState!;
  assert.notEqual(S1, S0);
  const diff = await wsDiff(project, { fromState: S0, toState: S1 });
  assert.deepEqual(diff.summary.added.sort(), ['assets/logo.png', 'scripts/check.sh', 'src/multiply.mjs', 'styles/theme.css', 'test/math.test.mjs']);
  assert.equal(diff.files.find((f) => f.path === 'assets/logo.png')?.binary, true);

  // Lecture base64 du binaire depuis S1 immuable
  const readPng = await wsRead(project, { path: 'assets/logo.png', state: S1, encoding: 'base64' });
  assert.deepEqual(Buffer.from(readPng.content, 'base64'), pngBytes);

  // Exécution RÉELLE des tests par le reviewer dans la vue OS :ro de S1 + preuve d'immutabilité OS
  const revRun = await wsExec(project, reviewer, { command: 'node --test && ./scripts/check.sh', state: S1 });
  assert.equal(revRun.mode, 'readonly');
  assert.equal(revRun.exitCode, 0, revRun.stderr);
  assert.match(revRun.stdout, /pass 1/);
  assert.match(revRun.stdout, /CHECK_OK/);

  const revMutate = await wsExec(project, reviewer, { command: 'touch src/hack.mjs', state: S1 });
  assert.notEqual(revMutate.exitCode, 0);

  // Relecture + commit + promotion sans branche trunk parasite sur origin
  await reviewTransaction(project, reviewer, { verdict: 'accept', state: S1, reason: 'Tests verts en vue :ro, assets et scripts conformes' });
  const committed = await commitTransaction(project, coder, { message: 'feat: multiply + tests + assets + script' });
  assert.equal(committed.treeMatchesCandidate, true);

  const { repo } = await layoutOf(contract);
  const headSha = git(appDir, 'rev-parse', 'HEAD');
  assert.equal((await commitWorkspaceState(contract, repo!, headSha)).state, S1);
  // Vérifie le bit exécutable 100755 et les octets PNG exacts dans le vrai commit Git
  assert.match(git(appDir, 'ls-tree', headSha, 'scripts/check.sh'), /^100755 blob/);
  const gitPng = execFileSync('git', ['-C', appDir, 'show', `${headSha}:assets/logo.png`]);
  assert.deepEqual(gitPng, pngBytes);

  const promoted = await promoteTransaction(project, maintainer, { state: S1, targetBranch: 'main', remote: 'origin', push: true });
  assert.deepEqual(promoted.pushedRefs, ['main']);
  assert.equal(git(remoteDir, 'rev-parse', 'refs/heads/main'), headSha);
  // Aucune branche `trunk` parasite poussée sur remote !
  assert.throws(() => git(remoteDir, 'rev-parse', '--verify', 'refs/heads/trunk'));

  // 2. Test tx_sync : un pair pousse sur origin/main, puis tx_sync avance trunk en fast-forward proprement
  git(tmpRoot, 'clone', '-q', remoteDir, peerDir);
  fs.writeFileSync(path.join(peerDir, 'README.md'), '# Updated upstream\n');
  git(peerDir, 'add', 'README.md');
  git(peerDir, 'commit', '-m', 'docs: upstream update');
  git(peerDir, 'push', '-q', 'origin', 'main');
  const upstreamSha = git(peerDir, 'rev-parse', 'HEAD');

  const synced = await syncTransactionBranch(project, coder, { remote: 'origin', sourceBranch: 'main', branch: 'trunk' });
  assert.equal(synced.updated, true);
  assert.equal(synced.commit, upstreamSha);
  assert.equal(fs.readFileSync(path.join(appDir, 'README.md'), 'utf8'), '# Updated upstream\n');
});

test('Exécution réelle de tests Java 21 + Python dans le virtual workspace (coder RW et reviewer vue :ro) + préservation --skip-worktree sur rollback & sync', async () => {
  const remoteDir = path.join(tmpRoot, 'polyglot-origin.git');
  const appDir = path.join(tmpRoot, 'polyglot-app');
  const peerDir = path.join(tmpRoot, 'polyglot-peer');
  fs.mkdirSync(remoteDir, { recursive: true });
  fs.mkdirSync(path.join(appDir, 'src/main/java/demo'), { recursive: true });
  fs.mkdirSync(path.join(appDir, 'src/test/java/demo'), { recursive: true });
  fs.mkdirSync(path.join(appDir, 'bench'), { recursive: true });

  git(remoteDir, 'init', '--bare', '-b', 'main');
  git(appDir, 'init', '-b', 'trunk');
  fs.writeFileSync(path.join(appDir, '.gitignore'), 'target/\n__pycache__/\n*.class\n');
  fs.writeFileSync(path.join(appDir, 'src/main/java/demo/Calc.java'), 'package demo;\npublic class Calc { public static int twice(int n) { return n * 2; } }\n');
  fs.writeFileSync(
    path.join(appDir, 'src/test/java/demo/CalcTest.java'),
    'package demo;\npublic class CalcTest { public static void main(String[] args) { if (Calc.twice(21) != 42) throw new AssertionError(); System.out.println("JAVA21_TEST_OK"); } }\n',
  );
  fs.writeFileSync(path.join(appDir, 'pycheck.py'), 'def double(x): return x * 2\n');
  fs.writeFileSync(
    path.join(appDir, 'test_pycheck.py'),
    'import unittest\nfrom pycheck import double\nclass T(unittest.TestCase):\n    def test_double(self):\n        self.assertEqual(double(21), 42)\n',
  );
  fs.writeFileSync(
    path.join(appDir, 'bench/contract.json'),
    JSON.stringify({ version: 1, name: 'poly-app', baseUrl: 'http://127.0.0.1:4890', health: '/', traces: { protocol: 'otlp-http-json', propagation: 'w3c-traceparent' }, coverage: {}, sources: [{ dir: 'src/main/java', side: 'server', extensions: ['.java'] }], rules: 'bench/rules.json', invariants: 'bench/invariants.json' }, null, 2) + '\n',
  );
  git(appDir, 'add', '.');
  git(appDir, 'commit', '-m', 'init java+python');
  git(appDir, 'remote', 'add', 'origin', remoteDir);
  git(appDir, 'branch', 'main');
  git(appDir, 'push', '-u', 'origin', 'main');

  // Simule la réécriture Kubernetes de bench/contract.json + --skip-worktree (comme dans banc-distant)
  const k8sContract = fs.readFileSync(path.join(appDir, 'bench/contract.json'), 'utf8').replace('http://127.0.0.1:4890', 'http://app-distante:8080');
  fs.writeFileSync(path.join(appDir, 'bench/contract.json'), k8sContract);
  git(appDir, 'update-index', '--skip-worktree', '--', 'bench/contract.json');

  const contract: Contract = {
    name: 'poly-app',
    dir: appDir,
    file: path.join(appDir, 'bench/contract.json'),
    baseUrl: 'http://app-distante:8080',
    health: '/',
    traces: { protocol: 'otlp-http-json', propagation: 'w3c-traceparent' },
    coverage: {},
    sources: [{ dir: 'poly-app/src/main/java', side: 'server', extensions: ['.java'] }],
    rules: path.join(appDir, 'bench/rules.json'),
    invariants: path.join(appDir, 'bench/invariants.json'),
  };
  const { pool } = makeMemoryPool({ id: 2, name: 'poly-app', dir: appDir });
  const project: TxProject = { id: 2, name: 'poly-app', contract, pool };
  const coder: TxCaller = { agent: 'coder-java', role: 'coder', missionId: 20 };
  const reviewer: TxCaller = { agent: 'rev-java', role: 'reviewer', missionId: 21 };

  // tx_open DOIT réussir malgré la réécriture Kubernetes skip-worktree sur bench/contract.json !
  const tx = await openTransaction(project, coder, { taskRef: 'FEAT-JAVA-PY' });

  // Ajoute un nouveau fichier Java et un nouveau test Java (sans scope restrictif -> tout fichier livrable est admis)
  await wsWrite(project, coder, { path: 'src/main/java/demo/Triple.java', content: 'package demo;\npublic class Triple { public static int of(int n) { return n * 3; } }\n' });
  await wsWrite(project, coder, {
    path: 'src/test/java/demo/TripleTest.java',
    content: 'package demo;\npublic class TripleTest { public static void main(String[] args) { if (Triple.of(14) != 42) throw new AssertionError(); System.out.println("JAVA21_TRIPLE_OK"); } }\n',
  });

  // Exécute les vrais tests Java 21 + Python en coder RW
  const javaCoder = await wsExec(project, coder, {
    command: 'mkdir -p "$TMPDIR/classes" && javac -d "$TMPDIR/classes" src/main/java/demo/*.java src/test/java/demo/*.java && java -cp "$TMPDIR/classes" demo.CalcTest && java -cp "$TMPDIR/classes" demo.TripleTest',
  });
  assert.equal(javaCoder.exitCode, 0, javaCoder.stderr);
  assert.match(javaCoder.stdout, /JAVA21_TEST_OK/);
  assert.match(javaCoder.stdout, /JAVA21_TRIPLE_OK/);

  const pyCoder = await wsExec(project, coder, { command: 'python3 -m unittest discover -v' });
  assert.equal(pyCoder.exitCode, 0, pyCoder.stderr);

  // Clôture -> exécute les MÊMES vrais tests Java 21 + Python dans la vue OS :ro du reviewer !
  const finished = await finishTransaction(project, coder, { summary: 'Add Triple + test' });
  const S1 = finished.candidateState!;

  const javaRev = await wsExec(project, reviewer, {
    state: S1,
    command: 'mkdir -p "$TMPDIR/classes" && javac -d "$TMPDIR/classes" src/main/java/demo/*.java src/test/java/demo/*.java && java -cp "$TMPDIR/classes" demo.CalcTest && java -cp "$TMPDIR/classes" demo.TripleTest',
  });
  assert.equal(javaRev.mode, 'readonly');
  assert.equal(javaRev.exitCode, 0, javaRev.stderr);
  assert.match(javaRev.stdout, /JAVA21_TRIPLE_OK/);

  const pyRev = await wsExec(project, reviewer, { state: S1, command: 'python3 -m unittest discover -v' });
  assert.equal(pyRev.mode, 'readonly');
  assert.equal(pyRev.exitCode, 0, pyRev.stderr);

  // Vérifie viewOpen contient bien src/test/java et test_pycheck.py (sans aucun hack copié)
  const view = await viewOpen(project, { state: S1 });
  try {
    assert.equal(fs.existsSync(path.join(view.path, 'src/test/java/demo/TripleTest.java')), true);
    assert.equal(fs.existsSync(path.join(view.path, 'test_pycheck.py')), true);
  } finally {
    await viewClose(view.viewId);
  }

  // Test tx_rollback : restaure S0 proprement TOUT EN PRÉSERVANT la réécriture Kubernetes skip-worktree !
  await rollbackTransaction(project, coder, { reason: 'verify skip-worktree preservation' });
  assert.equal(fs.existsSync(path.join(appDir, 'src/main/java/demo/Triple.java')), false);
  assert.match(fs.readFileSync(path.join(appDir, 'bench/contract.json'), 'utf8'), /http:\/\/app-distante:8080/);
  assert.equal((await skipWorktreePaths(appDir)).has('bench/contract.json'), true);

  // Test tx_sync avec --skip-worktree actif : pousse un commit amont et vérifie que skip-worktree survit aussi !
  git(tmpRoot, 'clone', '-q', remoteDir, peerDir);
  fs.writeFileSync(path.join(peerDir, 'NOTES.md'), 'upstream\n');
  git(peerDir, 'add', 'NOTES.md');
  git(peerDir, 'commit', '-m', 'upstream note');
  git(peerDir, 'push', '-q', 'origin', 'main');
  const synced = await syncTransactionBranch(project, coder, { remote: 'origin', sourceBranch: 'main' });
  assert.equal(synced.updated, true);
  assert.match(fs.readFileSync(path.join(appDir, 'bench/contract.json'), 'utf8'), /http:\/\/app-distante:8080/);
  assert.equal((await skipWorktreePaths(appDir)).has('bench/contract.json'), true);
  assert.equal((await wsList(project, { state: synced.state })).items.some((f) => f.path === 'NOTES.md'), true);
});
