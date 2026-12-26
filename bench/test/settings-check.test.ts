import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { benchPorts, checkSettings, reportText } from '../src/settings/check.ts';
import { loadProject } from '../src/config.ts';
import { otelServiceName } from '../src/settings/contract.ts';
import { initProject } from '../src/settings/init.ts';
import { staleSchemas } from '../src/settings/schemas.ts';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const made: string[] = [];
const tmp = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctb-settings-'));
  made.push(dir);
  return dir;
};
after(() => {
  for (const dir of made) fs.rmSync(dir, { recursive: true, force: true });
});
const noEnv = {};

function project(name: string, port = 4600) {
  const dir = path.join(tmp(), name);
  initProject(dir, { port });
  return dir;
}

const editContract = (dir: string, edit: (c: any) => void) => {
  const file = path.join(dir, 'bench/contract.json');
  const c = JSON.parse(fs.readFileSync(file, 'utf8'));
  edit(c);
  fs.writeFileSync(file, JSON.stringify(c));
};

const faults = (dir: string) => checkSettings([dir], { env: noEnv }).projects[0].files.flatMap((f) => f.faults);

test('un projet amorcé passe la vérification, $schema compris ; relancé, l’amorçage garde ses fichiers', () => {
  const dir = project('neuf');
  const report = checkSettings([dir], { env: noEnv });
  assert.equal(report.ok, true, reportText(report));
  assert.match(fs.readFileSync(path.join(dir, 'bench/contract.json'), 'utf8'), /"\$schema": ".*contract\.schema\.json"/);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'bench/contract.json'), 'utf8')).sources[0].exclude, ['bench', 'package.json', 'package-lock.json', '**/*.test.ts', '**/*.test.tsx', '**/*.spec.ts', '**/__tests__/**']);
  fs.writeFileSync(path.join(dir, 'bench/rules.json'), '{"gardé": true}');
  assert.deepEqual(initProject(dir).map((l) => l.state), ['gardé', 'gardé', 'gardé', 'gardé']);
  assert.equal(fs.readFileSync(path.join(dir, 'bench/rules.json'), 'utf8'), '{"gardé": true}');
});

test('traces et start.env, facultatifs, peuvent manquer', () => {
  const dir = project('sobre');
  editContract(dir, (c) => {
    delete c.traces;
    delete c.start.env;
  });
  assert.deepEqual(faults(dir), []);
  assert.equal(otelServiceName(loadProject(dir)), 'sobre');
});

test('une faute du contrat nomme le fichier et la clé', () => {
  const cases: [(c: any) => void, string, RegExp][] = [
    [(c) => (c.surplus = 1), 'surplus', /clé inconnue/],
    [(c) => delete c.health, 'health', /clé obligatoire absente/],
    [(c) => (c.version = 2), 'version', /version 2 non prise en charge ; version 1 attendue/],
    [(c) => (c.display = 'bench/display.json'), 'display', /fichier absent : bench\/display\.json/],
    [(c) => (c.start.env.X = '${INCONNU}'), 'start.env.X', /gabarit \$\{INCONNU\} inconnu/],
    [(c) => (c.start.env.APP_PORT = '4601'), 'start.env.APP_PORT', /port 4601 différent du port de baseUrl 4600/],
    [(c) => (c.rules = '../ailleurs.json'), 'rules', /hors du dossier du projet/],
    [(c) => (c.coverage = { server: { adapter: 'v8-inspector', address: '127.0.0.1:9400' } }), 'coverage.server.address', /sans --inspect/],
    [(c) => (c.sources[0].exclude = ['**/*.test.ts', '[abc']), 'sources[0].exclude[1]', /crochets déséquilibrés/],
  ];
  for (const [edit, key, message] of cases) {
    const dir = project('fautif');
    editContract(dir, edit);
    const found = faults(dir);
    assert.ok(found.some((f) => f.file === 'fautif/bench/contract.json' && f.key === key && message.test(f.message)), `${key} : ${JSON.stringify(found)}`);
    assert.equal(checkSettings([dir], { env: noEnv }).ok, false);
  }
});

test('une faute des règles et des invariants nomme le fichier et la clé', () => {
  const dir = project('regles');
  fs.writeFileSync(path.join(dir, 'bench/rules.json'), JSON.stringify({ version: 1, volatile: [{ name: 'x', pattern: '(', measures: ['text'] }], budgets: {} }));
  fs.writeFileSync(path.join(dir, 'bench/invariants.json'), '{');
  const found = faults(dir);
  assert.ok(found.some((f) => f.file === 'regles/bench/rules.json' && f.key === 'volatile[0].pattern' && /expression régulière invalide/.test(f.message)));
  assert.ok(found.some((f) => f.key === 'budgets.requests' && f.message === 'clé obligatoire absente'));
  assert.ok(found.some((f) => f.file === 'regles/bench/invariants.json' && /JSON invalide/.test(f.message)));
});

test('affichage et comptes : la faute du validateur porte sa clé', () => {
  const dir = project('vues');
  editContract(dir, (c) => Object.assign(c, { display: 'bench/display.json', accounts: 'bench/accounts.json' }));
  fs.writeFileSync(path.join(dir, 'bench/display.json'), JSON.stringify({ $schema: 'x', version: 1, widths: [10], heights: { touch: 800, pointer: 900 }, touchBelow: 700 }));
  fs.writeFileSync(path.join(dir, 'bench/accounts.json'), JSON.stringify({ $schema: 'x', lecteur: { token: '' } }));
  const found = faults(dir);
  assert.ok(found.some((f) => f.file === 'vues/bench/display.json' && f.key === 'widths'), JSON.stringify(found));
  assert.ok(found.some((f) => f.file === 'vues/bench/accounts.json' && f.key === 'lecteur.token'), JSON.stringify(found));
});

test('measure: apart sur un site externe : conforme, avec un avertissement', () => {
  const apart = JSON.stringify({ version: 1, widths: [390, 1280], heights: { touch: 800, pointer: 900 }, touchBelow: 700, measure: 'apart' });
  const site = path.join(tmp(), 'site-essai');
  initProject(site, { url: 'https://site.test/' });
  const app = project('appli');
  editContract(app, (c) => (c.display = 'bench/display.json'));
  for (const dir of [site, app]) fs.writeFileSync(path.join(dir, 'bench/display.json'), apart);
  const report = checkSettings([site], { env: noEnv });
  assert.equal(report.ok, true, reportText(report));
  assert.match(reportText(report), /site-essai\/bench\/display\.json : avertissement : "measure": "apart" sans effet sur un site externe/);
  assert.doesNotMatch(reportText(checkSettings([app], { env: noEnv })), /avertissement/);
});

test('collisions de ports entre projets et avec le banc', () => {
  const a = project('alpha', 4610);
  const b = project('beta', 4610);
  const c = project('gamma', 4470);
  const report = checkSettings([a, b, c], { env: noEnv, bench: { ...benchPorts(), api: 4611 } });
  assert.equal(report.ok, false);
  assert.ok(report.collisions.some((f) => f.file === 'beta/bench/contract.json' && /port 4610 aussi employé par alpha/.test(f.message)));
  assert.ok(report.collisions.some((f) => f.file === 'gamma/bench/contract.json' && /le banc \(mcp\)/.test(f.message)));
  const api = checkSettings([project('delta', 4611)], { env: noEnv, bench: { ...benchPorts(), api: 4611 } });
  assert.ok(api.collisions.some((f) => /le banc \(api\)/.test(f.message)));
});

test('déclaration de produit : conforme, ou faute nommée', () => {
  const ok = checkSettings([], { product: path.join(repo, 'bench/products/carnets/product.json') });
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.product!.projects.map((p) => p.name), ['notes-app', 'idp-app']);
  const file = path.join(tmp(), 'product.json');
  fs.writeFileSync(file, JSON.stringify({ name: 'p', label: 'P', projects: [], units: [], projection: 'x', inconnu: 1 }));
  const bad = checkSettings([], { product: file });
  assert.equal(bad.ok, false);
  assert.ok(bad.product!.faults.some((f) => f.key === 'inconnu'));
  assert.ok(bad.product!.faults.some((f) => f.key === 'projects'));
});

test('les trois projets d’exemple passent la vérification, secrets fournis par l’environnement', () => {
  const root = tmp();
  for (const name of ['sample-app', 'notes-app', 'idp-app']) {
    const src = path.join(repo, name);
    fs.mkdirSync(path.join(root, name, 'bench'), { recursive: true });
    for (const f of fs.readdirSync(path.join(src, 'bench'))) if (f !== 'secrets.json') fs.copyFileSync(path.join(src, 'bench', f), path.join(root, name, 'bench', f));
    if (fs.existsSync(path.join(src, 'public'))) fs.mkdirSync(path.join(root, name, 'public'));
  }
  const dirs = ['sample-app', 'notes-app', 'idp-app'].map((n) => path.join(root, n));
  const missing = checkSettings(dirs, { env: noEnv });
  const names = missing.projects.flatMap((p) => p.secrets!.missing);
  assert.ok(names.length > 0);
  const env = Object.fromEntries(names.map((n) => [`CTB_SECRET_${n}`, 'valeur']));
  const report = checkSettings(dirs, { env, product: path.join(repo, 'bench/products/bibliotheque/product.json') });
  assert.equal(report.ok, true, reportText(report));
  assert.doesNotMatch(reportText(report) + JSON.stringify(report), /valeur/);
});

test('les schémas publiés sont ceux que produit le code', () => {
  assert.deepEqual(staleSchemas(), []);
});
