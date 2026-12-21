import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Browsers, describeBrowserAction, Tab, type BrowserAction } from '../src/browser.ts';
import { validateAction } from '../src/common.ts';
import { parseDisplayConfig } from '../src/display/config.ts';
import { displayMeasureRule } from '../src/display/sweep.ts';
import { uploadFaults } from '../src/upload.ts';

/**
 * Dépôt de fichiers (`upload`) : dans un champ de fichier désigné par son nom accessible, ou par le bouton qui ouvre le
 * sélecteur ; fichiers lus du dossier bench/ du projet, sans pouvoir en sortir ; la page de mesure à part dépose les
 * mêmes fichiers sans renvoyer l'envoi au serveur.
 */
const page = `<!doctype html><html lang="fr"><head><style>
body { margin: 0; font: 16px sans-serif; } main { padding: 16px; } button, input { font: inherit; min-height: 44px; min-width: 44px; }
</style></head><body><main><h1>Photos</h1>
<label>Upload images <input type="file" id="field" multiple></label>
<button id="pick">Drag or click to import</button><input type="file" id="hidden" multiple hidden>
<ul id="list"></ul></main><script>
const send = async (input) => {
  const form = new FormData();
  for (const f of input.files) form.append('files', f);
  const r = await (await fetch('/api/upload', { method: 'POST', body: form })).json();
  document.getElementById('list').innerHTML = r.map((f) => '<li>' + f + '</li>').join('');
};
document.getElementById('field').onchange = (e) => send(e.target);
document.getElementById('hidden').onchange = (e) => send(e.target);
document.getElementById('pick').onclick = () => document.getElementById('hidden').click();
</script></body></html>`;

const png = Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010806000000', 'hex');
const project = fs.mkdtempSync(path.join(os.tmpdir(), 'ctb-upload-'));
const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'ctb-upload-dehors-'));
fs.mkdirSync(path.join(project, 'bench', 'fixtures'), { recursive: true });
fs.writeFileSync(path.join(project, 'bench', 'fixtures', 'photo.png'), png);
fs.writeFileSync(path.join(project, 'bench', 'fixtures', 'note.txt'), 'bonjour');
fs.writeFileSync(path.join(outside, 'secret.txt'), 'dehors');
fs.symlinkSync(path.join(outside, 'secret.txt'), path.join(project, 'bench', 'fixtures', 'lien.txt'));

let server: http.Server;
let origin: string;
const received: { size: number; names: string[] }[] = [];
const browsers = new Browsers();
const pool = { query: async () => ({ rows: [{ n: 0 }] }) } as any;
const coverage = { hold: async () => {}, release: async () => [] } as any;
const contract = () => ({ name: 'essai', dir: project, baseUrl: origin, health: '/', sources: [], coverage: {} }) as any;

before(async () => {
  server = http.createServer((req, res) => {
    if (req.method === 'POST') {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const body = Buffer.concat(chunks).toString('latin1');
        const names = [...body.matchAll(/filename="([^"]+)"/g)].map((m) => m[1]!);
        received.push({ size: Buffer.concat(chunks).length, names });
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify(names.map((n, i) => `${n} reçu ${i + 1}`)));
      });
      return;
    }
    res.setHeader('content-type', 'text/html; charset=utf-8');
    res.end(page);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});

after(async () => {
  await browsers.close();
  server.close();
  fs.rmSync(project, { recursive: true, force: true });
  fs.rmSync(outside, { recursive: true, force: true });
});

const open = async (t: { after: (fn: () => Promise<void>) => void }) => {
  received.length = 0;
  const tab = await Tab.open(await browsers.get(false));
  t.after(() => tab.close());
  await tab.step({ action: { goto: '/' }, contract: contract(), pool, server: coverage, variables: {}, screenWaitMs: 0 });
  return tab;
};
const act = (tab: Tab, action: BrowserAction) => tab.step({ action, contract: contract(), pool, server: coverage, variables: {}, screenWaitMs: 0 });

test('dépôt dans le champ de fichier désigné par son nom : fichier envoyé, taille et type relevés, libellé lisible', async (t) => {
  const tab = await open(t);
  const action: BrowserAction = { upload: { files: ['fixtures/photo.png'], label: 'Upload images' } };
  const step = await act(tab, action);
  assert.equal(step.error, null);
  assert.deepEqual(step.measures.uploaded, [{ file: 'fixtures/photo.png', size: png.length, type: 'image/png' }]);
  assert.deepEqual(received.map((r) => r.names), [['photo.png']]);
  assert.deepEqual(step.measures.network.map((n) => `${n.method} ${n.path} ${n.status}`), ['POST /api/upload 200']);
  assert.ok(step.measures.text.includes('photo.png reçu 1'), step.measures.text.join(' | '));
  assert.equal(describeBrowserAction(action), 'déposer fixtures/photo.png dans « Upload images »');
});

test('dépôt de plusieurs fichiers par le bouton qui ouvre le sélecteur ; un bouton sans sélecteur fait échouer le pas', async (t) => {
  const tab = await open(t);
  const action: BrowserAction = { upload: { files: ['fixtures/photo.png', 'fixtures/note.txt'], role: 'button', name: 'Drag or click to import' } };
  const step = await act(tab, action);
  assert.equal(step.error, null);
  assert.deepEqual(step.measures.uploaded!.map((f) => `${f.file} ${f.size} ${f.type}`), [`fixtures/photo.png ${png.length} image/png`, 'fixtures/note.txt 7 text/plain']);
  assert.deepEqual(received.map((r) => r.names), [['photo.png', 'note.txt']]);
  assert.equal(describeBrowserAction(action), 'déposer fixtures/photo.png, fixtures/note.txt dans button « Drag or click to import »');
  const none = await act(tab, { upload: { files: ['fixtures/photo.png'], role: 'heading', name: 'Photos' } });
  assert.match(none.error ?? '', /heading « Photos » n'a pas ouvert de sélecteur de fichiers/);
});

test('un fichier hors du dossier bench/ ou absent est refusé, au pas comme à la vérification des fichiers', async (t) => {
  const tab = await open(t);
  const refused = async (file: string) => (await act(tab, { upload: { files: [file], label: 'Upload images' } })).error ?? '';
  assert.match(await refused('../secret.txt'), /chemin hors du dossier bench\/ du projet refusé/);
  assert.match(await refused(path.join(project, 'bench', 'fixtures', 'photo.png')), /chemin absolu refusé/);
  assert.match(await refused('fixtures/lien.txt'), /lien vers l'extérieur du dossier bench\/ du projet refusé/);
  assert.match(await refused('fixtures/absent.png'), /fichier bench\/fixtures\/absent\.png absent/);
  assert.equal(received.length, 0);
  const journey = [{ goto: '/' }, { upload: { files: ['fixtures/photo.png', 'fixtures/absent.png'], label: 'Upload images' } }, { upload: { files: ['../x'], role: 'button', name: 'Importer' } }];
  assert.deepEqual(uploadFaults(path.join(project, 'bench'), journey), [
    'pas 2 : fichier bench/fixtures/absent.png absent',
    'pas 3 : fichier ../x : chemin hors du dossier bench/ du projet refusé',
  ]);
});

test('le schéma exige une seule cible : le champ par son nom, ou le bouton par son rôle et son nom', () => {
  assert.equal(validateAction({ upload: { files: ['a.png'], label: 'Upload images' } }), true);
  assert.equal(validateAction({ upload: { files: ['a.png'], role: 'button', name: 'Importer', frame: 0 } }), true);
  assert.equal(validateAction({ upload: { files: ['a.png'], label: 'Upload images', role: 'button', name: 'Importer' } }), false);
  assert.equal(validateAction({ upload: { files: ['a.png'], role: 'button' } }), false);
  assert.equal(validateAction({ upload: { files: [], label: 'Upload images' } }), false);
  assert.equal(validateAction({ upload: { files: ['a.png'] } }), false);
});

test('à part, la page de mesure dépose les mêmes fichiers sans renvoyer l envoi au serveur', async (t) => {
  const tab = await open(t);
  const step = await act(tab, { upload: { files: ['fixtures/photo.png'], label: 'Upload images' } });
  assert.equal(step.error, null);
  const res = await tab.display(parseDisplayConfig({ version: 1, widths: [390, 1100], heights: { touch: 800, pointer: 800 }, touchBelow: 600, rules: {}, exceptions: [], measure: 'apart' }));
  assert.deepEqual(res.findings.filter((f) => f.rule === displayMeasureRule), []);
  assert.equal(res.apart!.replayed, 2);
  // Un seul envoi : celui de la page du parcours ; la page de mesure a reçu la réponse observée.
  assert.equal(received.length, 1);
});
