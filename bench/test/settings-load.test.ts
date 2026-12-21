import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createRulesLoader, loadInvariants, loadProject, loadRules, ports } from '../src/config.ts';
import { loadSecrets } from '../src/http.ts';
import { checkContract } from '../src/settings/contract.ts';
import { initProject } from '../src/settings/init.ts';
import { portCollisions } from '../src/settings/ports.ts';
import { secretEnvPrefix } from '../src/settings/secrets.ts';
import { SettingsError } from '../src/settings/versions.ts';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const made: string[] = [];
after(() => {
  for (const dir of made) fs.rmSync(dir, { recursive: true, force: true });
});

function project(name: string, port = 4600) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ctb-load-'));
  made.push(base);
  const dir = path.join(base, name);
  initProject(dir, { port });
  return dir;
}

const edit = (file: string, change: (c: any) => void) => {
  const c = JSON.parse(fs.readFileSync(file, 'utf8'));
  change(c);
  fs.writeFileSync(file, JSON.stringify(c));
};

test('les projets d’exemple se chargent, règles et invariants compris', () => {
  for (const name of ['sample-app', 'notes-app', 'idp-app']) {
    const c = loadProject(path.join(repo, name));
    assert.equal(c.name, name);
    assert.equal(loadRules(c).version, 1);
    assert.equal(loadInvariants(c).version, 1);
  }
});

test('contrat fautif : le chargement nomme le fichier, la clé et la raison', () => {
  const dir = project('alpha');
  edit(path.join(dir, 'bench/contract.json'), (c) => {
    c.health = 'sante';
    c.extra = true;
  });
  assert.throws(() => loadProject(dir), /Contrat fautif : alpha\/bench\/contract\.json : health : .*alpha\/bench\/contract\.json : extra : clé inconnue/);
});

test('règles et invariants fautifs : erreur nommée', () => {
  const dir = project('beta');
  edit(path.join(dir, 'bench/rules.json'), (c) => {
    c.volatile = [{ name: 'x', pattern: '(', measures: ['text'] }];
  });
  edit(path.join(dir, 'bench/invariants.json'), (c) => {
    delete c.version;
  });
  const c = loadProject(dir);
  assert.throws(() => loadRules(c), /Règles fautives : beta\/bench\/rules\.json : volatile\[0\]\.pattern : expression régulière invalide/);
  assert.throws(() => loadInvariants(c), /Invariants fautifs : beta\/bench\/invariants\.json : version : version 1 attendue/);
});

test('--inspect-wait porte le port de l’inspecteur', () => {
  const dir = project('gamma');
  edit(path.join(dir, 'bench/contract.json'), (c) => {
    c.start.command = ['node', '--inspect-wait=127.0.0.1:9339', 'server.js'];
    c.coverage.server = { adapter: 'v8-inspector', address: '127.0.0.1:9339' };
  });
  const checked = checkContract(dir);
  assert.deepEqual(checked.faults, []);
  assert.ok(checked.ports.some((p) => p.role === 'inspecteur' && p.port === 9339));
});

test('collisions de ports à l’inscription : autre projet et port de l’API du banc', () => {
  const a = project('delta', 4620);
  const b = project('epsilon', 4620);
  const c = project('zeta', ports.api);
  const found = portCollisions([a, b, c]);
  assert.ok(found.some((f) => f.file === 'epsilon/bench/contract.json' && /port 4620 aussi employé par delta/.test(f.message)), JSON.stringify(found));
  assert.ok(found.some((f) => f.file === 'zeta/bench/contract.json' && /le banc \(api\)/.test(f.message)), JSON.stringify(found));
});

test('secrets du moteur par readSecrets : fichier invalide nommé, environnement admis', () => {
  const dir = project('eta');
  edit(path.join(dir, 'bench/contract.json'), (c) => {
    c.secrets = 'bench/secrets.json';
  });
  const c = loadProject(dir);
  assert.deepEqual(loadSecrets(c), {});
  fs.writeFileSync(path.join(dir, 'bench/secrets.json'), '{ pas du json');
  assert.throws(() => loadSecrets(c), (e) => e instanceof SettingsError && e.file === 'eta/bench/secrets.json');
  fs.writeFileSync(path.join(dir, 'bench/secrets.json'), '{"a": "valeur-a"}');
  process.env.CTB_SECRET_b = 'valeur-b';
  try {
    assert.deepEqual(loadSecrets(c), { a: 'valeur-a', b: 'valeur-b' });
  } finally {
    delete process.env.CTB_SECRET_b;
  }
});

test('le test projeté lit les secrets sous le préfixe de readSecrets', () => {
  const runtime = fs.readFileSync(path.join(repo, 'bench/bin/browser-projection-runtime.ts'), 'utf8');
  assert.ok(runtime.includes(`process.env['${secretEnvPrefix}' + name]`));
});

test('createRulesLoader recharge bench/rules.json dès que mtimeMs change et garde la dernière version valide si invalide', () => {
  const dir = project('theta');
  const c = loadProject(dir);
  const rulesPath = c.rules;
  const getRules = createRulesLoader(c);
  const initial = getRules();
  assert.equal(getRules(), initial); // même référence tant que mtimeMs ne bouge pas

  // Modification sur disque avec nouveau mtimeMs
  const updated = { ...initial, volatile: [...(initial.volatile || []), { name: 'jeton-test', pattern: 'tok_[0-9]+', measures: ['network'] }] };
  fs.writeFileSync(rulesPath, JSON.stringify(updated, null, 2));
  const future = new Date(Date.now() + 2000);
  fs.utimesSync(rulesPath, future, future);
  const reloaded = getRules();
  assert.notEqual(reloaded, initial);
  assert.ok(reloaded.volatile.some((r) => r.name === 'jeton-test'));

  // Fichier temporairement invalide pendant une édition : conserve la dernière version valide
  fs.writeFileSync(rulesPath, '{ json casse');
  const later = new Date(Date.now() + 4000);
  fs.utimesSync(rulesPath, later, later);
  assert.equal(getRules(), reloaded);
});
