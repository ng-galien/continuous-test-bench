import { test } from 'node:test';
import assert from 'node:assert/strict';
import { versionGroups } from '../src/sessions.ts';

test('les pas d un enregistrement se regroupent par version du code', () => {
  assert.deepEqual(versionGroups([{ ordinal: 1, codeVersion: 170 }, { ordinal: 2, codeVersion: 170 }]), [{ steps: '1-2', codeVersion: 170 }]);
  assert.deepEqual(
    versionGroups([
      { ordinal: 1, codeVersion: null },
      { ordinal: 2, codeVersion: 170 },
      { ordinal: 3, codeVersion: 170 },
      { ordinal: 4, codeVersion: 172 },
    ]),
    [
      { steps: '1', codeVersion: null },
      { steps: '2-3', codeVersion: 170 },
      { steps: '4', codeVersion: 172 },
    ],
  );
});
