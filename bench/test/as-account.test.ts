import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { ajv } from '../src/common.ts';
import { accountSession, withAccount } from '../src/accounts.ts';
import { actionSchema, asAccountOf, describeAction, journeyKind, type Action, type Runner } from '../src/driver.ts';
import { parseHurl } from '../src/hurl.ts';
import { journeyText } from '../src/journey-search.ts';
import { stepDrivers } from '../src/replay.ts';
import { checkJourneyAccounts } from '../src/settings/journey-accounts.ts';

/** Parcours de navigateur d'eve où dora démarre un partage en direct par une requête HTTP, page d'eve ouverte. */
const share = { alias: 'Partager en direct', request: { method: 'POST', path: '/api/live-share', json: { game: 'sudoku' } }, as: 'dora' };
const actions: Action[] = [{ goto: '/play/sudoku' } as Action, share as Action, { click: { role: 'button', name: 'Suivre' } } as Action];

test('un pas HTTP sous un autre compte : forme enregistrée, description et texte du parcours nomment son compte', () => {
  assert.ok(ajv.compile(actionSchema)(share), 'forme enregistrée acceptée');
  assert.ok(!ajv.compile(actionSchema)({ ...share, as: 'Dora!' }), 'nom de compte invalide refusé');
  assert.equal(asAccountOf(share), 'dora');
  assert.equal(asAccountOf({ goto: '/' }), null);
  assert.equal(describeAction(share as Action), 'Partager en direct (POST /api/live-share) · compte dora');
  const { kind, text } = journeyText({ actions } as any, 'http://127.0.0.1:1');
  assert.equal(kind, 'browser');
  assert.equal(text.split('\n')[1], '2. Partager en direct (POST /api/live-share) · compte dora');
});

test('config check refuse un compte non déclaré, accepte celui du parcours, et avertit un parcours parallèle sans groupe', () => {
  const journey = { name: 'player-partage-suivi@eve', account: 'eve', actions, exclusive: false, group: null };
  assert.deepEqual(checkJourneyAccounts([journey], ['eve', 'dora']), {
    faults: [],
    warnings: ['player-partage-suivi@eve : pas sous dora et déclaré "parallel" sans groupe : ses données peuvent croiser d\'autres parcours de dora ; ctb concurrency player-partage-suivi@eve donne la ligne à écrire'],
  });
  assert.deepEqual(checkJourneyAccounts([{ ...journey, group: 'partage' }], ['eve', 'dora']).warnings, []);
  assert.deepEqual(checkJourneyAccounts([{ ...journey, exclusive: true }], ['eve']).faults, ['player-partage-suivi@eve : pas 2 : compte dora absent du fichier des comptes (eve)']);
  const same = [{ ...journey, exclusive: true, actions: [{ ...share, as: 'eve' }] }];
  assert.deepEqual(checkJourneyAccounts(same, ['eve', 'dora']), { faults: [], warnings: [] });
  assert.deepEqual(checkJourneyAccounts([{ ...same[0]!, exclusive: false }], ['eve', 'dora']).warnings, [], 'un pas sous le compte du parcours ne croise pas un autre compte');
});

test('au rejeu, le pas sous dora part par un client HTTP avec la session de dora ; les pas de navigateur restent sur la page', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctb-as-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, 'bench'));
  fs.writeFileSync(path.join(dir, 'bench', 'accounts.json'), JSON.stringify({ version: 1, eve: { token: 'jeton-eve' }, dora: { token: 'jeton-dora' } }));
  const seen: string[] = [];
  const server = http.createServer((req, res) => {
    seen.push(`${req.method} ${req.url} ${req.headers.authorization}`);
    res.setHeader('content-type', 'application/json');
    res.end('{"id":"p1"}');
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const contract = { name: 'boutique', dir, baseUrl: origin, health: '/health', sources: [], accounts: path.join(dir, 'bench', 'accounts.json') } as any;
  const pool = { query: async () => ({ rows: [{ n: 0 }] }) } as any;
  const b = { id: 1, name: 'boutique', contract, pool, accountSessions: new Map(), server: { pid: null, hold: async () => {}, release: async () => [] }, shared: { projects: new Map() } } as any;

  // Enregistrement : l'en-tête du compte du pas est posé comme pour un parcours HTTP, valeur en variable.
  const [entry] = parseHurl(`# Partager en direct\nPOST ${origin}/api/live-share\nHTTP 200\n`, origin);
  const { line: _line, ...recorded } = withAccount(entry!, await accountSession(b, 'dora', 'http'), origin);
  const step = { ...recorded, as: 'dora' } as Action;

  const page = { kind: 'browser', step: async () => ({ page: true }) } as unknown as Runner;
  const drivers = stepDrivers(b, page, { account_token: 'jeton-eve' });
  t.after(() => drivers.close());
  const onPage = await drivers.of(actions[0]!);
  assert.equal(onPage.runner, page);
  assert.deepEqual(onPage.vars, { account_token: 'jeton-eve' });
  const aside = await drivers.of(step);
  assert.notEqual(aside.runner, page);
  assert.equal(aside.runner.kind, 'http');
  assert.deepEqual(aside.vars, { account_token: 'jeton-dora' });
  assert.deepEqual(drivers.hidden(), { account_token: 'jeton-dora' });
  const result = await aside.runner.step({ action: step, contract, pool, server: b.server, variables: aside.vars, hidden: drivers.hidden() });
  assert.equal(result.error, null);
  assert.deepEqual(seen, ['POST /api/live-share Bearer jeton-dora']);
  assert.equal((await drivers.of(step)).runner, aside.runner, 'un seul client par rejeu');
});

test('un texte Hurl part sous un compte déclaré nommé en tête : en navigateur celui du parcours compris, en HTTP un autre que celui de la session', async (t) => {
  const { actHurl } = await import('../src/sessions.ts');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctb-as-session-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, 'bench'));
  fs.writeFileSync(path.join(dir, 'bench', 'accounts.json'), JSON.stringify({ version: 1, eve: { token: 'jeton-eve' }, dora: { token: 'jeton-dora' } }));
  const origin = 'http://127.0.0.1:9';
  const contract = { name: 'boutique', dir, baseUrl: origin, health: '/health', sources: [], accounts: path.join(dir, 'bench', 'accounts.json') } as any;
  const s = { kind: 'browser', account: 'eve', values: {}, steps: [] };
  const b = { id: 1, name: 'boutique', contract, pool: { query: async () => ({ rows: [] }) }, sessions: new Map([['s1', s]]), accountSessions: new Map(), server: { pid: null }, shared: { projects: new Map() } } as any;
  const text = (account: string | null) => `${account ? `# compte : ${account}\n\n` : ''}# Partager en direct\nPOST ${origin}/api/live-share\nHTTP 200\n`;
  await assert.rejects(actHurl(b, 's1', text(null)), /une requête HTTP part sous un compte déclaré du projet, celui du parcours compris ; le texte commence par « # compte : <nom> »/);
  await assert.rejects(actHurl(b, 's1', text('zoe')), /Texte refusé, aucun pas joué : .*zoe/);
  // Le compte du parcours est accepté : le texte va jusqu'à la vérification de ses variables, sous la session d'eve.
  const unknownVariable = (account: string) => `# compte : ${account}\n\n# Supprimer\nDELETE ${origin}/api/suggestions/{{inconnue}}\nHTTP 204\n`;
  await assert.rejects(actHurl(b, 's1', unknownVariable('eve')), /variable inconnue \{\{inconnue\}\}/);
  // Parcours HTTP d'un administrateur : un pas sous un autre compte déclaré est accepté, le compte inconnu refusé.
  b.sessions.set('s2', { kind: 'http', account: 'eve', values: {}, steps: [] });
  await assert.rejects(actHurl(b, 's2', unknownVariable('dora')), /variable inconnue \{\{inconnue\}\}/);
  await assert.rejects(actHurl(b, 's2', text('zoe')), /Texte refusé, aucun pas joué : .*zoe/);
});

test('un parcours de navigateur peut commencer par un pas sous un autre compte : sa sorte est celle de son premier pas propre', () => {
  const first = [share as Action, { goto: '/play/sudoku' } as Action, { click: { role: 'button', name: 'Suivre' } } as Action];
  assert.equal(journeyKind(first), 'browser');
  assert.equal(journeyKind(actions), 'browser');
  assert.equal(journeyKind([share as Action]), 'http', 'que des pas sous un autre compte : parcours HTTP');
  const { kind, text } = journeyText({ actions: first } as any, 'http://127.0.0.1:1');
  assert.equal(kind, 'browser');
  assert.equal(text.split('\n')[0], '1. Partager en direct (POST /api/live-share) · compte dora');
});
