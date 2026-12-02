import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SNAPSHOT_SPACING_MS, snapshotDue } from '../src/screen.ts';

/** Rejoue une boucle de 400 ms sur une base qui change aux instants donnés ; rend les instants d'envoi. */
function sentAt(changes: number[], end: number): number[] {
  let version = 0;
  let sent = -1;
  let lastAt = 0;
  const out: number[] = [];
  for (let now = 400; now <= end; now += 400) {
    while (version < changes.length && changes[version] <= now) version++;
    if (snapshotDue(false, version !== sent, lastAt, now)) {
      sent = version;
      lastAt = now;
      out.push(now);
    }
  }
  return out;
}

test('sous des changements continus, deux envois sont séparés d\'au moins une seconde', () => {
  const changes = Array.from({ length: 50 }, (_, i) => 100 + i * 100);
  const out = sentAt(changes, 8000);
  for (let i = 1; i < out.length; i++) assert.ok(out[i] - out[i - 1] >= SNAPSHOT_SPACING_MS);
});

test('le dernier changement est envoyé une fois l\'activité retombée', () => {
  const changes = Array.from({ length: 50 }, (_, i) => 100 + i * 100);
  const out = sentAt(changes, 8000);
  assert.ok(out[out.length - 1] >= changes[changes.length - 1]);
});

test('une action à l\'écran recalcule sans attendre', () => {
  assert.equal(snapshotDue(true, false, 1000, 1001), true);
});

test('sans changement, rien n\'est recalculé', () => {
  assert.equal(snapshotDue(false, false, 0, 10_000), false);
});
