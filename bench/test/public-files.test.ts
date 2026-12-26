import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { faultsOfText, imageFaults, publicFaults } from '../../scripts/public-files.ts';

/** Les exemples fautifs sont assemblés ici : écrits d'une pièce, ils seraient refusés dans ce fichier même. */
const joined = (...parts: string[]): string => parts.join('');
const found = (text: string): string[] => faultsOfText('essai.md', text).map((fault) => fault.found);

test('un chemin de machine et une adresse privée sont refusés, avec leur ligne', () => {
  const faulty = [
    joined('/Us', 'ers/quelquun'),
    joined('/ho', 'me/quelquun'),
    joined('C:\\Us', 'ers\\quelquun'),
    joined('/private', '/tmp/essai'),
    joined('192.', '168.1.20'),
    joined('10.', '0.0.5'),
    joined('172.', '20.0.3'),
    joined('100.', '101.2.3'),
    joined('poste.reseau.ts', '.net'),
  ];
  for (const text of faulty) assert.deepEqual(found(`voir ${text} ici`), [text], text);
  assert.equal(faultsOfText('essai.md', `une ligne\nfile://${faulty[0]}/projet`)[0]?.line, 2);
});

test('une forme générique passe', () => {
  for (const text of ['/Users/<nom>', '/home/<nom>', '$HOME/projet', 'https://site.test/home/accueil', '127.0.0.1:4400', '192.0.2.10', '172.32.0.1', '^10.2.0', 'ip-address-10.7.6.tgz']) assert.deepEqual(found(text), [], text);
});

test('une image non prévue est refusée, groupée par dossier de la racine', () => {
  assert.deepEqual(imageFaults(['captures/a.png', 'captures/b/c.JPG', 'ecran.webp', 'docs/api.md', 'logo.png'], new Set(['logo.png'])).map(({ file, found: text }) => `${file} : ${text}`), [
    'captures : 2 images, dont captures/a.png',
    'ecran.webp : 1 image, dont ecran.webp',
  ]);
});

test('les vues ouvertes par le banc dans son dossier d’état restent hors du dépôt', () => {
  const root = path.resolve(import.meta.dirname, '..', '..');
  const git = (...args: string[]) => spawnSync('git', args, { cwd: root, encoding: 'utf8' });
  assert.equal(git('ls-files', 'views').stdout, '');
  assert.equal(git('check-ignore', '-q', 'views/projet/vue/assets/logo.png').status, 0);
});

test('le contrôle lit les fichiers suivis et nouveaux d’un dépôt, sans ceux de .gitignore', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctb-public-'));
  try {
    assert.equal(spawnSync('git', ['init', '-q'], { cwd: dir }).status, 0);
    fs.writeFileSync(path.join(dir, '.gitignore'), 'local/\n');
    fs.mkdirSync(path.join(dir, 'local'));
    fs.mkdirSync(path.join(dir, 'captures'));
    const secret = joined('/Us', 'ers/quelquun/projet');
    fs.writeFileSync(path.join(dir, 'local', 'note.md'), secret);
    assert.deepEqual(publicFaults(dir), []);
    fs.writeFileSync(path.join(dir, 'note.md'), secret);
    fs.writeFileSync(path.join(dir, 'captures', 'a.png'), Buffer.from([0]));
    assert.deepEqual(publicFaults(dir).map(({ file }) => file), ['captures', 'note.md']);
  } finally {
    fs.rmSync(dir, { recursive: true });
  }
});
