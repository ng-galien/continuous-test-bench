import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkInvariants, compareStep, screenMatches, type Measures } from '../src/compare.ts';
import type { Invariants, Rules } from '../src/config.ts';

const rules: Rules = {
  version: 1,
  volatile: [
    { name: 'date-heure', pattern: '\\d{2}/\\d{2}/\\d{4} \\d{2}:\\d{2}:\\d{2}', measures: ['aria', 'text'] },
    { name: 'identifiant-livre', pattern: '(?<=/books/)\\d+', measures: ['aria', 'text', 'network', 'url'] },
  ],
  budgets: {
    requests: { ratio: 0.5, absolute: 2 },
    latencyMs: { ratio: 3, absolute: 2500 },
    pageHeight: { ratio: 0.25, absolute: 40 },
  },
};

const invariants: Invariants = {
  version: 1,
  consoleErrors: { max: 0 },
  failedRequests: { minStatus: 500 },
  requestsPerStep: { max: 40 },
  latencyPerStepMs: { max: 8000 },
};

function measures(overrides: Partial<Measures> = {}): Measures {
  return {
    url: 'http://127.0.0.1:4460/books/12',
    aria: ['- heading "Dune" [level=1]', '- term: Titre', '- definition: Dune', '- paragraph: Consulté le 20/11/2026 11:00:00'],
    text: ['Dune', 'Titre', 'Dune', 'Consulté le 20/11/2026 11:00:00'],
    network: [
      { method: 'GET', path: '/books/12', status: 200, type: 'document', durationMs: 20 },
      { method: 'GET', path: '/api/books/12', status: 200, type: 'fetch', durationMs: 15 },
    ],
    console: [],
    pageHeight: 600,
    durationMs: 300,
    ...overrides,
  };
}

test('un texte ajouté est un écart strict', () => {
  const ref = measures();
  const obs = measures({ text: [...ref.text, 'ISBN'] });
  const { deviations } = compareStep(ref, obs, rules, {}, {});
  assert.deepEqual(deviations, [{ measure: 'text', class: 'strict', kind: 'added', reference: null, observed: 'ISBN' }]);
});

test('un nœud manquant ou changé est un écart strict', () => {
  const ref = measures();
  const obs = measures({ aria: ['- heading "Dune" [level=1]', '- term: Titre'] });
  const { deviations } = compareStep(ref, obs, rules, {}, {});
  assert.equal(deviations.length, 2);
  assert.ok(deviations.every((d) => d.class === 'strict' && d.kind === 'removed'));
  const changed = compareStep(ref, measures({ aria: ref.aria.map((l) => l.replace('Titre', 'Intitulé')) }), rules, {}, {});
  assert.equal(changed.deviations[0].kind, 'changed');
});

test('une date volatile est ignorée tant que son élément est présent', () => {
  const ref = measures();
  const later = (l: string) => l.replace('11:00:00', '11:07:42').replace('20/11/2026', '21/11/2026');
  const obs = measures({ aria: ref.aria.map(later), text: ref.text.map(later), url: 'http://127.0.0.1:4460/books/57' });
  const result = compareStep(ref, obs, rules, {}, {});
  assert.deepEqual(result.deviations.filter((d) => d.measure !== 'network'), []);
  assert.ok(result.volatileIgnored.some((v) => v.measure === 'text' && v.rules.includes('date-heure')));
  const without = measures({ text: ref.text.slice(0, 3) });
  const missing = compareStep(ref, without, rules, {}, {});
  assert.deepEqual(missing.deviations, [
    { measure: 'text', class: 'strict', kind: 'removed', reference: 'Consulté le 20/11/2026 11:00:00', observed: null },
  ]);
});

test('les identifiants et les variables du parcours sont neutralisés', () => {
  const ref = measures({ text: ['Étagère etagere-aaaa'] });
  const obs = measures({ text: ['Étagère etagere-bbbb'], url: 'http://127.0.0.1:4460/books/99' });
  obs.network = obs.network.map((e) => ({ ...e, path: e.path.replace('12', '99') }));
  const result = compareStep(ref, obs, rules, { shelf: 'etagere-aaaa' }, { shelf: 'etagere-bbbb' });
  assert.deepEqual(result.deviations, []);
});

test('un budget sous sa tolérance n est pas signalé, au-delà il l est', () => {
  const ref = measures();
  assert.deepEqual(compareStep(ref, measures({ durationMs: 2700 }), rules, {}, {}).deviations, []);
  const over = compareStep(ref, measures({ durationMs: 2900 }), rules, {}, {}).deviations;
  assert.deepEqual(over, [{ measure: 'latencyMs', class: 'budget', kind: 'exceeded', reference: 300, observed: { value: 2900, allowed: 2800 } }]);
  assert.deepEqual(compareStep(ref, measures({ pageHeight: 740 }), rules, {}, {}).deviations, []);
  assert.equal(compareStep(ref, measures({ pageHeight: 800 }), rules, {}, {}).deviations[0].measure, 'pageHeight');
});

test('un statut de requête changé est un écart strict', () => {
  const ref = measures();
  const obs = measures();
  obs.network = [ref.network[0], { ...ref.network[1], status: 404 }];
  const { deviations } = compareStep(ref, obs, rules, {}, {});
  assert.deepEqual(deviations, [
    { measure: 'network', class: 'strict', kind: 'changed', reference: 'GET /api/books/⟨identifiant-livre⟩ → 200', observed: 'GET /api/books/⟨identifiant-livre⟩ → 404' },
  ]);
});

test('les invariants globaux signalent une erreur console et une requête en statut 500', () => {
  const m = measures({ console: ['TypeError: x is undefined'] });
  m.network = [...m.network, { method: 'POST', path: '/api/x', status: 500, type: 'fetch', durationMs: 3 }];
  const breaches = checkInvariants(m, invariants);
  assert.deepEqual(
    breaches.map((b) => b.kind),
    ['console-error', 'failed-request'],
  );
  assert.deepEqual(checkInvariants(measures({ network: [{ method: 'POST', path: '/api/x', status: 422, type: 'fetch', durationMs: 3 }] }), invariants), []);
});

test('un statut 5xx écrit par l auteur du pas HTTP ne viole pas l invariant ; un autre 5xx le viole', () => {
  const http = (status: number) =>
    measures({ aria: [], text: [], network: [{ method: 'POST', path: '/api/pay', status, type: 'fetch', durationMs: 3 }], http: { method: 'POST', path: '/api/pay', status, headers: {}, body: '', captured: {} } });
  const step = (status?: number) => ({ alias: 'Payer', request: { method: 'POST', path: '/api/pay' }, ...(status ? { status } : {}) });
  assert.deepEqual(checkInvariants(http(503), invariants, step(503)), []);
  assert.deepEqual(checkInvariants(http(503), invariants, step()).map((b) => b.kind), ['failed-request']);
  assert.deepEqual(checkInvariants(http(500), invariants, step(503)).map((b) => b.kind), ['failed-request']);
  assert.deepEqual(checkInvariants(http(503), invariants).map((b) => b.kind), ['failed-request']);
});

const table = (header: string[]) => [
  '- main:',
  '  - table:',
  '    - rowgroup:',
  ...header,
  '    - rowgroup:',
  '      - row "Dune Herbert":',
  '        - cell "Dune"',
  '        - cell "Herbert"',
];

test('un intitulé de colonne devenu bouton donne un écart sur cet intitulé seulement', () => {
  const ref = measures({ aria: table(['      - row "Titre Écrit par":', '        - columnheader "Titre"', '        - columnheader "Écrit par"']) });
  const obs = measures({ aria: table(['      - row "Titre Écrit par":', '        - button "Titre"', '        - columnheader "Écrit par"']) });
  const { deviations } = compareStep(ref, obs, rules, {}, {});
  assert.deepEqual(
    deviations.map((d) => [d.kind, d.reference, d.observed]),
    [['changed', '        - columnheader "Titre"', '        - button "Titre"']],
  );
});

test('un bouton inséré dans les intitulés de colonne ne décale pas leurs voisins', () => {
  const ref = measures({ aria: table(['      - row "Titre Écrit par":', '        - columnheader "Titre"', '        - columnheader "Écrit par"']) });
  const obs = measures({
    aria: table([
      '      - row "Titre ▲ Écrit par":',
      '        - columnheader "Titre ▲":',
      '          - button "Titre"',
      '          - text: ▲',
      '        - columnheader "Écrit par":',
      '          - button "Écrit par"',
    ]),
  });
  const { deviations } = compareStep(ref, obs, rules, {}, {});
  assert.deepEqual(
    deviations.map((d) => [d.kind, d.reference, d.observed]),
    [
      ['changed', '      - row "Titre Écrit par":', '      - row "Titre ▲ Écrit par":'],
      ['changed', '        - columnheader "Titre"', '        - columnheader "Titre ▲":'],
      ['added', null, '          - button "Titre"'],
      ['added', null, '          - text: ▲'],
      ['changed', '        - columnheader "Écrit par"', '        - columnheader "Écrit par":'],
      ['added', null, '          - button "Écrit par"'],
    ],
  );
});

test('un nœud sans rôle ni nom commun est retiré puis ajouté, pas apparié', () => {
  const ref = measures({ aria: ['- main:', '  - paragraph: Aucun livre', '  - button "Ajouter"'] });
  const obs = measures({ aria: ['- main:', '  - heading "Étagère" [level=2]', '  - button "Ajouter"'] });
  const { deviations } = compareStep(ref, obs, rules, {}, {});
  assert.deepEqual(
    deviations.map((d) => d.kind),
    ['removed', 'added'],
  );
});

test("écran attendu d'un pas : adresse, arbre et texte conformes, règles volatiles appliquées, réseau et durée ignorés", () => {
  const ref = measures();
  assert.equal(screenMatches(ref, measures({ aria: ref.aria.map((l) => l.replace('11:00:00', '12:34:56')), text: ref.text.map((l) => l.replace('11:00:00', '12:34:56')), network: [], durationMs: 9000 }), rules, {}, {}), true);
  assert.equal(screenMatches(ref, measures({ aria: ['- paragraph: Ouverture du budget…'], text: ['Ouverture du budget…'] }), rules, {}, {}), false);
  assert.equal(screenMatches(ref, measures({ url: 'http://127.0.0.1:4460/' }), rules, {}, {}), false);
});

test('une requête partie avec la page et la même requête répondue se valent, dans les deux sens ; un échec reste un écart', () => {
  const beacon = { method: 'POST', path: '/api/games/quiz/events', type: 'fetch', durationMs: 5 };
  const answered = measures({ network: [...measures().network, { ...beacon, status: 202 }] });
  const departed = measures({ network: [...measures().network, { ...beacon, status: 0, departed: true as const }] });
  const failed = measures({ network: [...measures().network, { ...beacon, status: 0, failure: 'net::ERR_ABORTED' }] });
  assert.deepEqual(compareStep(answered, departed, rules, {}, {}).deviations, []);
  assert.deepEqual(compareStep(departed, answered, rules, {}, {}).deviations, []);
  assert.deepEqual(compareStep(departed, failed, rules, {}, {}).deviations.map((d) => d.kind), ['changed']);
});

test('une adresse blob: fabriquée par la page n’est pas comparée ; une vraie requête en plus le reste', () => {
  const [a, b, c] = ['1b9d6bcd-bbfd-4b2d-9b5d-ab8dfbbd4bed', '9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d', '6ec0bd7f-11c0-43da-975e-2a8ad9ebae0b'];
  const blob = (id: string) => ({ method: 'GET', path: `https://site.test/${id}`, status: 200, type: 'image', durationMs: 1 });
  const strict = { ...rules, budgets: { ...rules.budgets, requests: { ratio: 0, absolute: 0 } } };
  const base = measures();
  const ref = measures({ aria: [`- /url: blob:https://site.test/${a}`], network: [...base.network, blob(a)] });
  const obs = measures({ aria: [`- /url: blob:https://site.test/${b}`], network: [...base.network, blob(b), blob(c)] });
  assert.deepEqual(compareStep(ref, obs, strict, {}, {}), { deviations: [], volatileIgnored: [] });
  const more = compareStep(ref, { ...obs, network: [...obs.network, { ...blob(c), path: `/${c}` }] }, strict, {}, {});
  assert.ok(more.deviations.some(({ measure, observed }) => measure === 'network' && String(observed).includes(`/${c}`)), JSON.stringify(more.deviations));
});
