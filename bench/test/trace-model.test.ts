import assert from 'node:assert/strict';
import test from 'node:test';
import type { TraceNode } from '../src/run-trace.ts';
import { shownTrace, type ShownStep, type ShownTrace } from '../src/trace-view.ts';
import { arrivalOf, arrivalOrigin, barOf, defaultClosed, formatSql, msText, natureOf, nodeFailed, statementOf, stepRange, traceRows } from '../screen/trace-model.ts';

function node(p: Partial<TraceNode> & Pick<TraceNode, 'spanId' | 'name'>): TraceNode {
  return { traceId: 't', service: 'api', source: 'server', kind: 2, offsetMs: 0, durationMs: 1, status: 'unset', exceptions: [], attributes: {}, children: [], ...p };
}

function step(n: number, p: Partial<ShownStep> = {}): ShownStep {
  return { step: n, action: `pas ${n}`, outcome: 'done', durationMs: 10, traceId: 't', services: ['api'], spans: 1, tree: [], after: [], network: [], files: [], ...p };
}

const trace = (steps: ShownStep[]): ShownTrace => ({ run: 1, journey: 'j', project: 'p', spans: 0, services: [], errors: 0, steps });

test('la nature d un span : SQL par son texte, sinon par son origine', () => {
  assert.equal(natureOf(node({ spanId: 'a', name: 'pg.query', attributes: { 'db.query.text': 'select 1' } })), 'sql');
  assert.equal(natureOf(node({ spanId: 'a', name: 'GET /x', source: 'browser' })), 'browser');
  assert.equal(natureOf(node({ spanId: 'a', name: 'pas', source: 'bench' })), 'bench');
  assert.equal(natureOf(node({ spanId: 'a', name: 'GET /x' })), 'server');
  assert.equal(statementOf(node({ spanId: 'a', name: 'q', attributes: { 'db.statement': ' select\n  *\tfrom t ' } })), 'select * from t');
});

test('un span est en échec par son statut, une exception ou une réponse 5xx', () => {
  assert.equal(nodeFailed(node({ spanId: 'a', name: 'x', status: 'error' })), true);
  assert.equal(nodeFailed(node({ spanId: 'a', name: 'x', exceptions: [{ message: 'boum' }] })), true);
  assert.equal(nodeFailed(node({ spanId: 'a', name: 'x', attributes: { 'http.response.status_code': 503 } })), true);
  assert.equal(nodeFailed(node({ spanId: 'a', name: 'x', attributes: { 'http.response.status_code': 404 } })), false);
});

test('les lignes du rejeu : pas, requête, enfants, requêtes sans span, branche après la réponse ; une clé fermée cache ses enfants', () => {
  const sql = node({ spanId: 's', name: 'pg.query', attributes: { 'db.query.text': 'select 1' } });
  const req = node({ spanId: 'r', name: 'GET /a', children: [sql] });
  const late = node({ spanId: 'l', name: 'job', afterMs: 3 });
  const t = trace([step(1, { tree: [req], after: [late], network: [{ method: 'GET', path: '/img', status: 200, type: 'image', durationMs: 4 }] }), step(2)]);
  const rows = traceRows(t, new Set());
  assert.deepEqual(
    rows.map((r) => [r.t, r.depth, r.parent]),
    [
      ['step', 0, -1],
      ['node', 1, 0],
      ['node', 2, 1],
      ['net', 1, 0],
      ['after', 1, 0],
      ['node', 2, 4],
      ['step', 0, -1],
    ],
  );
  assert.equal(rows[6].expandable, false);
  assert.deepEqual(traceRows(t, new Set(['t/r'])).map((r) => r.key), ['pas:1', 't/r', 'net:1:GET /img', 'apres:1', 't/l', 'pas:2']);
  assert.deepEqual(traceRows(t, new Set(['pas:1'])).map((r) => r.key), ['pas:1', 'pas:2']);
});

test('un long rejeu s ouvre sur ses pas en échec seulement', () => {
  const t = trace([step(1, { spans: 3000 }), step(2, { outcome: 'failed' })]);
  assert.deepEqual([...defaultClosed(t)], ['pas:1']);
  assert.equal(defaultClosed(trace([step(1)])).size, 0);
});

test('chronologie du pas : la branche après la réponse l allonge ; barre visible même très courte', () => {
  assert.equal(stepRange(step(1, { durationMs: 10, after: [node({ spanId: 'l', name: 'job', offsetMs: 12, durationMs: 8 })] })), 20);
  assert.deepEqual(barOf(5, 5, 20), { left: 25, width: 25 });
  assert.deepEqual(barOf(0, 0.001, 1000), { left: 0, width: 0.6 });
  assert.deepEqual(barOf(2000, 10, 1000), { left: 99.4, width: 0.6 });
});

test('durées lisibles', () => {
  assert.equal(msText(0.42), '0,42 ms');
  assert.equal(msText(12.34), '12,3 ms');
  assert.equal(msText(174.4), '174 ms');
  assert.equal(msText(12500), '12,5 s');
});

test('SQL mis en forme : une clause par ligne, sous-requêtes et chaînes intactes', () => {
  assert.equal(
    formatSql("select a.id from users a left join teams b on b.id = a.team_id where a.id = $1 and b.x in (select y from z where q = 'FROM') order by a.id limit 10"),
    "select a.id\nfrom users a\n  left join teams b on b.id = a.team_id\nwhere a.id = $1\n  and b.x in (select y from z where q = 'FROM')\norder by a.id\nlimit 10",
  );
  assert.equal(formatSql('DELETE FROM t WHERE id = $1 RETURNING id'), 'DELETE FROM t\nWHERE id = $1\nRETURNING id');
  assert.equal(formatSql('INSERT INTO t (a) VALUES ($1) ON CONFLICT (a) DO UPDATE SET a = excluded.a'), 'INSERT INTO t (a)\nVALUES ($1)\nON CONFLICT (a) DO UPDATE\nSET a = excluded.a');
});

test('la trace servie à l écran type ses fichiers et retire cookies et jetons des en-têtes de réponse', () => {
  const req = node({ spanId: 'r', name: 'GET /a', http: { request: { method: 'GET', path: '/a' }, response: { status: 200, headers: { 'content-type': 'application/json', 'set-cookie': 'sid=1', 'x-auth-token': 'abc' } } } });
  const raw = { run: 1, journey: 'j', project: 'p', spans: 1, services: ['api'], errors: 0, steps: [{ ...step(1, { tree: [req] }), files: [{ path: 'p/src/a.ts', version: 'v', side: 'server' as const, lines: [1], ranges: '1' }, { path: 'p/db/m.sql', version: 'v', side: 'server' as const, lines: [2], ranges: '2' }] }] };
  const shown = shownTrace(raw);
  assert.deepEqual(shown.steps[0].tree[0].http?.response.headers, { 'content-type': 'application/json' });
  assert.deepEqual(shown.steps[0].files.map((f) => [f.kind, f.language]), [['ts', 'typescript'], ['sql', 'sql']]);
});

test('arrivée du code : attributs du span, sinon de l ancêtre le plus proche, sinon estimée', async () => {
  const { arrivalOf, fileForPath } = await import('../screen/trace-model.ts');
  const files = [
    { path: 'p/src/db.ts', side: 'server', lines: [3, 4] },
    { path: 'p/src/routes/items.ts', side: 'server', lines: [10, 11, 12] },
  ];
  assert.equal(fileForPath(files, '/app/src/routes/items.ts')?.path, 'p/src/routes/items.ts');
  assert.equal(fileForPath(files, 'other.ts'), undefined);
  const sql = node({ spanId: 's', name: 'pg.query', attributes: { 'db.query.text': 'select 1' } });
  const route = node({ spanId: 'r', name: 'GET /items', attributes: { 'code.file.path': 'src/routes/items.ts', 'code.line.number': 11, 'code.function.name': 'listItems' }, children: [sql] });
  const s = { tree: [route], after: [], files };
  assert.deepEqual(arrivalOf(s, 't/r'), { file: files[1], line: 11, fn: 'listItems', source: 'span', executed: true });
  assert.deepEqual(arrivalOf(s, 't/s'), { file: files[1], line: 11, fn: 'listItems', source: 'ancestor', via: 'GET /items', executed: true });
  assert.deepEqual(arrivalOf({ tree: [sql], after: [], files }, 't/s'), { file: files[0], line: 3, source: 'estimate', executed: true });
});

test('l endroit déclaré par le span prime, même hors des fichiers exécutés du pas', async () => {
  const { arrivalOf, declaredPath } = await import('../screen/trace-model.ts');
  const files = [
    { path: 'token-hub/store/lib/mcp/protocol.ts', side: 'server', lines: [5] },
    { path: 'token-hub/store/lib/routes/agent-access.ts', side: 'server', lines: [67] },
  ];
  assert.equal(declaredPath(files, 'store/lib/mcp/tools-artifacts.ts', 'token-hub'), 'token-hub/store/lib/mcp/tools-artifacts.ts');
  assert.equal(declaredPath(files, 'autre/x.ts', 'token-hub'), 'token-hub/autre/x.ts');
  const tool = node({ spanId: 'c', name: 'tools/call publish_artifact', attributes: { 'code.file.path': 'store/lib/mcp/tools-artifacts.ts', 'code.line.number': 309, 'code.function.name': 'publishArtifactTool' } });
  const route = node({ spanId: 'r', name: 'POST /mcp', attributes: { 'code.file.path': 'store/lib/routes/agent-access.ts', 'code.line.number': 67, 'code.function.name': 'handleMcpEndpoint' }, children: [tool] });
  const made = (p: string) => ({ path: declaredPath(files, p, 'token-hub'), side: 'server', lines: [] as number[] });
  const a = arrivalOf({ tree: [route], after: [], files }, 't/c', made);
  assert.deepEqual(a, { file: { path: 'token-hub/store/lib/mcp/tools-artifacts.ts', side: 'server', lines: [] }, line: 309, fn: 'publishArtifactTool', source: 'span', executed: false });
  assert.equal(arrivalOf({ tree: [route], after: [], files }, 't/r', made)?.executed, true);
});

test('un fichier déclaré par le span s ouvre à la version relevée au rejeu et le bandeau le dit', () => {
  const span = node({ spanId: 'p', name: 'tools/call publish_artifact', attributes: { 'code.file.path': 'store/lib/mcp/tools-artifacts.ts', 'code.line.number': 309 } });
  const declared = [{ path: 'token-hub/store/lib/mcp/tools-artifacts.ts', version: 'c12165ad3a40a36f', side: 'server' as const, lines: [], ranges: '' }];
  const s = step(5, { tree: [span], declared });
  // Même recherche que l'écran : la version relevée, retrouvée par la fin du chemin.
  const declaredFile = (p: string) => {
    const kept = s.declared?.find((d) => d.path.endsWith(`/${p.replace(/^\.?\//, '')}`));
    return { path: kept?.path ?? p, version: kept?.version ?? '', side: 'server' as const, lines: [] as number[], ranges: '', kind: 'other' as const, language: 'typescript' };
  };
  const a = arrivalOf(s, 't/p', declaredFile)!;
  assert.equal(a.executed, false);
  assert.equal(a.line, 309);
  assert.equal(a.file.version, 'c12165ad3a40a36f');
  assert.equal(arrivalOrigin(a), 'déclaré par le span, non exécuté dans ce pas · version du rejeu c12165ad3a');
  assert.equal(arrivalOrigin({ ...a, file: { ...a.file, version: '' } }), 'déclaré par le span, non exécuté dans ce pas · version actuelle');
  assert.equal(arrivalOrigin({ ...a, executed: true, source: 'ancestor' }, 'GET /x'), `arrivée de l'appel parent <span class="mono">GET /x</span>`);
});
