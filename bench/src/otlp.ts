import http from 'node:http';
import type pg from 'pg';
import { listen } from './config.ts';
import { spansStored } from './step-trace.ts';

type OtlpValue = { stringValue?: string; intValue?: string | number; doubleValue?: number; boolValue?: boolean };
type OtlpAttribute = { key: string; value: OtlpValue };

function attributes(list: OtlpAttribute[] = []): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const a of list) {
    const v = a.value || {};
    out[a.key] = v.stringValue ?? (v.intValue !== undefined ? Number(v.intValue) : undefined) ?? v.doubleValue ?? v.boolValue;
  }
  return out;
}

export type SpanRow = {
  trace_id: string;
  span_id: string;
  parent_span_id: string | null;
  source: 'bench' | 'browser' | 'server';
  service: string | null;
  name: string;
  kind: number | null;
  start_ns: string;
  end_ns: string;
  status_code: number | null;
  attributes: Record<string, unknown>;
};

export async function insertSpans(pool: pg.Pool, rows: SpanRow[]): Promise<void> {
  if (!rows.length) return;
  await pool.query(
    `insert into span (trace_id, span_id, parent_span_id, source, service, name, kind, start_ns, end_ns, status_code, attributes)
     select * from jsonb_to_recordset($1::jsonb) as x(trace_id text, span_id text, parent_span_id text, source text, service text,
       name text, kind int, start_ns numeric, end_ns numeric, status_code int, attributes jsonb)
     on conflict do nothing`,
    [JSON.stringify(rows)],
  );
}

/** Récepteur OTLP/HTTP des traces ; écoute sur `host`, par défaut l'adresse `listen` de la configuration du banc. */
export function startOtlpReceiver(pool: pg.Pool, port: number, onSpans: (rows: SpanRow[]) => void, host: string = listen): http.Server {
  const server = http.createServer(async (req, res) => {
    if (req.method !== 'POST' || !req.url?.startsWith('/v1/traces')) {
      res.writeHead(404);
      res.end();
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    try {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const rows: SpanRow[] = [];
      for (const rs of body.resourceSpans || []) {
        const service = String(attributes(rs.resource?.attributes)['service.name'] ?? '') || null;
        for (const ss of rs.scopeSpans || []) {
          for (const s of ss.spans || []) {
            rows.push({
              trace_id: s.traceId,
              span_id: s.spanId,
              parent_span_id: s.parentSpanId || null,
              source: 'server',
              service,
              name: s.name,
              kind: s.kind ?? null,
              start_ns: String(s.startTimeUnixNano),
              end_ns: String(s.endTimeUnixNano),
              status_code: s.status?.code ?? null,
              attributes: attributes(s.attributes),
            });
          }
        }
      }
      await insertSpans(pool, rows);
      spansStored(rows);
      onSpans(rows);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{}');
    } catch (error) {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: String(error) }));
    }
  });
  server.listen(port, host);
  return server;
}
