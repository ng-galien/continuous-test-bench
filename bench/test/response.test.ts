import { test } from 'node:test';
import assert from 'node:assert/strict';
import { awaitResponse } from '../src/response.ts';

function fakeBench(rows: (sql: string, params: unknown[]) => any[]) {
  const calls: { sql: string; params: unknown[] }[] = [];
  return {
    calls,
    bench: {
      pool: {
        query: async (sql: string, params: unknown[] = []) => {
          calls.push({ sql, params });
          return { rows: rows(sql, params) };
        },
      },
      id: 1,
      name: 'sample-app',
      status: { phase: 'au repos', since: new Date() },
      active: new Map(),
      sessions: new Map(),
      app: { reachable: true, since: new Date() },
      appFailure: null,
      contract: { baseUrl: 'http://127.0.0.1:4460' },
      server: {},
      responseWaiters: [],
    } as any,
  };
}

const body = (id: number, paths: string[]) => ({ change: { id, files: paths.map((path) => ({ path, functions: [], lines: [] })) }, replayed: [], notReplayed: [], runs: [], uncovered: [], unlinked: [] });

test('change_response avec paths cherche le premier changement qui porte ces fichiers', async () => {
  const { bench, calls } = fakeBench((sql) => (sql.includes('starts_with') ? [{ change_id: 172, ready_at: new Date(), delay_ms: 900, body: body(172, ['sample-app/features/shelf/routes.js']) }] : []));
  const r: any = await awaitResponse(bench, 165, 100, undefined, ['features/shelf']);
  assert.equal(r.changeId, 172);
  assert.match(calls[0].sql, /change_id > \$1/);
  assert.deepEqual(calls[0].params, [165, ['features/shelf'], 1]);
});

test('change_response avec paths sans réponse dit ce qu il attendait', async () => {
  const { bench } = fakeBench((sql) => (sql.includes('max(r.change_id)') ? [{ id: 180 }] : []));
  const r: any = await awaitResponse(bench, 165, 50, undefined, ['features/shelf']);
  assert.equal(r.pending, true);
  assert.equal(r.lastChange, 180);
  assert.match(r.note, /features\/shelf après le changement 165/);
});

test('paths et change s excluent', async () => {
  const { bench } = fakeBench(() => []);
  await assert.rejects(awaitResponse(bench, undefined, 50, 172, ['features/shelf']), /paths et change s'excluent/);
});

import { compactResponse, lineRanges, zoneGroups } from '../src/response.ts';
import { notApplied, replyText } from '../src/mcp.ts';

test('les lignes modifiées se disent en plages', () => {
  assert.equal(lineRanges([6, 7, 8, 9, 10, 12, 13, 51]), '6-10, 12-13, 51');
  assert.equal(lineRanges([]), '');
});

const g = (id: number, kind: string, observed: string | null, reference: string | null = null, steps = [2], measure = 'aria') => ({
  ids: [id], steps, firstAction: 'cliquer', measure, class: 'strict', kind, reference, observed, traceIds: ['t'], changedFunctions: [],
});

test('un tableau ajouté donne une zone, pas un écart par nœud', () => {
  const rows = Array.from({ length: 10 }, (_, i) => [g(10 + 2 * i, 'added', `      - row "Livre ${i}":`), g(11 + 2 * i, 'added', `        - cell "Livre ${i}"`)]).flat();
  const zones = zoneGroups([g(1, 'added', '  - table:'), ...rows, g(40, 'changed', '  - heading "Autre"', '  - heading "Ancien"', [3])]);
  assert.equal(zones.length, 2);
  assert.equal(zones[0].zone, 21);
  assert.deepEqual(zones[0].kinds, { added: 21 });
  assert.equal(zones[0].ids.length, 21);
  assert.deepEqual(zones[0].sample[0], { kind: 'added', observed: '- table:' });
  assert.equal(zones[1].kind, 'changed');
  assert.equal('traceIds' in zones[1], false);
});

test('un nœud moins profond ouvre une autre zone', () => {
  const zones = zoneGroups([g(1, 'added', '    - text: a'), g(2, 'added', '  - navigation "Pages":')]);
  assert.equal(zones.length, 2);
});

test('la réponse courte compte les valeurs ignorées par règle et met les lignes en plages', () => {
  const full = {
    change: { id: 177, files: [{ path: 'a.js', lines: [1, 2, 3, 9], functions: ['f'] }] },
    runs: [{ journey: 'j', run: 1, outcome: 'deviations', deviationCount: 1, deviations: [g(1, 'added', 'x', null, [1], 'text')], volatileIgnored: [{ step: 1, rules: ['date-heure'] }, { step: 2, rules: ['date-heure', 'identifiant-livre'] }] }],
  };
  const short: any = compactResponse(full);
  assert.equal(short.change.files[0].lines, '1-3, 9');
  assert.deepEqual(short.runs[0].volatileIgnored, { 'date-heure': 2, 'identifiant-livre': 1 });
});

test('les listes de nombres tiennent sur une ligne', () => {
  assert.equal(replyText({ ids: [1, 2, 3] }), '{\n "ids": [1,2,3]\n}');
  assert.equal(replyText({ ids: [1, 2] }, true), '{"ids":[1,2]}');
});

test('un rejeu demandé rend la forme courte de change_response avec ses désignations', async () => {
  const { replayReply } = await import('../src/response.ts');
  const fn = { file: 'sample-app/public/notes/notes.js', function: '(niveau module)', lines: [25, 26, 27], change: 244 };
  const deviation = (id: number, step: number) => ({ id, step, action: 'cliquer', measure: 'text', class: 'strict', kind: 'changed', reference: 'Notes', observed: 'Notes (essai)', traceId: `t${id}`, changedFunctions: [fn] });
  const run = {
    journey: 'pret-livre',
    run: 505,
    outcome: 'deviations',
    deviations: [deviation(1, 4), deviation(2, 5)],
    volatileIgnored: [{ step: 4, measure: 'text', rules: ['date-heure'], reference: 'a', observed: 'b' }],
  };
  const files = [{ path: fn.file, side: 'browser' as const, fromHash: 'a', toHash: 'b', newChanged: [25], functions: [], change: 244 }];
  const short: any = replayReply(run, files);
  assert.deepEqual(short.designatedFiles, [{ path: fn.file, change: 244 }]);
  assert.equal(short.runs[0].deviationCount, 2);
  assert.deepEqual(short.runs[0].deviations[0].ids, [1, 2]);
  assert.deepEqual(short.runs[0].volatileIgnored, { 'date-heure': 1 });
  assert.equal(short.runs[0].deviations[0].traceIds, undefined);
});

test('la réponse dit quand un changement plus récent porte les mêmes fichiers', async () => {
  const { bench } = fakeBench((sql) =>
    sql.includes('from response')
      ? [{ change_id: 158, ready_at: new Date(), delay_ms: 900, body: body(158, ['sample-app/lib/page.js']) }]
      : sql.includes('from code_change c') ? [{ id: 162, files: ['sample-app/lib/page.js'] }] : [],
  );
  const r: any = await awaitResponse(bench, 157, 100);
  assert.deepEqual(r.supersededBy, { change: 162, files: ['sample-app/lib/page.js'] });
  assert.match(r.note, /changement 162, plus récent/);
});

test('les écarts dont seule une valeur volatile diffère forment un groupe par règle', async () => {
  const { groupDeviations } = await import('../src/response.ts');
  const rules = { version: 1, volatile: [{ name: 'date-heure', pattern: '\\d{2}/\\d{2}/\\d{4} \\d{2}:\\d{2}:\\d{2}', measures: ['aria', 'text'] }], budgets: {} } as any;
  const d = (id: number, step: number, at: string) => ({ id, step, action: 'a', measure: 'text', class: 'strict', kind: 'added', reference: null, observed: `Note du ${at}`, traceId: 't', changedFunctions: [] });
  const deviations = [d(1, 2, '20/11/2026 10:00:01'), d(2, 3, '20/11/2026 10:00:07'), d(3, 4, '19/11/2026 08:12:00')];
  assert.equal(groupDeviations(deviations).length, 3);
  const grouped = groupDeviations(deviations, rules);
  assert.equal(grouped.length, 1);
  assert.deepEqual(grouped[0].ids, [1, 2, 3]);
  assert.deepEqual(grouped[0].volatile, ['date-heure']);
});

test('session_propose : une proposition que l application automatique n active pas le dit, avec ce qui manque et la suite', () => {
  const reply = notApplied({ proposal: 41, status: 'pending', validation: 'En attente…', steps: ['aller à /'] }, 'Le parcours p est nominal et passe de 4 à 5 pas ; la proposition 41 ne déclare pas de description.');
  assert.equal(reply.status, 'pending');
  assert.equal('validation' in reply, false);
  assert.equal(reply.notApplied, 'Proposition 41 enregistrée, non appliquée, session fermée : Le parcours p est nominal et passe de 4 à 5 pas ; la proposition 41 ne déclare pas de description.');
  assert.equal(reply.pending.hold, 'description');
  assert.match(reply.pending.next, /^rouvrez une session et proposez avec intent et steps .* ctb validate 41 --by "<nom>" --reason "<raison>" --step "1=<libellé>"/);
});
