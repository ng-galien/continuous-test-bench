import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { resolveCommit } from '../src/feedback.ts';

test('le commit d un retour corrigé est résolu dans le dépôt', () => {
  const head = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  assert.equal(resolveCommit(head.slice(0, 7)), head);
  assert.equal(resolveCommit(head), head);
});

test('un commit inconnu ou mal formé n est pas résolu', () => {
  assert.equal(resolveCommit('0'.repeat(40)), undefined);
  assert.equal(resolveCommit('HEAD'), undefined);
  assert.equal(resolveCommit('--all'), undefined);
});
