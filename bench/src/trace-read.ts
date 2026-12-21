import type pg from 'pg';
import type { SpanEvent, SpanLink } from './otlp.ts';

/** Span relu en base, avec la trace de pas à laquelle il se rattache (sa propre trace, ou celle visée par ses liens). */
export type StoredSpan = {
  stepTraceId: string;
  traceId: string;
  spanId: string;
  parentSpanId: string | null;
  source: 'bench' | 'browser' | 'server';
  service: string | null;
  name: string;
  kind: number | null;
  startNs: bigint;
  endNs: bigint;
  statusCode: number | null;
  statusMessage: string;
  attributes: Record<string, unknown>;
  events: SpanEvent[];
  links: SpanLink[];
  resource: Record<string, unknown>;
};

type StoredSpanRow = {
  step_trace: string;
  trace_id: string;
  span_id: string;
  parent_span_id: string | null;
  source: StoredSpan['source'];
  service: string | null;
  name: string;
  kind: number | null;
  start_ns: string;
  end_ns: string;
  status_code: number | null;
  status_message: string | null;
  attributes: Record<string, unknown> | null;
  events: SpanEvent[] | null;
  links: SpanLink[] | null;
  resource: Record<string, unknown> | null;
};

/**
 * Spans des traces de pas données et des traces qui s'y rattachent par un lien, de proche en proche (un traitement
 * asynchrone lancé par un pas, puis ceux qu'il lance à son tour). Chaque span porte la trace de pas qu'il complète.
 */
export const stepTraceSpansSql = `
  with recursive reach(trace_id, step_trace) as (
    select t, t from unnest($1::text[]) t
    union
    select s.trace_id, r.step_trace from reach r join span s on s.link_trace_ids @> array[r.trace_id]
  )
  select r.step_trace, s.trace_id, s.span_id, s.parent_span_id, s.source, s.service, s.name, s.kind,
         s.start_ns::text as start_ns, s.end_ns::text as end_ns, s.status_code, s.status_message, s.attributes,
         s.events, s.links, s.resource
    from reach r join span s on s.trace_id = r.trace_id
   order by s.start_ns, s.span_id`;

const toStoredSpan = (r: StoredSpanRow): StoredSpan => ({
  stepTraceId: r.step_trace,
  traceId: r.trace_id,
  spanId: r.span_id,
  parentSpanId: r.parent_span_id,
  source: r.source,
  service: r.service,
  name: r.name,
  kind: r.kind,
  startNs: BigInt(r.start_ns.split('.')[0]),
  endNs: BigInt(r.end_ns.split('.')[0]),
  statusCode: r.status_code,
  statusMessage: r.status_message ?? '',
  attributes: r.attributes ?? {},
  events: r.events ?? [],
  links: r.links ?? [],
  resource: r.resource ?? {},
});

/** Lecture de la trace d'un ou plusieurs pas : spans de toutes les sources et de tous les services, liens compris, par trace de pas. */
export async function readStepTraces(db: Pick<pg.Pool, 'query'>, stepTraceIds: string[]): Promise<Map<string, StoredSpan[]>> {
  const ids = [...new Set(stepTraceIds.filter((t) => t.length > 0))];
  const out = new Map<string, StoredSpan[]>(ids.map((t) => [t, []]));
  if (!ids.length) return out;
  const { rows } = await db.query<StoredSpanRow>(stepTraceSpansSql, [ids]);
  for (const row of rows) out.get(row.step_trace)?.push(toStoredSpan(row));
  return out;
}
