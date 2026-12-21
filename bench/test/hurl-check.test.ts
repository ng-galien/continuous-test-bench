import { test } from 'node:test';
import assert from 'node:assert/strict';
import { hurlCheck, checkRefusal } from '../src/hurl-check.ts';
import { entryTexts, hurlFaults, literalBraces } from '../src/hurl.ts';

const base = 'http://127.0.0.1:4466';
const long = 'Créer une étiquette pour la collection partagée';

const text = [
  `# ${long}`,
  `POST ${base}/api/tags`,
  '{"slug": "{{tag}}", "label": "{{label}}"}',
  'HTTP 201',
  '[Captures]',
  'id: jsonpath "$.id"',
  '',
  `# ${long} encore`,
  `GET ${base}/api/tags/{{id}}`,
  'HTTP 200',
  '[Asserts]',
  'jsonpath "$.slug" frobnicate "x"',
  '',
  '# Supprimer',
  `DELETE http://ailleurs.test/api/tags/{{id}}`,
  'HTTP 204',
  '',
].join('\n');

function reading(rows: unknown[] = []) {
  return { id: 12, pool: { query: async () => ({ rows }) } as any, contract: { name: 'app', dir: '/srv/app', baseUrl: base } as any };
}

test('chaque requête se lit seule, à ses numéros de ligne', () => {
  const parts = entryTexts(text);
  assert.equal(parts.length, 3);
  assert.deepEqual(parts.map((p) => p.split('\n').length), [17, 17, 17]);
  assert.equal(parts[1].split('\n')[7], `# ${long} encore`);
  assert.equal(parts[1].split('\n')[1], '');
});

test('tous les refus de lecture d un coup : deux alias trop longs, un prédicat inconnu, une adresse hors du projet', () => {
  const faults = hurlFaults(text, base).map((e) => e.message);
  assert.deepEqual(faults, [
    `ligne 1 : alias trop long (${[...long].length} caractères, 40 au plus) : « ${long} ».`,
    `ligne 8 : alias trop long (${[...long].length + 7} caractères, 40 au plus) : « ${long} encore ».`,
    'ligne 12 : prédicat inconnu : frobnicate.',
    `ligne 15 : adresse sur ${base} attendue : http://ailleurs.test/api/tags/{{id}}`,
  ]);
  assert.deepEqual(hurlFaults(`# Lister\nGET ${base}/api/tags\nHTTP 200\n`, base), []);
});

test('les variables inconnues sont toutes rendues avec la déclaration complète à ajouter ; une capture précédente est connue', async () => {
  const good = text.replace(`# ${long}\n`, '# Créer une étiquette\n').replace(`# ${long} encore`, '# Lire').replace(' frobnicate "x"', ' == "{{tag}}"').replace('http://ailleurs.test', base);
  const out = await hurlCheck(reading(), { journey: 'etiquettes', hurl: good, variables: { label: { kind: 'unique', prefix: 'libelle' } } });
  assert.equal(out.ok, false);
  assert.deepEqual(out.faults, [`ligne 2 : variable inconnue {{tag}} : ni déclarée, ni capturée par un pas précédent, ni secret du projet ; ${literalBraces}.`]);
  assert.equal(out.declare?.vars, `--vars '{"label":{"kind":"unique","prefix":"libelle"},"tag":{"kind":"unique","prefix":"tag"}}'`);
  assert.match(checkRefusal(out), /^Texte Hurl refusé, aucun pas joué \(1 défaut\) :\n- ligne 2 : variable inconnue \{\{tag\}\}.*\nVariables uniques à déclarer : --vars '\{"label"/s);
  const declared = await hurlCheck(reading(), { journey: 'etiquettes', hurl: good, variables: out.declare!.variables });
  assert.deepEqual([declared.ok, declared.steps, declared.faults], [true, 3, []]);
  const inherited = await hurlCheck(reading([{ title: 'Étiquettes', definition: { variables: out.declare!.variables } }]), { journey: 'etiquettes', hurl: good });
  assert.equal(inherited.ok, true, 'les variables du parcours existant valent déclaration');
  const all = await hurlCheck(reading(), { hurl: text });
  assert.equal(all.faults.length, 4);
});
