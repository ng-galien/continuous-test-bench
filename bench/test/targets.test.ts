import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { Browsers, Tab } from '../src/browser.ts';
import { filterTargets, nearestTargets, parseTargets, volatileName } from '../src/targets.ts';

const counters = { version: 1, volatile: [{ name: 'compteur', description: '', pattern: '\\d+', measures: ['aria'] }], budgets: {} } as never;

test('les cibles d une page se lisent dans son arbre, cadres compris, avec l action prête', () => {
  const aria = [
    '- banner:',
    '  - link "Portefeuille 20 crédits":',
    '    - /url: /wallet',
    '  - button "Daylight theme" [pressed]',
    '- textbox "Titre"',
    '- combobox "Langue"',
    '- heading "Jeux" [level=1]',
    '- iframe:',
    '  - button "Jouer"',
    '- button "Après"',
  ];
  const targets = parseTargets(aria);
  assert.deepEqual(targets.map((t) => [t.role, t.name, t.frame ?? 0]), [
    ['link', 'Portefeuille 20 crédits', 0], ['button', 'Daylight theme', 0], ['textbox', 'Titre', 0], ['combobox', 'Langue', 0], ['button', 'Jouer', 1], ['button', 'Après', 0],
  ]);
  assert.deepEqual(targets[2]!.action, { fill: { label: 'Titre', value: '…' } });
  assert.deepEqual(targets[4]!.action, { click: { role: 'button', name: 'Jouer', frame: 1 } });
  assert.deepEqual(filterTargets(targets, 'portefeuille').map((t) => t.name), ['Portefeuille 20 crédits']);
  assert.deepEqual(filterTargets(targets, 'button').map((t) => t.name), ['Daylight theme', 'Jouer', 'Après']);
  assert.deepEqual(nearestTargets(targets, { role: 'link', name: 'Portefeuille' }, 2).map((t) => t.name), ['Portefeuille 20 crédits', 'Titre']);
});

test('une règle volatile de l arbre rend variable la partie du nom qu elle couvre', () => {
  assert.equal(volatileName('Portefeuille 20 crédits', counters)?.source, '^Portefeuille (?:\\d+) crédits$');
  assert.equal(volatileName('Daylight theme', counters), null);
  assert.equal(volatileName('Portefeuille 20 crédits', undefined), null);
});

let server: http.Server;
let origin: string;
const browsers = new Browsers();
const pool = { query: async () => ({ rows: [{ n: 0 }] }) } as never;
const coverage = { hold: async () => {}, release: async () => [] } as never;

before(async () => {
  server = http.createServer((_req, res) => {
    res.setHeader('content-type', 'text/html; charset=utf-8');
    res.end('<!doctype html><html lang="fr"><body><main><h1>Accueil</h1><button onclick="this.textContent=\'Ouvert\'">Portefeuille 37 crédits</button><a href="#jeux">Jeux</a></main></body></html>');
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});

after(async () => {
  await browsers.close();
  server.close();
});

test('une cible au compteur changé est trouvée au rejeu ; une cible introuvable est dite avec les cibles proches', async (t) => {
  const tab = await Tab.open(await browsers.get(false));
  t.after(() => tab.close());
  const contract = { name: 'essai', dir: '/tmp', baseUrl: origin, health: '/', sources: [], coverage: {} } as never;
  const act = (action: object, rules?: never) => tab.step({ action: action as never, contract, pool, server: coverage, variables: {}, screenWaitMs: 0, actionTimeoutMs: 800, ...(rules ? { rules } : {}) });
  await act({ goto: '/' });
  const missed = await act({ click: { role: 'button', name: 'Portefeuille' } });
  assert.equal(missed.outcome, 'failed');
  assert.match(missed.error ?? '', /^cible button « Portefeuille » introuvable ; cibles proches : button « Portefeuille 37 crédits », link « Jeux » \(locator\.click: Timeout/);
  const strict = await act({ click: { role: 'button', name: 'Portefeuille 20 crédits' } });
  assert.equal(strict.outcome, 'failed');
  const counted = await act({ click: { role: 'button', name: 'Portefeuille 20 crédits' } }, counters);
  assert.equal(counted.outcome, 'done', counted.error ?? '');
  assert.ok(counted.measures.aria.some((l) => l.includes('button "Ouvert"')), counted.measures.aria.join('\n'));
});
