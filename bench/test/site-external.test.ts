import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { projectStatus, startApp } from '../bin/ctb.ts';
import { loadProject } from '../src/config.ts';
import { placeIn, parallel } from '../src/concurrency.ts';
import { heightOf, parseDisplayConfig } from '../src/display/config.ts';
import { checkContract } from '../src/settings/contract.ts';
import { checkSettings } from '../src/settings/check.ts';
import { initProject } from '../src/settings/init.ts';
import { notePresence, presenceDue } from '../src/site/presence.ts';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ctb-site-'));
after(() => fs.rmSync(root, { recursive: true, force: true }));

const siteDir = (name: string, url = 'https://site.test/accueil.htm') => {
  const dir = path.join(root, name);
  initProject(dir, { url });
  return dir;
};

test('project init --url écrit les fichiers conformes d’un site externe, sans commande ni source', () => {
  const dir = siteDir('mon-site');
  const report = checkSettings([dir]);
  assert.deepEqual(report.projects.flatMap((p) => p.files.flatMap((f) => f.faults)), []);
  const contract = loadProject(dir);
  assert.equal(contract.start, undefined);
  assert.equal(contract.baseUrl, 'https://site.test');
  assert.deepEqual(contract.site?.pages, ['/accueil.htm']);
  assert.equal(contract.site?.pageDelayMs, 2000);
});

test('une adresse qui n’est pas celle d’un site est refusée', () => {
  assert.throws(() => initProject(path.join(root, 'faux'), { url: 'site.test' }), /Adresse de site invalide/);
});

test('un site externe ne porte ni commande, ni base, ni source ; les autres projets gardent sources et traces', () => {
  const dir = siteDir('melange');
  const file = path.join(dir, 'bench/contract.json');
  const contract = JSON.parse(fs.readFileSync(file, 'utf8'));
  fs.writeFileSync(file, JSON.stringify({ ...contract, database: 'app', sources: [{ dir: '.', side: 'server' }] }));
  assert.deepEqual(checkContract(dir).faults.map((f) => f.key), ['database', 'sources']);
  const { site: _site, ...plain } = contract;
  fs.writeFileSync(file, JSON.stringify(plain));
  assert.deepEqual(checkContract(dir).faults.map((f) => f.key), ['sources', 'traces']);
});

test('la santé d’un site externe est relue toutes les dix minutes, chaque minute tant qu’il ne répond pas', () => {
  assert.equal(presenceDue('cadence', 0), true);
  notePresence('cadence', true, 0);
  assert.equal(presenceDue('cadence', 9 * 60_000), false);
  assert.equal(presenceDue('cadence', 10 * 60_000), true);
  notePresence('cadence', false, 0);
  assert.equal(presenceDue('cadence', 59_000), false);
  assert.equal(presenceDue('cadence', 60_000), true);
});

test('un site injoignable n’empêche pas le démarrage du banc ; l’état le nomme', async () => {
  const server = http.createServer((_req, res) => res.writeHead(503).end());
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const contract = loadProject(siteDir('injoignable', `http://127.0.0.1:${address.port}/`));
  await startApp(contract);
  server.close();
  assert.match(projectStatus(contract, false, false).line, /site externe, injoignable \(\/robots\.txt\)/);
  assert.match(projectStatus(contract, false, true).line, /site externe, en marche/);
});

test('chaque parcours d’un site externe prend la place entière du projet', () => {
  const declared = { ...parallel, account: null };
  assert.equal(placeIn({ site: {} }, declared).exclusive, true);
  assert.equal(placeIn({}, declared), declared);
});

test('une largeur porte sa propre hauteur : téléphone couché', () => {
  const base = { version: 1, widths: [390, 844], heights: { touch: 844, pointer: 900, at: { 844: 390 } }, touchBelow: 1024 };
  const config = parseDisplayConfig(base);
  assert.deepEqual([heightOf(config, 390), heightOf(config, 844), heightOf(config, 1440)], [844, 390, 900]);
  assert.throws(() => parseDisplayConfig({ ...base, heights: { ...base.heights, at: { 500: 390 } } }), /largeur absente de widths/);
});
