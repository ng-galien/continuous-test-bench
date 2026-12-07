const test = require('node:test');
const assert = require('node:assert/strict');
const { baseUrl, health } = require('../bench/contract.json');

// From Carnets: NODE_USE_ENV_PROXY=1 NO_PROXY= node --test tests/health.test.js
// Uses the existing service; does not start a server or change application data.
test('GET /health returns HTTP 200 and exactly {"ok":true}', async () => {
  const response = await fetch(new URL(health, baseUrl), {
    method: 'GET',
    redirect: 'manual',
    signal: AbortSignal.timeout(5000),
  });

  assert.equal(response.status, 200);
  assert.deepStrictEqual(await response.json(), { ok: true });
});
