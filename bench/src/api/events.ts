import type http from 'node:http';
import { isoOf, type ApiDb } from './db.ts';
import { invalidParameter } from './errors.ts';
import { decodeCursor, pageOf } from './pagination.ts';

/** Événements du banc, lus dans loop_event par identifiant croissant. */

export type EventFilter = { kinds: string[] | null; project: string | null };

const eventSelect = `
  select e.id, e.at, e.kind, e.change_id, e.run_id, e.proposal_id, e.journey_name, e.actor, e.detail, x.name as project
    from loop_event e left join project x on x.id = e.project_id`;

function eventOut(e: any) {
  return {
    id: e.id,
    at: isoOf(e.at),
    kind: e.kind,
    project: e.project ?? null,
    journey: e.journey_name ? { project: e.project ?? '', name: e.journey_name } : null,
    change: e.change_id ?? null,
    run: e.run_id ?? null,
    proposal: e.proposal_id ?? null,
    actor: e.actor ?? null,
    detail: e.detail && typeof e.detail === 'object' && !Array.isArray(e.detail) ? e.detail : {},
  };
}

export function eventFilter(query: URLSearchParams): EventFilter {
  const kinds = (query.get('kind') || '').split(',').map((k) => k.trim()).filter(Boolean);
  return { kinds: kinds.length ? kinds : null, project: query.get('project') || null };
}

/** Point de départ : ?after=, ou l'identifiant du dernier événement reçu (Last-Event-ID). */
export function startAfter(query: URLSearchParams, lastEventId: string | string[] | undefined): number | null {
  const raw = (Array.isArray(lastEventId) ? lastEventId[0] : lastEventId) ?? query.get('after');
  if (raw == null || raw === '') return null;
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < 0) throw invalidParameter('after : identifiant d\'événement, entier positif ou nul.');
  return n;
}

async function eventsAfter(db: ApiDb, after: number, filter: EventFilter, limit: number) {
  const { rows } = await db.pool.query(
    `${eventSelect} where e.id > $1 and ($2::text[] is null or e.kind = any($2)) and ($3::text is null or x.name = $3) order by e.id limit $4`,
    [after, filter.kinds, filter.project, limit],
  );
  return rows;
}

export async function listEvents(db: ApiDb, query: URLSearchParams, cursor: string | null, limit: number) {
  const fromCursor = decodeCursor(cursor, 'number');
  const after = fromCursor ?? startAfter(query, undefined) ?? 0;
  const rows = await eventsAfter(db, after, eventFilter(query), limit + 1);
  return pageOf(rows, limit, (e: any) => e.id, eventOut);
}

/**
 * Flux text/event-stream : chaque message porte l'identifiant de son événement ; une reconnexion avec Last-Event-ID
 * reprend juste après. Sans point de départ, le flux commence aux événements à venir.
 */
export async function streamEvents(db: ApiDb, req: http.IncomingMessage, res: http.ServerResponse, query: URLSearchParams, pollMs: number, keepAliveMs = 15000) {
  const filter = eventFilter(query);
  let after = startAfter(query, req.headers['last-event-id']);
  if (after === null) {
    const { rows } = await db.pool.query<{ id: number | null }>('select max(id) as id from loop_event');
    after = rows[0]?.id ?? 0;
  }
  res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store', connection: 'keep-alive' });
  res.write(`retry: ${Math.max(pollMs, 1000)}\n: depuis ${after}\n\n`);
  let closed = false;
  let busy = false;
  let lastWrite = Date.now();
  const tick = async () => {
    if (closed || busy) return;
    busy = true;
    try {
      for (;;) {
        const rows = await eventsAfter(db, after!, filter, 200);
        for (const e of rows) {
          res.write(`id: ${e.id}\nevent: bench-event\ndata: ${JSON.stringify(eventOut(e))}\n\n`);
          after = e.id;
          lastWrite = Date.now();
        }
        if (rows.length < 200 || closed) break;
      }
      if (Date.now() - lastWrite >= keepAliveMs) {
        res.write(': maintien\n\n');
        lastWrite = Date.now();
      }
    } catch {
      res.write(': base du banc injoignable, nouvel essai\n\n');
    } finally {
      busy = false;
    }
  };
  const timer = setInterval(tick, pollMs);
  const stop = () => {
    closed = true;
    clearInterval(timer);
  };
  req.on('close', stop);
  res.on('close', stop);
  await tick();
}
