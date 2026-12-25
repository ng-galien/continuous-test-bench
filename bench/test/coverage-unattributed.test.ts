import { test } from 'node:test';
import assert from 'node:assert/strict';
import { coverageSummary, unattributedOf, unattributedReason, unattributedSummary } from '../src/readings.ts';
import { mapCoverage, noteBrowserScript, ownBrowserScript, unmappedBrowserReason, unmappedBrowserScripts } from '../src/step-trace.ts';
import { coverageDigestText } from '../bin/ctb.ts';

test('un script du navigateur servi sans carte est noté avec sa raison, puis retiré quand il se rattache', () => {
  const contract = { baseUrl: 'http://127.0.0.1:4600' };
  assert.equal(ownBrowserScript(contract, 'http://127.0.0.1:4600/assets/index-abc.js'), true);
  assert.equal(ownBrowserScript(contract, 'http://127.0.0.1:4600/node_modules/.vite/deps/react.js'), false);
  assert.equal(ownBrowserScript(contract, 'https://cdn.example.org/lib.js'), false);
  noteBrowserScript('atelier', 'http://127.0.0.1:4600/assets/index-abc.js?v=3', unmappedBrowserReason);
  assert.deepEqual(unmappedBrowserScripts('atelier').map((x) => [x.url, x.reason]), [['http://127.0.0.1:4600/assets/index-abc.js', 'sans carte de sources, lignes non rattachables']]);
  noteBrowserScript('atelier', 'http://127.0.0.1:4600/assets/index-abc.js', null);
  assert.deepEqual(unmappedBrowserScripts('atelier'), []);
});

test('les fichiers aux lignes non rattachables sont nommés, avec la raison, et sortent des taux', async () => {
  const pool = {
    query: async () => ({ rows: [{ server: { 'server/app.ts': 'texte exécuté différent du fichier, sans carte de sources' }, browser: [{ url: 'http://127.0.0.1:4600/assets/index.js', reason: unmappedBrowserReason, at: 'x' }] }] }),
  } as any;
  const u = await unattributedOf(pool, { name: 'atelier' });
  assert.equal(unattributedReason(u, { file: 'server/app.ts', side: 'server', byStep: 0 }), 'texte exécuté différent du fichier, sans carte de sources');
  assert.equal(unattributedReason(u, { file: 'server/db.ts', side: 'server', byStep: 0 }), null);
  assert.equal(unattributedReason(u, { file: 'client/App.tsx', side: 'browser', byStep: 0 }), '1 script du navigateur sans carte de sources, lignes non rattachables');
  assert.equal(unattributedReason(u, { file: 'client/Seen.tsx', side: 'browser', byStep: 4 }), null);
  const summary = unattributedSummary(u, ['server/app.ts', 'client/App.tsx']);
  assert.equal(summary!.files, 2);
  assert.equal(unattributedSummary({ server: [], browser: [] }, []), null);
  const text = coverageDigestText({ exercisedShare: 40, byStepShare: 30, lines: 100, notAttested: 60, notAttributed: summary, server: { files: 2, lines: 100, byStep: 30, exercisedShare: 40 }, browser: { files: 0 }, byDirectory: [], mostNotAttested: [] });
  assert.deepEqual(text.slice(0, 4), [
    'Couverture : 40 % exercée (30 % par un pas) sur 100 lignes ; 60 sans exécution attestée',
    '2 fichiers sans taux : lignes non rattachables aux pas',
    '  navigateur http://127.0.0.1:4600/assets/index.js : sans carte de sources, lignes non rattachables',
    '  serveur server/app.ts : texte exécuté différent du fichier, sans carte de sources',
  ]);
});

test('le résumé donne les taux par dossier et les fichiers aux plus nombreuses lignes sans exécution attestée', () => {
  const f = (file: string, lines: number, byStep: number, notAttested: number) => ({ file, lines, byStep, startupOnly: 0, notAttested });
  const files = [f('server/a.ts', 10, 5, 5), f('server/b.ts', 10, 10, 0), f('client/c.ts', 20, 0, 20), ...Array.from({ length: 25 }, (_, i) => f(`lib/x${i}.ts`, 3, 2, 1))];
  const s = coverageSummary(files);
  assert.deepEqual(s.byDirectory.find((d) => d.dir === 'server'), { dir: 'server', files: 2, lines: 20, byStep: 15, notAttested: 5, exercisedShare: 75 });
  assert.equal(s.mostNotAttested.length, 20);
  assert.deepEqual(s.mostNotAttested.slice(0, 2).map((x) => x.file), ['client/c.ts', 'server/a.ts']);
});

test('le morceau d exécution du bundler, sans source du projet, n est pas noté non rattachable ; un script du projet sans carte l est', async () => {
  const contract = { name: 'bundle-runtime', dir: '/srv/bundle-runtime', baseUrl: 'http://127.0.0.1:4601', sources: [{ dir: 'bundle-runtime/src', side: 'browser' }] } as any;
  const pool = { query: async () => ({ rows: [] }) } as any;
  const fn = { functionName: '', isBlockCoverage: true, ranges: [{ startOffset: 0, endOffset: 10, count: 1 }] };
  await mapCoverage(pool, contract, [
    { scriptId: '1', url: 'http://127.0.0.1:4601/assets/rolldown-runtime-Dp.js', source: '// \\0rolldown/runtime.js\nvar __create = Object.create;\n', functions: [fn] },
    { scriptId: '2', url: 'http://127.0.0.1:4601/assets/index-abc.js', source: 'console.log(1);\n', functions: [fn] },
  ]);
  assert.deepEqual(unmappedBrowserScripts('bundle-runtime').map((x) => x.url), ['http://127.0.0.1:4601/assets/index-abc.js']);
});
