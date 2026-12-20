import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { hurlFailure, junit, playwrightFailure, resolvePlaywrightCli, withoutSecrets } from '../bin/ci.ts';

const source = [
  '# Généré par le banc. Ne pas modifier à la main.',
  '',
  '# Écrire une note',
  'POST http://127.0.0.1:1/notes',
  'HTTP 201',
  '',
  '# Lire le carnet',
  'GET http://127.0.0.1:1/notes',
  'HTTP 200',
  '[Asserts]',
  'jsonpath "$[0].text" == "{{mot_de_passe}}"',
  '',
].join('\n');

const entry = (index: number, line: number, asserts: { line: number; success: boolean; message?: string }[]) => ({ index, line, asserts });

test('un échec Hurl nomme le pas et la requête de l’assertion, sans valeur observée', () => {
  const report = [{ entries: [
    entry(1, 4, [{ line: 5, success: true }]),
    entry(2, 8, [{ line: 9, success: true }, { line: 11, success: false, message: 'actual: string <valeur-secrete>' }]),
  ] }];
  const failure = hurlFailure(source, report);
  assert.equal(failure, 'pas 2 (Lire le carnet) · jsonpath "$[0].text"');
  assert.doesNotMatch(failure, /valeur-secrete/);
});

test('un statut HTTP en défaut et une requête sans réponse sont nommés', () => {
  assert.equal(hurlFailure(source, [{ entries: [entry(1, 4, [{ line: 5, success: false }])] }]), 'pas 1 (Écrire une note) · statut HTTP');
  assert.equal(hurlFailure(source, [{ entries: [entry(1, 4, [])] }]), 'pas 1 (Écrire une note) · requête en échec');
  assert.equal(hurlFailure(source, null), 'rapport Hurl illisible');
});

test('un échec Playwright nomme le pas et la mesure du runtime projeté', () => {
  const report = { suites: [{ specs: [{ tests: [{ results: [{ error: { message: 'Error: Pas 3 · Texte affiché différent.' }, errors: [] }] }] }] }] };
  assert.equal(playwrightFailure(report), 'pas 3 · Texte affiché différent.');
  assert.equal(playwrightFailure({ errors: [{ message: 'Error: Connexion du compte · Secret requis · pw' }] }), 'connexion du compte · Secret requis · pw');
  assert.equal(playwrightFailure({ errors: [{ message: 'Test timeout of 60000ms exceeded.' }] }), 'délai du test dépassé');
});

test('le JUnit porte le parcours, le pas et la mesure, sans secret', () => {
  const failure = withoutSecrets('pas 2 · jsonpath "$.jeton" valeur-secrete', { pw: 'valeur-secrete' });
  const xml = junit('prod', [{ test: { journey: 'lire', project: 'app', file: 'u/lire.hurl', sha256: '0'.repeat(64), secrets: [], variables: {} }, ok: false, seconds: 1, failure }]);
  assert.match(xml, /<testcase classname="app" name="lire" time="1\.000"><failure message="Échec Hurl · pas 2 · jsonpath &quot;\$\.jeton&quot; \*\*\*"\/>/);
  assert.doesNotMatch(xml, /valeur-secrete/);
});

test('resolvePlaywrightCli préfère le @playwright/test du dépôt cible et se replie sur celui du banc', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctb-pw-resolve-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const localRepo = path.join(root, 'with-pw');
  const localPkg = path.join(localRepo, 'node_modules', '@playwright', 'test');
  const localCli = path.join(localPkg, 'cli.js');
  const localProjected = path.join(localRepo, 'bench', 'projected');
  fs.mkdirSync(localPkg, { recursive: true });
  fs.mkdirSync(localProjected, { recursive: true });
  fs.writeFileSync(path.join(localPkg, 'package.json'), JSON.stringify({ name: '@playwright/test', exports: { './cli': './cli.js' } }));
  fs.writeFileSync(localCli, '// local playwright cli\n');

  const resolvedLocal = resolvePlaywrightCli(localProjected);
  assert.equal(fs.realpathSync(resolvedLocal.cli), fs.realpathSync(localCli));
  assert.equal(resolvedLocal.nodePath, undefined);

  const bareProjected = path.join(root, 'without-pw', 'bench', 'projected');
  fs.mkdirSync(bareProjected, { recursive: true });
  const ctbCli = createRequire(import.meta.url).resolve('@playwright/test/cli');
  const resolvedFallback = resolvePlaywrightCli(bareProjected);
  assert.equal(fs.realpathSync(resolvedFallback.cli), fs.realpathSync(ctbCli));
  assert.ok(resolvedFallback.nodePath);
  assert.equal(fs.existsSync(path.join(resolvedFallback.nodePath, '@playwright', 'test')), true);
});
