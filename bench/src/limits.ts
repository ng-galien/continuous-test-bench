import type pg from 'pg';
import { BenchError } from './common.ts';
import { capsOf, missionById, missionOfAgent, missionsReady, type Mission, type MissionCaps } from './missions.ts';

/**
 * Plafonds de ce que les agents tiennent à la fois : sessions ouvertes et rejeux demandés en cours. Plafonds du banc,
 * valables pour tous les agents ; plafonds d'une mission, lus de ses limites « sessions: N » et « rejeux: N ».
 */

export type LimitKind = 'session' | 'replay';
export type LimitScope = 'bench' | 'mission';
/** Détenteur de places : un agent, avec sa mission s'il en a une, et le nombre de places qu'il tient. */
export type Holder = { agent: string; mission: number | null; count: number };

/** Valeurs de départ des plafonds du banc ; réglables par la configuration. */
export const defaultAgentCaps = { sessions: 8, replays: 4 } as const;

const envCap = (name: string, fallback: number) => {
  const raw = process.env[name];
  const n = raw === undefined || raw === '' ? fallback : Number(raw);
  return Number.isInteger(n) && n >= 0 ? n : fallback;
};

/** Plafonds du banc : sessions ouvertes et rejeux d'agents en cours, tous projets confondus. */
export function agentCaps(): { sessions: number; replays: number } {
  return {
    sessions: envCap('CTB_MAX_AGENT_SESSIONS', defaultAgentCaps.sessions),
    replays: envCap('CTB_MAX_AGENT_REPLAYS', defaultAgentCaps.replays),
  };
}

/** Plafonds d'une mission ; null là où elle n'en déclare pas. */
export function missionCaps(m: Pick<Mission, 'limits'>): MissionCaps {
  return capsOf(m.limits ?? []);
}

/** Refus d'un dépassement : sorte, portée, plafond, places tenues et détenteurs. */
export class LimitError extends BenchError {
  name = 'LimitError';
  kind: LimitKind;
  scope: LimitScope;
  cap: number;
  held: number;
  holders: Holder[];
  mission: number | null;

  constructor(kind: LimitKind, scope: LimitScope, cap: number, holders: Holder[], mission: number | null = null) {
    const held = holders.reduce((n, h) => n + h.count, 0);
    const what = kind === 'session' ? (held > 1 ? 'sessions ouvertes' : 'session ouverte') : held > 1 ? 'rejeux en cours' : 'rejeu en cours';
    const who = holders.map((h) => `${h.agent}${h.mission !== null && scope === 'bench' ? ` (mission ${h.mission})` : ''} : ${h.count}`).join(', ');
    const where = scope === 'bench' ? 'Plafond du banc atteint' : `Plafond de la mission ${mission} atteint (limite « ${kind === 'session' ? 'sessions' : 'rejeux'}: ${cap} »)`;
    const after = kind === 'session' ? 'Fermez ou proposez une session avant d\'en ouvrir une autre.' : 'Attendez la fin d\'un rejeu en cours.';
    super(`${where} : ${held} ${what} pour un plafond de ${cap}, ${holders.length} détenteur${holders.length > 1 ? 's' : ''}${who ? ` (${who})` : ''}. ${after}`);
    this.kind = kind;
    this.scope = scope;
    this.cap = cap;
    this.held = held;
    this.holders = holders;
    this.mission = mission;
  }
}

type Place = { agent: string; mission: number | null };

function grouped(places: Iterable<Place>): Holder[] {
  const out = new Map<string, Holder>();
  for (const p of places) {
    const key = `${p.agent}\u0000${p.mission ?? ''}`;
    const h = out.get(key) ?? { agent: p.agent, mission: p.mission, count: 0 };
    h.count++;
    out.set(key, h);
  }
  return [...out.values()].sort((a, b) => b.count - a.count || a.agent.localeCompare(b.agent));
}

type SessionsView = ReadonlyMap<string, { sessions: ReadonlyMap<string, Place> }>;

/** Ouvertures en cours d'écriture, comptées avec les sessions ouvertes. */
const opening = new Set<Place>();

/** Détenteurs des sessions ouvertes, tous projets confondus ; ceux d'une mission quand elle est donnée. */
export function sessionHolders(projects: SessionsView, mission?: number | null): Holder[] {
  const places = [...projects.values()].flatMap((p) => [...p.sessions.values()].map((s) => ({ agent: s.agent, mission: s.mission ?? null })));
  return grouped([...places, ...opening].filter((p) => mission === undefined || p.mission === mission));
}

/** Rejeux d'agents en cours, réservés par reserveAgentReplay. */
const replays = new Set<Place>();

/** Détenteurs des rejeux d'agents en cours ; ceux d'une mission quand elle est donnée. */
export function replayHolders(mission?: number | null): Holder[] {
  return grouped([...replays].filter((p) => mission === undefined || p.mission === mission));
}

const countOf = (holders: Holder[]) => holders.reduce((n, h) => n + h.count, 0);

/** Plafonds d'une mission connue par son identifiant ; null sans mission ou sans la migration. */
async function capsOfMission(pool: pg.Pool, mission: number | null): Promise<MissionCaps | null> {
  if (mission === null || !(await missionsReady(pool))) return null;
  const m = await missionById(pool, mission);
  return m ? missionCaps(m) : null;
}

/**
 * Réserve la place d'une session avant son ouverture : refuse par LimitError au-delà du plafond de la mission ou du banc.
 * Rend la libération de la réservation, à appeler une fois la session inscrite (ou son ouverture échouée).
 */
export async function checkSessionOpen(shared: { pool: pg.Pool; projects: SessionsView }, agent: string, mission: number | null): Promise<() => void> {
  const caps = await capsOfMission(shared.pool, mission);
  if (caps?.sessions !== null && caps?.sessions !== undefined) {
    const holders = sessionHolders(shared.projects, mission);
    if (countOf(holders) >= caps.sessions) throw new LimitError('session', 'mission', caps.sessions, holders, mission);
  }
  const cap = agentCaps().sessions;
  const holders = sessionHolders(shared.projects);
  if (countOf(holders) >= cap) throw new LimitError('session', 'bench', cap, holders);
  const place: Place = { agent, mission };
  opening.add(place);
  return () => {
    opening.delete(place);
  };
}

/**
 * Réserve la place d'un rejeu demandé par un agent, sa mission retrouvée par son nom d'agent ; refuse par LimitError
 * au-delà du plafond de la mission ou du banc. Rend la libération, à appeler à la fin du rejeu.
 */
export async function reserveAgentReplay(pool: pg.Pool, agent: string | null | undefined): Promise<() => void> {
  const name = agent?.trim() || 'agent sans nom';
  const mission = agent?.trim() ? ((await missionOfAgent(pool, agent).catch(() => undefined))?.id ?? null) : null;
  const caps = await capsOfMission(pool, mission);
  if (caps?.replays !== null && caps?.replays !== undefined) {
    const holders = replayHolders(mission);
    if (countOf(holders) >= caps.replays) throw new LimitError('replay', 'mission', caps.replays, holders, mission);
  }
  const cap = agentCaps().replays;
  const holders = replayHolders();
  if (countOf(holders) >= cap) throw new LimitError('replay', 'bench', cap, holders);
  const place: Place = { agent: name, mission };
  replays.add(place);
  return () => {
    replays.delete(place);
  };
}
