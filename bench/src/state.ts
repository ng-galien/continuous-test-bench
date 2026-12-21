import { lateJoinNote } from './coverage.ts';
import fs from 'node:fs';
import { fileOf } from './config.ts';
import { all, one } from './db.ts';
import { insertEvent, type EventFields } from './common.ts';
import { storeBlob } from './step-trace.ts';
import { hashOf, listSources, sourceDirOf } from './sources.ts';
import * as states from './states.ts';
import type { Project } from './project.ts';

/** Projet du nom d'un chemin enregistré : condition SQL sur `col`, paramètre $n. */
export const ofProject = (col: string, n: number) => `starts_with(${col}, $${n} || '/')`;

export async function init(b: Project): Promise<{ drift: string[]; closedRuns: number[] }> {
  b.rulesHash = await storeRuleset(b, 'rules', b.rules);
  b.invariantsHash = await storeRuleset(b, 'invariants', b.invariants);
  const closed = await all<{ id: number; journey_id: number }>(
    b.pool,
    `update run set outcome = 'interrupted', error = 'banc arrêté pendant le rejeu', finished_at = now()
      where finished_at is null and project_id = $1 returning id, journey_id`,
    [b.id],
  );
  for (const r of closed) await event(b, 'replay-finished', { run: r.id, detail: { outcome: 'interrupted', error: 'banc arrêté pendant le rejeu' } });
  const orphans = await all<{ id: number; journey_name: string; agent: string | null }>(
    b.pool,
    `update capture set finished_at = now() where origin = 'session' and finished_at is null and project_id = $1 returning id, journey_name, agent`,
    [b.id],
  );
  for (const c of orphans) await event(b, 'session-closed', { journey: c.journey_name, actor: c.agent ?? undefined, detail: { capture: c.id, reason: 'arrêt du banc' } });
  // Capture d'un rejeu restée ouverte par un arrêt : close à la fin de son exécution, sinon maintenant.
  await b.pool.query(
    `update capture c set finished_at = coalesce((select max(r.finished_at) from run r where r.capture_id = c.id), now())
      where c.origin = 'run' and c.finished_at is null and c.project_id = $1`,
    [b.id],
  );
  const heads = new Map(
    (await all<{ path: string; hash: string }>(b.pool, `select path, hash from source_head where ${ofProject('path', 1)}`, [b.name])).map((h) => [h.path, h.hash]),
  );
  const onDisk = listSources(b.contract);
  const drift: string[] = [];
  for (const rel of onDisk) {
    const content = fs.readFileSync(fileOf(b.contract, rel), 'utf8');
    const hash = await storeBlob(b.pool, rel, content);
    if (!heads.size) {
      await b.pool.query('insert into source_head (path, hash) values ($1, $2) on conflict (path) do nothing', [rel, hash]);
    } else if (heads.get(rel) !== hash) {
      drift.push(rel);
    }
  }
  for (const rel of heads.keys()) {
    if (onDisk.includes(rel)) continue;
    if (fs.existsSync(fileOf(b.contract, rel)) || !sourceDirOf(b.contract, rel)) await b.pool.query('delete from source_head where path = $1', [rel]);
    else drift.push(rel);
  }
  const named = await states.advanceState(b, (rel, content) => storeBlob(b.pool, rel, content));
  await states.noteHead(b.contract);
  if (named?.storeError) await event(b, 'state-store-failed', { detail: { state: named.state, error: named.storeError } });
  const last = await one<{ change_id: number; body: any }>(
    b.pool,
    'select r.change_id, r.body from response r join code_change c on c.id = r.change_id where c.project_id = $1 order by r.change_id desc limit 1',
    [b.id],
  );
  if (last?.body?.interrupted) {
    const carried = await all<{ id: number; files: { path: string }[] }>(
      b.pool,
      `select id, files from code_change where id = $1 or id in (select (jsonb_array_elements_text(includes))::int from code_change where id = $1)`,
      [last.change_id],
    );
    b.carriedChanges = carried.map((c) => c.id).sort((x, y) => x - y);
    b.carriedPaths = [...new Set(carried.flatMap((c) => c.files.map((f) => f.path)))];
    for (const p of b.carriedPaths) if (!drift.includes(p)) drift.push(p);
  }
  return { drift, closedRuns: closed.map((r) => r.id) };
}

async function storeRuleset(b: Project, kind: string, content: unknown): Promise<string> {
  const hash = hashOf(JSON.stringify(content));
  await b.pool.query('insert into ruleset (hash, kind, content) values ($1, $2, $3) on conflict do nothing', [hash, kind, content]);
  return hash;
}

/** Phase d'un projet dont l'application redémarre après un changement de son code. */
export const appRestartPhase = "redémarrage de l'application";

/** Applications qu'un banc en marche ne tient pas pour prêtes : redémarrage en cours, ou injoignables. */
export function appsNotReady(projects: { project: string; phase?: string; since?: string; app?: { reachable?: boolean; broken?: string } }[]): string[] {
  return projects.flatMap((p) =>
    p.phase === appRestartPhase ? [`${p.project} : redémarrage de l'application en cours${p.since ? ` depuis ${new Date(p.since).toTimeString().slice(0, 8)}` : ''}`]
    : p.app?.broken ? [`${p.project} : application en construction cassée : ${p.app.broken}`]
    : p.app && p.app.reachable === false ? [`${p.project} : application injoignable pour le banc`]
    : [],
  );
}

/** Ligne de ctb status d'une application en construction cassée : depuis quand, fichier et message de l'erreur. */
export function brokenLine(project: string, app: { broken?: string; since?: string | Date }): string {
  const since = app.since ? ` depuis ${new Date(app.since).toLocaleTimeString('fr-FR')}` : '';
  return `cassée       ${project} : construction cassée${since} (${app.broken}) ; un rejeu qu'elle surprend est interrompu sans écart ni échec, remis en état et repris dès qu'elle répond`;
}

export function event(b: Project, kind: string, fields: EventFields) {
  return insertEvent(b.pool, b.id, kind, fields);
}

export function setPhase(b: Project, phase: string): void {
  b.status = { phase, since: new Date() };
  void publishState(b);
}

const lastPublish = new WeakMap<object, number>();

export function publishState(b: Pick<Project, 'shared'>): Promise<void> {
  lastPublish.set(b.shared, Date.now());
  return b.shared.publish();
}

/** Publie l'état au plus une fois toutes les `minIntervalMs` (400 ms par défaut) pour éviter les UPSERTs bloquants entre pas. */
export function publishStateThrottled(b: Pick<Project, 'shared'>, minIntervalMs = 400): Promise<void> {
  const now = Date.now();
  const prev = lastPublish.get(b.shared) ?? 0;
  if (now - prev < minIntervalMs) return Promise.resolve();
  lastPublish.set(b.shared, now);
  return b.shared.publish();
}

export function state(b: Project) {
  return {
    project: b.name,
    phase: b.status.phase,
    since: b.status.since,
    activeRuns: [...b.active].map(([run, a]) => ({ run, project: b.name, ...a, runningMs: Date.now() - a.startedAt.getTime() })),
    sessions: [...b.sessions.values()].map((s) => ({ session: s.id, project: b.name, agent: s.agent, ...(s.mission !== null ? { mission: s.mission } : {}), journey: s.journey, steps: s.steps.length, startedAt: s.startedAt, lastActionAt: s.lastActionAt })),
    app: { ...b.app, url: b.contract.baseUrl, pid: b.server.pid, failure: b.appFailure, ...(b.server.connected && b.server.joinedLate ? { coverage: lateJoinNote } : {}) },
  };
}
