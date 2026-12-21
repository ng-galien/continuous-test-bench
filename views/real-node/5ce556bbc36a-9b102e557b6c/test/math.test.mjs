import test from 'node:test';
import assert from 'node:assert/strict';
import { add } from '../src/math.mjs';
import { mul } from '../src/multiply.mjs';
test('real math', () => { assert.equal(add(2, 3), 5); assert.equal(mul(3, 4), 12); });
