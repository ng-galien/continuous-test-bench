import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';

process.env.CTB_SESSION_RESTART_WAIT_MS = '1500';

/** Session HTTP sur une application témoin : `cuts` requêtes coupées, chacune suivie d'une indisponibilité, sans fin quand `gone`. */
async function recording(t: TestContext, { cuts, gone = false }: { cuts: number; gone?: boolean }) {
  const { act } = await import('../src/sessions.ts');
  const { Live } = await import('../src/live.ts');
  let [left, down, lost] = [cuts, 0, false];
  const seen: string[] = [];
  const server = http.createServer((request, response) => {
    if (request.url === '/health') {
      const up = !lost && down-- <= 0;
      return up ? response.writeHead(200).end('ok') : request.socket.destroy();
    }
    seen.push(`${request.method} ${request.url}`);
    if (left > 0) {
      left--;
      down = 2;
      lost = gone;
      return request.socket.destroy();
    }
    return response.writeHead(200, { 'content-type': 'application/json' }).end('{"n":1}');
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  t.after(() => server.close());
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const s: any = { id: 's', agent: 'a', mission: null, journey: 'lire', account: null, title: 'lire', variables: {}, values: {}, generated: {}, captureId: 1, tab: null, kind: 'http', steps: [], startedAt: new Date(), lastActionAt: null };
  const b: any = {
    id: 1, name: 'boutique', contract: { name: 'boutique', dir: '/nulle/part', baseUrl, health: '/health', sources: [] }, pool: { query: async (sql: string) => ({ rows: /as key from reference/.test(sql) ? [{ key: '' }] : [] }) },
    sessions: new Map([['s', s]]), accountSessions: new Map(), rules: [], invariants: { consoleErrors: { max: 0 }, failedRequests: { minStatus: 400 }, requestsPerStep: { max: 9 }, latencyPerStepMs: { max: 60000 } }, lastDownAt: 0, app: { reachable: true, since: new Date() }, active: new Map(), status: { phase: 'au repos', since: new Date() },
    server: { pid: 7, connected: false, ensure: async () => {}, hold: async () => {}, release: async () => [] }, browsers: {}, live: new Live(), shared: { projects: new Map(), publish: async () => {} },
  };
  const send = (method: string): Promise<any> => act(b, 's', { alias: 'Compte', request: { method, path: '/api/n' }, status: 200 }, true);
  return { b, s, seen, send };
}

test('une indisponibilité brève pendant un enregistrement : une lecture est rejouée d elle-même, dans la limite réglée', async (t) => {
  const { s, seen, send } = await recording(t, { cuts: 2 });
  const answer = await send('GET');
  assert.equal(s.steps.length, 1, JSON.stringify(answer));
  assert.deepEqual(seen, ['GET /api/n', 'GET /api/n', 'GET /api/n']);
  assert.match(JSON.stringify(s.steps[0].warnings), /pas rejoué 2 fois après une indisponibilité brève/);
});

test('un pas qui écrit n est pas rejoué : il est refusé comme indisponibilité brève, à renvoyer', async (t) => {
  const { s, seen, send } = await recording(t, { cuts: 1 });
  const answer = await send('POST');
  assert.equal(s.steps.length, 0);
  assert.deepEqual(seen, ['POST /api/n']);
  assert.match(answer.refused, /^indisponibilité brève de l'application pendant le pas/);
  assert.match(answer.note, /répond de nouveau/);
});

test('au-delà des essais réglés la lecture est refusée ; sans retour, l application est dite en panne', async (t) => {
  const { seen, send } = await recording(t, { cuts: 5 });
  assert.match((await send('GET')).refused, /^indisponibilité brève .*encore là après 3 essais/);
  assert.equal(seen.length, 3);
  const dead = await recording(t, { cuts: 1, gone: true });
  assert.match((await dead.send('GET')).refused, /^application en panne : aucune réponse 1\.5 s après le pas/);
  assert.equal(dead.seen.length, 1);
});

test('un pas complet pendant lequel la seule santé a manqué est gardé avec un avertissement ; processus relancé, il ne l est pas', async () => {
  const { playThrough } = await import('../src/interruption.ts');
  const run = (intact: boolean) => playThrough({ play: async () => 'pas', lost: () => null, flagged: () => true, intact: () => intact, back: async () => true, reset: async () => {}, retries: 0 });
  const [kept, refused] = [await run(true), await run(false)];
  assert.match(('notice' in kept && kept.notice) || '', /indisponibilité brève/);
  assert.deepEqual(refused, { step: 'pas', signal: 'application signalée injoignable pendant le pas', back: true, tried: 0 });
});
