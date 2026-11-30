import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bearerOf, durationMs, durationText, newToken, parseDuration, tokenHash, tokenPrefix } from '../src/missions.ts';
import { idleSessions } from '../src/sessions.ts';
import { waitFor } from '../src/review.ts';

test('un jeton est neuf à chaque fois et seule son empreinte se garde', () => {
  const a = newToken();
  const b = newToken();
  assert.ok(a.startsWith(tokenPrefix) && a !== b);
  assert.match(tokenHash(a), /^[0-9a-f]{64}$/);
  assert.equal(tokenHash(a), tokenHash(` ${a} `));
  assert.ok(!tokenHash(a).includes(a.slice(tokenPrefix.length)));
});

test('l en-tête Authorization donne le jeton, null sans en-tête, vide quand illisible', () => {
  assert.equal(bearerOf(undefined), null);
  assert.equal(bearerOf(''), null);
  assert.equal(bearerOf('Bearer ctbm_x'), 'ctbm_x');
  assert.equal(bearerOf('bearer  ctbm_x '), 'ctbm_x');
  assert.equal(bearerOf('Basic abc'), '');
});

test('la durée court du premier appel à la fin', () => {
  const createdAt = new Date('2026-11-30T10:00:00Z');
  assert.equal(durationMs({ createdAt, startedAt: new Date('2026-11-30T10:01:00Z'), endedAt: new Date('2026-11-30T10:05:30Z') }), 270000);
  assert.equal(durationMs({ createdAt, startedAt: null, endedAt: null }, new Date('2026-11-30T12:00:00Z')), 7200000);
  assert.equal(durationText(8000), '8 s');
  assert.equal(durationText(252000), '4 min 12 s');
  assert.equal(durationText(7500000), '2 h 05 min');
  assert.equal(parseDuration('90s'), 90000);
  assert.equal(parseDuration('2h'), 7200000);
  assert.throws(() => parseDuration('bientôt'), /Durée illisible/);
});

test('une session sans action depuis le seuil est inactive ; 0 désactive', () => {
  const now = Date.parse('2026-11-30T10:00:00Z');
  const sessions = new Map<string, any>([
    ['a', { id: 'a', startedAt: new Date(now - 3600000), lastActionAt: new Date(now - 60000) }],
    ['b', { id: 'b', startedAt: new Date(now - 3600000), lastActionAt: null }],
  ]);
  assert.deepEqual(idleSessions({ sessions }, 1800000, now), [{ id: 'b', idleMs: 3600000 }]);
  assert.deepEqual(idleSessions({ sessions }, 0, now), []);
});

test('une attente annulée rend la main sans attendre son délai', async () => {
  const ac = new AbortController();
  setTimeout(() => ac.abort(), 100);
  const t0 = Date.now();
  const r = await waitFor(async () => undefined, 5000, 250, 120000, ac.signal);
  assert.equal(r, undefined);
  assert.ok(Date.now() - t0 < 400, `rendu en ${Date.now() - t0} ms`);
});
