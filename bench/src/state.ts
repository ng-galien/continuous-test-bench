import fs from 'node:fs';
import path from 'node:path';
import { root } from './config.ts';
import { all, one } from './db.ts';
import { storeBlob } from './browser.ts';
import { hashOf, listSources, sourceDirOf } from './sources.ts';
import type { Bench } from './engine.ts';

export async function init(b: Bench): Promise<{ drift: string[]; closedRuns: number[] }> {
  b.rulesHash = await storeRuleset(b, 'rules', b.rules);
  b.invariantsHash = await storeRuleset(b, 'invariants', b.invariants);
  const closed = await all<{ id: number; journey_id: number }>(
    b.pool,
    `update run set outcome = 'interrupted', error = 'banc arrêté pendant le rejeu', finished_at = now() where finished_at is null returning id, journey_id`,
  );
  for (const r of closed) await b.event('replay-finished', { run: r.id, detail: { outcome: 'interrupted', error: 'banc arrêté pendant le rejeu' } });
  const heads = new Map((await all<{ path: string; hash: string }>(b.pool, 'select path, hash from source_head')).map((h) => [h.path, h.hash]));
  const onDisk = listSources(b.contract);
  const drift: string[] = [];
  for (const rel of onDisk) {
    const content = fs.readFileSync(path.join(root, rel), 'utf8');
    const hash = await storeBlob(b.pool, rel, content);
    if (!heads.size) {
      await b.pool.query('insert into source_head (path, hash) values ($1, $2) on conflict (path) do nothing', [rel, hash]);
    } else if (heads.get(rel) !== hash) {
      drift.push(rel);
    }
  }
  for (const rel of heads.keys()) {
    if (onDisk.includes(rel)) continue;
    if (fs.existsSync(path.join(root, rel)) || !sourceDirOf(b.contract, rel)) await b.pool.query('delete from source_head where path = $1', [rel]);
    else drift.push(rel);
  }
  const last = await one<{ change_id: number; body: any }>(b.pool, 'select change_id, body from response order by change_id desc limit 1');
  if (last?.body?.interrupted) {
    const carried = await all<{ id: number; files: { path: string }[] }>(
      b.pool,
      `select id, files from code_change where id = $1 or id in (select (jsonb_array_elements_text(includes))::int from code_change where id = $1)`,
      [last.change_id],
    );
    b.carriedChanges = carried.map((c) => c.id).sort((a, b) => a - b);
    b.carriedPaths = [...new Set(carried.flatMap((c) => c.files.map((f) => f.path)))];
    for (const p of b.carriedPaths) if (!drift.includes(p)) drift.push(p);
  }
  return { drift, closedRuns: closed.map((r) => r.id) };
}

async function storeRuleset(b: Bench, kind: string, content: unknown): Promise<string> {
  const hash = hashOf(JSON.stringify(content));
  await b.pool.query('insert into ruleset (hash, kind, content) values ($1, $2, $3) on conflict do nothing', [hash, kind, content]);
  return hash;
}

export async function event(b: Bench, kind: string, fields: { change?: number; run?: number; proposal?: number; journey?: string; actor?: string; detail?: unknown }) {
  await b.pool.query(
    'insert into loop_event (kind, change_id, run_id, proposal_id, journey_name, actor, detail) values ($1, $2, $3, $4, $5, $6, $7)',
    [kind, fields.change ?? null, fields.run ?? null, fields.proposal ?? null, fields.journey ?? null, fields.actor ?? null, fields.detail ?? {}],
  );
}

export function setPhase(b: Bench, phase: string): void {
  b.status = { phase, since: new Date() };
  void b.publishState();
}

export async function publishState(b: Bench): Promise<void> {
  const state = b.state();
  await b.pool
    .query(
      `insert into bench_state (id, phase, phase_since, active_runs, app_reachable, app_since, app_pid, sessions, bench_since, updated_at)
       values (1, $1, $2, $3, $4, $5, $6, $7, $8, now())
       on conflict (id) do update set phase = excluded.phase, phase_since = excluded.phase_since, active_runs = excluded.active_runs,
         app_reachable = excluded.app_reachable, app_since = excluded.app_since, app_pid = excluded.app_pid,
         sessions = excluded.sessions, bench_since = excluded.bench_since, updated_at = now()`,
      [state.phase, state.since, JSON.stringify(state.activeRuns), state.app.reachable, state.app.since, state.app.pid ?? null, JSON.stringify(state.sessions), b.startedAt],
    )
    .catch(() => {});
}

export function state(b: Bench) {
  return {
    phase: b.status.phase,
    since: b.status.since,
    activeRuns: [...b.active].map(([run, a]) => ({ run, ...a, runningMs: Date.now() - a.startedAt.getTime() })),
    sessions: [...b.sessions.values()].map((s) => ({ session: s.id, agent: s.agent, journey: s.journey, steps: s.steps.length, startedAt: s.startedAt, lastActionAt: s.lastActionAt })),
    app: { ...b.app, pid: b.server.pid, failure: b.appFailure },
  };
}

export async function shutdown(b: Bench): Promise<void> {
  for (const [run] of b.active) {
    await b.pool
      .query(`update run set outcome = 'interrupted', error = 'banc arrêté pendant le rejeu', finished_at = now() where id = $1 and finished_at is null`, [run])
      .catch(() => {});
  }
  for (const id of [...b.sessions.keys()]) await b.closeSession(id, 'arrêt du banc').catch(() => {});
  await b.headless?.close().catch(() => {});
  await b.headed?.close().catch(() => {});
  b.server.close();
}
