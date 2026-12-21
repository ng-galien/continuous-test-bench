import http from 'node:http';
import zlib from 'node:zlib';
import type pg from 'pg';
import { listen } from './config.ts';
import { ingestHelp, ingestMetric, timed } from './perf-metrics.ts';
import { noteRemoteCoverageCollector, recordRemoteCoverage, spansStored, type RemoteCoverageEntry } from './step-trace.ts';

type OtlpValue = {
  stringValue?: string;
  intValue?: string | number;
  doubleValue?: number;
  boolValue?: boolean;
  arrayValue?: { values?: OtlpValue[] };
  kvlistValue?: { values?: OtlpAttribute[] };
  bytesValue?: string;
};
type OtlpAttribute = { key: string; value: OtlpValue };

function jsonValue(v: OtlpValue = {}): unknown {
  if (v.stringValue !== undefined) return v.stringValue;
  if (v.intValue !== undefined) return Number(v.intValue);
  if (v.doubleValue !== undefined) return v.doubleValue;
  if (v.boolValue !== undefined) return v.boolValue;
  if (v.arrayValue !== undefined) return (v.arrayValue.values ?? []).map(jsonValue);
  if (v.kvlistValue !== undefined) return attributes(v.kvlistValue.values ?? []);
  if (v.bytesValue !== undefined) return v.bytesValue;
  return undefined;
}

function attributes(list: OtlpAttribute[] = []): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const a of list) out[a.key] = jsonValue(a.value);
  return out;
}

/** Événement d'un span : une exception porte exception.type, exception.message et exception.stacktrace. */
export type SpanEvent = { name: string; timeNs: string; attributes: Record<string, unknown> };
/** Lien d'un span vers un autre span, d'une autre trace le plus souvent (traitement asynchrone, file de messages). */
export type SpanLink = { traceId: string; spanId: string; attributes: Record<string, unknown> };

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
  status_message?: string;
  events?: SpanEvent[];
  links?: SpanLink[];
  resource?: Record<string, unknown>;
};

function readVarint(buf: Buffer, start: number, end: number): [bigint, number] {
  let result = 0n;
  let shift = 0n;
  let pos = start;
  while (pos < end) {
    const byte = buf[pos++];
    result |= BigInt(byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) return [result, pos];
    shift += 7n;
    if (shift > 63n) throw new Error('varint OTLP invalide');
  }
  throw new Error('varint OTLP tronqué');
}

function readLengthDelimited(buf: Buffer, start: number, end: number): [Buffer, number] {
  const [lenBig, pos] = readVarint(buf, start, end);
  const len = Number(lenBig);
  if (len < 0 || pos + len > end) throw new Error('champ OTLP tronqué');
  return [buf.subarray(pos, pos + len), pos + len];
}

function skipField(buf: Buffer, pos: number, end: number, wireType: number): number {
  if (wireType === 0) return readVarint(buf, pos, end)[1];
  if (wireType === 1) {
    if (pos + 8 > end) throw new Error('champ 64 bits OTLP tronqué');
    return pos + 8;
  }
  if (wireType === 2) return readLengthDelimited(buf, pos, end)[1];
  if (wireType === 5) {
    if (pos + 4 > end) throw new Error('champ 32 bits OTLP tronqué');
    return pos + 4;
  }
  throw new Error(`type protobuf inconnu : ${wireType}`);
}

function decodeAnyValue(buf: Buffer): unknown {
  let pos = 0;
  const end = buf.length;
  let out: unknown = undefined;
  while (pos < end) {
    const [tag, next] = readVarint(buf, pos, end);
    pos = next;
    const field = Number(tag >> 3n);
    const wire = Number(tag & 7n);
    if (field === 1 && wire === 2) {
      const [slice, p] = readLengthDelimited(buf, pos, end);
      out = slice.toString('utf8');
      pos = p;
    } else if (field === 2 && wire === 0) {
      const [v, p] = readVarint(buf, pos, end);
      out = v !== 0n;
      pos = p;
    } else if (field === 3 && wire === 0) {
      const [v, p] = readVarint(buf, pos, end);
      out = Number(BigInt.asIntN(64, v));
      pos = p;
    } else if (field === 4 && wire === 1) {
      if (pos + 8 > end) throw new Error('double OTLP tronqué');
      out = buf.readDoubleLE(pos);
      pos += 8;
    } else if (field === 5 && wire === 2) {
      const [slice, p] = readLengthDelimited(buf, pos, end);
      const values: unknown[] = [];
      let ap = 0;
      while (ap < slice.length) {
        const [atag, anext] = readVarint(slice, ap, slice.length);
        ap = anext;
        const afield = Number(atag >> 3n);
        const awire = Number(atag & 7n);
        if (afield === 1 && awire === 2) {
          const [item, np] = readLengthDelimited(slice, ap, slice.length);
          values.push(decodeAnyValue(item));
          ap = np;
        } else {
          ap = skipField(slice, ap, slice.length, awire);
        }
      }
      out = values;
      pos = p;
    } else if (field === 6 && wire === 2) {
      const [slice, p] = readLengthDelimited(buf, pos, end);
      const obj: Record<string, unknown> = {};
      let kp = 0;
      while (kp < slice.length) {
        const [ktag, knext] = readVarint(slice, kp, slice.length);
        kp = knext;
        const kfield = Number(ktag >> 3n);
        const kwire = Number(ktag & 7n);
        if (kfield === 1 && kwire === 2) {
          const [kv, np] = readLengthDelimited(slice, kp, slice.length);
          const pair = decodeKeyValue(kv);
          if (pair) obj[pair[0]] = pair[1];
          kp = np;
        } else {
          kp = skipField(slice, kp, slice.length, kwire);
        }
      }
      out = obj;
      pos = p;
    } else if (field === 7 && wire === 2) {
      const [slice, p] = readLengthDelimited(buf, pos, end);
      out = slice.toString('base64');
      pos = p;
    } else {
      pos = skipField(buf, pos, end, wire);
    }
  }
  return out;
}

function decodeKeyValue(buf: Buffer): [string, unknown] | null {
  let pos = 0;
  const end = buf.length;
  let key = '';
  let value: unknown = undefined;
  while (pos < end) {
    const [tag, next] = readVarint(buf, pos, end);
    pos = next;
    const field = Number(tag >> 3n);
    const wire = Number(tag & 7n);
    if (field === 1 && wire === 2) {
      const [slice, p] = readLengthDelimited(buf, pos, end);
      key = slice.toString('utf8');
      pos = p;
    } else if (field === 2 && wire === 2) {
      const [slice, p] = readLengthDelimited(buf, pos, end);
      value = decodeAnyValue(slice);
      pos = p;
    } else {
      pos = skipField(buf, pos, end, wire);
    }
  }
  return key ? [key, value] : null;
}

function decodeResource(buf: Buffer): Record<string, unknown> {
  const attrs: Record<string, unknown> = {};
  let pos = 0;
  const end = buf.length;
  while (pos < end) {
    const [tag, next] = readVarint(buf, pos, end);
    pos = next;
    const field = Number(tag >> 3n);
    const wire = Number(tag & 7n);
    if (field === 1 && wire === 2) {
      const [slice, p] = readLengthDelimited(buf, pos, end);
      const pair = decodeKeyValue(slice);
      if (pair) attrs[pair[0]] = pair[1];
      pos = p;
    } else {
      pos = skipField(buf, pos, end, wire);
    }
  }
  return attrs;
}

function decodeStatus(buf: Buffer): { code: number; message: string } {
  let pos = 0;
  const end = buf.length;
  let code = 0;
  let message = '';
  while (pos < end) {
    const [tag, next] = readVarint(buf, pos, end);
    pos = next;
    const field = Number(tag >> 3n);
    const wire = Number(tag & 7n);
    if (field === 3 && wire === 0) {
      const [v, p] = readVarint(buf, pos, end);
      code = Number(v);
      pos = p;
    } else if (field === 2 && wire === 2) {
      const [slice, p] = readLengthDelimited(buf, pos, end);
      message = slice.toString('utf8');
      pos = p;
    } else {
      pos = skipField(buf, pos, end, wire);
    }
  }
  return { code, message };
}

function decodeEvent(buf: Buffer): SpanEvent {
  let pos = 0;
  const end = buf.length;
  const event: SpanEvent = { name: '', timeNs: '0', attributes: {} };
  while (pos < end) {
    const [tag, next] = readVarint(buf, pos, end);
    pos = next;
    const field = Number(tag >> 3n);
    const wire = Number(tag & 7n);
    if (field === 1 && wire === 1) {
      if (pos + 8 > end) throw new Error('time_unix_nano d\'événement tronqué');
      event.timeNs = buf.readBigUInt64LE(pos).toString();
      pos += 8;
    } else if (field === 2 && wire === 2) {
      const [slice, p] = readLengthDelimited(buf, pos, end);
      event.name = slice.toString('utf8');
      pos = p;
    } else if (field === 3 && wire === 2) {
      const [slice, p] = readLengthDelimited(buf, pos, end);
      const pair = decodeKeyValue(slice);
      if (pair) event.attributes[pair[0]] = pair[1];
      pos = p;
    } else {
      pos = skipField(buf, pos, end, wire);
    }
  }
  return event;
}

function decodeLink(buf: Buffer): SpanLink {
  let pos = 0;
  const end = buf.length;
  const link: SpanLink = { traceId: '', spanId: '', attributes: {} };
  while (pos < end) {
    const [tag, next] = readVarint(buf, pos, end);
    pos = next;
    const field = Number(tag >> 3n);
    const wire = Number(tag & 7n);
    if ((field === 1 || field === 2) && wire === 2) {
      const [slice, p] = readLengthDelimited(buf, pos, end);
      if (field === 1) link.traceId = slice.toString('hex');
      else link.spanId = slice.toString('hex');
      pos = p;
    } else if (field === 4 && wire === 2) {
      const [slice, p] = readLengthDelimited(buf, pos, end);
      const pair = decodeKeyValue(slice);
      if (pair) link.attributes[pair[0]] = pair[1];
      pos = p;
    } else {
      pos = skipField(buf, pos, end, wire);
    }
  }
  return link;
}

function decodeSpan(buf: Buffer, service: string | null, resource: Record<string, unknown>): SpanRow {
  let pos = 0;
  const end = buf.length;
  let traceId = '';
  let spanId = '';
  let parentSpanId: string | null = null;
  let name = '';
  let kind: number | null = null;
  let startNs = '0';
  let endNs = '0';
  let statusCode: number | null = null;
  let statusMessage = '';
  const attrs: Record<string, unknown> = {};
  const events: SpanEvent[] = [];
  const links: SpanLink[] = [];
  while (pos < end) {
    const [tag, next] = readVarint(buf, pos, end);
    pos = next;
    const field = Number(tag >> 3n);
    const wire = Number(tag & 7n);
    if (field === 1 && wire === 2) {
      const [slice, p] = readLengthDelimited(buf, pos, end);
      traceId = slice.toString('hex');
      pos = p;
    } else if (field === 2 && wire === 2) {
      const [slice, p] = readLengthDelimited(buf, pos, end);
      spanId = slice.toString('hex');
      pos = p;
    } else if (field === 4 && wire === 2) {
      const [slice, p] = readLengthDelimited(buf, pos, end);
      parentSpanId = slice.length ? slice.toString('hex') : null;
      pos = p;
    } else if (field === 5 && wire === 2) {
      const [slice, p] = readLengthDelimited(buf, pos, end);
      name = slice.toString('utf8');
      pos = p;
    } else if (field === 6 && wire === 0) {
      const [v, p] = readVarint(buf, pos, end);
      kind = Number(v);
      pos = p;
    } else if (field === 7 && wire === 1) {
      if (pos + 8 > end) throw new Error('start_time_unix_nano tronqué');
      startNs = buf.readBigUInt64LE(pos).toString();
      pos += 8;
    } else if (field === 8 && wire === 1) {
      if (pos + 8 > end) throw new Error('end_time_unix_nano tronqué');
      endNs = buf.readBigUInt64LE(pos).toString();
      pos += 8;
    } else if (field === 9 && wire === 2) {
      const [slice, p] = readLengthDelimited(buf, pos, end);
      const pair = decodeKeyValue(slice);
      if (pair) attrs[pair[0]] = pair[1];
      pos = p;
    } else if (field === 11 && wire === 2) {
      const [slice, p] = readLengthDelimited(buf, pos, end);
      events.push(decodeEvent(slice));
      pos = p;
    } else if (field === 13 && wire === 2) {
      const [slice, p] = readLengthDelimited(buf, pos, end);
      const link = decodeLink(slice);
      if (link.traceId && link.spanId) links.push(link);
      pos = p;
    } else if (field === 15 && wire === 2) {
      const [slice, p] = readLengthDelimited(buf, pos, end);
      const status = decodeStatus(slice);
      statusCode = status.code;
      statusMessage = status.message;
      pos = p;
    } else {
      pos = skipField(buf, pos, end, wire);
    }
  }
  return {
    trace_id: traceId,
    span_id: spanId,
    parent_span_id: parentSpanId,
    source: 'server',
    service,
    name,
    kind,
    start_ns: startNs,
    end_ns: endNs,
    status_code: statusCode,
    attributes: attrs,
    ...(statusMessage ? { status_message: statusMessage } : {}),
    events,
    links,
    resource,
  };
}

function decodeScopeSpans(buf: Buffer, service: string | null, resource: Record<string, unknown>, out: SpanRow[]): void {
  let pos = 0;
  const end = buf.length;
  while (pos < end) {
    const [tag, next] = readVarint(buf, pos, end);
    pos = next;
    const field = Number(tag >> 3n);
    const wire = Number(tag & 7n);
    if (field === 2 && wire === 2) {
      const [slice, p] = readLengthDelimited(buf, pos, end);
      const span = decodeSpan(slice, service, resource);
      if (span.trace_id && span.span_id) out.push(span);
      pos = p;
    } else {
      pos = skipField(buf, pos, end, wire);
    }
  }
}

function decodeResourceSpans(buf: Buffer, out: SpanRow[]): void {
  let pos = 0;
  const end = buf.length;
  let service: string | null = null;
  let resource: Record<string, unknown> = {};
  const scopeBufs: Buffer[] = [];
  while (pos < end) {
    const [tag, next] = readVarint(buf, pos, end);
    pos = next;
    const field = Number(tag >> 3n);
    const wire = Number(tag & 7n);
    if (field === 1 && wire === 2) {
      const [slice, p] = readLengthDelimited(buf, pos, end);
      resource = decodeResource(slice);
      service = String(resource['service.name'] ?? '') || null;
      pos = p;
    } else if (field === 2 && wire === 2) {
      const [slice, p] = readLengthDelimited(buf, pos, end);
      scopeBufs.push(slice);
      pos = p;
    } else {
      pos = skipField(buf, pos, end, wire);
    }
  }
  for (const sb of scopeBufs) decodeScopeSpans(sb, service, resource, out);
}

function decodeOtlpProtobuf(buf: Buffer): SpanRow[] {
  const rows: SpanRow[] = [];
  let pos = 0;
  const end = buf.length;
  while (pos < end) {
    const [tag, next] = readVarint(buf, pos, end);
    pos = next;
    const field = Number(tag >> 3n);
    const wire = Number(tag & 7n);
    if (field === 1 && wire === 2) {
      const [slice, p] = readLengthDelimited(buf, pos, end);
      decodeResourceSpans(slice, rows);
      pos = p;
    } else {
      pos = skipField(buf, pos, end, wire);
    }
  }
  return rows;
}

type OtlpJsonEvent = { timeUnixNano?: string | number; name?: string; attributes?: OtlpAttribute[] };
type OtlpJsonLink = { traceId?: string; spanId?: string; attributes?: OtlpAttribute[] };
type OtlpJsonSpan = {
  traceId?: string;
  spanId?: string;
  parentSpanId?: string;
  name?: string;
  kind?: number;
  startTimeUnixNano?: string | number;
  endTimeUnixNano?: string | number;
  attributes?: OtlpAttribute[];
  events?: OtlpJsonEvent[];
  links?: OtlpJsonLink[];
  status?: { code?: number; message?: string };
};
type OtlpJsonBody = {
  resourceSpans?: { resource?: { attributes?: OtlpAttribute[] }; scopeSpans?: { spans?: OtlpJsonSpan[] }[] }[];
};

/** Identifiant OTLP/JSON : hexadécimal selon la spécification, base64 chez certains émetteurs. */
function jsonId(raw: string | undefined, bytes: number): string {
  const value = (raw ?? '').trim();
  if (new RegExp(`^[0-9a-fA-F]{${bytes * 2}}$`).test(value)) return value.toLowerCase();
  const decoded = value ? Buffer.from(value, 'base64') : Buffer.alloc(0);
  return decoded.length === bytes ? decoded.toString('hex') : value.toLowerCase();
}

function decodeOtlpJson(buf: Buffer): SpanRow[] {
  const body = JSON.parse(buf.toString('utf8')) as OtlpJsonBody;
  const rows: SpanRow[] = [];
  for (const rs of body.resourceSpans ?? []) {
    const resource = attributes(rs.resource?.attributes);
    const service = String(resource['service.name'] ?? '') || null;
    for (const ss of rs.scopeSpans ?? []) {
      for (const s of ss.spans ?? []) {
        const statusMessage = s.status?.message ?? '';
        rows.push({
          trace_id: jsonId(s.traceId, 16),
          span_id: jsonId(s.spanId, 8),
          parent_span_id: s.parentSpanId ? jsonId(s.parentSpanId, 8) : null,
          source: 'server',
          service,
          name: s.name ?? '',
          kind: s.kind ?? null,
          start_ns: String(s.startTimeUnixNano ?? '0'),
          end_ns: String(s.endTimeUnixNano ?? '0'),
          status_code: s.status?.code ?? null,
          attributes: attributes(s.attributes),
          ...(statusMessage ? { status_message: statusMessage } : {}),
          events: (s.events ?? []).map((e) => ({ name: e.name ?? '', timeNs: String(e.timeUnixNano ?? '0'), attributes: attributes(e.attributes) })),
          links: (s.links ?? [])
            .map((l) => ({ traceId: jsonId(l.traceId, 16), spanId: jsonId(l.spanId, 8), attributes: attributes(l.attributes) }))
            .filter((l) => l.traceId && l.spanId),
          resource,
        });
      }
    }
  }
  return rows;
}

/** Décode un envoi OTLP/HTTP (JSON ou protobuf, éventuellement compressé en gzip). */
export function parseOtlpTraces(raw: Buffer, contentType?: string, contentEncoding?: string): { rows: SpanRow[]; protobuf: boolean } {
  const encoding = (contentEncoding ?? '').toLowerCase();
  const payload = encoding.includes('gzip') ? zlib.gunzipSync(raw, { maxOutputLength: 16 * 1024 * 1024 }) : raw;
  const ct = (contentType ?? '').toLowerCase();
  const isProtobuf = ct.includes('protobuf') || (!ct.includes('json') && payload.length > 0 && payload[0] !== 0x7b && payload.toString('utf8', 0, Math.min(payload.length, 32)).trimStart()[0] !== '{');
  return { rows: isProtobuf ? decodeOtlpProtobuf(payload) : decodeOtlpJson(payload), protobuf: isProtobuf };
}

export async function insertSpans(pool: pg.Pool, rows: SpanRow[]): Promise<void> {
  if (!rows.length) return;
  const stored = rows.map((r) => ({
    ...r,
    status_message: r.status_message ?? null,
    events: r.events ?? [],
    links: r.links ?? [],
    resource: r.resource ?? {},
    link_trace_ids: [...new Set((r.links ?? []).map((l) => l.traceId))],
  }));
  await timed(ingestMetric, ingestHelp, { table: 'span' }, () =>
    pool.query(
      `insert into span (trace_id, span_id, parent_span_id, source, service, name, kind, start_ns, end_ns, status_code, attributes,
                         status_message, events, links, resource, link_trace_ids)
       select * from jsonb_to_recordset($1::jsonb) as x(trace_id text, span_id text, parent_span_id text, source text, service text,
         name text, kind int, start_ns numeric, end_ns numeric, status_code int, attributes jsonb,
         status_message text, events jsonb, links jsonb, resource jsonb, link_trace_ids text[])
       on conflict do nothing`,
      [JSON.stringify(stored)],
    ),
  );
}

/** Décode un envoi de couverture distante JSON (éventuellement gzippé) : un lot, un tableau ou `{ entries }`, ou un signal `{ service, ready: true }`. */
export function parseRemoteCoverage(raw: Buffer, contentEncoding?: string): { readyService?: string; entries: RemoteCoverageEntry[] } {
  const encoding = (contentEncoding ?? '').toLowerCase();
  const payload = encoding.includes('gzip') ? zlib.gunzipSync(raw, { maxOutputLength: 16 * 1024 * 1024 }) : raw;
  const parsed = JSON.parse(payload.toString('utf8')) as any;
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && parsed.ready === true && !parsed.traceId && !parsed.entries) {
    return { readyService: typeof parsed.service === 'string' ? parsed.service : 'default', entries: [] };
  }
  const rawList: any[] = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.entries) ? parsed.entries : [parsed];
  const entries: RemoteCoverageEntry[] = [];
  for (const item of rawList) {
    if (!item || typeof item !== 'object') continue;
    const traceId = typeof item.traceId === 'string' ? item.traceId.trim().toLowerCase() : '';
    if (!traceId || !Array.isArray(item.files)) continue;
    const service = typeof item.service === 'string' ? item.service : typeof parsed?.service === 'string' ? parsed.service : undefined;
    const files = item.files
      .filter((f: any) => f && typeof f.path === 'string' && Array.isArray(f.lines))
      .map((f: any) => ({
        path: f.path,
        ...(f.side === 'server' || f.side === 'browser' ? { side: f.side } : {}),
        lines: f.lines.filter((l: unknown) => typeof l === 'number' && Number.isInteger(l) && l > 0),
        ...(Array.isArray(f.functions) ? { functions: f.functions } : {}),
      }));
    entries.push({ ...(service ? { service } : {}), traceId, files });
  }
  return { entries };
}

/** Traite une charge brute de POST /v1/coverage et enregistre les lots acceptés. */
export function ingestRemoteCoverage(
  raw: Buffer,
  contentEncoding?: string,
  acceptTrace?: (traceId: string) => boolean,
): { ok: true; accepted: number } {
  const { readyService, entries } = parseRemoteCoverage(raw, contentEncoding);
  if (readyService) noteRemoteCoverageCollector(readyService);
  let accepted = 0;
  for (const entry of entries) {
    noteRemoteCoverageCollector(entry.service);
    if (acceptTrace && !acceptTrace(entry.traceId)) continue;
    recordRemoteCoverage(entry);
    accepted++;
  }
  return { ok: true, accepted };
}

/** Récepteur OTLP/HTTP des traces (/v1/traces, JSON et protobuf) et de la couverture distante (/v1/coverage, JSON). */
export function startOtlpReceiver(
  pool: pg.Pool,
  port: number,
  onSpans: (rows: SpanRow[]) => void,
  host: string = listen,
  accept?: (rows: SpanRow[]) => SpanRow[],
  acceptTrace?: (traceId: string) => boolean,
): http.Server {
  const server = http.createServer(async (req, res) => {
    const isTraces = req.method === 'POST' && Boolean(req.url?.startsWith('/v1/traces'));
    const isCoverage = req.method === 'POST' && Boolean(req.url?.startsWith('/v1/coverage'));
    if (!isTraces && !isCoverage) {
      res.writeHead(404);
      res.end();
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const raw = Buffer.concat(chunks);
    if (isCoverage) {
      try {
        const result = ingestRemoteCoverage(raw, req.headers['content-encoding'], acceptTrace);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(result));
      } catch (error) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: String(error) }));
      }
      return;
    }
    try {
      const { rows: parsed, protobuf } = parseOtlpTraces(raw, req.headers['content-type'], req.headers['content-encoding']);
      const rows = accept ? accept(parsed) : parsed;
      if (rows.length) {
        await insertSpans(pool, rows);
        spansStored(rows);
        onSpans(rows);
      }
      if (protobuf) {
        res.writeHead(200, { 'content-type': 'application/x-protobuf' });
        res.end();
      } else {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{}');
      }
    } catch (error) {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: String(error) }));
    }
  });
  server.listen(port, host);
  return server;
}
