import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { fileIconName, folderIconName, themedFileIcon } from '../screen/file-icons.ts';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

test('icône d un fichier : son nom, puis l extension la plus longue, sinon l icône commune', () => {
  assert.equal(fileIconName('token-hub/src/server.ts'), 'typescript');
  assert.equal(fileIconName('token-hub/src/server.test.ts'), 'test-ts');
  assert.equal(fileIconName('a/b.mjs'), 'javascript');
  assert.equal(fileIconName('db/0001-initial.sql'), 'database');
  assert.equal(fileIconName('screen/index.html'), 'html');
  assert.equal(fileIconName('screen/screen.css'), 'css');
  assert.equal(fileIconName('docs/guide.md'), 'markdown');
  assert.equal(fileIconName('package.json'), 'nodejs');
  assert.equal(fileIconName('tsconfig.json'), 'tsconfig');
  assert.equal(fileIconName('schemas/x.json'), 'json');
  assert.equal(fileIconName('a/sans-type'), 'file');
  assert.equal(folderIconName('token-hub/src', false), 'folder-src');
  assert.equal(folderIconName('token-hub/src', true), 'folder-src-open');
  assert.equal(folderIconName('a/quelconque', true), 'folder-open');
  assert.match(themedFileIcon('x.ts'), /^<span class="fi " data-icon="typescript"><svg aria-hidden="true"/);
});

test('le module des icônes suit le thème installé', () => {
  const r = spawnSync(process.execPath, [path.join(root, 'scripts', 'file-icons.ts'), '--check'], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
});
