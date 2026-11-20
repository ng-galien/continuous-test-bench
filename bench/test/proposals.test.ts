import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compareSources, stepChanges } from '../src/proposals.ts';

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
