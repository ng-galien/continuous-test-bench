import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { Page } from 'playwright';
import { browserProjection } from '../bin/browser-projection-runtime.ts';
import { Browsers, describeBrowserAction, Tab, type BrowserAction } from '../src/browser.ts';
import { validateAction } from '../src/common.ts';
import { sourceOfAction } from '../src/playwright-projection.ts';

/** Bouton qui ne supprime qu'après un appui tenu 600 ms ; relâché avant, il ne fait rien. La suppression part au serveur. */
const page = `<!doctype html><html lang="fr"><body><main><ul id="notes"><li>Note A</li></ul>
<button id="del">Hold to delete</button></main><script>
let timer = null;
const del = document.getElementById('del');
del.addEventListener('pointerdown', () => { timer = setTimeout(() => { timer = null; fetch('/api/notes/a', { method: 'DELETE' }).then(() => { document.getElementById('notes').replaceChildren(); }); }, 600); });
const cancel = () => { if (timer) clearTimeout(timer); timer = null; };
del.addEventListener('pointerup', cancel);
del.addEventListener('pointerleave', cancel);
</script></body></html>`;

let server: http.Server;
let origin: string;
let deletes = 0;
const browsers = new Browsers();
const pool = { query: async () => ({ rows: [{ n: 0 }] }) } as any;
const coverage = { hold: async () => {}, release: async () => [] } as any;
const contract = () => ({ name: 'essai', dir: '/nulle-part', baseUrl: origin, health: '/', sources: [], coverage: {} }) as any;
const hold = (ms: number): BrowserAction => ({ hold: { role: 'button', name: 'Hold to delete', ms } });

before(async () => {
  server = http.createServer((req, res) => {
    if (req.url === '/') {
      res.setHeader('content-type', 'text/html; charset=utf-8');
      return res.end(page);
    }
    deletes++;
    setTimeout(() => res.end('{}'), 150);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});

after(async () => {
  await browsers.close();
  server.close();
});

const record = async (actions: BrowserAction[], expected?: { aria: string[] }[]) => {
  const tab = await Tab.open(await browsers.get(false));
  try {
    const steps = [];
    for (const [i, action] of actions.entries()) {
      const want = expected?.[i];
      steps.push(await tab.step({ action, contract: contract(), pool, server: coverage, variables: {}, ...(want ? { expectScreen: (s: { aria: string[] }) => JSON.stringify(s.aria) === JSON.stringify(want.aria) } : {}) }));
    }
    return steps;
  } finally {
    await tab.close();
  }
};

test('l appui maintenu a ses bornes de durée et son libellé', () => {
  assert.ok(validateAction(hold(1500)));
  assert.ok(validateAction({ hold: { role: 'button', name: 'Hold to delete', ms: 700, frame: 'Jeu' } }));
  assert.ok(!validateAction(hold(50)));
  assert.ok(!validateAction(hold(20000)));
  assert.ok(!validateAction(hold(1.5)));
  assert.ok(!validateAction({ hold: { role: 'button', name: 'Hold to delete' } }));
  assert.equal(describeBrowserAction(hold(1500)), 'maintenir l\'appui 1500 ms sur button « Hold to delete »');
});

test('un appui trop court ne fait rien ; tenu, il agit et le pas attend la requête qu il lance', async () => {
  deletes = 0;
  const [, short] = await record([{ goto: '/' }, hold(200)]);
  assert.equal(short!.error, null);
  assert.equal(deletes, 0);
  assert.ok(short!.measures.text.includes('Note A'));

  const recorded = await record([{ goto: '/' }, hold(1000)]);
  const held = recorded[1]!;
  assert.equal(held.error, null);
  assert.equal(deletes, 1);
  assert.deepEqual(held.measures.network.map((n) => `${n.method} ${n.path} ${n.status}`), ['DELETE /api/notes/a 200']);
  assert.ok(!held.measures.text.includes('Note A'), held.measures.text.join(' | '));

  // Rejeu : même écran attendu atteint, même requête.
  const replayed = await record([{ goto: '/' }, hold(1000)], recorded.map((s) => ({ aria: s.measures.aria })));
  assert.equal(replayed[1]!.screen?.matched, true);
  assert.deepEqual(replayed[1]!.measures.network.map((n) => `${n.method} ${n.path} ${n.status}`), ['DELETE /api/notes/a 200']);
  assert.equal(deletes, 2);

  // Projection Playwright : le source généré pour le pas est rejoué par le runtime CI, sur l'observation du banc.
  const browser = await browsers.get(false);
  const context = await browser.newContext({ viewport: { width: 1100, height: 800 }, locale: 'fr-FR' });
  try {
    const projected = await context.newPage();
    const runner = await browserProjection(projected, browser, { variables: {}, rules: [], screenWaitMs: 2000 });
    const actions: BrowserAction[] = [{ goto: '/' }, hold(1000)];
    for (const [i, step] of recorded.entries()) {
      const perform = new Function('page', 'runner', `return ${sourceOfAction(actions[i]!, origin, 'value')};`) as (page: Page, r: typeof runner) => Promise<unknown>;
      await runner.step(i + 1, () => perform(projected, runner), {
        url: step.measures.url,
        aria: step.measures.aria,
        text: step.measures.text,
        network: step.measures.network.map((n) => `${n.method} ${n.path} → ${n.status}`).sort(),
      });
    }
    assert.equal(deletes, 3);
  } finally {
    await context.close();
  }
});

test('mesuré à part, aux largeurs tactiles comprises, l appui maintenu est rejoué par la page de mesure sans seconde suppression', async () => {
  const { parseDisplayConfig } = await import('../src/display/config.ts');
  const config = parseDisplayConfig({ version: 1, widths: [390, 1280], heights: { touch: 800, pointer: 800 }, touchBelow: 600, rules: {}, exceptions: [], measure: 'apart' });
  deletes = 0;
  const tab = await Tab.open(await browsers.get(false));
  try {
    for (const action of [{ goto: '/' }, hold(1000)] as BrowserAction[]) {
      const step = await tab.step({ action, contract: contract(), pool, server: coverage, variables: {} });
      assert.equal(step.error, null);
      const measured = await tab.display(config);
      assert.deepEqual(measured.findings.filter((f) => f.rule === 'display-measure'), []);
      assert.deepEqual(measured.widths.map((w) => `${w.width} ${w.touch}`), ['390 true', '1280 false']);
    }
    // La page de mesure a rejoué l'appui : son arbre égale celui de la page du parcours, sans la note supprimée.
    assert.equal(deletes, 1);
    assert.ok(!(await tab.measure()).text.includes('Note A'));
  } finally {
    await tab.close();
  }
});
