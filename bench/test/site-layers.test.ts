import assert from 'node:assert/strict';
import { test } from 'node:test';
import { layerRule, type Layers } from '../src/site/layers.ts';

const layers: Layers = { name: 'couches de la carte', elements: ['div.carto', 'div.uiLayer', 'button.hit'], reason: 'superposées par construction' };
const overlap = (element: string, other: string, value = '10 × 10 px') => ({ rule: 'overlap', element, value, width: 390, detail: `avec ${other}` });

test('seul le recouvrement des couches entre elles, ou d’une commande par sa couche, est toléré', () => {
  const toggle = 'div.linca-content › div.uiLayer › button.credits';
  const pair = [overlap('div.linca-content › div.carto', `${toggle} « Crédits »`), overlap(toggle, `${toggle} « Crédits »`)];
  for (const finding of pair) assert.equal(layerRule(finding, pair, layers), 'couches de la carte');

  const layersOnly = overlap('div.linca-content › div.carto', 'div.linca-content › div.uiLayer « Vent »');
  assert.equal(layerRule(layersOnly, [layersOnly], layers), 'couches de la carte');

  const buttons = [overlap('div.uiLayer › button.zoom', 'div.uiLayer › button.vent'), overlap('div.uiLayer › button.vent', 'div.uiLayer › button.vent')];
  for (const finding of buttons) assert.equal(layerRule(finding, buttons, layers), undefined, 'deux commandes de la carte qui se recouvrent restent un défaut');

  const footer = { rule: 'covered-target', element: 'div.tile › button.hit', value: 'par div.app › footer › a:2', width: 844 };
  assert.equal(layerRule(footer, [footer], layers), undefined, 'une couche cachée par le pied de page reste un défaut');
  assert.equal(layerRule(layersOnly, [layersOnly], undefined), undefined);
});
