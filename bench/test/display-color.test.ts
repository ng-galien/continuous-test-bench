import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { Browsers, Tab } from '../src/browser.ts';
import { parseColor, withColors } from '../src/display/color.ts';

const browsers = new Browsers();
let tab: Tab;

before(async () => {
  tab = await Tab.open(await browsers.get(false));
});
after(async () => {
  await tab.close();
  await browsers.close();
});

const colors = [
  'orange', 'rebeccapurple', 'lightgoldenrodyellow', 'red', '#0af', '#0af8', '#fde68a', '#fde68a80',
  'rgb(253, 230, 138)', 'rgba(253, 230, 138, 0.5)', 'rgb(99% 90% 54% / 50%)', 'rgb(none 128 0)',
  'hsl(48, 96%, 77%)', 'hsl(0.6turn 50% 40%)', 'hsla(-30, 80%, 30%, 0.4)', 'hwb(30 20% 10%)', 'hwb(200 70% 60%)',
  'lab(80 20 60)', 'lab(50% -40% 30% / 0.7)', 'lch(80 60 70)', 'lch(40% 30% 260deg)',
  'oklab(0.8 0.05 0.12)', 'oklab(60% -20% 10%)', 'oklch(0.92 0.1 95)', 'oklch(75% 0.16 60 / 60%)', 'oklch(0.7 0.35 145)', 'oklch(0.5 none none)',
  'color(srgb 0.9 0.6 0.2)', 'color(srgb-linear 0.5 0.2 0.1)', 'color(display-p3 0.9 0.6 0.2 / 0.5)', 'color(a98-rgb 0.8 0.5 0.3)', 'color(prophoto-rgb 0.6 0.5 0.3)', 'color(rec2020 0.7 0.5 0.3)', 'color(xyz 0.4 0.4 0.2)', 'color(xyz-d50 0.4 0.4 0.2)',
];

test('chaque notation de couleur CSS se lit comme Chromium la peint', async () => {
  const painted = await tab.page.evaluate((list) => {
    const canvas = document.createElement('canvas');
    const pen = canvas.getContext('2d', { willReadFrequently: true });
    return list.map((color) => {
      if (!pen || !CSS.supports('color', color)) return null;
      // Peinte opaque : une couleur translucide perd en précision dans un canvas.
      pen.fillStyle = color.replace(/\s*\/\s*[\d.]+%?\)$/, ')').replace(/^(rgb|hsl)a\((.*),[^,]*\)$/, '$1($2)').replace(/^(#(?:\w{3}|\w{6}))(?:\w|\w\w)$/, '$1');
      pen.fillRect(0, 0, 1, 1);
      return [...pen.getImageData(0, 0, 1, 1).data.slice(0, 3)];
    });
  }, colors);
  for (const [i, color] of colors.entries()) {
    const read = parseColor(color);
    assert.ok(read && painted[i], color);
    const gaps = [read.r, read.g, read.b].map((channel, at) => Math.abs(channel - (painted[i]?.[at] ?? NaN)));
    assert.ok(Math.max(...gaps) <= 2, `${color} : lue ${[read.r, read.g, read.b].map(Math.round)}, peinte ${painted[i]}`);
  }
});

test("l'opacité se lit dans chaque notation ; une couleur transparente ou un autre texte n'en est pas une", () => {
  assert.deepEqual(['oklch(75% 0.16 60 / 60%)', 'color(display-p3 0.9 0.6 0.2 / 0.5)', 'rgba(1, 2, 3, 0.25)', 'red'].map((color) => parseColor(color)?.a), [0.6, 0.5, 0.25, 1]);
  assert.equal(parseColor(undefined), null);
  for (const none of ['', 'transparent', 'oklch(0.7 0.1 60 / 0)', 'rgba(1, 2, 3, 0)', 'none', 'url(#a)', 'currentcolor', 'ed']) assert.equal(parseColor(none), null, none);
});

test('une fonction de page reçoit le même lecteur, sous son propre nom', async () => {
  const read = withColors(function readPaint(color: string, parse) {
    return parse(color)?.r;
  });
  assert.equal(read.name, 'readPaint');
  assert.equal(read('#fde68a'), 253);
  assert.equal(await tab.surface().evaluate(read, '#fde68a'), 253);
});
