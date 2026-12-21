import { test } from 'node:test';
import assert from 'node:assert/strict';
import { benchUnreachable, NotSent, readOnlyTool, throughRelaunch } from '../src/relaunch.ts';

const lost = () => new TypeError('fetch failed', { cause: Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:4470'), { code: 'ECONNREFUSED' }) });
const said: string[] = [];
const bench = (readyAfter: number) => {
  let polls = 0;
  return { ready: async () => ++polls > readyAfter, waitMs: 2000, pollMs: 5, say: (l: string) => said.push(l), refuse: (m: string) => new Error(m) };
};

test('une coupure de connexion se reconnaît ; une erreur d outil non', () => {
  assert.equal(benchUnreachable(lost()), true);
  assert.equal(benchUnreachable(new NotSent('x', { cause: lost() })), true);
  assert.equal(benchUnreachable(new Error('Parcours inconnu : x.')), false);
  assert.equal(readOnlyTool('coverage_read'), true);
  assert.equal(readOnlyTool('replay'), false);
  assert.equal(readOnlyTool('journey_concurrency', { journey: 'a' }), true);
  assert.equal(readOnlyTool('journey_concurrency', { journey: 'a', exclusive: true }), false);
});

test('une lecture perdue pendant une relance attend le retour du banc et se rejoue', async () => {
  let calls = 0;
  const r = await throughRelaunch('coverage_read', {}, async () => {
    if (++calls === 1) throw lost();
    return 'lu';
  }, bench(2));
  assert.equal(r, 'lu');
  assert.equal(calls, 2);
  assert.match(said.at(-1)!, /^banc injoignable : attente de son retour, au plus 2 s, puis coverage_read rejoué$/);
});

test('une écriture perdue en route est refusée sans second essai ; une écriture jamais envoyée se rejoue', async () => {
  let calls = 0;
  await assert.rejects(throughRelaunch('replay', {}, async () => {
    calls++;
    throw lost();
  }, bench(0)), /^Error: Banc en relance pendant replay : la requête a peut-être été perdue ; relancez la commande/);
  assert.equal(calls, 1);
  calls = 0;
  const r = await throughRelaunch('replay', {}, async () => {
    if (++calls === 1) throw new NotSent('fetch failed', { cause: lost() });
    return 'rejoué';
  }, bench(1));
  assert.equal(r, 'rejoué');
});

test('un banc qui ne revient pas dans le délai donne un refus clair', async () => {
  await assert.rejects(throughRelaunch('query', {}, async () => { throw lost(); }, { ...bench(1e9), waitMs: 30 }), /Banc toujours injoignable après 0 s : ctb status\./);
});
