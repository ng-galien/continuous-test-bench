import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { isScript, servedPath, validateVariables } from '../src/common.ts';
import { chooseJourneys, guardSourceActivity, journeyTouched, noteSourceActivity, onSourcesChanged, pageWideReach, replaceContract } from '../src/selection.ts';
import { runByAccount } from '../src/account-batch.ts';
import { openSession } from '../src/sessions.ts';
import { withTimeout } from '../src/replay.ts';
import { ServerCoverage } from '../src/inspector.ts';
import { changedLines, moduleLevelLines } from '../src/sources.ts';
import type { Contract } from '../src/config.ts';
import type { Project } from '../src/project.ts';

const contract = {
  sources: [
    { dir: 'sample-app', side: 'server', exclude: ['public'] },
    { dir: 'sample-app/public', side: 'browser', urlPrefix: '/static/' },
  ],
} as unknown as Contract;

test('un fichier servi au navigateur a son chemin public, un fichier serveur n en a pas', () => {
  assert.equal(servedPath(contract, 'sample-app/public/style.css'), '/static/style.css');
  assert.equal(servedPath(contract, 'sample-app/server.js'), null);
  assert.ok(isScript('sample-app/public/list.js'));
  assert.ok(!isScript('sample-app/public/style.css'));
});

test('la sélection rapporte les lignes à la version vue par le parcours', () => {
  const seen = ['function a() {', '  return 1;', '}', '', 'function b() {', '  return 2;', '}'].join('\n');
  const coverage = { hash: 'v1', lines: [5, 6, 7], functions: [{ start: 5, end: 7 }] };
  const shifted = 'function x() {\n  return 0;\n}\n\n' + seen.replace('return 2', 'return 3');
  assert.ok(journeyTouched(coverage, { toHash: 'v3', newChanged: [] }, changedLines(seen, shifted)));
  const onlyA = seen.replace('return 1', 'return 9');
  assert.ok(!journeyTouched(coverage, { toHash: 'v2', newChanged: [] }, changedLines(seen, onlyA)));
  assert.ok(journeyTouched(coverage, { toHash: 'v1', newChanged: [6] }, null));
  assert.ok(!journeyTouched(coverage, { toHash: 'v1', newChanged: [2] }, null));
});

test('un changement du propriétaire du parcours invalide le rejeu indépendamment du déclencheur', () => {
  const projects = new Map<string, Project>();
  const idp = { name: 'idp-app', activitySeq: 1, shared: { projects } } as unknown as Project;
  const notes = { name: 'notes-app', activitySeq: 2, shared: { projects } } as unknown as Project;
  projects.set(idp.name, idp);
  projects.set(notes.name, notes);
  const trigger = guardSourceActivity(idp);
  const owner = guardSourceActivity(notes);
  assert.equal(trigger() ?? owner(), null);
  noteSourceActivity(notes);
  assert.equal(trigger(), null);
  assert.match(owner() ?? '', /sources du projet notes-app modifiées/);
});

test('un délai limite rejette une promesse sans fin', async () => {
  await assert.rejects(withTimeout(new Promise(() => {}), 50), /sans réponse après 50 ms/);
  assert.equal(await withTimeout(Promise.resolve(3), 50), 3);
});

test('le processus observé se termine même quand le banc tient son inspecteur', async () => {
  const child = spawn(process.execPath, ['--inspect=127.0.0.1:0', '-e', "process.on('SIGTERM', () => process.exit(0)); setInterval(() => {}, 1000)"], { stdio: ['ignore', 'ignore', 'pipe'] });
  const address = await new Promise<string>((resolve, reject) => {
    let err = '';
    child.stderr!.on('data', (d) => {
      err += d;
      const m = /ws:\/\/(127\.0\.0\.1:\d+)\//.exec(err);
      if (m) resolve(m[1]);
    });
    setTimeout(() => reject(new Error('inspecteur non ouvert')), 5000);
  });
  const inspector = new ServerCoverage(address);
  await inspector.ensure();
  assert.ok(inspector.connected);
  const exited = new Promise<number | null>((resolve) => child.on('exit', (code) => resolve(code)));
  child.kill('SIGTERM');
  const code = await withTimeout(exited, 3000).catch(() => 'bloqué');
  inspector.close();
  if (code === 'bloqué') child.kill('SIGKILL');
  assert.notEqual(code, 'bloqué');
});

test('témoin : une session de profilage tenue sans détachement bloque la sortie du processus', async () => {
  const child = spawn(process.execPath, ['--inspect=127.0.0.1:0', '-e', "process.on('SIGTERM', () => process.exit(0)); setInterval(() => {}, 1000)"], { stdio: ['ignore', 'ignore', 'pipe'] });
  let err = '';
  const address = await new Promise<string>((resolve) =>
    child.stderr!.on('data', (d) => {
      err += d;
      const m = /ws:\/\/(127\.0\.0\.1:\d+)\//.exec(err);
      if (m) resolve(m[1]);
    }),
  );
  const [target] = (await (await fetch(`http://${address}/json/list`)).json()) as { webSocketDebuggerUrl: string }[];
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((r) => ws.addEventListener('open', r, { once: true }));
  const send = (id: number, method: string) =>
    new Promise((r) => {
      ws.addEventListener('message', (e) => JSON.parse(String(e.data)).id === id && r(null));
      ws.send(JSON.stringify({ id, method, params: method === 'Profiler.startPreciseCoverage' ? { callCount: true, detailed: true } : {} }));
    });
  await send(1, 'Profiler.enable');
  await send(2, 'Profiler.startPreciseCoverage');
  const exited = new Promise((resolve) => child.on('exit', resolve));
  child.kill('SIGTERM');
  const code = await withTimeout(exited, 1500).catch(() => 'bloqué');
  ws.close();
  child.kill('SIGKILL');
  assert.equal(code, 'bloqué');
  assert.match(err, /Waiting for the debugger to disconnect/);
});

const routes = [
  "const { render } = require('../../lib/page');",
  '',
  'function detail(id) {',
  "  return { name: 'book', body: `<h1>${id}</h1>` };",
  '}',
  '',
  'module.exports = {',
  "  routes: { 'GET /books/:id': ({ res, params }) => render(res, detail(params.id)) },",
  "  links: [{ slot: 'book', label: 'Modifier', href: ({ id }) => `/books/${id}/edit` }],",
  "  // commentaire",
  "  scripts: [{ page: 'book', src: 'edit.js' }],",
  '};',
].join('\n');

test('une déclaration de niveau module est distinguée du corps des fonctions', () => {
  assert.deepEqual(moduleLevelLines(routes, [1, 2, 3, 4, 5, 7, 8, 9, 10, 11, 12]), [1, 7, 8, 9, 11]);
  assert.deepEqual(moduleLevelLines(routes, [4]), []);
});

test('un lien, un script ou une feuille ajoutés à une page rejouent les parcours qui la traversent', () => {
  const refs = [
    { name: 'creation', network: [{ path: '/static/style.css' }, { path: '/static/books/detail.js' }] },
    { name: 'recherche', network: [{ path: '/static/style.css' }] },
    { name: 'api', network: [{ path: '/api/x' }] },
  ];
  const server = { path: 'app/features/loans/routes.js', side: 'server' as const, fromHash: 'a', toHash: 'b' };
  assert.equal(pageWideReach({ ...server, newChanged: [11] }, null, routes, refs), 'all');
  assert.equal(pageWideReach({ ...server, newChanged: [4] }, null, routes, refs), null);
  assert.equal(pageWideReach({ ...server, newChanged: [10] }, null, routes, refs), null);
  assert.equal(pageWideReach({ ...server, fromHash: null, newChanged: [1, 2, 3] }, null, routes, refs), 'all');
  assert.equal(pageWideReach({ ...server, toHash: null, newChanged: [] }, null, '', refs), 'all');
  const withoutScripts = routes.replace("  scripts: [{ page: 'book', src: 'edit.js' }],\n", '');
  assert.equal(pageWideReach({ ...server, newChanged: [] }, null, withoutScripts, refs, routes), 'all');
  assert.equal(pageWideReach({ ...server, newChanged: [] }, null, routes.replace('  // commentaire\n', ''), refs, routes), null);
  const css = { path: 'app/public/book-edit/book-edit.css', side: 'browser' as const, fromHash: null, toHash: 'c', newChanged: [1] };
  assert.deepEqual(pageWideReach(css, '/static/book-edit/book-edit.css', '', refs), ['creation', 'recherche']);
  assert.equal(pageWideReach({ ...css, fromHash: 'x' }, '/static/book-edit/book-edit.css', '', refs), null);
  assert.equal(pageWideReach({ ...css, path: 'app/public/loans/loan-status.js' }, '/static/loans/loan-status.js', '', refs), null);
});

test('un contrat relu remplace le contrat en place, pour chaque module qui le tient', () => {
  const held = { name: 'app', sources: [{ dir: 'app', side: 'server' }], extra: 1 } as any;
  const view = { contract: held };
  assert.equal(replaceContract(held, JSON.parse(JSON.stringify(held))), false);
  const next = { name: 'app', sources: [{ dir: 'app', side: 'server' }, { dir: 'app/features/loans/public', side: 'browser', urlPrefix: '/static/loans/' }] } as any;
  assert.equal(replaceContract(held, next), true);
  assert.deepEqual(view.contract, next);
  assert.equal('extra' in view.contract, false);
});

test('une dernière exécution non propre fait rejouer son parcours quand un fichier qu elle traverse change', () => {
  const notes = 'function load() {\n  return 1;\n}\nfunction submit() {\n  return 2;\n}\n';
  const changed = notes.replace('return 2', 'return 3');
  const blobs: Record<string, string> = { n1: notes, n2: changed };
  const cov = { 'sample-app/public/notes/notes.js': { hash: 'n1', side: 'browser' as const, lines: [1, 2, 3], functions: [{ name: 'load', start: 1, end: 3 }] } };
  const steps = [
    { name: 'pret-livre', coverage: {}, network: [{ path: '/static/books/detail.js' }] },
    { name: 'pret-livre', coverage: cov, network: [{ path: '/static/notes/notes.js' }, { path: '/static/notes/notes.css' }], run: { id: 442, outcome: 'deviations' } },
    { name: 'recherche-auteur', coverage: {}, network: [{ path: '/static/style.css' }] },
  ];
  const file = { path: 'sample-app/public/notes/notes.js', side: 'browser' as const, fromHash: 'n1', toHash: 'n2', newChanged: [5], functions: ['submit'] };
  const out = chooseJourneys(contract, [file], steps, (h) => blobs[h] ?? '');
  assert.deepEqual(out.selected.map((s) => s.journey), ['pret-livre']);
  assert.match(out.selected[0].why, /exécution 442/);
  const css = { path: 'sample-app/public/notes/notes.css', side: 'browser' as const, fromHash: 'c1', toHash: null, newChanged: [], functions: [] };
  const gone = chooseJourneys(contract, [css], steps, (h) => blobs[h] ?? '');
  assert.deepEqual(gone.selected.map((s) => s.journey), ['pret-livre']);
  assert.deepEqual(gone.unlinked, []);
});

test('une référence propre qui n exécute pas la fonction changée n est pas rejouée, et chaque rejeu a sa raison', () => {
  const notes = 'function load() {\n  return 1;\n}\nfunction noteItem() {\n  return 2;\n}\n';
  const blobs: Record<string, string> = { n1: notes, n2: notes.replace('return 2', 'return 3') };
  const loadOnly = { 'sample-app/public/notes/notes.js': { hash: 'n1', side: 'browser' as const, lines: [1, 2, 3], functions: [{ name: 'load', start: 1, end: 3 }] } };
  const both = { 'sample-app/public/notes/notes.js': { hash: 'n1', side: 'browser' as const, lines: [1, 2, 3, 4, 5, 6], functions: [{ name: 'load', start: 1, end: 3 }, { name: 'noteItem', start: 4, end: 6 }] } };
  const steps = [
    { name: 'creation-livre', coverage: loadOnly, network: [{ path: '/static/notes/notes.js' }] },
    { name: 'notes-lecture', ordinal: 3, coverage: both, network: [{ path: '/static/notes/notes.js' }] },
  ];
  const file = { path: 'sample-app/public/notes/notes.js', side: 'browser' as const, fromHash: 'n1', toHash: 'n2', newChanged: [5], functions: ['noteItem'] };
  const out = chooseJourneys(contract, [file], steps, (h) => blobs[h] ?? '');
  assert.deepEqual(out.selected, [{ journey: 'notes-lecture', why: 'ligne 5 de sample-app/public/notes/notes.js (version vue par la référence), noteItem, changée et exécutée par la référence au pas 3' }]);
});

test('des lignes de niveau module insérées dans un script exécuté par la référence le font rejouer', () => {
  const notes = 'const a = 1;\nfunction load() {\n  return a;\n}\n';
  const blobs: Record<string, string> = { n1: notes, n2: "import './probe.js';\n" + notes };
  const cov = { 'sample-app/public/notes/notes.js': { hash: 'n1', side: 'browser' as const, lines: [1, 2, 3, 4], functions: [{ name: 'load', start: 2, end: 4 }] } };
  const steps = [{ name: 'notes-lecture', coverage: cov, network: [{ path: '/static/notes/notes.js' }] }];
  const file = { path: 'sample-app/public/notes/notes.js', side: 'browser' as const, fromHash: 'n1', toHash: 'n2', newChanged: [1], functions: ['(niveau module)'] };
  assert.deepEqual(chooseJourneys(contract, [file], steps, (h) => blobs[h] ?? '').selected.map((s) => s.journey), ['notes-lecture']);
  const added = { ...file, newChanged: [5, 6, 7] };
  blobs.n3 = notes + 'function other() {\n  return 2;\n}\n';
  assert.deepEqual(chooseJourneys(contract, [{ ...added, toHash: 'n3' }], steps, (h) => blobs[h] ?? '').selected, []);
});

test('une ligne de niveau module changée d un script serveur fait rejouer tous les parcours, quel que soit le chemin de sa valeur', () => {
  const path = 'sample-app/features/shelf/routes.js';
  const cases: Record<string, [string, string]> = {
    'fonction appelée au chargement': [
      'const baseSize = 10;\nfunction sizeOf() {\n  return baseSize;\n}\nconst pageSize = sizeOf();\nfunction list() {\n  return pageSize;\n}\nmodule.exports = { routes: { "GET /": () => list() } };\n',
      'const baseSize = 5;',
    ],
    'appel indirect au chargement': [
      'const base = 10;\nfunction inner() {\n  return base;\n}\nfunction outer() {\n  return inner() * 2;\n}\nconst size = outer();\nmodule.exports = { routes: { "GET /": () => size } };\n',
      'const base = 5;',
    ],
    'fermeture créée au chargement': [
      'const label = "Page";\nconst title = (() => label + " 1")();\nmodule.exports = { routes: { "GET /": () => title } };\n',
      'const label = "Feuille";',
    ],
    'copie dans un objet de niveau module': [
      'const size = 10;\nconst options = { size };\nfunction list() {\n  return options.size;\n}\nmodule.exports = { routes: { "GET /": () => list() } };\n',
      'const size = 5;',
    ],
    'fonction exportée appelée au chargement d un autre module': [
      'const base = 10;\nfunction sizeOf() {\n  return base;\n}\nmodule.exports = { sizeOf };\n',
      'const base = 5;',
    ],
    'résultat mis en cache au premier appel': [
      'const base = 10;\nlet cached;\nfunction size() {\n  if (cached === undefined) cached = base * 2;\n  return cached;\n}\nmodule.exports = { routes: { "GET /": () => size() } };\n',
      'const base = 5;',
    ],
    'constante lue dans une fonction': [
      "const notFound = { error: 'Livre introuvable.' };\nfunction get(res, ok) {\n  return ok ? 1 : notFound;\n}\nmodule.exports = { routes: { 'GET /': ({ res }) => get(res, true) } };\n",
      "const notFound = { error: 'Livre absent.' };",
    ],
  };
  for (const [name, [v1, line1]] of Object.entries(cases)) {
    const v2 = [line1, ...v1.split('\n').slice(1)].join('\n');
    const blobs: Record<string, string> = { v1, v2 };
    const cov = (lines: number[]) => ({ [path]: { hash: 'v1', side: 'server' as const, lines, functions: [] } });
    const steps = [
      { name: 'lit', ordinal: 1, coverage: cov([2, 3, 4]), network: [] },
      { name: 'ailleurs', ordinal: 1, coverage: {}, network: [] },
    ];
    const file = { path, side: 'server' as const, fromHash: 'v1', toHash: 'v2', newChanged: changedLines(v1, v2).newChanged, functions: [] };
    const out = chooseJourneys(contract, [file], steps, (h) => blobs[h] ?? '');
    assert.deepEqual(out.selected.map((s) => s.journey), ['ailleurs', 'lit'], name);
    assert.match(out.selected[0].why, /toute page peut en dépendre/, name);
  }
});

test('runByAccount sérialise les parcours partageant un même compte tout en gardant le parallélisme entre comptes distincts et anonymes', async () => {
  const items = [
    { journey: 'a@admin', account: 'admin' },
    { journey: 'b@admin', account: 'admin' },
    { journey: 'c@bob', account: 'bob' },
    { journey: 'd-anon', account: null },
    { journey: 'e@admin', account: 'admin' },
    { journey: 'f-anon', account: null },
  ];
  const activeByAccount = new Map<string, number>();
  let activeTotal = 0;
  let maxConcurrent = 0;
  let adminOverlap = false;
  const order: string[] = [];
  await runByAccount(
    items,
    4,
    (x) => x.account,
    async (x) => {
      activeTotal++;
      if (activeTotal > maxConcurrent) maxConcurrent = activeTotal;
      if (x.account) {
        const prev = activeByAccount.get(x.account) ?? 0;
        if (prev > 0) adminOverlap = true;
        activeByAccount.set(x.account, prev + 1);
      }
      order.push(`start:${x.journey}`);
      await new Promise((r) => setTimeout(r, 15));
      order.push(`end:${x.journey}`);
      if (x.account) activeByAccount.set(x.account, (activeByAccount.get(x.account) ?? 1) - 1);
      activeTotal--;
    },
  );
  assert.equal(adminOverlap, false, `collision de compte : ${order.join(', ')}`);
  assert.ok(maxConcurrent >= 3, `parallélisme insuffisant : ${maxConcurrent}`);
  assert.ok(order.indexOf('end:a@admin') < order.indexOf('start:b@admin'));
  assert.ok(order.indexOf('end:b@admin') < order.indexOf('start:e@admin'));
});

test('validateVariables et openSession refusent un préfixe invalide dès l ouverture', async () => {
  assert.equal(validateVariables({ groupe: { kind: 'unique', prefix: 'groupe-test' } }), true);
  assert.equal(validateVariables({ groupe: { kind: 'unique', prefix: 'Groupe' } }), false);
  const project = {
    id: 1,
    name: 'demo',
    contract: {},
    sessions: new Map(),
    shared: { projects: new Map() },
  } as unknown as Project;
  await assert.rejects(
    openSession(project, { journey: 'demo-parcours', agent: 'tester', title: 'Test', variables: { groupe: { kind: 'unique', prefix: 'Groupe' } } }),
    /Variables invalides/,
  );
});

test('onSourcesChanged diffère les rejeux tant qu une session d enregistrement est ouverte', () => {
  const chain = Promise.resolve();
  const project = {
    sessions: new Map([['s1', {}]]),
    queuedPaths: [] as string[],
    queuedAt: undefined as Date | undefined,
    queuedOrigin: 'watch' as const,
    changeRunning: false,
    changeChain: chain,
  } as unknown as Project;
  const t0 = new Date();
  onSourcesChanged(project, ['store/lib/foo.ts'], t0);
  assert.deepEqual(project.queuedPaths, ['store/lib/foo.ts']);
  assert.equal(project.queuedAt, t0);
  assert.equal(project.changeChain, chain);
});
