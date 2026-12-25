import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { Browsers } from '../src/browser.ts';
import type { Contract } from '../src/config.ts';
import { limitText, sheetFaults, type Check, type CheckSheet, type Scene } from '../src/site/checks/model.ts';
import { mergedChecks, runChecks } from '../src/site/checks/run.ts';
import { isSite, policyOf } from '../src/site/guard.ts';
import type { SiteStage } from '../src/site/opening.ts';

/** Page d'essai : un texte pâle, un texte collé à son cadre, une ligne coupée, une liste à demi cachée, une panne muette. */
const page = `<!doctype html><html lang="fr"><head><title>Essai</title><style>
body{margin:0;background:#fff;color:#111;font:16px sans-serif}
#pale{color:#ddd}#cadre{position:absolute;top:100px;left:50px;width:200px;height:40px;background:#eee}
#coupe{position:absolute;top:160px;width:120px;height:18px;overflow:hidden}
#liste{position:absolute;top:260px;height:200px;overflow:auto;width:200px}#liste p{margin:0;height:50px}
</style></head><body><p id="pale">Alerte</p><p id="net">Lisible</p><div id="cadre"><span>1,65 m</span></div>
<div id="coupe">Dernière séance à vingt-trois heures quarante-cinq, complet</div>
<div id="liste"><p>un</p><p>deux</p><p>trois</p><p>quatre</p><p>cinq</p></div><p id="etat">attente</p>
<script>fetch('/api').then(r=>r.json()).then(d=>{document.getElementById('etat').textContent='stock '+d.stock}).catch(()=>{document.getElementById('etat').textContent='panne'})</script></body></html>`;

const claim = { priority: 1 as const, theme: 'Essai', title: 'titre', where: 'écran', seen: 'vu', why: 'raison', expected: 'attendu' };
const check = (id: string, limit: Check['limit'], unit = 'px'): Check => ({ ...claim, id, limit, unit });
const size = { width: 800, height: 400, touch: false };
const scene = (name: string, checks: string[], play: Scene['play']): Scene => ({ name, size, checks, play });

const sheet: CheckSheet = {
  checks: [check('pale', { min: 4.5 }), check('net', { min: 4.5 }), check('marge', { min: 12 }), check('coupe', { max: 0 }), check('lignes', { min: 3 }), check('panne', { min: 1 }), check('perdu', { min: 1 })],
  manual: [{ ...claim, id: 'humain', reason: 'demande une personne' }],
  scenes: [
    scene('lecture', ['pale', 'net', 'marge', 'coupe', 'lignes', 'humain'], async (at) => {
      await at.open('/');
      await at.measure('pale', 'contrast', '#pale');
      await at.measure('net', 'contrast', '#net');
      await at.measure('marge', 'inset', '#cadre span', '#cadre', 'left');
      await at.measure('coupe', 'clipped', '#coupe');
      await at.measure('lignes', 'whole', '#liste p');
      await at.picture('humain');
      assert.equal(await at.heightShare('#liste'), 0);
      assert.ok(((await at.drawnContrast('#net'))?.value ?? 0) > 10);
      assert.equal(at.received[0]?.status, 200);
    }),
    scene('service coupé', ['panne'], async (at) => {
      await at.doubles([{ url: '/api$', failure: 'refused' }]);
      await at.open('/');
      await at.say('panne', Number((await at.until('#etat', /panne/, 3000)) !== null));
    }),
    scene('cible absente', ['perdu'], async (at) => {
      await at.open('/');
      await at.measure('perdu', 'contrast', '#absent');
    }),
  ],
};

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctb-checks-'));
const none = { ratio: 0, absolute: 0 };
let server: http.Server;
let site: SiteStage;
before(async () => {
  fs.writeFileSync(path.join(dir, 'rules.json'), JSON.stringify({ version: 1, volatile: [], budgets: { requests: none, latencyMs: none, pageHeight: none } }));
  server = http.createServer((req, res) => {
    const json = req.url === '/api';
    res.setHeader('content-type', json ? 'application/json' : 'text/html; charset=utf-8');
    res.end(json ? '{"stock":2}' : req.url === '/' ? page : '');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const contract: Contract = { name: 'essai', dir, file: '', baseUrl: `http://127.0.0.1:${address.port}`, health: '/', coverage: {}, sources: [], site: { pageDelayMs: 1000 }, rules: path.join(dir, 'rules.json'), invariants: '' };
  assert.ok(isSite(contract));
  site = { contract, policy: await policyOf(contract), browsers: new Browsers() };
});
after(async () => {
  await site.browsers.close();
  fs.rmSync(dir, { recursive: true });
  server.closeAllConnections();
  server.close();
});

test('chaque contrôle a son verdict, sa mesure et l’image de son défaut', async () => {
  const read = await runChecks(site, sheet, () => {});
  const by = Object.fromEntries(read.results.map((result) => [result.id, result]));
  assert.deepEqual(read.results.map((result) => [result.id, result.verdict]), [['pale', 'en défaut'], ['net', 'tenu'], ['marge', 'en défaut'], ['coupe', 'en défaut'], ['lignes', 'en défaut'], ['panne', 'tenu'], ['perdu', 'non mesuré']]);
  assert.equal(by['marge']?.readings[0]?.value, 0);
  assert.equal(by['lignes']?.readings[0]?.value, 2);
  assert.match(by['perdu']?.reason ?? '', /rien à mesurer sur #absent/);
  const shot = by['pale']?.readings[0]?.shot;
  assert.ok(shot !== undefined && read.shots[shot]?.jpeg.length);
  assert.equal(by['net']?.readings[0]?.shot, undefined);
  assert.equal(read.manual[0]?.reason, 'demande une personne');
  assert.ok(read.shots[read.manual[0]?.shot ?? -1]);

  const again = await runChecks(site, sheet, () => {}, new Set(['marge']));
  assert.deepEqual(again.results.map((result) => result.id), ['marge']);
  const merged = mergedChecks(read, again, sheet);
  assert.deepEqual(merged.results.map((result) => result.verdict), read.results.map((result) => result.verdict));
  assert.ok(merged.shots[merged.manual[0]?.shot ?? -1]);
  for (const reading of merged.results.flatMap((result) => result.readings)) assert.ok(reading.shot === undefined || merged.shots[reading.shot]);
});

test('une fiche fautive est nommée, un seuil se lit', () => {
  assert.deepEqual(sheetFaults(sheet), []);
  assert.deepEqual(sheetFaults({ ...sheet, checks: [...sheet.checks, check('seul', { min: 1 }), { ...check('net', { min: 1 }), seen: ' ' }] }), ['contrôle net : identifiant présent deux fois', 'contrôle net : seen vide', 'contrôle seul : aucune scène ne le mesure']);
  assert.equal(limitText({ limit: { min: 4.5 } }), 'au moins 4,5');
  assert.equal(limitText({ limit: { max: 0 }, unit: 'px' }), 'aucun');
});
