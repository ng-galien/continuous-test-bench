import { test } from 'node:test';
import assert from 'node:assert/strict';
import { failureFromLog, lastFailureFromLog, unreachableIn } from '../src/replay.ts';
import { baseStateOf } from '../src/screen.ts';

test('la cause d un démarrage manqué est lue dans le journal de l application', () => {
  const log = [
    "Restarting 'server.js'",
    '/repo/sample-app/server.js:207',
    '',
    '',
    '',
    'SyntaxError: Unexpected end of input',
    '    at wrapSafe (node:internal/modules/cjs/loader:1)',
    "Failed running 'server.js'. Waiting for file changes before restarting...",
  ].join('\n');
  assert.equal(failureFromLog(log, '/repo'), 'sample-app/server.js:207\nSyntaxError: Unexpected end of input');
  assert.equal(
    failureFromLog("Waiting for the debugger to disconnect...\nFailed running 'server.js'. Waiting for file changes before restarting...", '/repo'),
    "processus arrêté sans erreur dans le journal (arrêt demandé par le code, process.exit par exemple) : Failed running 'server.js'. Waiting for file changes before restarting...",
  );
  assert.equal(failureFromLog('sample-app listening on http://127.0.0.1:4460', '/repo'), null);
});

test('une exception non rattrapée après le démarrage donne sa ligne et son message', () => {
  const log = [
    'sample-app listening on http://127.0.0.1:4460',
    '/repo/sample-app/server.js:164',
    "  if (parts[0] === 'api') setImmediate(() => { throw new Error('arrêt'); });",
    '                                                  ^',
    '',
    'Error: arrêt',
    '    at Immediate.<anonymous> (/repo/sample-app/server.js:164:59)',
    "Failed running 'server.js'. Waiting for file changes before restarting...",
  ].join('\n');
  assert.equal(failureFromLog(log, '/repo'), 'sample-app/server.js:164\nError: arrêt');
});

test('la dernière panne du journal reste lue tant qu aucun redémarrage ne l a suivie', () => {
  const failed = ["Restarting 'server.js'", '/repo/sample-app/server.js:208', 'SyntaxError: Unexpected end of input', "Failed running 'server.js'."].join('\n');
  assert.equal(lastFailureFromLog('ancien journal\n' + failed, '/repo'), 'sample-app/server.js:208\nSyntaxError: Unexpected end of input');
  assert.equal(lastFailureFromLog(failed + "\nChange detected\nRestarting 'server.js'\nsample-app listening", '/repo'), null);
});

test('une erreur de lecture de la base devient un état nommé', () => {
  assert.equal(baseStateOf(Object.assign(new Error('connect ENOENT /x/.s.PGSQL.5470'), { code: 'ENOENT' })), 'injoignable');
  assert.equal(baseStateOf(Object.assign(new Error('the database system is shutting down'), { code: '57P03' })), 'injoignable');
  assert.equal(baseStateOf(Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' })), 'lecture trop lente');
  assert.equal(baseStateOf(new Error('column "x" does not exist')), 'lecture en erreur');
});

test('un pas mesuré pendant un redémarrage de l application est reconnu', () => {
  const ok = { url: 'http://127.0.0.1:4460/shelves/a', network: [{ method: 'GET', path: '/shelves/a', status: 200, type: 'document', durationMs: 5 }] };
  assert.equal(unreachableIn(ok, null), null);
  const clicked = { url: 'chrome-error://chromewebdata/', network: [{ method: 'GET', path: '/shelves/a/new', status: 0, type: 'document', durationMs: 4, failure: 'net::ERR_CONNECTION_REFUSED' }] };
  assert.equal(unreachableIn(clicked, null), 'GET /shelves/a/new → net::ERR_CONNECTION_REFUSED');
  assert.equal(unreachableIn({ url: 'chrome-error://chromewebdata/', network: [] }, null), "page d'erreur du navigateur (chrome-error://chromewebdata/)");
  const aborted = { url: 'http://127.0.0.1:4460/books/1', network: [{ method: 'GET', path: '/api/x', status: 0, type: 'fetch', durationMs: 1, failure: 'net::ERR_ABORTED' }] };
  assert.equal(unreachableIn(aborted, null), null);
});
