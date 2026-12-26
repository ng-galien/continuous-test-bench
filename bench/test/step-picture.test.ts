import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { Browsers, Tab, type BrowserAction } from '../src/browser.ts';
import type { Contract } from '../src/config.ts';
import { parseDisplayConfig } from '../src/display/config.ts';
import { shotThenDisplay } from '../src/driver.ts';
import type { ServerCoverage } from '../src/inspector.ts';

/** Capture d'un pas : l'écran d'avant le balayage des largeurs ; image pleine page sans bloc resté caché. */

const menuPage = `<!doctype html><html lang="fr"><body style="margin:0"><main><h1 style="margin:0;height:50px">Menu</h1>
<button aria-expanded="false" style="height:50px" onclick="menu.hidden = false">Ouvrir</button>
<div id="menu" hidden style="position:absolute;left:0;top:100px;width:300px;height:300px;background:#000"><p>Choix</p></div></main>
<script>const menu = document.getElementById('menu'); addEventListener('resize', () => { menu.hidden = true; });</script></body></html>`;

const revealPage = `<!doctype html><html lang="fr"><body style="margin:0"><main><h1 style="margin:0;height:1000px">Haut</h1>
<section style="height:1000px;background:#000;opacity:0;transition:opacity 100ms">Milieu</section>
<section style="height:1000px;background:#000;opacity:0;transition:opacity 100ms">Bas</section></main>
<script>const seen = new IntersectionObserver((entries) => { for (const e of entries) if (e.isIntersecting) setTimeout(() => { e.target.style.opacity = 1; }, 60); });
document.querySelectorAll('section').forEach((s) => seen.observe(s));</script></body></html>`;

const browsers = new Browsers();
const pool = { query: async () => ({ rows: [{ n: 0 }] }) } as never;
const coverage = { hold: async () => {}, release: async () => [] } as unknown as ServerCoverage;
let server: http.Server;
let contract: Contract;

before(async () => {
  server = http.createServer((request, response) => response.setHeader('content-type', 'text/html; charset=utf-8').end(request.url === '/menu' ? menuPage : revealPage));
  await new Promise<void>((ready) => server.listen(0, '127.0.0.1', ready));
  const { port } = server.address() as { port: number };
  contract = { name: 'essai', dir: '/nulle-part', baseUrl: `http://127.0.0.1:${port}`, health: '/', sources: [], coverage: {} } as unknown as Contract;
});

after(async () => {
  await browsers.close();
  server.closeAllConnections();
  server.close();
});

const open = async (actions: BrowserAction[], on = contract) => {
  const tab = await Tab.open(await browsers.get(false));
  for (const action of actions) assert.equal((await tab.step({ action, contract: on, pool, server: coverage, screenWaitMs: 0 })).error, null);
  return tab;
};

/** Clarté (0 noir, 255 blanc) d'un point d'une image, lue par une page du navigateur. */
const brightness = async (jpeg: Uint8Array, x: number, y: number) => {
  const page = await (await browsers.get(false)).newPage();
  try {
    return await page.evaluate(async ([source, px, py]) => {
      const image = new Image();
      image.src = `data:image/jpeg;base64,${source}`;
      await image.decode();
      const context = Object.assign(document.createElement('canvas'), { width: image.width, height: image.height }).getContext('2d')!;
      context.drawImage(image, 0, 0);
      return context.getImageData(px, py, 1, 1).data[0]!;
    }, [Buffer.from(jpeg).toString('base64'), x, y] as const);
  } finally {
    await page.close();
  }
};

const config = parseDisplayConfig({ version: 1, widths: [390, 1280], heights: { touch: 800, pointer: 800 }, touchBelow: 600 });

test('la capture d’un pas montre le menu ouvert, que le balayage des largeurs referme', async () => {
  const tab = await open([{ goto: '/menu' }, { click: { role: 'button', name: 'Ouvrir' } }]);
  try {
    const { shot, display } = await shotThenDisplay(() => tab.shot(), () => tab.display(config));
    assert.equal(display.widths.length, 2);
    assert.ok((await brightness(shot!.jpeg, 150, 250)) < 20, 'menu ouvert sur la capture');
    assert.ok((await brightness((await tab.shot()).jpeg, 150, 250)) > 230, 'le balayage l’a refermé');
  } finally {
    await tab.close();
  }
});

test('l’image pleine page montre les blocs qui apparaissent au défilement, et rend la page à sa place', async () => {
  const tab = await open([{ goto: '/' }]);
  try {
    const picture = await tab.surface().screenshot(3000);
    assert.equal(picture.height, 3000);
    for (const y of [1500, 2500]) assert.ok((await brightness(picture.jpeg, 500, y)) < 20, `bloc à ${y} px`);
    assert.equal(await tab.page.evaluate(() => scrollY), 0);
  } finally {
    await tab.close();
  }
});

test('sur un site externe, la mesure à part n’est pas ouverte et le défaut ne la conseille pas', async () => {
  const site: Contract = { ...contract, site: { pageDelayMs: 1000 } };
  const tab = await open([{ goto: '/menu' }, { click: { role: 'button', name: 'Ouvrir' } }], site);
  try {
    const result = await tab.display(parseDisplayConfig({ version: 1, widths: [390, 1280], heights: { touch: 800, pointer: 800 }, touchBelow: 600, measure: 'apart' }));
    assert.equal(result.apart, undefined);
    const changed = result.findings.find((finding) => finding.rule === 'display-measure');
    assert.match(changed?.value ?? '', /disparu : .*Choix/);
    assert.doesNotMatch(changed?.expected ?? '', /apart/);
  } finally {
    await tab.close();
  }
});
