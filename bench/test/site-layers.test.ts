import assert from 'node:assert/strict';
import { test } from 'node:test';
import { layerRule, type Layers } from '../src/site/layers.ts';

const layers: Layers = { name: 'couches de la carte', elements: ['div.plan', 'div.commandes', 'button.zone'], reason: 'superposées par construction' };
const overlap = (element: string, other: string, value = '10 × 10 px') => ({ rule: 'overlap', element, value, width: 390, detail: `avec ${other}` });

test('seul le recouvrement des couches entre elles, ou d’une commande par sa couche, est toléré', () => {
  const toggle = 'div.scene › div.commandes › button.credits';
  const pair = [overlap('div.scene › div.plan', `${toggle} « Crédits »`), overlap(toggle, `${toggle} « Crédits »`)];
  for (const finding of pair) assert.equal(layerRule(finding, pair, layers), 'couches de la carte');

  const layersOnly = overlap('div.scene › div.plan', 'div.scene › div.commandes « Filtre »');
  assert.equal(layerRule(layersOnly, [layersOnly], layers), 'couches de la carte');

  const buttons = [overlap('div.commandes › button.zoom', 'div.commandes › button.filtre'), overlap('div.commandes › button.filtre', 'div.commandes › button.filtre')];
  for (const finding of buttons) assert.equal(layerRule(finding, buttons, layers), undefined, 'deux commandes de la carte qui se recouvrent restent un défaut');

  const footer = { rule: 'covered-target', element: 'div.tile › button.zone', value: 'par div.app › footer › a:2', width: 844 };
  assert.equal(layerRule(footer, [footer], layers), undefined, 'une couche cachée par le pied de page reste un défaut');
  assert.equal(layerRule(layersOnly, [layersOnly], undefined), undefined);
});
