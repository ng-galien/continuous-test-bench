import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as z from 'zod';
import { unknownArguments } from '../src/mcp.ts';

const shape = { after: z.number().optional(), change: z.number().optional(), waitMs: z.number().optional() };

test('un argument inconnu est refusé avec les arguments admis', () => {
  assert.equal(
    unknownArguments('change_response', shape, { chnage: 119 }),
    'change_response : argument inconnu chnage. Arguments admis : after, change, waitMs.',
  );
});

test('les arguments admis passent', () => {
  assert.equal(unknownArguments('change_response', shape, { change: 119, waitMs: 10 }), undefined);
  assert.equal(unknownArguments('change_response', shape, {}), undefined);
});
