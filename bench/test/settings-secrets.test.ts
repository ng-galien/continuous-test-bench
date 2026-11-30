import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { hurlCaptures, readSecrets, secretNamesIn, secretsInventory } from '../src/settings/secrets.ts';
import { SettingsError } from '../src/settings/versions.ts';

const made: string[] = [];
after(() => {
  for (const dir of made) fs.rmSync(dir, { recursive: true, force: true });
});

const project = (secrets?: string) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctb-secrets-'));
  made.push(dir);
  fs.mkdirSync(path.join(dir, 'bench'));
  if (secrets !== undefined) fs.writeFileSync(path.join(dir, 'bench/secrets.json'), secrets);
  return { dir, secrets: 'bench/secrets.json', name: 'projet' };
};

test('fichier et environnement ; l’environnement l’emporte', () => {
  const s = readSecrets(project('{"a": "fichier-a", "b": "fichier-b"}'), { CTB_SECRET_b: 'env-b', CTB_SECRET_c: 'env-c', AUTRE: 'x' });
  assert.deepEqual(s.values, { a: 'fichier-a', b: 'env-b', c: 'env-c' });
  assert.deepEqual(s.sources, { a: 'fichier', b: 'environnement', c: 'environnement' });
  assert.equal(s.file, 'projet/bench/secrets.json');
});

test('fichier nommé absent : aucun secret ; JSON invalide ou valeur non textuelle : erreur nommée', () => {
  const absent = readSecrets(project(), {});
  assert.deepEqual(absent.values, {});
  assert.equal(absent.filePresent, false);
  assert.throws(() => readSecrets(project('{'), {}), (e) => e instanceof SettingsError && e.file === 'projet/bench/secrets.json' && /JSON invalide/.test(e.message));
  assert.throws(() => readSecrets(project('{"a": 1}'), {}), (e) => e instanceof SettingsError && e.key === 'a');
  assert.throws(() => readSecrets(project('[]'), {}), SettingsError);
});

test('inventaire par nom, sans valeur ; captures et variables de compte exclues', () => {
  const hurl = 'POST http://x/login\n{"p": "{{mot_de_passe}}"}\nHTTP 201\n[Captures]\naccount_token: jsonpath "$.t"\njeton: jsonpath "$.j"\nGET http://x/{{jeton}}\n';
  assert.deepEqual(secretNamesIn(hurl, hurlCaptures(hurl)), ['mot_de_passe']);
  const inv = secretsInventory(['mot_de_passe', 'cle'], readSecrets(project('{"cle": "très-secrète"}'), {}));
  assert.deepEqual(inv, { expected: ['cle', 'mot_de_passe'], present: [{ name: 'cle', source: 'fichier' }], missing: ['mot_de_passe'] });
  assert.doesNotMatch(JSON.stringify(inv), /très-secrète/);
});
