import type pg from 'pg';
import { BenchError } from './common.ts';
import { maxAgentReplays, maxAgentSessions } from './config.ts';
import { capsOf, missionById, missionOfAgent, missionsReady, type Mission, type MissionCaps } from './missions.ts';

/**
 * Plafonds de ce que les agents tiennent à la fois : sessions ouvertes et rejeux demandés en cours. Plafonds du banc,
 * valables pour tous les agents ; plafonds d'une mission, lus de ses limites « sessions: N » et « rejeux: N ».
 */

export type LimitKind = 'session' | 'replay';
export type LimitScope = 'bench' | 'mission';
/** Détenteur de places : un agent, avec sa mission s'il en a une, et le nombre de places qu'il tient. */
export type Holder = { agent: string; mission: number | null; count: number };

/** Plafonds du banc : sessions ouvertes et rejeux d'agents en cours, tous projets confondus (limits.maxAgentSessions, limits.maxAgentReplays). */
export function agentCaps(): { sessions: number; replays: number } {
  return { sessions: maxAgentSessions(), replays: maxAgentReplays() };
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

/** Demande de rejeu en attente d'une place, dans l'ordre d'arrivée, avec les plafonds de sa mission. */
type Waiter = { place: Place; caps: MissionCaps | null; admit: () => void };
const waiting: Waiter[] = [];

/** Refus d'une place de rejeu, ou null quand la place se prend : plafond de la mission, puis plafond du banc. */
function replayRefusal(place: Place, caps: MissionCaps | null): LimitError | null {
  if (caps?.replays !== null && caps?.replays !== undefined) {
    const holders = replayHolders(place.mission);
    if (countOf(holders) >= caps.replays) return new LimitError('replay', 'mission', caps.replays, holders, place.mission);
  }
  const cap = agentCaps().replays;
  const holders = replayHolders();
  return countOf(holders) >= cap ? new LimitError('replay', 'bench', cap, holders) : null;
}

/** Donne les places libérées aux demandes en attente, dans leur ordre d'arrivée. */
function admitWaiting() {
  for (const w of [...waiting]) {
    if (replayRefusal(w.place, w.caps)) continue;
    waiting.splice(waiting.indexOf(w), 1);
    replays.add(w.place);
    w.admit();
  }
}

/** Demandes de rejeu en attente d'une place, pour lecture. */
export const replayWaiting = () => waiting.map((w) => ({ agent: w.place.agent, mission: w.place.mission }));

/** Attente d'une place : délai maximal (0 : refus immédiat) et abandon par l'appelant. */
export type PlaceWait = { ms: number; signal?: AbortSignal };

/**
 * Réserve la place d'un rejeu demandé par un agent, sa mission retrouvée par son nom d'agent. Au-delà du plafond de la
 * mission ou du banc : refus par LimitError sans attente, sinon attente dans une file dans l'ordre d'arrivée, refus
 * par BenchError au bout du délai. Rend la libération, à appeler à la fin du rejeu.
 */
export async function reserveAgentReplay(pool: pg.Pool, agent: string | null | undefined, wait: PlaceWait = { ms: 0 }): Promise<() => void> {
  const name = agent?.trim() || 'agent sans nom';
  const mission = agent?.trim() ? ((await missionOfAgent(pool, agent).catch(() => undefined))?.id ?? null) : null;
  const caps = await capsOfMission(pool, mission);
  const place: Place = { agent: name, mission };
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    replays.delete(place);
    admitWaiting();
  };
  const refused = replayRefusal(place, caps);
  if (!refused) {
    replays.add(place);
    return release;
  }
  if (waiting.length) refused.message += ` ${waiting.length} demande${waiting.length > 1 ? 's' : ''} déjà en attente d'une place.`;
  const cap = refused.scope === 'mission' ? caps?.replays : agentCaps().replays;
  if (!(wait.ms > 0) || !cap) throw refused;
  await new Promise<void>((resolve, reject) => {
    const w: Waiter = { place, caps, admit: () => done(resolve) };
    const timer = setTimeout(() => done(() => reject(new BenchError(`Pas de place de rejeu en ${Math.round(wait.ms / 1000)} s : ${refused.message}`))), wait.ms);
    const onAbort = () => done(() => reject(new BenchError('Attente d\'une place de rejeu abandonnée par l\'appelant.')));
    function done(then: () => void) {
      clearTimeout(timer);
      wait.signal?.removeEventListener('abort', onAbort);
      const i = waiting.indexOf(w);
      if (i >= 0) waiting.splice(i, 1);
      then();
    }
    wait.signal?.addEventListener('abort', onAbort);
    waiting.push(w);
  });
  return release;
}
