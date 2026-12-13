import crypto from 'node:crypto';
import type pg from 'pg';
import { all, one } from './db.ts';
import { BenchError, insertEvent } from './common.ts';

/** Stockage des missions d'agents : création, lecture, jeton, fin, arrêt, expiration. Sans module du moteur. */

export const roleNames = ['proposer', 'validator', 'responder', 'maintainer', 'coder', 'reviewer'] as const;
export type Role = (typeof roleNames)[number];
export const missionStates = ['created', 'running', 'ended', 'stopped', 'expired'] as const;
export type MissionState = (typeof missionStates)[number];
/** États d'une mission qui tient son nom d'agent et son jeton. */
export const liveStates: readonly MissionState[] = ['created', 'running'];

export type MissionResult = { outcome: 'done' | 'blocked'; text: string };

export type Mission = {
  id: number;
  role: Role;
  projectId: number | null;
  project: string | null;
  productId: number | null;
  product: string | null;
  unitId: number | null;
  unit: string | null;
  objective: string;
  limits: string[];
  agent: string;
  state: MissionState;
  createdBy: string | null;
  createdAt: Date;
  startedAt: Date | null;
  lastSeenAt: Date | null;
  expiresAt: Date | null;
  endedAt: Date | null;
  result: MissionResult | null;
  stoppedBy: string | null;
};

const selectMission = `
  select m.id, m.role, m.project_id as "projectId", x.name as project, m.product_id as "productId", d.name as product,
         m.unit_id as "unitId", u.name as unit, m.objective, m.limits, m.agent, m.state, m.created_by as "createdBy",
         m.created_at as "createdAt", m.started_at as "startedAt", m.last_seen_at as "lastSeenAt", m.expires_at as "expiresAt",
         m.ended_at as "endedAt", m.result, m.stopped_by as "stoppedBy"
    from mission m left join project x on x.id = m.project_id left join product d on d.id = m.product_id left join product_unit u on u.id = m.unit_id`;

/** Préfixe d'un jeton de mission. */
export const tokenPrefix = 'ctbm_';
export const newToken = () => tokenPrefix + crypto.randomBytes(32).toString('base64url');
export const tokenHash = (token: string) => crypto.createHash('sha256').update(token.trim()).digest('hex');

/** Jeton d'un en-tête Authorization (Bearer) ; null sans en-tête. */
export function bearerOf(header: string | string[] | undefined): string | null {
  const value = Array.isArray(header) ? header[0] : header;
  if (!value?.trim()) return null;
  const m = /^Bearer\s+(\S+)\s*$/i.exec(value.trim());
  return m ? m[1] : '';
}

/** Durée d'une mission : de son premier appel (ou de sa création) à sa fin, ou à maintenant. */
export function durationMs(m: Pick<Mission, 'createdAt' | 'startedAt' | 'endedAt'>, now = new Date()): number {
  const from = m.startedAt ?? m.createdAt;
  return Math.max(0, (m.endedAt ?? now).getTime() - new Date(from).getTime());
}

/** Durée écrite : « 2 h 05 min », « 4 min 12 s », « 8 s ». */
export function durationText(ms: number): string {
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s} s`;
  if (s < 3600) return `${Math.floor(s / 60)} min ${String(s % 60).padStart(2, '0')} s`;
  return `${Math.floor(s / 3600)} h ${String(Math.floor((s % 3600) / 60)).padStart(2, '0')} min`;
}

/** Durée donnée en texte : 90s, 30m, 2h, 1d, ou en millisecondes. */
export function parseDuration(text: string): number {
  const m = /^(\d+)\s*(ms|s|m|min|h|d|j)?$/.exec(text.trim());
  if (!m) throw new BenchError(`Durée illisible : ${text}. Exemples : 90s, 30m, 2h, 1d.`);
  const n = Number(m[1]);
  const unit = m[2] ?? 'ms';
  return n * ({ ms: 1, s: 1000, m: 60000, min: 60000, h: 3600000, d: 86400000, j: 86400000 } as Record<string, number>)[unit];
}

const agentPattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** Plafonds chiffrés d'une mission : sessions ouvertes et rejeux en cours à la fois ; null sans limite déclarée. */
export type MissionCaps = { sessions: number | null; replays: number | null };

const capNames: Record<string, keyof MissionCaps> = { sessions: 'sessions', session: 'sessions', rejeux: 'replays', rejeu: 'replays', replays: 'replays' };

/** Lit les limites « sessions: N » et « rejeux: N » d'une mission ; les autres limites sont du texte libre. */
export function capsOf(limits: readonly string[]): MissionCaps {
  const caps: MissionCaps = { sessions: null, replays: null };
  for (const limit of limits) {
    const head = /^\s*([\p{L}]+)/u.exec(limit)?.[1]?.toLowerCase();
    const key = head ? capNames[head] : undefined;
    if (!key) continue;
    const m = /^\s*[\p{L}]+\s*[:=]?\s*(\d+)\s*$/u.exec(limit);
    if (!m) throw new BenchError(`Limite illisible : « ${limit} ». Forme admise : « sessions: 2 » ou « rejeux: 1 », un entier positif ou nul.`);
    caps[key] = Number(m[1]);
  }
  return caps;
}

/** Vrai quand la migration des missions est appliquée à la base. */
export async function missionsReady(pool: pg.Pool): Promise<boolean> {
  const row = await one<{ ready: boolean }>(pool, `select to_regclass('public.mission') is not null and to_regclass('public.mission_token') is not null as ready`);
  return Boolean(row?.ready);
}

export const notMigrated = 'La table mission manque : appliquez bench/sql/migrations/0030-mission.sql à la base du banc.';

async function requireReady(pool: pg.Pool) {
  if (!(await missionsReady(pool))) throw new BenchError(notMigrated);
}

export type MissionInput = {
  role: string;
  project?: string;
  product?: string;
  unit?: string;
  objective: string;
  limits?: string[];
  agent: string;
  by?: string;
  expiresInMs?: number;
};

/** Crée une mission et son premier jeton ; le jeton n'est rendu qu'ici et au renouvellement. */
export async function createMission(pool: pg.Pool, input: MissionInput): Promise<{ mission: Mission; token: string }> {
  await requireReady(pool);
  if (!(roleNames as readonly string[]).includes(input.role)) throw new BenchError(`Rôle inconnu : ${input.role}. Rôles : ${roleNames.join(', ')}.`);
  if (!input.objective?.trim()) throw new BenchError('L\'objectif de la mission est obligatoire.');
  if (!agentPattern.test(input.agent ?? '')) throw new BenchError('Nom d\'agent invalide : lettres, chiffres, point, tiret et souligné, 64 caractères au plus.');
  const limits = (input.limits ?? []).map((l) => l.trim()).filter(Boolean);
  capsOf(limits);
  let projectId: number | null = null;
  if (input.project) {
    const row = await one<{ id: number }>(pool, 'select id from project where name = $1 and retired_at is null', [input.project]);
    if (!row) throw new BenchError(`Projet inconnu ou retiré : ${input.project}.`);
    projectId = row.id;
  }
  let productId: number | null = null;
  if (input.product) {
    const row = await one<{ id: number }>(pool, 'select id from product where name = $1 and retired_at is null', [input.product]);
    if (!row) throw new BenchError(`Produit inconnu ou retiré : ${input.product}.`);
    productId = row.id;
    if (projectId !== null && !(await one(pool, 'select 1 from product_project where product_id = $1 and project_id = $2', [productId, projectId]))) {
      throw new BenchError(`Le projet ${input.project} n'appartient pas au produit ${input.product}.`);
    }
  } else if (projectId !== null) {
    productId = (await one<{ product_id: number }>(pool, 'select product_id from product_project where project_id = $1', [projectId]))?.product_id ?? null;
  }
  let unitId: number | null = null;
  if (input.unit) {
    if (productId === null) throw new BenchError('Une unité se désigne dans un produit : donnez le produit, ou un projet qui en a un.');
    const row = await one<{ id: number }>(pool, 'select id from product_unit where product_id = $1 and name = $2', [productId, input.unit]);
    if (!row) {
      const units = await all<{ name: string }>(pool, 'select name from product_unit where product_id = $1 order by position', [productId]);
      throw new BenchError(`Unité inconnue : ${input.unit}. Unités du produit : ${units.map((u) => u.name).join(', ') || 'aucune'}.`);
    }
    unitId = row.id;
  }
  if (input.expiresInMs !== undefined && !(input.expiresInMs > 0)) throw new BenchError('La durée de la mission doit être positive.');
  const client = await pool.connect();
  let id: number;
  const token = newToken();
  try {
    await client.query('begin');
    const row = await client.query(
      `insert into mission (role, project_id, product_id, unit_id, objective, limits, agent, created_by, expires_at)
       values ($1, $2, $3, $4, $5, $6, $7, $8, case when $9::bigint is null then null else now() + ($9::bigint * interval '1 millisecond') end) returning id`,
      [input.role, projectId, productId, unitId, input.objective.trim(), JSON.stringify(limits), input.agent, input.by?.trim() || null, input.expiresInMs ?? null],
    );
    id = row.rows[0].id;
    await client.query('insert into mission_token (hash, mission_id) values ($1, $2)', [tokenHash(token), id]);
    await client.query('commit');
  } catch (error: any) {
    await client.query('rollback').catch(() => {});
    if (error?.code === '23505') throw new BenchError(`Le nom d'agent ${input.agent} est tenu par une mission en cours.`);
    throw error;
  } finally {
    client.release();
  }
  await insertEvent(pool, projectId, 'mission-created', { actor: input.by?.trim() || undefined, mission: id, detail: { role: input.role, agent: input.agent } });
  return { mission: (await missionById(pool, id))!, token };
}

export async function missionById(pool: pg.Pool, id: number): Promise<Mission | undefined> {
  return one<Mission>(pool, `${selectMission} where m.id = $1`, [id]);
}

async function existing(pool: pg.Pool, id: number): Promise<Mission> {
  await requireReady(pool);
  const m = await missionById(pool, id);
  if (!m) throw new BenchError(`Mission inconnue : ${id}.`);
  return m;
}

export async function listMissions(pool: pg.Pool, filter: { state?: string; project?: string } = {}): Promise<(Mission & { durationMs: number })[]> {
  await requireReady(pool);
  if (filter.state && !(missionStates as readonly string[]).includes(filter.state)) throw new BenchError(`État inconnu : ${filter.state}. États : ${missionStates.join(', ')}.`);
  const rows = await all<Mission>(
    pool,
    `${selectMission} where ($1::text is null or m.state = $1) and ($2::text is null or x.name = $2) order by m.id`,
    [filter.state ?? null, filter.project ?? null],
  );
  return rows.map((m) => ({ ...m, durationMs: durationMs(m) }));
}

/** Mission lue : état, durée, résultat, journal (événements de la boucle portés par la mission). */
export async function readMission(pool: pg.Pool, id: number) {
  const m = await existing(pool, id);
  const journal = await all<{ at: Date; kind: string; journey: string | null; run: number | null; proposal: number | null; actor: string | null; detail: unknown }>(
    pool,
    `select at, kind, journey_name as journey, run_id as run, proposal_id as proposal, actor, detail from loop_event where mission_id = $1 order by id`,
    [id],
  );
  const counts = await one<{ sessions: number; proposals: number; runs: number; feedback: number }>(
    pool,
    `select (select count(*)::int from capture where mission_id = $1 and origin = 'session') as sessions,
            (select count(*)::int from proposal where mission_id = $1) as proposals,
            (select count(*)::int from run where mission_id = $1) as runs,
            (select count(*)::int from feedback where mission_id = $1) as feedback`,
    [id],
  );
  const ms = durationMs(m);
  return { mission: m, durationMs: ms, duration: durationText(ms), result: m.result, counts, journal };
}

export type TokenCheck = { mission: Mission } | { refused: string };

/** Mission d'un jeton ; refus dit quand le jeton est inconnu, révoqué, ou de mission finie. */
export async function missionByToken(pool: pg.Pool, token: string): Promise<TokenCheck> {
  if (!token) return { refused: 'Jeton de mission illisible : en-tête attendu Authorization: Bearer <jeton>.' };
  if (!(await missionsReady(pool))) return { refused: notMigrated };
  const row = await one<{ mission_id: number; revoked_at: Date | null }>(pool, 'select mission_id, revoked_at from mission_token where hash = $1', [tokenHash(token)]);
  if (!row) return { refused: 'Jeton de mission inconnu.' };
  const m = await missionById(pool, row.mission_id);
  if (!m) return { refused: 'Jeton de mission inconnu.' };
  if (!liveStates.includes(m.state)) return { refused: `Mission ${m.id} ${stateLabel[m.state]} : son jeton n'est plus valable.` };
  if (row.revoked_at) return { refused: `Jeton révoqué de la mission ${m.id} : un nouveau kit a été rendu.` };
  if (m.expiresAt && new Date(m.expiresAt).getTime() <= Date.now()) return { refused: `Mission ${m.id} échue : son jeton n'est plus valable.` };
  return { mission: m };
}

export const stateLabel: Record<MissionState, string> = { created: 'créée', running: 'en cours', ended: 'terminée', stopped: 'arrêtée', expired: 'échue' };

/** Premier appel puis dernier vu : la mission passe en cours à son premier appel prouvé. */
export async function touchMission(pool: pg.Pool, m: Mission): Promise<void> {
  const row = await one<{ started: boolean }>(
    pool,
    `update mission set last_seen_at = now(), started_at = coalesce(started_at, now()), state = case when state = 'created' then 'running' else state end
      where id = $1 and state in ('created', 'running') returning (started_at = last_seen_at) as started`,
    [m.id],
  );
  if (row?.started) await insertEvent(pool, m.projectId, 'mission-started', { actor: m.agent, mission: m.id, detail: { role: m.role } });
}

/** Renouvelle le jeton d'une mission en cours : l'ancien est révoqué. */
export async function renewToken(pool: pg.Pool, id: number): Promise<{ mission: Mission; token: string }> {
  const m = await existing(pool, id);
  if (!liveStates.includes(m.state)) throw new BenchError(`Mission ${id} ${stateLabel[m.state]} : aucun jeton ne se rend.`);
  const token = newToken();
  await pool.query('update mission_token set revoked_at = now() where mission_id = $1 and revoked_at is null', [id]);
  await pool.query('insert into mission_token (hash, mission_id) values ($1, $2)', [tokenHash(token), id]);
  await insertEvent(pool, m.projectId, 'mission-token-renewed', { mission: id, actor: m.agent });
  return { mission: m, token };
}

async function finish(pool: pg.Pool, id: number, state: 'ended' | 'stopped' | 'expired', fields: { result?: MissionResult; by?: string }, kind: string) {
  const row = await one<{ id: number }>(
    pool,
    `update mission set state = $2, ended_at = now(), result = coalesce($3, result), stopped_by = coalesce($4, stopped_by)
      where id = $1 and state in ('created', 'running') returning id`,
    [id, state, fields.result ? JSON.stringify(fields.result) : null, fields.by ?? null],
  );
  if (!row) return false;
  await pool.query('update mission_token set revoked_at = now() where mission_id = $1 and revoked_at is null', [id]);
  const m = (await missionById(pool, id))!;
  await insertEvent(pool, m.projectId, kind, { mission: id, actor: fields.by ?? m.agent, detail: fields.result ?? {} });
  return true;
}

/** Acte de fin de l'agent : résultat consigné, jeton révoqué. */
export async function endMission(pool: pg.Pool, id: number, result: MissionResult) {
  if (!['done', 'blocked'].includes(result.outcome)) throw new BenchError('Issue attendue : done ou blocked.');
  if (!result.text?.trim()) throw new BenchError('Le résultat de la mission est obligatoire (text).');
  const m = await existing(pool, id);
  if (!(await finish(pool, id, 'ended', { result: { outcome: result.outcome, text: result.text.trim() } }, 'mission-ended'))) {
    throw new BenchError(`Mission ${id} déjà ${stateLabel[m.state]}.`);
  }
  return readMission(pool, id);
}

/** Arrêt d'une mission par la solution qui l'a lancée : jeton révoqué, sessions fermées par le banc. */
export async function stopMission(pool: pg.Pool, id: number, by: string, reason?: string) {
  if (!by?.trim()) throw new BenchError('Le nom de qui arrête la mission est obligatoire (--by).');
  const m = await existing(pool, id);
  const result = reason?.trim() ? { outcome: 'blocked' as const, text: `Arrêtée : ${reason.trim()}` } : undefined;
  if (!(await finish(pool, id, 'stopped', { by: by.trim(), ...(result ? { result } : {}) }, 'mission-stopped'))) {
    throw new BenchError(`Mission ${id} déjà ${stateLabel[m.state]}.`);
  }
  return readMission(pool, id);
}

/** Expire les missions échues ; rend leurs numéros. */
export async function expireDue(pool: pg.Pool): Promise<number[]> {
  const due = await all<{ id: number }>(pool, `select id from mission where state in ('created', 'running') and expires_at is not null and expires_at <= now()`);
  const done: number[] = [];
  for (const { id } of due) if (await finish(pool, id, 'expired', {}, 'mission-expired')) done.push(id);
  return done;
}

/** Parmi `ids`, les missions qui ne sont plus en cours. */
export async function finishedAmong(pool: pg.Pool, ids: number[]): Promise<number[]> {
  if (!ids.length) return [];
  const rows = await all<{ id: number }>(pool, `select id from mission where id = any($1) and state not in ('created', 'running')`, [ids]);
  return rows.map((r) => r.id);
}

/** Mission en cours qui tient ce nom d'agent ; undefined sans elle ou sans la migration. */
export async function missionOfAgent(pool: pg.Pool, agent: string): Promise<{ id: number } | undefined> {
  if (!agent?.trim() || !(await missionsReady(pool))) return undefined;
  return one<{ id: number }>(pool, `select id from mission where agent = $1 and state in ('created', 'running')`, [agent.trim()]);
}

/** Propositions déposées par une mission, avec leur état et leur décision. */
export async function missionProposals(pool: pg.Pool, id: number) {
  return all(
    pool,
    `select p.id, x.name as project, p.journey_name as journey, p.kind, p.status, p.created_at as "createdAt", v.decision, v.validated_by as "validatedBy", v.reason as "decisionReason"
       from proposal p left join project x on x.id = p.project_id left join validation v on v.proposal_id = p.id where p.mission_id = $1 order by p.id`,
    [id],
  );
}

/** Pose la mission sur une ligne produite hors des modules de la mission (exécution, retour). */
export async function markRow(pool: pg.Pool, table: 'run' | 'feedback' | 'capture' | 'proposal', id: number, mission: number): Promise<void> {
  await pool.query(`update ${table} set mission_id = $2 where id = $1`, [id, mission]);
}
