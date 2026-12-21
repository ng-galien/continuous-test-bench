import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ariaOfStep, commonFunctions, executedOfStep, versionGroups } from '../src/sessions.ts';

test('les pas d un enregistrement se regroupent par version du code', () => {
  assert.deepEqual(versionGroups([{ ordinal: 1, codeVersion: 170 }, { ordinal: 2, codeVersion: 170 }]), [{ steps: '1-2', codeVersion: 170 }]);
  assert.deepEqual(
    versionGroups([
      { ordinal: 1, codeVersion: null },
      { ordinal: 2, codeVersion: 170 },
      { ordinal: 3, codeVersion: 170 },
      { ordinal: 4, codeVersion: 172 },
    ]),
    [
      { steps: '1', codeVersion: null },
      { steps: '2-3', codeVersion: 170 },
      { steps: '4', codeVersion: 172 },
    ],
  );
});

test('sur la même page, le pas rend la différence de l arbre avec le pas précédent', () => {
  const before = ['- main:', '  - heading "Étagère" [level=1]', '  - status: Aucun livre', '  - button "Ajouter"'];
  const after = ['- main:', '  - heading "Étagère" [level=1]', '  - status: 1 livre', '  - list:', '    - listitem: Dune', '  - button "Ajouter"'];
  assert.deepEqual(ariaOfStep(after, { url: 'http://h/shelves/a?q=1', aria: before }, 'http://h/shelves/a?q=2'), {
    ariaChanges: ['~   - status: Aucun livre → - status: 1 livre', '+   - list:', '+     - listitem: Dune'],
  });
  assert.deepEqual(ariaOfStep(after, { url: 'http://h/shelves/a', aria: before }, 'http://h/books/1'), { aria: after });
  const sorted = ['- list:', '  - listitem: C', '  - listitem: B', '  - listitem: A'];
  const unsorted = ['- list:', '  - listitem: A', '  - listitem: B', '  - listitem: C'];
  assert.deepEqual(ariaOfStep(sorted, { url: 'http://h/a', aria: unsorted }, 'http://h/a?tri=1'), { aria: sorted });
  const long = Array.from({ length: 70 }, (_, i) => `- text: ligne ${i}`);
  const first = ariaOfStep(long, undefined, 'http://h/');
  assert.equal('aria' in first && first.aria.length, 60);
  assert.match(first.ariaTruncated!, /^10 lignes de plus/);
});

test('les fonctions exécutées à chaque pas des références sont omises', () => {
  const coverage = {
    'sample-app/server.js': { hash: 'h1', side: 'server' as const, lines: [1], functions: [{ name: 'route', start: 1, end: 2 }] },
    'sample-app/features/loans/routes.js': { hash: 'h2', side: 'server' as const, lines: [3], functions: [{ name: 'loanStatus', start: 3, end: 9 }] },
  };
  assert.deepEqual(executedOfStep(coverage as any, new Set(['sample-app/server.js#route'])), {
    executed: { 'sample-app/features/loans/routes.js': ['loanStatus'] },
    executedOmitted: '1 fonction(s) de plomberie omise(s) : exécutées dans au moins 60 % des pas des références',
  });
});

test('la plomberie est la part des fonctions serveur présente dans la plupart des pas des références', () => {
  const step = (names: string[]) => ({ 'sample-app/server.js': { hash: 'h', side: 'server' as const, lines: [], functions: names.map((name) => ({ name, start: 0, end: 0 })) } });
  const browserOnly = { 'sample-app/public/a.js': { hash: 'b', side: 'browser' as const, lines: [], functions: [{ name: 'load', start: 0, end: 0 }] } };
  const steps = [step(['route', 'listBooks']), step(['route']), step(['route', 'sendHtml']), step(['route', 'sendHtml']), step(['route', 'sendHtml']), browserOnly];
  assert.deepEqual([...commonFunctions(steps as any)].sort(), ['sample-app/server.js#route', 'sample-app/server.js#sendHtml']);
  assert.equal(commonFunctions(steps.slice(0, 3) as any).size, 0);
});

test('une action refusée ne laisse pas enregistrer l action suivante d une autre sorte, et le dernier pas se retire', async () => {
  const { act, undo } = await import('../src/sessions.ts');
  const queries: unknown[][] = [];
  const s: any = { id: 'x', journey: 'j', agent: 'a', steps: [{ action: { goto: '/a' }, measures: { url: 'http://h/a' } }, { action: { click: { role: 'button', name: 'Ok' } }, measures: { url: 'http://h/b' } }], captureId: 7, values: {} };
  const { Live } = await import('../src/live.ts');
  const b: any = { id: 1, sessions: new Map([['x', s]]), pool: { query: async (...q: unknown[]) => queries.push(q) }, shared: { publish: async () => {} }, live: new Live() };
  await assert.rejects(act(b, 'x', { fill: { role: 'textbox', name: 'Titre', value: 'Dune' } }), /fill \{"fill": \{"label"/);
  const held: any = await act(b, 'x', { click: { role: 'button', name: 'Enregistrer' } });
  assert.equal(held.recorded, false);
  assert.match(held.held, /non exécutée/);
  assert.equal(s.refused, null);
  const removed: any = await undo(b, 'x');
  assert.deepEqual(removed.removed.step, 2);
  assert.equal(removed.previousUrl, 'http://h/a');
  assert.equal(s.steps.length, 1);
  assert.deepEqual(queries[0][1], [7, 2]);
});

test('session_undo dit en clair que les écritures du pas retiré ne sont pas défaites et les nomme', async () => {
  const { undo } = await import('../src/sessions.ts');
  const { Live } = await import('../src/live.ts');
  const vote = { method: 'POST', path: '/api/votes?x=1', status: 201, type: 'fetch', durationMs: 4 };
  const s: any = { id: 'v', journey: 'j', agent: 'a', captureId: 8, values: {}, steps: [
    { action: { goto: '/a' }, measures: { url: 'http://h/a', network: [] } },
    { action: { click: { role: 'button', name: 'Voter' } }, measures: { url: 'http://h/a', network: [{ method: 'GET', path: '/api/a', status: 200 }, vote] } },
  ] };
  const b: any = { id: 1, sessions: new Map([['v', s]]), pool: { query: async () => ({ rows: [] }) }, shared: { publish: async () => {} }, live: new Live() };
  const removed: any = await undo(b, 'v');
  assert.deepEqual(removed.notUndone, ['POST /api/votes → 201']);
  assert.match(removed.note, /^Les effets de ce pas sur l'application ne sont pas défaits : POST \/api\/votes → 201 a écrit ses données, qui restent/);
  const plain: any = await undo(b, 'v');
  assert.equal(plain.notUndone, undefined);
});

test('une variable se capture une fois par parcours : la seconde capture du même nom est refusée en nommant les deux pas', async () => {
  const { refuseRecapture } = await import('../src/sessions.ts');
  const share = { as: 'admin', alias: "L'admin partage", request: { method: 'POST', path: '/api/live' }, capture: { live_id: { query: 'jsonpath "$.id"' } } };
  const s: any = { steps: [{ action: { goto: '/' } }, { action: share }] };
  assert.throws(() => refuseRecapture(s, [{ line: 3, alias: "L'admin relance", capture: { live_id: { query: 'jsonpath "$.id"' } } } as any]), /ligne 3 \(L'admin relance\) : live_id est déjà capturée au pas 2 \(L'admin partage\) ; .* \(live_id_2\)/);
  assert.throws(() => refuseRecapture({ steps: [] }, [{ line: 1, alias: 'a', capture: { x: {} } }, { line: 5, alias: 'b', capture: { x: {} } }] as any), /ligne 5 \(b\) : x est déjà capturée au texte ligne 1 \(a\)/);
  refuseRecapture(s, [{ line: 3, alias: "L'admin relance", capture: { live_id_2: {} } } as any]);
});

test('un texte Hurl passé dans action est refusé avec le champ hurl, la ligne de compte et un exemple ; une action de navigateur dans une session HTTP aussi', async () => {
  const { act } = await import('../src/sessions.ts');
  const { Live } = await import('../src/live.ts');
  const browser: any = { id: 'n', kind: 'browser', account: 'eve', journey: 'j', agent: 'a', steps: [], values: {} };
  const http: any = { id: 'h', kind: 'http', account: null, journey: 'j', agent: 'a', steps: [], values: {} };
  const b: any = { id: 1, contract: { baseUrl: 'http://127.0.0.1:9' }, sessions: new Map([['n', browser], ['h', http]]), live: new Live() };
  const text = 'GET http://127.0.0.1:9/api/me\nHTTP 200';
  await assert.rejects(act(b, 'n', text), /ne passe pas par action ; il s'écrit en texte Hurl dans le champ hurl de session_act, la première ligne « # compte : <nom> ».*Exemple : \{"session":"n","hurl":"# compte : eve\\n# Lire le profil\\nGET http:\/\/127\.0\.0\.1:9\/api\/…\\nHTTP 200"\}/);
  await assert.rejects(act(b, 'n', { hurl: text }), /champ hurl de session_act/);
  await assert.rejects(act(b, 'h', { request: { method: 'GET', path: '/api/me' } }), /champ hurl de session_act\. Exemple : \{"session":"h","hurl":"# Lire le profil.*« # compte : <nom> » en première ligne/);
  await assert.rejects(act(b, 'h', { goto: '/' }), /parcours HTTP, dont chaque pas est une requête du texte passé dans hurl, par exemple \{"session":"h".*session_open, puis un premier pas \{"goto": "\/…"\}/);
  assert.equal(browser.steps.length + http.steps.length, 0);
});
