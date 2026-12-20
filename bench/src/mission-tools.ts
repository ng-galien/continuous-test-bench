import * as z from 'zod';
import { BenchError } from './common.ts';
import { apiListen, missionRequired, ports, sessionCloseIdleMs } from './config.ts';
import * as missions from './missions.ts';
import type { Mission } from './missions.ts';
import type { Project, Shared } from './project.ts';
import { firstAction, missionText, roleText, roles } from './roles.ts';
import { closeSession, idleSessions, type Session } from './sessions.ts';
import { expireDueTransactions } from './workspace-tx.ts';
import { cleanupMissionViews, closeMissionViews } from './workspace-views.ts';

/** Appelant du serveur MCP : mission prouvée par son jeton, ou mode déclaré. Outils propres aux missions et gardien des sessions. */

export type Caller = { mode: 'declared' } | { mode: 'mission'; mission: Mission };
export const declared: Caller = { mode: 'declared' };

/** Ce que les outils des missions lisent du banc. */
export type BenchView = { shared: Shared; projects: ReadonlyMap<string, Project> };

/** Réglages : appel sans jeton refusé ; fermeture des sessions inactives ; cadence du gardien. */
export { missionRequired, sessionCloseIdleMs };
export const keeperIntervalMs = 5000;

/** Appelant d'une requête HTTP par son en-tête Authorization ; refus 401 avec la raison. */
export async function callerOf(pool: Shared['pool'], authorization: string | string[] | undefined): Promise<{ caller: Caller } | { refused: string }> {
  const token = missions.bearerOf(authorization);
  if (token === null) {
    return missionRequired()
      ? { refused: 'Jeton de mission exigé par le banc (CTB_MISSION_REQUIRED=1) : en-tête Authorization: Bearer <jeton>, donné par le kit de lancement.' }
      : { caller: declared };
  }
  const check = await missions.missionByToken(pool, token);
  if ('refused' in check) return check;
  await missions.touchMission(pool, check.mission).catch(() => {});
  return { caller: { mode: 'mission', mission: check.mission } };
}

export const missionOf = (caller: Caller): Mission | null => (caller.mode === 'mission' ? caller.mission : null);
export const missionIdOf = (caller: Caller): number | null => missionOf(caller)?.id ?? null;

/** Refus d'une session qui n'appartient pas à l'appelant. */
export function ownSession(caller: Caller, s: Pick<Session, 'id' | 'mission'>): void {
  const mine = missionIdOf(caller);
  if (s.mission === mine) return;
  if (s.mission === null) throw new BenchError(`Session ${s.id} ouverte en mode déclaré, hors de votre mission ${mine} : ouvrez la vôtre par session_open.`);
  throw new BenchError(`Session ${s.id} de la mission ${s.mission} : ${mine === null ? 'une session de mission ne se pilote que par le jeton de sa mission.' : `hors de votre mission ${mine}.`}`);
}

/** Projet de l'appel : celui de la mission par défaut ; un autre est refusé. */
export function projectFor(caller: Caller, given: string | undefined): string | undefined {
  const m = missionOf(caller);
  if (!m?.project) return given;
  if (given !== undefined && given !== m.project) throw new BenchError(`Projet ${given} hors de la mission ${m.id}, dont le projet est ${m.project}.`);
  return m.project;
}

/** Mode déclaré : un nom d'agent tenu par une mission en cours est refusé. */
export async function checkDeclaredName(pool: Shared['pool'], caller: Caller, name: unknown): Promise<void> {
  if (caller.mode !== 'declared' || typeof name !== 'string' || !name.trim()) return;
  const held = await missions.missionOfAgent(pool, name).catch(() => undefined);
  if (held) throw new BenchError(`Le nom d'agent ${name.trim()} est tenu par la mission ${held.id} : il ne se déclare pas, il se prouve par le jeton de la mission.`);
}

/** Sessions ouvertes d'une mission, tous projets. */
export function missionSessions(bench: BenchView, mission: number) {
  return [...bench.projects.values()].flatMap((p) =>
    [...p.sessions.values()]
      .filter((s) => s.mission === mission)
      .map((s) => ({ session: s.id, project: p.name, journey: s.journey, steps: s.steps.length, startedAt: s.startedAt, lastActionAt: s.lastActionAt })),
  );
}

/** Ferme les sessions d'une mission ; rend leurs identifiants. */
export async function closeMissionSessions(bench: BenchView, mission: number): Promise<string[]> {
  const closed: string[] = [];
  for (const p of bench.projects.values()) {
    for (const s of [...p.sessions.values()]) {
      if (s.mission !== mission) continue;
      await closeSession(p, s.id, 'mission finie').then(() => closed.push(s.id), () => {});
    }
  }
  return closed;
}

/** Réponse de mission_brief : mission, consigne du rôle, sessions et propositions, première action. */
export async function brief(bench: BenchView, m: Mission) {
  const current = (await missions.missionById(bench.shared.pool, m.id)) ?? m;
  const sessions = missionSessions(bench, m.id);
  const proposals = await missions.missionProposals(bench.shared.pool, m.id);
  const host = apiListen() === '0.0.0.0' || apiListen() === '::' ? '127.0.0.1' : apiListen();
  const apiUrl = `http://${host.includes(':') ? `[${host}]` : host}:${ports.api}`;
  return {
    mission: {
      id: current.id, role: current.role, roleLabel: roles[current.role].label, agent: current.agent, state: current.state,
      project: current.project, product: current.product, unit: current.unit, objective: current.objective, limits: current.limits,
      startedAt: current.startedAt, expiresAt: current.expiresAt, duration: missions.durationText(missions.durationMs(current)),
    },
    apiUrl,
    instructions: roleText(current.role),
    summary: missionText(current),
    tools: [...roles[current.role].tools, 'mission_brief', 'mission_end'],
    sessions,
    proposals,
    firstAction: firstAction(current, sessions),
  };
}

/** Acte de fin : résultat consigné, sessions et vues immuables de la mission fermées, jeton révoqué. */
export async function end(bench: BenchView, m: Mission, input: { outcome: 'done' | 'blocked'; text: string }) {
  const read = await missions.endMission(bench.shared.pool, m.id, input);
  const closed = await closeMissionSessions(bench, m.id);
  const closedViews = await closeMissionViews(m.id).catch(() => []);
  return { mission: m.id, state: read.mission.state, duration: read.duration, result: read.result, closedSessions: closed, closedViews, note: 'Jeton révoqué : la mission est rendue.' };
}

/** Schémas des outils propres aux missions, en forme brute de zod. */
export const missionToolShapes = {
  mission_brief: {},
  mission_end: {
    outcome: z.enum(['done', 'blocked']).describe('done : objectif atteint ; blocked : un obstacle arrête la mission'),
    text: z.string().describe('Résultat : ce qui est fait, ce qui ne l\'est pas, et pourquoi'),
  },
} satisfies Record<string, z.ZodRawShape>;

export const missionToolTexts = {
  mission_brief: {
    title: 'Ma mission',
    description: 'Rend votre mission (rôle, projet, produit, unité, objectif, limites), la consigne de votre rôle, vos outils, l\'état de vos sessions et propositions, et votre première action. Aucun argument.',
  },
  mission_end: {
    title: 'Rendre la main',
    description: 'Termine votre mission avec son résultat : outcome (done ou blocked) et text. Ferme vos sessions ouvertes et révoque votre jeton. Arguments : outcome, text.',
  },
};


/** Un passage du gardien : missions échues expirées, sessions des missions finies et sessions inactives fermées, vues immuables nettoyées, transactions échues annulées. */
export async function keep(
  bench: BenchView,
  idleMs = sessionCloseIdleMs(),
): Promise<{ expired: number[]; closedForMission: string[]; closedIdle: string[]; expiredTransactions: number[]; closedViews: string[] }> {
  const pool = bench.shared.pool;
  const ready = await missions.missionsReady(pool).catch(() => false);
  const expired = ready ? await missions.expireDue(pool) : [];
  const closedForMission: string[] = [];
  if (ready) {
    const ids = [...new Set([...bench.projects.values()].flatMap((p) => [...p.sessions.values()].map((s) => s.mission).filter((x): x is number => x !== null)))];
    for (const id of await missions.finishedAmong(pool, ids)) closedForMission.push(...(await closeMissionSessions(bench, id)));
  }
  const closedIdle: string[] = [];
  for (const p of bench.projects.values()) {
    for (const x of idleSessions(p, idleMs)) await closeSession(p, x.id, 'inactive', x.idleMs).then(() => closedIdle.push(x.id), () => {});
  }
  const expiredTransactions = await expireDueTransactions(pool, bench.projects).catch(() => []);
  const closedViews = await cleanupMissionViews(pool).catch(() => []);
  return { expired, closedForMission, closedIdle, expiredTransactions, closedViews };
}

/** Gardien des missions et des sessions, toutes les `intervalMs`. */
export function startKeeper(bench: BenchView, intervalMs = keeperIntervalMs): { stop(): void } {
  let running = false;
  const timer = setInterval(() => {
    if (running) return;
    running = true;
    keep(bench).catch(() => {}).finally(() => (running = false));
  }, intervalMs);
  timer.unref();
  return { stop: () => clearInterval(timer) };
}
