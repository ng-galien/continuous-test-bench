import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctb-replay-test-'));
process.env.CTB_STATE_DIR = stateDir;
delete process.env.CTB_RESTART_WAIT_MS;
// Plafond sans pas terminé court : un parcours lent qui avance le dépasse au total sans être coupé.
process.env.CTB_RUN_TIMEOUT_MS = '3000';
const { appLogOf } = await import('../src/config.ts');
const { restartWaitMs, waitForRestart } = await import('../src/replay.ts');
const { ServerCoverage } = await import('../src/inspector.ts');

test.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));

/** Application simulée : route de santé dont la réponse se règle, journal sous le dossier d'état du test. */
async function fakeApp(name: string, server: any) {
  let ok = false;
  const app = http.createServer((_req, res) => {
    res.statusCode = ok ? 200 : 503;
    res.end();
  });
  await new Promise<void>((resolve) => app.listen(0, '127.0.0.1', resolve));
  const port = (app.address() as { port: number }).port;
  fs.mkdirSync(path.dirname(appLogOf(name)), { recursive: true });
  fs.writeFileSync(appLogOf(name), '');
  const b = { name, server, contract: { baseUrl: `http://127.0.0.1:${port}`, health: '/health' }, app: { reachable: true, since: new Date() } } as any;
  return { b, up: () => (ok = true), close: () => app.close() };
}

const stubServer = (target: string | null, next: () => string | null) => ({
  target,
  suspended: 0,
  resumed: 0,
  suspend() {
    this.suspended++;
  },
  resume() {
    this.resumed++;
  },
  async targetId() {
    return next();
  },
  async ensure() {},
});

test('le délai d\'attente du redémarrage vaut 60 s sans CTB_RESTART_WAIT_MS', () => {
  assert.equal(restartWaitMs, 60000);
});

test('une application qui revient après le délai fixe d\'autrefois est attendue et rendue prête', async () => {
  const { b, up, close } = await fakeApp('lente', stubServer('ancien', () => 'ancien'));
  const t0 = Date.now();
  setTimeout(up, 4000);
  try {
    assert.equal(await waitForRestart(b, () => null, 0, 10000), 'ready');
    const waited = Date.now() - t0;
    assert.ok(waited >= 4000 && waited < 6000, `attente ${waited} ms`);
    assert.ok(b.server.resumed >= 1);
  } finally {
    close();
  }
});

test('un nouveau processus qui répond rend la main sans attendre la fenêtre de redémarrage', async () => {
  let calls = 0;
  const { b, up, close } = await fakeApp('renouvelee', stubServer('ancien', () => (++calls > 2 ? 'nouveau' : 'ancien')));
  up();
  const t0 = Date.now();
  try {
    assert.equal(await waitForRestart(b, () => null, 0, 10000), 'ready');
    assert.ok(Date.now() - t0 < 2000);
  } finally {
    close();
  }
});

test('un démarrage en échec dans le journal est rendu sans attendre la fin du délai', async () => {
  const { b, close } = await fakeApp('en-echec', stubServer('ancien', () => null));
  setTimeout(() => fs.appendFileSync(appLogOf('en-echec'), "Error: boom\nFailed running 'server.js'\n"), 300);
  const t0 = Date.now();
  try {
    assert.equal(await waitForRestart(b, () => null, 0, 10000), 'crashed');
    assert.ok(Date.now() - t0 < 2000);
  } finally {
    close();
  }
});

test('une application muette au bout du délai est rendue en timeout', async () => {
  const { b, close } = await fakeApp('muette', stubServer('ancien', () => null));
  try {
    assert.equal(await waitForRestart(b, () => null, 0, 1200), 'timeout');
  } finally {
    close();
  }
});

test('pendant l\'attente le banc ne se rejoint pas à l\'ancien processus, qui sort sans attendre le débogueur', async () => {
  const child = spawn(process.execPath, ['--inspect=127.0.0.1:0', '-e', "process.on('SIGTERM', () => process.exit(0)); setInterval(() => {}, 1000)"], { stdio: ['ignore', 'ignore', 'pipe'] });
  let err = '';
  const address = await new Promise<string>((resolve, reject) => {
    child.stderr!.on('data', (d) => {
      err += d;
      const m = /ws:\/\/(127\.0\.0\.1:\d+)\//.exec(err);
      if (m) resolve(m[1]);
    });
    setTimeout(() => reject(new Error('inspecteur non ouvert')), 5000);
  });
  const inspector = new ServerCoverage(address);
  await inspector.ensure();
  assert.ok(inspector.target);
  const { b, up, close } = await fakeApp('detachee', inspector);
  const exited = new Promise<string>((resolve) => child.on('exit', () => resolve('sorti')));
  const waiting = waitForRestart(b, () => null, 0, 8000);
  setTimeout(() => child.kill('SIGTERM'), 300);
  try {
    const state = await Promise.race([exited, new Promise<string>((r) => setTimeout(() => r('bloqué'), 2000))]);
    assert.equal(state, 'sorti');
    assert.doesNotMatch(err, /Waiting for the debugger to disconnect/);
    up();
    assert.equal(await waiting, 'ready');
  } finally {
    inspector.close();
    child.kill('SIGKILL');
    close();
  }
});

/** Projet simulé pour un rejeu HTTP : base en mémoire qui consigne ses requêtes, application locale, inspecteur réglé. */
async function replayBench(options: { coverage: 'server' | 'missed'; failOn?: RegExp; declared?: boolean; nature?: string; browser?: boolean; route?: string; restore?: boolean; stopAt?: string; atRunInsert?: () => void; brokenAt?: string; brokenPolls?: number; slowMs?: number; journey3?: boolean; browserJourney?: object[]; writeThenRestore?: 'active' | 'none' }) {
  const { parseHurl } = await import('../src/hurl.ts');
  const { HttpClient } = await import('../src/http.ts');
  const { Browsers, Tab } = await import('../src/browser.ts');
  const hits: string[] = [];
  let stop = () => {};
  // Construction cassée simulée : armée après la référence, elle tombe à la première requête sur brokenAt ; la santé répond
  // 503 avec la pile de l'erreur, les autres routes 500, jusqu'à ce que la santé ait été lue brokenPolls fois.
  let armed = false;
  let brokenPolls = -1;
  const app = http.createServer((req, res) => {
    if (req.url === '/health') {
      if (brokenPolls > 0) {
        brokenPolls--;
        res.statusCode = 503;
        return res.end(`module load failed:\nfile://${dir}/srv/a.ts:3\n  }}\n  ^\n\nSyntaxError: Unexpected token '}'\n    at compileSourceTextModule (node:internal)`);
      }
      return res.end('{"ok":true}');
    }
    if (armed && req.url === options.brokenAt && brokenPolls < 0) brokenPolls = options.brokenPolls ?? 2;
    if (brokenPolls > 0) {
      hits.push(`${req.url} (500)`);
      res.statusCode = 500;
      return res.end('hot reload error');
    }
    if (armed && options.slowMs) {
      setTimeout(() => {
        hits.push(req.url ?? '');
        res.setHeader('content-type', 'application/json');
        res.end('{"ok":true}');
      }, options.slowMs);
      return;
    }
    hits.push(req.url ?? '');
    if (req.url === options.stopAt) stop();
    if (req.url === '/casse') return res.end(options.stopAt ? '{"jeton":"j"}' : '{"ok":false}');
    if (options.browserJourney) {
      res.setHeader('content-type', 'text/html; charset=utf-8');
      if (req.url === '/supprimer') return res.end('{}');
      return res.end(`<!doctype html><html lang="fr"><body><h1>${req.url}</h1>${req.url === '/note' ? '<button onclick="fetch(\'/supprimer\')">Supprimer</button>' : ''}</body></html>`);
    }
    if (options.browser) {
      res.setHeader('content-type', 'text/html; charset=utf-8');
      return res.end('<!doctype html><html lang="fr"><body><h1>Lire</h1></body></html>');
    }
    res.setHeader('content-type', 'application/json');
    res.end('{"ok":true}');
  });
  await new Promise<void>((resolve) => app.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${(app.address() as { port: number }).port}`;
  const dir = fs.mkdtempSync(path.join(stateDir, 'app-'));
  fs.mkdirSync(path.join(dir, 'srv'));
  const source = 'function f() {\n  return 1;\n}\nf();\n';
  const script = { scriptId: '1', url: `file://${dir}/srv/a.js`, source, functions: [{ functionName: '', isBlockCoverage: true, ranges: [{ startOffset: 0, endOffset: source.length, count: 1 }] }] };
  const server = {
    hold: async () => {},
    release: async () => (options.coverage === 'server' ? [script] : Object.assign([], { missed: 'inspecteur non joint (fetch failed)' })),
  };
  const contract = {
    name: 'essai', dir, baseUrl: origin, health: '/health', sources: [{ dir: 'essai/srv', side: 'server' }],
    ...(options.declared ? { coverage: { server: { adapter: 'v8-inspector', address: '127.0.0.1:9' } } } : {}),
  } as any;
  const entries = options.browserJourney
    ? (options.browserJourney as any[])
    : options.browser
    ? [{ goto: '/' } as any]
    : options.writeThenRestore
    ? parseHurl(`# Créer\nPOST ${origin}/creer\nHTTP 200\n`, origin)
    : parseHurl(options.brokenAt || options.journey3 ? `# Créer\nGET ${origin}/creer\nHTTP 200\n\n# Lire\nGET ${origin}/lire\nHTTP 200\n\n# Remettre\nGET ${origin}/remettre\nHTTP 200\n` : options.restore ? `# Casser\nGET ${origin}/casse\nHTTP 200\n[Captures]\njeton: jsonpath "$.jeton"\n\n# Remettre\nGET ${origin}/remettre\nHTTP 200\n` : `# Lire\nGET ${origin}${options.route ?? '/x'}\nHTTP 200\n`, origin);
  const [entry] = entries;
  const queries: { sql: string; params: unknown[] }[] = [];
  let refMeasures: unknown[] = [];
  const rows = (sql: string): unknown[] => {
    if (/select definition from journey where project_id/.test(sql))
      return options.writeThenRestore === 'active' ? [{ definition: { actions: [entries[0], ...parseHurl(`# Supprimer\nDELETE ${origin}/supprimer\nHTTP 200\n`, origin)], restore: 1 } }] : [];
    if (/from journey where name/.test(sql)) return [{ id: 1, name: 'lire', definition: { variables: {}, ...(options.restore || options.brokenAt || options.journey3 || options.browserJourney ? { restore: 1 } : {}) }, project_id: 1, nature: options.nature ?? 'other' }];
    if (/from reference where journey_id/.test(sql)) return [{ id: 10, capture_id: 20, selection_capture_id: 20 }];
    if (/select variables from capture/.test(sql)) return [{ variables: {} }];
    if (/from capture_step where capture_id/.test(sql)) return entries.map((action: unknown, i: number) => ({ ordinal: i + 1, action, measures: refMeasures[i], trace_id: 't' }));
    if (/insert into capture \(/.test(sql)) return [{ id: 30 }];
    if (/insert into run \(/.test(sql)) return [{ id: 40 }];
    if (/string_agg/.test(sql)) return [{ key: '' }];
    if (/select s\.coverage/.test(sql)) return [];
    if (/from proposal where id/.test(sql)) return [{ journey_name: 'lire', capture_id: 20, status: 'pending', proposed_by: 'agent', definition: { variables: {} } }];
    if (/from code_change c/.test(sql)) return [];
    if (/insert into source_blob|storeBlob|source_blob/.test(sql)) return [{ hash: 'h' }];
    return [{ n: 1 }];
  };
  const pool = {
    query: async (sql: string, params: unknown[] = []) => {
      queries.push({ sql, params });
      if (options.failOn?.test(sql)) throw new Error('base indisponible pendant le pas');
      if (/insert into run \(/.test(sql)) options.atRunInsert?.();
      return { rows: rows(sql) };
    },
  } as any;
  const browsers = new Browsers();
  if (options.browserJourney) {
    const tab = await Tab.open(await browsers.get(false));
    for (const action of entries) refMeasures.push((await tab.step({ action, contract, pool, server: server as any, variables: {} })).measures);
    await tab.close();
  } else if (options.browser) {
    const tab = await Tab.open(await browsers.get(false));
    refMeasures = [(await tab.step({ action: entry, contract, pool, server: server as any, variables: {} })).measures];
    await tab.close();
  } else for (const action of entries) refMeasures.push((await new HttpClient().step({ action, contract, pool, server: server as any, variables: {} })).measures);
  hits.length = 0;
  queries.length = 0;
  armed = true;
  const noop = () => {};
  const b = {
    id: 1, name: 'essai', pool, contract, server, rulesHash: 'r',
    rules: { version: 1, volatile: [{ name: 'duree', description: '', pattern: '\\d+', measures: ['latencyMs'] }], budgets: { requests: { ratio: 10, absolute: 10 }, latencyMs: { ratio: 1000, absolute: 100000 }, pageHeight: { ratio: 1, absolute: 1000 } } },
    invariants: { version: 1, consoleErrors: { max: 0 }, failedRequests: { minStatus: 500 }, requestsPerStep: { max: 10 }, latencyPerStepMs: { max: 100000 } },
    active: new Map(), downWaiters: [], lastDownAt: 0, lastBrokenAt: 0, app: { reachable: true, since: new Date() }, changeRunning: false, status: { phase: 'au repos', since: new Date() },
    shared: { publish: async () => {} },
    live: { begin: () => ({}), attach: noop, stepStart: noop, stepEnd: noop, trace: noop, end: noop },
    accountSessions: new Map(),
    browsers,
  } as any;
  stop = () => (b.stopping = 'banc arrêté pendant le rejeu');
  return { b, queries, hits, close: () => { app.close(); void browsers.close(); } };
}

test('un rejeu propre dont un pas n\'a pas sa couverture serveur devient la mesure de sélection et le dit', async () => {
  const { replay } = await import('../src/replay.ts');
  const { b, queries, close } = await replayBench({ coverage: 'missed' });
  try {
    const run = await replay(b, 'lire', 'agent');
    assert.equal(run.outcome, 'clean', JSON.stringify(run.deviations));
    assert.deepEqual(run.coverageMissing, [{ step: 1, action: 'Lire (GET /x)', reason: 'inspecteur non joint (fetch failed)' }]);
    assert.ok(queries.some((q) => /update reference set selection_capture_id/.test(q.sql)));
    assert.equal(run.selectionKept, 'mesure de sélection remplacée ; couverture serveur absente au pas 1 (inspecteur non joint (fetch failed))');
    assert.match(JSON.stringify(queries.find((q) => /insert into loop_event/.test(q.sql) && q.params.includes('replay-finished'))?.params), /selectionKept/);
  } finally {
    close();
  }
});

test('un rejeu propre couvert côté serveur met à jour la version vue par la référence', async () => {
  const { replay } = await import('../src/replay.ts');
  const { b, queries, close } = await replayBench({ coverage: 'server' });
  try {
    const run = await replay(b, 'lire', 'agent');
    assert.equal(run.outcome, 'clean', JSON.stringify(run.deviations));
    assert.deepEqual(run.coverageMissing, []);
    assert.ok(queries.some((q) => /update reference set selection_capture_id/.test(q.sql)));
    assert.equal(run.selectionKept, undefined);
  } finally {
    close();
  }
});

test('une exception pendant un rejeu close l\'exécution en erreur avec son message', async () => {
  const { replay } = await import('../src/replay.ts');
  const { b, queries, close } = await replayBench({ coverage: 'server', failOn: /insert into run_step/ });
  try {
    const run = await replay(b, 'lire', 'agent');
    assert.equal(run.outcome, 'error');
    assert.equal(run.error, 'base indisponible pendant le pas');
    const closed = queries.find((q) => /update run set outcome/.test(q.sql));
    assert.deepEqual(closed?.params, [40, 'error', 'base indisponible pendant le pas']);
    assert.equal(b.active.size, 0);
    assert.ok(!queries.some((q) => /update reference set selection_capture_id/.test(q.sql)));
  } finally {
    close();
  }
});

test('une exception avant les pas close aussi l\'exécution en erreur avant de remonter', async () => {
  const { replay } = await import('../src/replay.ts');
  const { b, queries, close } = await replayBench({ coverage: 'server', failOn: /insert into loop_event/ });
  try {
    await assert.rejects(replay(b, 'lire', 'agent'), /base indisponible/);
    const closed = queries.find((q) => /update run set outcome/.test(q.sql));
    assert.match(closed?.sql ?? '', /finished_at is null/);
    assert.deepEqual(closed?.params, [40, 'error', 'base indisponible pendant le pas']);
  } finally {
    close();
  }
});

test('le rejeu d\'essai d\'un parcours HTTP ne mentionne aucun contrôle d\'affichage', async () => {
  const { rehearse } = await import('../src/replay.ts');
  const { b, close } = await replayBench({ coverage: 'server' });
  try {
    const result = await rehearse(b, { proposal: 5 });
    assert.equal(result.outcome, 'clean');
    assert.doesNotMatch(result.note, /display|affichage/);
    assert.equal('display' in result, false);
  } finally {
    close();
  }
});

test('un rejeu d\'essai qui écrit joue la remise en état de la référence active et s\'inscrit, relié à sa proposition', async () => {
  const { rehearse } = await import('../src/replay.ts');
  const { b, hits, queries, close } = await replayBench({ coverage: 'server', writeThenRestore: 'active' });
  try {
    const result = await rehearse(b, { proposal: 5 });
    assert.equal(result.outcome, 'clean');
    assert.deepEqual(hits, ['/creer', '/supprimer']);
    assert.deepEqual(result.restored, [{ step: 2, outcome: 'done' }]);
    const inscribed = queries.find((q) => /insert into loop_event/.test(q.sql) && q.params[0] === 'rehearsal-finished');
    assert.equal(inscribed?.params[3], 5);
    assert.deepEqual((inscribed?.params[6] as any).writes, ['POST /creer']);
    assert.equal((inscribed?.params[6] as any).capture, 20);
  } finally {
    close();
  }
  const none = await replayBench({ coverage: 'server', writeThenRestore: 'none' });
  try {
    const result = await rehearse(none.b, { proposal: 5 });
    assert.deepEqual(none.hits, ['/creer']);
    assert.deepEqual(result.notUndone, ['POST /creer']);
    assert.match(result.notUndoneNote!, /sans remise en état/);
  } finally {
    none.close();
  }
});

test('le rejeu d\'essai rend, pour un défaut d\'affichage, le chemin de l\'image de la largeur en défaut', async () => {
  const { rehearse } = await import('../src/replay.ts');
  const { b, close } = await replayBench({ coverage: 'server', browserJourney: [{ goto: '/note' }] });
  try {
    const display = path.join(stateDir, 'display-essai.json');
    fs.writeFileSync(display, JSON.stringify({ version: 1, widths: [1100], heights: { touch: 800, pointer: 800 }, touchBelow: 600, rules: {}, exceptions: [] }));
    b.contract.display = display;
    const result: any = await rehearse(b, { proposal: 5 });
    const sized = result.display.find((g: any) => g.rule === 'text-size');
    const image = sized.elements[0].images[0];
    assert.match(image, /rehearsals\/essai\/lire\/pas-1-1100\.jpg$/);
    assert.ok(fs.statSync(image).size > 0);
  } finally {
    close();
  }
});

const finishedDetail = (queries: { sql: string; params: unknown[] }[]) => {
  const q = queries.find((x) => /insert into loop_event/.test(x.sql) && x.params[0] === 'replay-finished');
  return q ? (q.params[6] as any) : null;
};

test('un rejeu de baseline sans couverture serveur d\'un projet qui la déclare s\'interrompt en nommant le pas, sans état des sources', async () => {
  const { replay } = await import('../src/replay.ts');
  const { b, queries, close } = await replayBench({ coverage: 'missed', declared: true });
  const sourceState = [{ project: 'essai', fingerprint: 'f', pid: 1, generation: 1 }];
  try {
    const run = await replay(b, 'lire', 'agent', { sourceState, verify: async () => {} });
    assert.equal(run.outcome, 'interrupted');
    assert.equal(run.error, 'couverture serveur absente au pas 1 (Lire (GET /x)) : état des sources non attesté');
    const detail = finishedDetail(queries);
    assert.ok(detail, 'replay-finished écrit');
    assert.equal(detail.sourceState, undefined);
  } finally {
    close();
  }
});

test('un rejeu de baseline dont un pas vise une route du banc sans couverture serveur reste propre et garde son état des sources', async () => {
  const { replay } = await import('../src/replay.ts');
  const { b, queries, close } = await replayBench({ coverage: 'missed', declared: true, route: '/__ctb/stubs/google/auth?state=e' });
  const sourceState = [{ project: 'essai', fingerprint: 'f', pid: 1, generation: 1 }];
  try {
    const run = await replay(b, 'lire', 'agent', { sourceState, verify: async () => {} });
    assert.equal(run.outcome, 'clean', String(run.error));
    assert.deepEqual(run.coverageMissing, []);
    assert.deepEqual(finishedDetail(queries)?.sourceState, sourceState);
    assert.ok(queries.some((q) => /update reference set selection_capture_id/.test(q.sql)));
  } finally {
    close();
  }
});

test('un projet qui ne déclare pas de couverture serveur garde son rejeu de baseline propre et son état des sources', async () => {
  const { replay } = await import('../src/replay.ts');
  const { b, queries, close } = await replayBench({ coverage: 'missed' });
  const sourceState = [{ project: 'essai', fingerprint: 'f', pid: 1, generation: 1 }];
  try {
    const run = await replay(b, 'lire', 'agent', { sourceState, verify: async () => {} });
    assert.equal(run.outcome, 'clean');
    assert.deepEqual(finishedDetail(queries)?.sourceState, sourceState);
  } finally {
    close();
  }
});

test('une application qui attend l\'inspecteur est jointe dès que sa nouvelle cible apparaît, puis rendue prête', async () => {
  let calls = 0;
  const server: any = stubServer('ancien', () => (++calls > 1 ? 'nouveau' : 'ancien'));
  let joined = false;
  server.ensure = async () => {
    joined = true;
  };
  const { b, up, close } = await fakeApp('en-attente', server);
  // La route de santé ne répond qu'une fois l'inspecteur joint.
  const timer = setInterval(() => joined && up(), 20);
  try {
    assert.equal(await waitForRestart(b, () => null, 0, 5000), 'ready');
    assert.ok(joined);
  } finally {
    clearInterval(timer);
    close();
  }
});

test('une application relancée en attente de l inspecteur pendant un changement en cours est jointe par la surveillance', async () => {
  const { monitorApp } = await import('../src/replay.ts');
  // Santé injoignable : le processus relancé attend l'inspecteur et ne sert rien tant que le banc ne s'y joint pas.
  const closed = http.createServer();
  await new Promise<void>((r) => closed.listen(0, '127.0.0.1', r));
  const port = (closed.address() as { port: number }).port;
  await new Promise<void>((r) => closed.close(() => r()));
  let target = 'nouveau';
  const joined: string[] = [];
  const server: any = {
    connected: false,
    target: 'ancien',
    targetId: async () => target,
    ensure: async () => void joined.push(target),
  };
  const b = {
    id: 1,
    contract: { baseUrl: `http://127.0.0.1:${port}`, health: '/health' },
    app: { reachable: false, since: new Date() },
    lastDownAt: 0,
    downWaiters: [],
    changeRunning: true,
    server,
    shared: { publish: async () => {} },
    pool: { query: async () => ({ rows: [] }) },
  } as any;
  await monitorApp(b);
  assert.deepEqual(joined, ['nouveau']);
  // Cible déjà jointe et changement en cours : la surveillance laisse la jonction à l'attente du redémarrage.
  server.target = target = 'nouveau';
  await monitorApp(b);
  assert.deepEqual(joined, ['nouveau']);
});

test('une écriture des écrans de pas en échec laisse le rejeu aller à son résultat', async () => {
  const { replay } = await import('../src/replay.ts');
  const { b, queries, close } = await replayBench({ coverage: 'server', nature: 'nominal', failOn: /step_screen/, browser: true });
  try {
    const run = await replay(b, 'lire', 'agent');
    assert.equal(run.outcome, 'clean', JSON.stringify(run.deviations));
    assert.ok(queries.some((q) => /step_screen/.test(q.sql)), 'les écrans du rejeu ont été tenus');
  } finally {
    close();
  }
});

test("l'attente de l'écran attendu vaut par pas et cesse après un pas resté en écart", async () => {
  const { screenWaitBudget } = await import('../src/replay.ts');
  const wait = screenWaitBudget(5000);
  assert.equal(wait.left(), 5000);
  wait.spend({ matched: true, waitedMs: 4800 });
  assert.equal(wait.left(), 5000, 'un pas qui a attendu son écran ne réduit pas le délai des suivants');
  wait.spend(undefined);
  assert.equal(wait.left(), 5000);
  wait.spend({ matched: false, waitedMs: 5000 });
  assert.equal(wait.left(), 0, 'après un pas resté en écart, les pas suivants se comparent sans attendre');
});

test("l'écriture en échec d'un écran pendant un pas d'un parcours nominal de navigateur laisse le rejeu aller à son résultat", async () => {
  const { replay } = await import('../src/replay.ts');
  const { b, queries, close } = await replayBench({ coverage: 'server', nature: 'nominal', browser: true, failOn: /insert into step_screen/ });
  try {
    const run = await replay(b, 'lire', 'agent');
    assert.equal(run.outcome, 'clean', JSON.stringify(run.deviations));
    assert.ok(queries.some((q) => /insert into step_screen/.test(q.sql)), "l'écran du pas a été copié et son écriture tentée");
  } finally {
    close();
  }
});

test('un rejeu dont un pas échoue joue quand même ses pas de remise en état et le dit', async () => {
  const { replay } = await import('../src/replay.ts');
  const { b, queries, hits, close } = await replayBench({ coverage: 'server', restore: true });
  try {
    const run = await replay(b, 'lire', 'agent');
    assert.equal(run.outcome, 'failed', JSON.stringify(run));
    assert.deepEqual(hits, ['/casse', '/remettre']);
    assert.deepEqual(run.restored, [{ step: 2, outcome: 'done' }]);
    const finished = queries.find((q) => /insert into loop_event/.test(q.sql) && q.params.includes('replay-finished'));
    assert.match(JSON.stringify(finished?.params), /restored/);
  } finally {
    close();
  }
});

test('un rejeu surpris par une construction cassée est interrompu sans écart, remis en état quand l application répond, puis repris une fois', async () => {
  const { replay } = await import('../src/replay.ts');
  const { b, queries, hits, close } = await replayBench({ coverage: 'server', brokenAt: '/lire' });
  try {
    const run = await replay(b, 'lire', 'agent');
    assert.deepEqual(hits, ['/creer', '/lire (500)', '/remettre', '/creer', '/lire', '/remettre']);
    assert.equal(run.outcome, 'clean', JSON.stringify(run));
    assert.equal(run.retriedAfter?.run, 40);
    assert.match(run.retriedAfter?.error ?? '', /^application en construction cassée pendant le pas 2 \(Lire \(GET \/lire\)\) : HTTP 503 · essai\/srv\/a\.ts:3 · SyntaxError: Unexpected token '\}'$/);
    assert.deepEqual(run.retriedAfter?.restored, [{ step: 3, outcome: 'done' }]);
    const outcomes = queries.filter((q) => /^update run set outcome/.test(q.sql)).map((q) => q.params[1]);
    assert.deepEqual(outcomes, ['interrupted', 'clean']);
    assert.equal(queries.filter((q) => /insert into deviation/.test(q.sql)).length, 0);
    assert.ok(queries.some((q) => /insert into loop_event/.test(q.sql) && q.params.includes('replay-retried')));
  } finally {
    close();
  }
});

test('la santé d une construction cassée donne fichier et message ; ctb status dit depuis quand', async () => {
  const { brokenCause } = await import('../src/replay.ts');
  const { brokenLine } = await import('../src/state.ts');
  const body = "module load failed:\nfile:///srv/token-hub/store/lib/x.ts:12\n  }\n  ^\n\nSyntaxError: Unexpected token '}'\n    at compileSourceTextModule (node:internal)";
  assert.equal(brokenCause(503, body, '/srv/token-hub', 'token-hub'), "HTTP 503 · token-hub/store/lib/x.ts:12 · SyntaxError: Unexpected token '}'");
  assert.equal(brokenCause(503, 'build failed', '/srv/token-hub', 'token-hub'), 'HTTP 503 · build failed');
  const since = new Date(2026, 11, 21, 20, 41, 3);
  assert.equal(
    brokenLine('token-hub', { broken: 'HTTP 503 · token-hub/store/lib/x.ts:12 · SyntaxError: x', since: since.toISOString() }),
    "cassée       token-hub : construction cassée depuis 20:41:03 (HTTP 503 · token-hub/store/lib/x.ts:12 · SyntaxError: x) ; un rejeu qu'elle surprend est interrompu sans écart ni échec, remis en état et repris dès qu'elle répond",
  );
});

test('un rejeu coupé par l arrêt du banc s arrête avant son pas suivant et joue sa remise en état', async () => {
  const { replay } = await import('../src/replay.ts');
  const { b, queries, hits, close } = await replayBench({ coverage: 'server', restore: true, stopAt: '/casse' });
  try {
    const run = await replay(b, 'lire', 'agent');
    assert.equal(run.outcome, 'interrupted', JSON.stringify(run));
    assert.equal(run.error, 'banc arrêté pendant le rejeu');
    assert.deepEqual(hits, ['/casse', '/remettre']);
    assert.deepEqual(run.restored, [{ step: 2, outcome: 'done' }]);
    // Banc en cours d'arrêt : aucun nouveau rejeu ne démarre.
    await assert.rejects(replay(b, 'lire', 'agent'), /banc arrêté pendant le rejeu : rejeu de lire non lancé/);
    assert.equal(queries.filter((q) => /insert into run \(/.test(q.sql)).length, 1);
  } finally {
    close();
  }
});

test('à l arrêt, le banc attend ses rejeux en cours, puis close ceux qui restent', async () => {
  const { shutdownProject } = await import('../src/engine.ts');
  const queries: unknown[][] = [];
  const p = { active: new Map([[7, {}], [8, {}]]), sessions: new Map(), server: { close: () => {} }, pool: { query: async (_s: string, params: unknown[]) => (queries.push(params), { rows: [] }) } } as any;
  setTimeout(() => p.active.delete(7), 50);
  await shutdownProject(p, 300);
  assert.equal(p.stopping, 'banc arrêté pendant le rejeu');
  assert.deepEqual(queries, [[8]]);
});

test('une relance annoncée entre le contrôle d entrée et l inscription du rejeu le retire avant tout pas et l attend', async () => {
  const { replay } = await import('../src/replay.ts');
  const { startDrain, endDrain } = await import('../src/drain.ts');
  let b: any;
  let inserted = 0;
  const bench = await replayBench({
    coverage: 'server',
    atRunInsert: () => {
      if (inserted++) return;
      // La relance s'annonce juste après l'inscription : la relance n'a pas encore vu ce rejeu.
      startDrain();
      setTimeout(() => {
        b.stopping = 'banc arrêté pendant le rejeu';
        endDrain();
      }, 400);
    },
  });
  b = bench.b;
  try {
    await assert.rejects(replay(b, 'lire', 'agent'), /banc arrêté pendant le rejeu : rejeu de lire non lancé/);
    const sqls = bench.queries.map((q) => q.sql);
    assert.ok(sqls.some((q) => /delete from run where id/.test(q)) && sqls.some((q) => /delete from capture where id/.test(q)));
    assert.equal(bench.hits.length, 0, 'aucun pas joué');
    assert.ok(!sqls.some((q) => /replay-started/.test(q)) && !bench.queries.some((q) => q.params.includes('replay-started')));
  } finally {
    endDrain();
    bench.close();
  }
});

test('une connexion refusée vaut application injoignable', async () => {
  const { connectionRefused } = await import('../src/replay.ts');
  assert.equal(connectionRefused('Connexion compte carole : fournisseur injoignable (http://127.0.0.1:4466/__ctb/login) : ECONNREFUSED'), true);
  assert.equal(connectionRefused('Connexion compte carole : mot de passe refusé (401)'), false);
  assert.equal(connectionRefused(null), false);
});

test('un rejeu qui avance n est pas coupé par le plafond sans pas terminé, même s il le dépasse au total', async () => {
  const { replay } = await import('../src/replay.ts');
  const { b, hits, close } = await replayBench({ coverage: 'server', journey3: true, slowMs: 1200 });
  try {
    const t0 = Date.now();
    const r = (await replay(b, 'lire', 'agent')) as any;
    assert.ok(Date.now() - t0 > 3000, `rejeu de ${Date.now() - t0} ms`);
    assert.equal(r.outcome, 'clean', r.error ?? '');
    assert.deepEqual(hits, ['/creer', '/lire', '/remettre']);
  } finally {
    close();
  }
});

test('un rejeu de navigateur coupé avant la page de sa remise en état y est ramené, puis la joue', async () => {
  const { replay } = await import('../src/replay.ts');
  const journey = [{ goto: '/liste' }, { goto: '/note' }, { click: { role: 'button', name: 'Supprimer' } }];
  const { b, hits, close } = await replayBench({ coverage: 'server', browserJourney: journey, stopAt: '/liste' });
  try {
    const r = (await replay(b, 'lire', 'agent')) as any;
    assert.equal(r.outcome, 'interrupted', r.error ?? '');
    assert.deepEqual(r.restored, [{ step: 3, outcome: 'done' }]);
    assert.deepEqual(hits.filter((h) => !h.includes('favicon')), ['/liste', '/note', '/supprimer']);
  } finally {
    close();
  }
});
