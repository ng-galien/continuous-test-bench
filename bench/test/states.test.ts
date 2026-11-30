import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Contract } from '../src/config.ts';
import { attestedLines, commitState, compareFiles, compareToAttested, layoutOf, trackedNow, workingState } from '../src/states.ts';
import { observeRepository, repositoryOf, stateRef, storeState } from '../src/repository.ts';

const env: NodeJS.ProcessEnv = { ...process.env, GIT_AUTHOR_NAME: 'essai', GIT_AUTHOR_EMAIL: 'essai@localhost', GIT_COMMITTER_NAME: 'essai', GIT_COMMITTER_EMAIL: 'essai@localhost' };
for (const k of Object.keys(env)) if (k.startsWith('GIT_') && !k.startsWith('GIT_AUTHOR') && !k.startsWith('GIT_COMMITTER')) delete env[k];
const git = (dir: string, ...args: string[]) => execFileSync('git', ['-C', dir, ...args], { env, encoding: 'utf8' }).trim();

/** Dépôt jetable : le projet « demo » dans le sous-dossier app, sources dans app/src et app/public, notice hors des sources. */
function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctb-states-'));
  const dir = path.join(root, 'app');
  const write = (rel: string, text: string) => {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), text);
  };
  write('src/server.js', 'console.log(1);\n');
  write('src/lib/a.js', 'export const a = 1;\n');
  write('public/app.js', 'document.title = "x";\n');
  write('NOTICE.md', 'notice\n');
  fs.chmodSync(path.join(dir, 'src/server.js'), 0o755);
  git(root, 'init', '-q', '-b', 'main');
  git(root, 'add', '.');
  git(root, 'commit', '-q', '-m', 'premier');
  const contract = {
    name: 'demo',
    dir,
    sources: [
      { dir: 'demo/src', side: 'server' },
      { dir: 'demo/public', side: 'browser', urlPrefix: '/static/' },
    ],
  } as unknown as Contract;
  return { root, dir, write, contract, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}

const fingerprint = (root: string) => [
  git(root, 'rev-parse', 'HEAD'),
  git(root, 'for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads', 'refs/tags'),
  fs.readFileSync(path.join(root, '.git', 'index')).toString('hex'),
  fs.readFileSync(path.join(root, '.git', 'config'), 'utf8'),
  execFileSync('git', ['--no-optional-locks', '-C', root, 'status', '--porcelain', '--untracked-files=all'], { env, encoding: 'utf8' }),
].join('\n');

test('l état du dossier de travail égale celui du commit qui le livre, après réécriture du message et regroupement', async () => {
  const f = fixture();
  try {
    const { repo, layout } = await layoutOf(f.contract);
    assert.ok(repo);
    assert.equal(layout.prefix, 'app');
    const work = workingState(f.contract, layout);
    assert.deepEqual(work.files.map((x) => x.path), ['app/public/app.js', 'app/src/lib/a.js', 'app/src/server.js']);
    assert.equal(work.files.find((x) => x.path === 'app/src/server.js')?.mode, '100755');
    const head = await commitState(f.contract, repo, 'HEAD');
    assert.equal(head.state, work.state);

    f.write('NOTICE.md', 'autre notice\n');
    assert.equal(workingState(f.contract, layout).state, work.state, 'un fichier hors des sources ne change pas l état');

    f.write('src/lib/a.js', 'export const a = 2;\n');
    const changed = workingState(f.contract, layout);
    assert.notEqual(changed.state, work.state);
    assert.deepEqual(compareFiles(work.files, changed.files), { added: [], removed: [], modified: ['app/src/lib/a.js'] });
    git(f.root, 'commit', '-q', '-am', 'deux');
    f.write('src/lib/b.js', 'export const b = 1;\n');
    git(f.root, 'add', '.');
    git(f.root, 'commit', '-q', '-m', 'trois');
    const final = workingState(f.contract, layout);
    assert.equal((await commitState(f.contract, repo, 'HEAD')).state, final.state);
    git(f.root, 'commit', '-q', '--amend', '-m', 'message réécrit');
    git(f.root, 'reset', '-q', '--soft', 'HEAD~2');
    git(f.root, 'commit', '-q', '-m', 'regroupé');
    assert.equal((await commitState(f.contract, repo, 'HEAD')).state, final.state);
  } finally {
    f.cleanup();
  }
});

test('garder un état écrit seulement des objets et la référence privée', async () => {
  const f = fixture();
  try {
    const { repo, layout } = await layoutOf(f.contract);
    f.write('src/lib/a.js', 'export const a = 3;\n');
    f.write('src/extra.js', 'non suivi\n');
    const before = fingerprint(f.root);
    const work = workingState(f.contract, layout);
    const commit = await storeState(repo!, 'demo', work.state, work.files.map((x) => ({ ...x, ...work.contents.get(x.path)! })));
    assert.equal(fingerprint(f.root), before);
    assert.equal(git(f.root, 'rev-parse', `${stateRef('demo')}^{tree}`), work.state);
    assert.equal(git(f.root, 'rev-parse', stateRef('demo')), commit);
    assert.equal(git(f.root, 'show', `${stateRef('demo')}:app/src/extra.js`), 'non suivi');
    assert.equal(await storeState(repo!, 'demo', work.state, []), commit, 'un état déjà gardé ne crée pas de commit');
    f.write('src/lib/a.js', 'export const a = 4;\n');
    const next = workingState(f.contract, layout);
    const second = await storeState(repo!, 'demo', next.state, next.files.map((x) => ({ ...x, ...next.contents.get(x.path)! })));
    assert.equal(git(f.root, 'rev-parse', `${second}^`), commit);
    const bare = fs.mkdtempSync(path.join(os.tmpdir(), 'ctb-states-bare-'));
    try {
      git(bare, 'init', '-q', '--bare');
      git(f.root, 'push', '-q', '--all', bare);
      git(f.root, 'push', '-q', '--tags', bare);
      assert.equal(git(bare, 'for-each-ref', 'refs/ctb'), '');
    } finally {
      fs.rmSync(bare, { recursive: true, force: true });
    }
  } finally {
    f.cleanup();
  }
});

test('l observation du dépôt dit la branche, le commit et la propreté sans écrire l index', async () => {
  const f = fixture();
  try {
    const clean = await observeRepository(f.dir);
    assert.ok(clean.repository);
    assert.equal(clean.branch, 'main');
    assert.equal(clean.clean, true);
    f.write('src/lib/a.js', 'modifié\n');
    const index = fs.readFileSync(path.join(f.root, '.git', 'index')).toString('hex');
    const dirty = await observeRepository(f.dir);
    assert.ok(dirty.repository && !dirty.clean);
    assert.equal(fs.readFileSync(path.join(f.root, '.git', 'index')).toString('hex'), index);
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'ctb-states-none-'));
    try {
      assert.equal(await repositoryOf(outside), null);
      assert.deepEqual(await observeRepository(outside), { repository: false });
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  } finally {
    f.cleanup();
  }
});

test('la CI dit l écart à l état attesté et distingue une source non suivie par Git d une différence de contenu', async () => {
  const f = fixture();
  try {
    f.write('src/local.js', 'non suivi\n');
    const { layout } = await layoutOf(f.contract);
    const attested = { ...workingState(f.contract, layout), untracked: ['app/src/local.js'] };
    assert.deepEqual(attestedLines('demo', 3, attested, compareToAttested(f.contract, attested)), [`Sources de demo conformes à la baseline 3 (état ${attested.state.slice(0, 12)}).`]);
    fs.rmSync(path.join(f.dir, 'src/local.js'));
    f.write('src/lib/a.js', 'autre\n');
    const gap = compareToAttested(f.contract, attested);
    assert.equal(gap.conform, false);
    assert.deepEqual(gap.untrackedMissing, ['app/src/local.js']);
    assert.deepEqual(gap.modified, ['app/src/lib/a.js']);
    const still = attestedLines('demo', 3, attested, gap, await trackedNow(f.dir));
    assert.equal(still[1], '  absents, hors du suivi de Git à la baseline : app/src/local.js ; toujours hors du suivi de Git : app/src/local.js');
    assert.match(still[2], /contenu différent : app\/src\/lib\/a\.js/);
    f.write('src/local.js', 'non suivi\n');
    git(f.root, 'add', 'app/src/local.js');
    git(f.root, 'commit', '-q', '-m', 'fichier local suivi');
    fs.rmSync(path.join(f.dir, 'src/local.js'));
    const now = attestedLines('demo', 3, attested, compareToAttested(f.contract, attested), await trackedNow(f.dir));
    assert.equal(now[1], '  absents, hors du suivi de Git à la baseline : app/src/local.js ; suivies par Git maintenant : app/src/local.js');
    assert.ok(now.every((line) => !line.includes('aucun commit')));
  } finally {
    f.cleanup();
  }
});
