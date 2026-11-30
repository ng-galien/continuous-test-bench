import { launchKit } from '../../launch-kit.ts';
import * as missions from '../../missions.ts';
import { iso, isoOf, type ApiDb } from '../db.ts';
import { ApiError, invalidParameter, notFound } from '../errors.ts';
import { decodeCursor, pageOf } from '../pagination.ts';
import { link, Reply, type Context } from '../router.ts';
import { missionMcpUrl, requireWriter } from '../write.ts';

/**
 * Missions d'agents sous missions:manage. La lecture ne rend jamais le secret d'un jeton ni un kit ; création et
 * renouvellement rendent le kit une seule fois. L'écriture passe par bench/src/missions.ts : mission, jeton, journal.
 */

export function missionOut(m: missions.Mission) {
  return {
    id: m.id,
    role: m.role,
    project: m.project,
    product: m.product,
    unit: m.unit,
    objective: m.objective,
    limits: m.limits,
    agent: m.agent,
    state: m.state,
    createdBy: m.createdBy,
    createdAt: isoOf(m.createdAt),
    startedAt: iso(m.startedAt),
    lastSeenAt: iso(m.lastSeenAt),
    expiresAt: iso(m.expiresAt),
    endedAt: iso(m.endedAt),
    durationMs: missions.durationMs(m),
    result: m.result,
    stoppedBy: m.stoppedBy,
    links: { self: link(`/missions/${m.id}`), stop: link(`/missions/${m.id}/stop`), kit: link(`/missions/${m.id}/kit`) },
  };
}

async function ready(db: ApiDb) {
  if (!(await missions.missionsReady(db.pool))) throw new ApiError('refused', missions.notMigrated);
}

async function kitOf(db: ApiDb, m: missions.Mission, token: string) {
  const dir = m.projectId !== null ? (await db.pool.query<{ dir: string | null }>('select dir from project where id = $1', [m.projectId])).rows[0]?.dir ?? null : null;
  return launchKit(m, token, { mcpUrl: missionMcpUrl(), workdir: dir });
}

function object(body: unknown, admitted: string[]): Record<string, unknown> {
  if (body === undefined) return {};
  if (body === null || typeof body !== 'object' || Array.isArray(body)) throw new ApiError('invalid_body', `Corps JSON attendu : ${admitted.join(', ')}.`);
  const unknown = Object.keys(body).filter((k) => !admitted.includes(k));
  if (unknown.length) throw new ApiError('invalid_body', `Champs inconnus : ${unknown.join(', ')}. Champs admis : ${admitted.join(', ')}.`, { unknown });
  return body as Record<string, unknown>;
}

const optionalText = (b: Record<string, unknown>, k: string): string | undefined => {
  const v = b[k];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'string') throw new ApiError('invalid_body', `${k} : texte attendu.`);
  return v;
};

/** POST /missions : crée la mission au nom du jeton et rend sa fiche et son kit. */
export async function createMission(ctx: Context<ApiDb>) {
  const b = object(ctx.body, ['role', 'objective', 'agent', 'project', 'product', 'unit', 'limits', 'expiresIn']);
  const limits = b.limits;
  if (limits !== undefined && !(Array.isArray(limits) && limits.every((l) => typeof l === 'string'))) throw new ApiError('invalid_body', 'limits : liste de textes attendue.');
  const expiresIn = optionalText(b, 'expiresIn');
  const writer = requireWriter(ctx.db.writer);
  await ready(ctx.db);
  const { mission, token } = await missions.createMission(writer, {
    role: optionalText(b, 'role') ?? '',
    objective: optionalText(b, 'objective') ?? '',
    agent: optionalText(b, 'agent') ?? '',
    project: optionalText(b, 'project'),
    product: optionalText(b, 'product'),
    unit: optionalText(b, 'unit'),
    limits: limits as string[] | undefined,
    by: ctx.token!.label,
    ...(expiresIn ? { expiresInMs: missions.parseDuration(expiresIn) } : {}),
  });
  const out = missionOut(mission);
  return new Reply(201, { mission: out, kit: await kitOf(ctx.db, mission, token) }, { location: out.links.self });
}

export async function listMissions(db: ApiDb, filter: { state: string | null; project: string | null }, cursor: string | null, limit: number) {
  await ready(db);
  if (filter.state && !(missions.missionStates as readonly string[]).includes(filter.state)) {
    throw invalidParameter(`state : valeurs attendues parmi ${missions.missionStates.join(', ')}.`);
  }
  const before = decodeCursor(cursor, 'number');
  const rows = (await missions.listMissions(db.pool, { state: filter.state ?? undefined, project: filter.project ?? undefined }))
    .filter((m) => before === null || m.id < before)
    .sort((a, b) => b.id - a.id)
    .slice(0, limit + 1);
  return pageOf(rows, limit, (m) => m.id, missionOut);
}

/** Fiche d'une mission : état, comptes, journal ; ni jeton ni kit. */
export async function readMission(db: ApiDb, id: number) {
  await ready(db);
  if (!(await missions.missionById(db.pool, id))) throw notFound(`Mission inconnue : ${id}.`);
  const read = await missions.readMission(db.pool, id);
  return {
    ...missionOut(read.mission),
    counts: read.counts ?? { sessions: 0, proposals: 0, runs: 0, feedback: 0 },
    journal: read.journal.map((e) => ({ ...e, at: isoOf(e.at) })),
  };
}

export async function stopMission(ctx: Context<ApiDb>, id: number) {
  const b = object(ctx.body, ['reason']);
  const writer = requireWriter(ctx.db.writer);
  await ready(ctx.db);
  if (!(await missions.missionById(ctx.db.pool, id))) throw notFound(`Mission inconnue : ${id}.`);
  await missions.stopMission(writer, id, ctx.token!.label, optionalText(b, 'reason'));
  return readMission(ctx.db, id);
}

/** POST /missions/{id}/kit : nouveau jeton, ancien révoqué, kit rendu une fois. */
export async function renewKit(ctx: Context<ApiDb>, id: number) {
  object(ctx.body, []);
  const writer = requireWriter(ctx.db.writer);
  await ready(ctx.db);
  if (!(await missions.missionById(ctx.db.pool, id))) throw notFound(`Mission inconnue : ${id}.`);
  const { mission, token } = await missions.renewToken(writer, id);
  return { mission: missionOut(mission), kit: await kitOf(ctx.db, mission, token) };
}
