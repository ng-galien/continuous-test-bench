import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appliedValidation, compareSources, journeyErrorsText, stepChanges, writtenIn } from '../src/proposals.ts';

test('un fichier déplacé sans changement de contenu est dit comme tel', () => {
  const before = new Map([['public/list.js', 'h1'], ['public/form.js', 'h2'], ['features/shelf/routes.js', 'h3'], ['lib/page.js', 'h4']]);
  const after = new Map([['public/shelf/list.js', 'h1'], ['public/books/form.js', 'h2b'], ['features/shelf/routes.js', 'h3b'], ['lib/page.js', 'h4']]);
  const s = compareSources(before, after);
  assert.deepEqual(s.movedIdenticalContent, [{ from: 'public/list.js', to: 'public/shelf/list.js' }]);
  assert.deepEqual(s.changed, ['features/shelf/routes.js']);
  assert.deepEqual(s.added, ['public/books/form.js']);
  assert.deepEqual(s.removed, ['public/form.js']);
  assert.equal(s.unchanged, 1);
});

const m = (url: string, aria: string[]) => ({ url, aria, text: [], network: [], console: [], pageHeight: 0, durationMs: 0 });

test('un pas ne montre que ce qui change depuis le précédent', () => {
  assert.deepEqual(stepChanges(undefined, m('/a', ['- main:', '  - heading "A"'])), { url: '/a', aria: ['- main:', '  - heading "A"'] });
  assert.deepEqual(stepChanges(m('/a', ['- main:', '  - textbox "Titre"']), m('/a', ['- main:', '  - textbox "Titre": Dune'])), {
    aria: { added: ['  - textbox "Titre": Dune'], removed: ['  - textbox "Titre"'] },
  });
  assert.deepEqual(stepChanges(m('/a', ['- main:']), m('/a', ['- main:'])), { aria: 'inchangé' });
});

test('une nouvelle page compte les lignes de la précédente sans les répéter', () => {
  const r: any = stepChanges(m('/a', ['- main:', '  - heading "A"']), m('/b', ['- main:', '  - heading "B"']));
  assert.equal(r.url, '/b');
  assert.deepEqual(r.aria, { added: ['  - heading "B"'], removedFromPreviousPage: 1 });
});

import { checkAcceptEligibility, matchesPath, proposeReplacement } from '../src/proposals.ts';
import { isBrowserIconRequest } from '../src/compare.ts';
import { declaredDescription } from '../src/journey-description.ts';

test('un chemin d agent désigne ses fichiers depuis la racine ou à partir d un dossier', () => {
  assert.ok(matchesPath('sample-app/features/shelf/routes.js', 'sample-app/features/shelf/'));
  assert.ok(matchesPath('sample-app/features/shelf/routes.js', 'features/shelf'));
  assert.ok(!matchesPath('sample-app/features/loans/routes.js', 'features/shelf'));
});

function sharedRun() {
  const deviations = [
    { id: 1, measure: 'network', reference: null, observed: 'GET /static/loans/loan-status.js → 200', changed_functions: [] },
    { id: 2, measure: 'aria', reference: null, observed: '  - button "Trier"', changed_functions: [{ file: 'sample-app/public/shelf/list.js', function: 'renderSort' }] },
    { id: 3, measure: 'aria', reference: null, observed: '  - region "Prêt":', changed_functions: [] },
  ];
  const inserted: any[] = [];
  const pool = {
    query: async (sql: string, params: any[] = []) => {
      if (sql.startsWith('select * from run')) return { rows: [{ id: 9, journey_id: 1, capture_id: 5, outcome: 'deviations' }] };
      if (sql.includes('from reference where journey_id')) return { rows: [{ id: 4, capture_id: 2, selection_capture_id: 2 }] };
      if (sql.startsWith('select reference_id from run')) return { rows: [{ reference_id: 4 }] };
      if (sql.includes('from deviation where run_id')) return { rows: deviations };
      if (sql.includes('greatest(')) return { rows: [{ since: null, until: new Date() }] };
      if (sql.includes('from code_change')) return { rows: params[0].includes('loans') ? [{ id: 174 }] : [{ id: 175 }] };
      if (sql.includes('from journey where id')) return { rows: [{ name: 'creation-livre', definition: {} }] };
      if (sql.startsWith('insert into proposal')) {
        inserted.push(JSON.parse(params[5]));
        return { rows: [{ id: 30 }] };
      }
      if (sql.includes("status = 'pending' and id <>")) return { rows: [{ proposal: 29, kind: 'replacement', run: 9, proposedBy: 'dev-c' }] };
      return { rows: [] };
    },
  };
  const bench = { pool, contract: { baseUrl: 'http://127.0.0.1:4460', sources: [{ dir: 'sample-app/public', side: 'browser', urlPrefix: '/static/' }] }, event: async () => {} } as any;
  return { bench, inserted };
}

test('les écarts manquants sont groupés par fichier d origine et changement', async () => {
  const { bench } = sharedRun();
  await assert.rejects(
    proposeReplacement(bench, { run: 9, agent: 'dev-b', reason: 'r', explanations: [{ deviation: 2, explanation: 'tri' }] }),
    /Écarts sans explication : 1 \(sample-app\/public\/loans\/loan-status\.js \(changement 174\)\) ; 3 \(origine non désignée\)/,
  );
});

test('avec files, les écarts des fichiers des autres sont montrés comme tels', async () => {
  const { bench, inserted } = sharedRun();
  const r: any = await proposeReplacement(bench, {
    run: 9,
    agent: 'dev-b',
    reason: 'r',
    files: ['public/shelf'],
    explanations: [{ file: 'public/shelf/list.js', explanation: 'tri' }, { deviation: 3, explanation: 'région des prêts, vue sur la fiche' }],
  });
  assert.deepEqual(r.foreign.deviations, [1]);
  assert.match(r.warning, /29 par dev-c/);
  assert.equal(inserted[0].find((e: any) => e.deviation === 1).foreign, true);
  assert.equal(inserted[0].find((e: any) => e.deviation === 2).explanation, 'tri');
});

test('un fichier présent que la proposition n a pas exécuté n est pas rangé parmi les sources retirées', async () => {
  const { compareSources, splitRemoved } = await import('../src/proposals.ts');
  const before = new Map([['sample-app/otel.js', 'o1'], ['sample-app/public/notes/notes.css', 'c1'], ['sample-app/server.js', 's1']]);
  const after = new Map([['sample-app/server.js', 's1']]);
  const out = splitRemoved(compareSources(before, after), new Set(['sample-app/otel.js', 'sample-app/server.js']));
  assert.deepEqual(out.removed, ['sample-app/public/notes/notes.css']);
  assert.deepEqual(out.notSeen, ['sample-app/otel.js']);
});

test('une attente plafonnée le dit, une attente sous le plafond ne dit rien', async () => {
  const { capNote, maxWaitMs } = await import('../src/proposals.ts');
  assert.deepEqual(capNote(1000, maxWaitMs), {});
  assert.equal((capNote(590000, maxWaitMs) as any).waitCappedMs, maxWaitMs);
  assert.deepEqual(capNote(590000, Infinity), {});
});

test('une explication de fichier ne couvre pas un écart qui a une autre origine', async () => {
  const { assignExplanations } = await import('../src/proposals.ts');
  const origins = new Map([
    [1, ['sample-app/features/shelf/routes.js']],
    [2, ['sample-app/features/shelf/routes.js', 'sample-app/features/tags/tags.js']],
    [3, ['sample-app/features/tags/tags.js']],
  ]);
  const { explained, partial } = assignExplanations(origins, [{ file: 'features/shelf/routes.js', explanation: 'Lien Étiquettes ajouté.' }]);
  assert.equal(explained.get(1)?.explanation, 'Lien Étiquettes ajouté.');
  assert.equal(explained.has(2), false);
  assert.deepEqual(partial.get(2), { file: 'features/shelf/routes.js', otherOrigins: ['sample-app/features/tags/tags.js'] });
  assert.equal(explained.has(3) || partial.has(3), false);
  const both = assignExplanations(origins, [
    { file: 'features/shelf/routes.js', explanation: 'Lien.' },
    { file: 'features/tags', explanation: 'Section.' },
  ]);
  assert.equal(both.explained.get(2)?.explanation, 'Lien. ; Section.');
  assert.equal(both.partial.size, 0);
});

test('une valeur écrite dans l action du pas n est pas volatile', () => {
  const fixed = { alias: 'Livre inconnu', request: { method: 'GET', path: '/api/books/0' } };
  assert.equal(writtenIn('http://127.0.0.1:4460/api/books/0', fixed, {}), true);
  const read = { alias: 'Lire le livre', request: { method: 'GET', path: '/api/books/${book}' } };
  assert.equal(writtenIn('/api/books/57', read, { book: '57' }), true);
  assert.equal(writtenIn('/books/57', { revisit: 3 }, {}), false);
});

test('proposeReplacement accepte explanations omis et applique reason à tous les écarts', async () => {
  const { bench, inserted } = sharedRun();
  const r: any = await proposeReplacement(bench, { run: 9, agent: 'dev-b', reason: 'évolution UI légitime' });
  assert.equal(r.proposal, 30);
  assert.equal(inserted[0].length, 3);
  assert.ok(inserted[0].every((e: any) => e.explanation === 'évolution UI légitime'));
});

test('checkAcceptEligibility impose outcome === deviations et porte dure 0 défaut d affichage', () => {
  assert.doesNotThrow(() => checkAcceptEligibility({ id: 1, outcome: 'deviations' }, 0));
  assert.throws(() => checkAcceptEligibility({ id: 1, outcome: 'deviations' }, 2), /2 défauts d'affichage/);
  assert.throws(() => checkAcceptEligibility({ id: 1, outcome: 'failed' }, 0), /impossible/);
  assert.throws(() => checkAcceptEligibility({ id: 1, outcome: 'error' }, 0), /erreur technique/);
  assert.throws(() => checkAcceptEligibility({ id: 1, outcome: 'clean' }, 0), /deviations/);
});

test('declaredDescription déduit les libellés de pas d un nominal quand le nombre de pas change', () => {
  const existing = { nature: 'nominal' as const, intent: 'Pour gérer une ressource', step_labels: ['Créer', 'Lire'], steps: 2 };
  const desc = declaredDescription({}, existing, 3, ['Créer', 'Lire', 'Supprimer']);
  assert.equal(desc.nature, 'nominal');
  assert.deepEqual(desc.labels, ['Créer', 'Lire', 'Supprimer']);
});

test('isBrowserIconRequest filtre les icônes navigateur automatiques sans toucher aux vraies routes', () => {
  assert.equal(isBrowserIconRequest({ method: 'GET', path: '/favicon.ico' }), true);
  assert.equal(isBrowserIconRequest({ method: 'GET', path: '/icon.svg' }), true);
  assert.equal(isBrowserIconRequest({ method: 'GET', path: '/apple-touch-icon-180x180.png' }), true);
  assert.equal(isBrowserIconRequest({ method: 'GET', path: '/api/icons' }), false);
  assert.equal(isBrowserIconRequest({ method: 'POST', path: '/icon.svg' }), false);
});

test('un alias trop long à la proposition nomme le pas et la limite ; une proposition appliquée ne dit plus attendre l autorité', () => {
  const alias = 'Compter les livres de chaque étiquette de l étagère';
  const text = journeyErrorsText({ actions: [{ goto: '/' }, { alias, request: { method: 'GET', path: '/api' } }] as never }, [{ instancePath: '/actions/1/alias', keyword: 'maxLength' }]);
  assert.match(text, /^pas 2 : alias trop long \(51 caractères, 40 au plus\) : « Compter/);
  assert.equal(appliedValidation(12, 'agent-carole'), 'Validée et appliquée par agent-carole : référence 12 active.');
});
