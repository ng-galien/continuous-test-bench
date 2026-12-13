import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { repositoryOf } from '../src/repository.ts';
import {
  WorkspaceIgnore,
  collectServerExtraIgnoreRules,
  loadWorkspaceIgnore,
  rebaseAncestorIgnoreLine,
} from '../src/workspace-ignore.ts';
import { listWorkingFiles } from '../src/workspace-proxy.ts';

const tempDirs: string[] = [];
function mkTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

after(() => {
  for (const dir of tempDirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function writeFiles(root: string, files: Record<string, string>) {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
  }
}

test('WorkspaceIgnore : sémantique .gitignore polyglotte complète (Java, Python, Rust, .NET, Node)', () => {
  const ignore = new WorkspaceIgnore({
    secretsRel: 'bench/secrets.local.json',
    groups: [
      {
        base: '',
        patterns: [
          '# Commentaire et ligne vide',
          '',
          'target/',
          '*.class',
          '.gradle/',
          '.venv/',
          '__pycache__/',
          '*.py[cod]',
          'bin/',
          'obj/',
          'dist/*',
          '!dist/keep.txt',
          '/root-only.log',
          'nested/exact.tmp',
          '**/generated/**',
          '\\#literal-hash.txt',
          'trailing-space\\ ',
          'build/',
          '!build/cannot-reinclude.txt',
          '!.git',
        ],
      },
      {
        base: 'services/python-api',
        patterns: [
          '*.egg-info/',
          '!local-override.pyc',
        ],
      },
    ],
    trackedPaths: ['target/committed.txt', 'services/python-api/tracked.pyc'],
  });

  // Java / Maven / Gradle / Rust
  assert.equal(ignore.isIgnored('target', true), true);
  assert.equal(ignore.isIgnored('target/app.jar', false), true);
  assert.equal(ignore.isIgnored('sub/target/classes/Main.class', false), true);
  assert.equal(ignore.isIgnored('src/Main.class', false), true);
  assert.equal(ignore.isIgnored('src/Main.java', false), false);
  assert.equal(ignore.isIgnored('.gradle/caches/a.bin', false), true);

  // Python
  assert.equal(ignore.isIgnored('.venv/bin/python', false), true);
  assert.equal(ignore.isIgnored('pkg/__pycache__/mod.cpython-312.pyc', false), true);
  assert.equal(ignore.isIgnored('pkg/mod.pyc', false), true);
  assert.equal(ignore.isIgnored('pkg/mod.pyo', false), true);
  assert.equal(ignore.isIgnored('pkg/mod.py', false), false);

  // .NET
  assert.equal(ignore.isIgnored('bin/Debug/app.dll', false), true);
  assert.equal(ignore.isIgnored('obj/project.assets.json', false), true);

  // Négation `!` : autorisée quand seul le contenu `dist/*` est ignoré, refusée quand le dossier `build/` est ignoré
  assert.equal(ignore.isIgnored('dist', true), false);
  assert.equal(ignore.isIgnored('dist/bundle.js', false), true);
  assert.equal(ignore.isIgnored('dist/keep.txt', false), false);
  assert.equal(ignore.isIgnored('build/cannot-reinclude.txt', false), true);

  // Ancrages, globs `**`, échappements
  assert.equal(ignore.isIgnored('root-only.log', false), true);
  assert.equal(ignore.isIgnored('sub/root-only.log', false), false);
  assert.equal(ignore.isIgnored('nested/exact.tmp', false), true);
  assert.equal(ignore.isIgnored('other/nested/exact.tmp', false), false);
  assert.equal(ignore.isIgnored('a/b/generated/c/d.txt', false), true);
  assert.equal(ignore.isIgnored('#literal-hash.txt', false), true);
  assert.equal(ignore.isIgnored('trailing-space ', false), true);
  assert.equal(ignore.isIgnored('trailing-space', false), false);

  // `.gitignore` imbriqué : priorité locale sur la racine
  assert.equal(ignore.isIgnored('services/python-api/app.egg-info/PKG-INFO', false), true);
  assert.equal(ignore.isIgnored('services/python-api/local-override.pyc', false), false);
  assert.equal(ignore.isIgnored('services/other/local-override.pyc', false), true);

  // Fichiers déjà suivis par Git (`trackedPaths`) : jamais masqués, et `shouldSkipDir` descend dans `target`
  assert.equal(ignore.isIgnored('target/committed.txt', false), false);
  assert.equal(ignore.shouldSkipDir('target'), false);
  assert.equal(ignore.shouldSkipDir('.venv'), true);
  assert.equal(ignore.isIgnored('services/python-api/tracked.pyc', false), false);

  // Invariants de sécurité toujours bloqués malgré `!.git`
  assert.equal(ignore.isIgnored('.git', true), true);
  assert.equal(ignore.isIgnored('.git/HEAD', false), true);
  assert.equal(ignore.isIgnored('sub/.git/config', false), true);
  assert.equal(ignore.isIgnored('bench/secrets.local.json', false), true);
  assert.equal(ignore.isIgnored('bench/secrets.json', false), true);

  // `shouldSkipWatchPath` : coupe les artefacts ignorés, laisse toujours passer `.gitignore` et les suivis
  assert.equal(ignore.shouldSkipWatchPath('.gitignore'), false);
  assert.equal(ignore.shouldSkipWatchPath('services/python-api/.gitignore'), false);
  assert.equal(ignore.shouldSkipWatchPath('target/committed.txt'), false);
  assert.equal(ignore.shouldSkipWatchPath('target/app.jar'), true);
  assert.equal(ignore.shouldSkipWatchPath('.venv/lib/site.py'), true);
  assert.equal(ignore.shouldSkipWatchPath('.git/index'), true);
  assert.equal(ignore.shouldSkipWatchPath('bench/secrets.local.json'), true);
});

test('Symétrie exacte entre `git ls-files --exclude-standard`, `listWorkingFiles` hors-Git et `loadWorkspaceIgnore`', async () => {
  const gitRepoDir = mkTempDir('ctb-ignore-git-');
  const plainDir = mkTempDir('ctb-ignore-plain-');

  const layout: Record<string, string> = {
    '.gitignore': ['target/', '.venv/', '__pycache__/', '*.pyc', 'dist/*', '!dist/keep.txt', '/root.tmp', ''].join('\n'),
    'sub/.gitignore': ['*.generated.ts', '!keep.pyc', ''].join('\n'),
    'src/Main.java': 'class Main {}\n',
    'src/app.py': 'print("ok")\n',
    'src/root.tmp': 'allowed in subdir\n',
    'root.tmp': 'ignored at root\n',
    'target/app.jar': 'binary\n',
    '.venv/bin/python': 'venv\n',
    'pkg/__pycache__/a.pyc': 'bytecode\n',
    'dist/bundle.js': 'built\n',
    'dist/keep.txt': 'kept\n',
    'sub/code.ts': 'export const ok = 1;\n',
    'sub/types.generated.ts': 'export type X = 1;\n',
    'sub/keep.pyc': 'unignored by nested gitignore\n',
    'node_modules/pkg/index.js': 'not ignored unless listed in gitignore\n',
  };

  writeFiles(gitRepoDir, layout);
  writeFiles(plainDir, layout);

  const git = (args: string[]) => execFileSync('git', args, { cwd: gitRepoDir, encoding: 'utf8' });
  git(['init', '-b', 'main']);
  git(['config', 'user.name', 'Test User']);
  git(['config', 'user.email', 'test@example.com']);
  // Ajoute aussi une règle `.git/info/exclude`
  fs.writeFileSync(path.join(gitRepoDir, '.git', 'info', 'exclude'), '*.local-cache\n', 'utf8');
  writeFiles(gitRepoDir, { 'src/scratch.local-cache': 'excluded by git info\n' });
  writeFiles(plainDir, { 'src/scratch.local-cache': 'not excluded without info/exclude\n' });

  // 1) Serveur Git (`listWorkingFiles` via `git ls-files`)
  const gitListed = (await listWorkingFiles({ dir: gitRepoDir, secrets: undefined }, null)).map((f) => f.path);

  // 2) Client sans `.git` recevant `extraRules` (`.git/info/exclude`) depuis le serveur
  const repo = await repositoryOf(gitRepoDir);
  const extraRules = collectServerExtraIgnoreRules(gitRepoDir, repo);
  const clientIgnore = loadWorkspaceIgnore(gitRepoDir, { extraRules });

  const walkedClient: string[] = [];
  const walk = (absDir: string, relDir: string) => {
    for (const d of fs.readdirSync(absDir, { withFileTypes: true })) {
      if (d.name === '.git' || d.isSymbolicLink()) continue;
      const rel = relDir ? `${relDir}/${d.name}` : d.name;
      if (d.isDirectory()) {
        if (clientIgnore.shouldSkipDir(rel)) continue;
        walk(path.join(absDir, d.name), rel);
      } else if (d.isFile()) {
        if (!clientIgnore.isIgnored(rel, false)) walkedClient.push(rel);
      }
    }
  };
  walk(gitRepoDir, '');
  walkedClient.sort((a, b) => a.localeCompare(b));

  assert.deepEqual(walkedClient, gitListed);
  assert.equal(gitListed.includes('target/app.jar'), false);
  assert.equal(gitListed.includes('.venv/bin/python'), false);
  assert.equal(gitListed.includes('pkg/__pycache__/a.pyc'), false);
  assert.equal(gitListed.includes('dist/bundle.js'), false);
  assert.equal(gitListed.includes('dist/keep.txt'), true);
  assert.equal(gitListed.includes('sub/types.generated.ts'), false);
  assert.equal(gitListed.includes('sub/keep.pyc'), true);
  assert.equal(gitListed.includes('src/scratch.local-cache'), false);
  // Sans règle `node_modules/` dans `.gitignore`, `node_modules` n'est plus filtré en dur !
  assert.equal(gitListed.includes('node_modules/pkg/index.js'), true);

  // 3) Serveur fallback hors Git (`listWorkingFiles` sur un dossier sans `.git`)
  const plainListed = (await listWorkingFiles({ dir: plainDir, secrets: undefined }, null)).map((f) => f.path);
  assert.equal(plainListed.includes('target/app.jar'), false);
  assert.equal(plainListed.includes('.venv/bin/python'), false);
  assert.equal(plainListed.includes('pkg/__pycache__/a.pyc'), false);
  assert.equal(plainListed.includes('dist/bundle.js'), false);
  assert.equal(plainListed.includes('dist/keep.txt'), true);
  assert.equal(plainListed.includes('sub/types.generated.ts'), false);
  assert.equal(plainListed.includes('sub/keep.pyc'), true);
  assert.equal(plainListed.includes('node_modules/pkg/index.js'), true);
});

test('Monorepo : rebase des règles `.gitignore` ancêtres et `.git/info/exclude` sur `repo.prefix`', async () => {
  assert.equal(rebaseAncestorIgnoreLine('*.class', 'apps/java-api'), '*.class');
  assert.equal(rebaseAncestorIgnoreLine('target/', 'apps/java-api'), 'target/');
  assert.equal(rebaseAncestorIgnoreLine('/apps/java-api/custom-out/', 'apps/java-api'), '/custom-out/');
  assert.equal(rebaseAncestorIgnoreLine('/apps/other-api/custom-out/', 'apps/java-api'), null);
  assert.equal(rebaseAncestorIgnoreLine('/root-only.log', 'apps/java-api'), null);
  assert.equal(rebaseAncestorIgnoreLine('apps/**/generated/', 'apps/java-api'), '**/generated/');

  const monoRoot = mkTempDir('ctb-ignore-mono-');
  const subProject = path.join(monoRoot, 'apps', 'java-api');
  writeFiles(monoRoot, {
    '.gitignore': ['/root-only.log', '/apps/java-api/custom-out/', '/apps/other-api/build/', '*.class', ''].join('\n'),
    'apps/java-api/src/App.java': 'class App {}\n',
    'apps/java-api/root-only.log': 'not ignored here because anchored at monorepo root\n',
    'apps/java-api/custom-out/gen.txt': 'ignored via rebased ancestor rule\n',
    'apps/java-api/build/ok.txt': 'not ignored (rule was for other-api)\n',
    'apps/java-api/src/App.class': 'ignored via unanchored ancestor rule\n',
  });

  const git = (args: string[]) => execFileSync('git', args, { cwd: monoRoot, encoding: 'utf8' });
  git(['init', '-b', 'main']);
  fs.writeFileSync(path.join(monoRoot, '.git', 'info', 'exclude'), '/apps/java-api/.idea/\n', 'utf8');

  const repo = await repositoryOf(subProject);
  assert.equal(repo?.prefix, 'apps/java-api');
  const extraRules = collectServerExtraIgnoreRules(subProject, repo);
  const ignore = loadWorkspaceIgnore(subProject, { extraRules });

  assert.equal(ignore.isIgnored('root-only.log', false), false);
  assert.equal(ignore.isIgnored('custom-out/gen.txt', false), true);
  assert.equal(ignore.isIgnored('build/ok.txt', false), false);
  assert.equal(ignore.isIgnored('src/App.class', false), true);
  assert.equal(ignore.isIgnored('.idea/workspace.xml', false), true);
  assert.equal(ignore.isIgnored('src/App.java', false), false);
});
