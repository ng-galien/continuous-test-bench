import { test } from 'node:test';
import assert from 'node:assert/strict';
// Plafonds du banc réglés par la configuration, lue au chargement du module.
process.env.CTB_MAX_AGENT_SESSIONS = '2';
process.env.CTB_MAX_AGENT_REPLAYS = '2';
const { agentCaps, checkSessionOpen, LimitError, replayHolders, replayWaiting, reserveAgentReplay, sessionHolders } = await import('../src/limits.ts');
const { capsOf } = await import('../src/missions.ts');
const { defaultBenchConfig } = await import('../src/settings/bench-config.ts');

/** Base simulée : la table mission existe et porte les missions données ; nom d'agent → mission en cours. */
function fakePool(missions: { id: number; agent: string; limits: string[] }[]) {
  return {
    async query(sql: string, params: unknown[] = []) {
      if (sql.includes('to_regclass')) return { rows: [{ ready: true }] };
      if (sql.includes('where agent = $1')) return { rows: missions.filter((m) => m.agent === params[0]).map((m) => ({ id: m.id })) };
      if (sql.includes('where m.id = $1')) return { rows: missions.filter((m) => m.id === params[0]) };
      throw new Error(`requête inattendue : ${sql}`);
    },
  } as any;
}

const projectsWith = (...sessions: { agent: string; mission: number | null }[]) =>
  new Map([['p', { sessions: new Map(sessions.map((s, i) => [String(i), s])) }]]);

test('les limites chiffrées d\'une mission se lisent ; une forme fautive est refusée', () => {
  assert.deepEqual(capsOf(['features/shelf seulement']), { sessions: null, replays: null });
  assert.deepEqual(capsOf(['sessions: 2', 'Rejeux 1']), { sessions: 2, replays: 1 });
  assert.deepEqual(capsOf(['sessions=0']), { sessions: 0, replays: null });
  assert.throws(() => capsOf(['sessions: x']), /Limite illisible : « sessions: x »/);
  assert.throws(() => capsOf(['rejeux: -1']), /Limite illisible/);
});

test('les plafonds du banc partent de 8 sessions et 4 rejeux et se règlent par la configuration', () => {
  const start = defaultBenchConfig('/tmp/etat').limits;
  assert.equal(start.maxAgentSessions, 8);
  assert.equal(start.maxAgentReplays, 4);
  assert.deepEqual(agentCaps(), { sessions: 2, replays: 2 });
});

test('une mission à « sessions: 1 » ne tient qu\'une session ; le refus dit le plafond et ses détenteurs', async () => {
  const pool = fakePool([{ id: 7, agent: 'shelf-1', limits: ['sessions: 1'] }]);
  const release = await checkSessionOpen({ pool, projects: projectsWith() }, 'shelf-1', 7);
  release();
  const projects = projectsWith({ agent: 'shelf-1', mission: 7 }, { agent: 'other', mission: null });
  const refused = await checkSessionOpen({ pool, projects }, 'shelf-1', 7).catch((e) => e);
  assert.ok(refused instanceof LimitError);
  assert.equal(refused.kind, 'session');
  assert.equal(refused.scope, 'mission');
  assert.equal(refused.cap, 1);
  assert.equal(refused.held, 1);
  assert.deepEqual(refused.holders, [{ agent: 'shelf-1', mission: 7, count: 1 }]);
  assert.match(refused.message, /Plafond de la mission 7 atteint \(limite « sessions: 1 »\) : 1 session ouverte pour un plafond de 1, 1 détenteur \(shelf-1 : 1\)/);
  // Sans mission, seul le plafond du banc compte.
  (await checkSessionOpen({ pool, projects: projectsWith({ agent: 'shelf-1', mission: 7 }) }, 'other', null))();
});

test('le plafond du banc compte toutes les sessions d\'agents et les ouvertures en cours', async () => {
  {
    const pool = fakePool([]);
    const projects = projectsWith({ agent: 'a', mission: null });
    const pending = await checkSessionOpen({ pool, projects }, 'b', null);
    assert.equal(sessionHolders(projects).length, 2);
    const refused = await checkSessionOpen({ pool, projects }, 'c', null).catch((e) => e);
    assert.ok(refused instanceof LimitError);
    assert.equal(refused.scope, 'bench');
    assert.match(refused.message, /^Plafond du banc atteint : 2 sessions ouvertes pour un plafond de 2, 2 détenteurs \(a : 1, b : 1\)/);
    pending();
    (await checkSessionOpen({ pool, projects }, 'c', null))();
  }
});

test('les rejeux d\'agents sont plafonnés par mission et pour le banc ; la place se libère à la fin', async () => {
  {
    const pool = fakePool([{ id: 3, agent: 'val-1', limits: ['rejeux: 1'] }]);
    const first = await reserveAgentReplay(pool, 'val-1');
    assert.deepEqual(replayHolders(3), [{ agent: 'val-1', mission: 3, count: 1 }]);
    const byMission = await reserveAgentReplay(pool, 'val-1').catch((e) => e);
    assert.ok(byMission instanceof LimitError && byMission.scope === 'mission' && byMission.kind === 'replay');
    assert.match(byMission.message, /1 rejeu en cours pour un plafond de 1, 1 détenteur \(val-1 : 1\)/);
    const declared = await reserveAgentReplay(pool, 'libre');
    const byBench = await reserveAgentReplay(pool, undefined).catch((e) => e);
    assert.ok(byBench instanceof LimitError && byBench.scope === 'bench');
    assert.match(byBench.message, /2 rejeux en cours pour un plafond de 2, 2 détenteurs \(libre : 1, val-1 \(mission 3\) : 1\)/);
    first();
    declared();
    assert.deepEqual(replayHolders(), []);
    (await reserveAgentReplay(pool, 'val-1'))();
  }
});

test('au plafond, une demande qui accepte d\'attendre prend la première place libérée, dans l\'ordre d\'arrivée', async () => {
  const pool = fakePool([]);
  const a = await reserveAgentReplay(pool, 'a');
  const b = await reserveAgentReplay(pool, 'b');
  const order: string[] = [];
  const c = reserveAgentReplay(pool, 'c', { ms: 5000 }).then((release) => (order.push('c'), release));
  const d = reserveAgentReplay(pool, 'd', { ms: 5000 }).then((release) => (order.push('d'), release));
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(replayWaiting().map((w) => w.agent), ['c', 'd']);
  const now = await reserveAgentReplay(pool, 'e').catch((e) => e);
  assert.ok(now instanceof LimitError);
  assert.match(now.message, /2 demandes déjà en attente d'une place\.$/);
  a();
  (await c)();
  b();
  (await d)();
  assert.deepEqual(order, ['c', 'd']);
  assert.deepEqual(replayHolders(), []);
  assert.deepEqual(replayWaiting(), []);
});

test('une attente de place échoue au bout de son délai en disant le plafond', async () => {
  const pool = fakePool([]);
  const a = await reserveAgentReplay(pool, 'a');
  const b = await reserveAgentReplay(pool, 'b');
  const late = await reserveAgentReplay(pool, 'c', { ms: 50 }).catch((e) => e);
  assert.match(late.message, /^Pas de place de rejeu en 0 s : Plafond du banc atteint : 2 rejeux en cours/);
  assert.deepEqual(replayWaiting(), []);
  a();
  b();
});

test('une baseline attend la fin de celle en cours du même produit, puis refuse au-delà du délai', async () => {
  const { awaitBaselineFree } = await import('../src/baseline.ts');
  let busy = 2;
  const pool = { connect: async () => ({ query: async (sql: string) => ({ rows: [{ locked: sql.includes('try') ? busy-- <= 0 : true }] }), release() {} }) } as any;
  await awaitBaselineFree(pool, 'livres', 2000, undefined, 5);
  assert.equal(busy, -1);
  busy = 1000;
  await assert.rejects(awaitBaselineFree(pool, 'livres', 30, undefined, 5), /Baseline en cours : livres, toujours en cours après 0 s d'attente/);
});
