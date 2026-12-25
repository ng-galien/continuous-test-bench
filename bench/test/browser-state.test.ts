import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import type pg from 'pg';
import type { Page } from 'playwright';
import { Browsers, describeBrowserAction, Tab, waitCapMs, type BrowserAction } from '../src/browser.ts';
import { validateAction } from '../src/common.ts';
import { stepInvariants } from '../src/compare.ts';
import { pageScriptsOf, stateCalls, stepTimeoutOf, type Contract, type Invariants } from '../src/config.ts';
import type { StepOptions } from '../src/driver.ts';
import { sourceOfAction } from '../src/playwright-projection.ts';
import { contractSchema, maxStepBudgetMs, maxWaitMs } from '../src/settings/contract.ts';
import { statesSchema } from '../src/settings/states.ts';

/** État déclaré d'une application et durées d'un pas propres au projet. */

const page = `<!doctype html><html lang="fr"><body><main><p id="far">Départ</p></main><script>
const show = (text) => { document.getElementById('far').textContent = text; };
window.sonde = {
  lieu: 'nulle part',
  async poser({ lieu }) { await new Promise(requestAnimationFrame); await new Promise(requestAnimationFrame); this.lieu = lieu; },
  montrer(suffixe) { show(this.lieu + suffixe); },
  jamais: () => new Promise(() => {}),
};
</script></body></html>`;

const declared = {
  version: 1,
  states: {
    "près de l'arrivée": { description: 'Coureur à dix mètres de la ligne', calls: [{ call: 'sonde.poser', with: [{ lieu: 'Arrivée' }] }, { call: 'sonde.montrer', with: [' proche'] }] },
    'sans fonction': { description: 'Fonction que la page n’a pas', calls: [{ call: 'sonde.absente' }] },
    'sans fin': { description: 'Mise en état qui ne finit pas', calls: [{ call: 'sonde.jamais' }] },
  },
};

let server: http.Server;
let origin: string;
const browsers = new Browsers();
const pool = { query: async () => ({ rows: [{ n: 0 }] }) } as unknown as pg.Pool;
const coverage = { hold: async () => {}, release: async () => [] } as unknown as StepOptions['server'];
const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'ctb-etats-'));

before(async () => {
  fs.writeFileSync(path.join(folder, 'states.json'), JSON.stringify(declared));
  server = http.createServer((_req, res) => {
    res.setHeader('content-type', 'text/html; charset=utf-8');
    res.end(page);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const address = server.address();
  origin = `http://127.0.0.1:${address && typeof address === 'object' ? address.port : 0}`;
});

after(async () => {
  await browsers.close();
  server.close();
  fs.rmSync(folder, { recursive: true, force: true });
});

const contractOf = (browser: object, steps?: object) =>
  ({ name: 'essai', dir: folder, baseUrl: origin, health: '/', sources: [], coverage: {}, browser: { states: 'states.json', ...browser }, ...(steps ? { steps } : {}) }) as unknown as Contract;

test('la forme state est validée et décrite ; le fichier refuse du code à la place d une fonction', () => {
  assert.equal(validateAction({ state: "près de l'arrivée" }), true);
  assert.equal(validateAction({ state: "près de l'arrivée", with: [1] }), false);
  assert.equal(describeBrowserAction({ state: "près de l'arrivée" }), "mettre la page dans l'état « près de l'arrivée »");
  assert.equal(statesSchema.safeParse(declared).success, true);
  const code = { version: 1, states: { fautif: { description: 'x', calls: [{ call: 'alert(1)' }] } } };
  assert.equal(statesSchema.safeParse(code).success, false);
  assert.throws(() => stateCalls(contractOf({}), 'ailleurs'), /non déclaré ; états de states\.json : près de l'arrivée, sans fonction, sans fin/);
  assert.throws(() => stateCalls(contractOf({ states: undefined }), 'ailleurs'), /ne déclare aucun état/);
});

for (const clock of [undefined, 'stepped'] as const) {
  test(`un pas state appelle les fonctions déclarées dans l ordre${clock ? ', horloge tenue' : ''}`, async () => {
    const contract = contractOf(clock ? { clock } : {}, { waitMs: 1000 });
    const tab = await Tab.open(await browsers.get(false), [], pageScriptsOf(contract));
    const step = (action: BrowserAction) => tab.step({ action, contract, pool, server: coverage, variables: {}, screenWaitMs: 2000 });
    try {
      assert.equal((await step({ goto: '/' })).error, null);
      const placed = await step({ state: "près de l'arrivée" });
      assert.equal(placed.error, null);
      assert.ok(placed.measures.text.includes('Arrivée proche'), JSON.stringify(placed.measures.text));
      assert.match((await step({ state: 'sans fonction' })).error ?? '', /fonction absente de la page : sonde\.absente/);
      assert.match((await step({ state: 'sans fin' })).error ?? '', /non établi après 1000 ms/);
    } finally {
      await tab.close();
    }
  });
}

test('la spécification projetée porte les appels et les joue', async () => {
  const tab = await Tab.open(await browsers.get(false));
  try {
    await tab.page.goto(origin + '/');
    const source = sourceOfAction({ state: "près de l'arrivée" }, origin, 'value', [], stateCalls(contractOf({}), "près de l'arrivée"));
    const play = new Function('page', `return ${source};`) as (page: Page) => Promise<unknown>;
    await play(tab.page);
    assert.equal(await tab.page.locator('#far').innerText(), 'Arrivée proche');
  } finally {
    await tab.close();
  }
});

test('un projet porte le plafond d une attente et la durée admise d un pas qui attend, dans des bornes', () => {
  const long = { visible: { text: 'Arrivée' }, maxMs: 45000 };
  assert.equal(waitCapMs(long), 17000);
  assert.equal(waitCapMs(long, { steps: { waitMs: 40000 } }), 40000);
  assert.equal(waitCapMs({ visible: { text: 'Arrivée' } }, { steps: { waitMs: 40000 } }), 10000);
  assert.equal(stepTimeoutOf({}), 20000);
  assert.equal(stepTimeoutOf({ steps: { waitMs: 40000 } }), 43000);
  const steps = contractSchema.shape.steps;
  assert.equal(steps.safeParse({ waitMs: maxWaitMs, budgetMs: maxStepBudgetMs }).success, true);
  assert.equal(steps.safeParse({ waitMs: maxWaitMs + 1 }).success, false);
  assert.equal(steps.safeParse({ budgetMs: maxStepBudgetMs + 1 }).success, false);
  const invariants = { latencyPerStepMs: { max: 8000 } } as Invariants;
  const budget = { steps: { budgetMs: 45000 } };
  assert.equal(stepInvariants(invariants, budget, { wait: long }).latencyPerStepMs.max, 45000);
  assert.equal(stepInvariants(invariants, budget, { click: { role: 'button', name: 'Départ' } }).latencyPerStepMs.max, 8000);
  assert.equal(stepInvariants(invariants, {}, { wait: long }).latencyPerStepMs.max, 8000);
});
