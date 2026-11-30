import { test } from 'node:test';
import assert from 'node:assert/strict';
import { awaitDecision, awaitProposal } from '../src/proposals.ts';

/** Pool simulé : chaque requête rend les lignes de `answer`. */
function fakePool(answer: (sql: string, call: number) => any[]) {
  let call = 0;
  return { query: async (sql: string) => ({ rows: answer(sql, call++) }) } as any;
}

test('proposal_wait rend la main dès qu une proposition apparaît', async () => {
  const appearsAt = Date.now() + 400;
  const b = fakePool(() => (Date.now() >= appearsAt ? [{ id: 12, journey: 'creation-livre', kind: 'replacement', run: 9, proposedBy: 'dev', pendingNow: 1 }] : []));
  const t0 = Date.now();
  const r: any = await awaitProposal(b, 11, 5000);
  assert.equal(r.proposal.id, 12);
  assert.equal(r.pendingNow, 1);
  assert.ok(Date.now() - t0 < 1000, `rendu en ${Date.now() - t0} ms`);
});

test('proposal_wait rend proposal null au délai', async () => {
  const b = fakePool(() => []);
  const t0 = Date.now();
  const r: any = await awaitProposal(b, 3, 300);
  assert.equal(r.proposal, null);
  assert.ok(Date.now() - t0 >= 290 && Date.now() - t0 < 800);
});

test('proposal_read avec waitMs rend la main à la décision', async () => {
  const decidedAt = Date.now() + 300;
  const b = fakePool((sql) => (sql.startsWith('select 1') ? [{}] : [{ status: Date.now() >= decidedAt ? 'validated' : 'pending' }]));
  const t0 = Date.now();
  const r = await awaitDecision(b, 5, 5000);
  assert.equal(r.status, 'validated');
  assert.ok(Date.now() - t0 < 900);
});

test('proposal_read avec waitMs refuse une proposition inconnue', async () => {
  const b = fakePool(() => []);
  await assert.rejects(awaitDecision(b, 999, 100), /Proposition inconnue : 999/);
});
