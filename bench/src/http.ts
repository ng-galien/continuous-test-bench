import type { HttpExchange, Measures, NetworkEntry, Variables } from './compare.ts';
import type { Runner, StepOptions, StepResult } from './driver.ts';
import { insertSpans } from './otlp.ts';
import { urlToSource } from './sources.ts';
import { hex, mapCoverage, waitForServerSpans } from './step-trace.ts';

/**
 * Pilote HTTP : un pas est une requête nommée par son alias. Sa forme suit celle d'une collection de requêtes :
 * méthode, chemin avec variables ${nom}, en-têtes, corps JSON ou formulaire, captures de la réponse réemployées ensuite.
 */

export type HttpCapture = { json: string } | { header: string };

export type HttpAction = {
  alias: string;
  request: {
    method: string;
    path: string;
    headers?: Record<string, string>;
    json?: unknown;
    form?: Record<string, string>;
  };
  capture?: Record<string, HttpCapture>;
};

export const aliasMax = 40;
export const httpMethods = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'] as const;
/** En-têtes de réponse retenus dans les mesures, en plus de ceux que nomme une capture. */
export const keptHeaders = ['content-type', 'location'];

const stringMap = { type: 'object', additionalProperties: { type: 'string' } } as const;

export const httpActionSchema = {
  required: ['alias', 'request'],
  properties: {
    alias: { type: 'string', minLength: 1, maxLength: aliasMax },
    request: {
      type: 'object',
      required: ['method', 'path'],
      properties: {
        method: { enum: httpMethods },
        path: { type: 'string', pattern: '^/' },
        headers: stringMap,
        json: {},
        form: stringMap,
      },
      not: { required: ['json', 'form'] },
      additionalProperties: false,
    },
    capture: {
      type: 'object',
      propertyNames: { pattern: '^[a-zA-Z0-9_]+$' },
      additionalProperties: {
        oneOf: [
          { type: 'object', required: ['json'], properties: { json: { type: 'string', pattern: '^\\$' } }, additionalProperties: false },
          { type: 'object', required: ['header'], properties: { header: { type: 'string', minLength: 1 } }, additionalProperties: false },
        ],
      },
    },
  },
  additionalProperties: false,
} as const;

export const httpVocabulary =
  'request {"alias": "Créer un livre", "request": {"method": "POST", "path": "/api/shelves/${shelf}/books", "json": {"title": "Dune"}}, ' +
  '"capture": {"book": {"json": "$.id"}}} : alias obligatoire, deux à quatre mots, 40 caractères au plus ; corps json ou form ; ' +
  'en-têtes dans request.headers ; capture d\'une valeur du corps ($.chemin) ou d\'un en-tête ({"header": "Location"}), réemployée par ${book} dans les pas suivants';

/** Raison du refus d'un pas HTTP mal formé, ou null. */
export function httpActionProblem(action: unknown): string | null {
  const a = action as Partial<HttpAction>;
  if (typeof a.alias !== 'string' || !a.alias.trim()) return `alias manquant : chaque pas HTTP porte un alias de deux à quatre mots, ${aliasMax} caractères au plus, qui dit ce que le pas fait.`;
  const length = [...a.alias].length;
  if (length > aliasMax) return `alias trop long (${length} caractères, ${aliasMax} au plus) : « ${a.alias} ». Deux à quatre mots qui disent ce que le pas fait.`;
  return null;
}

export function describeHttpAction(action: HttpAction): string {
  return `${action.alias} (${action.request.method} ${action.request.path})`;
}

/** Valeur désignée par un chemin $.a.b[0] dans un corps JSON ; undefined quand elle manque. */
export function jsonAt(body: unknown, path: string): unknown {
  let value: unknown = body;
  const tokens = path.slice(1).matchAll(/\.([^.[\]]+)|\[(\d+)\]|\['([^']+)'\]/g);
  for (const t of tokens) {
    if (value === null || typeof value !== 'object') return undefined;
    const key = t[1] ?? t[3] ?? Number(t[2]);
    value = (value as Record<string | number, unknown>)[key];
  }
  return value;
}

const connectionErrors: Record<string, string> = {
  ECONNREFUSED: 'net::ERR_CONNECTION_REFUSED',
  ECONNRESET: 'net::ERR_CONNECTION_RESET',
  UND_ERR_SOCKET: 'net::ERR_CONNECTION_CLOSED',
  EPIPE: 'net::ERR_CONNECTION_CLOSED',
};

function requestBody(action: HttpAction): { body?: string; type?: string } {
  if (action.request.json !== undefined) return { body: JSON.stringify(action.request.json), type: 'application/json' };
  if (action.request.form) return { body: new URLSearchParams(action.request.form).toString(), type: 'application/x-www-form-urlencoded' };
  return {};
}

export class HttpClient implements Runner {
  readonly kind = 'http';
  private last: HttpExchange | null = null;

  frames() {
    return null;
  }

  async observe() {
    return { lastExchange: this.last };
  }

  async restore(): Promise<string | null> {
    return null;
  }

  async close(): Promise<void> {}

  async step(options: StepOptions): Promise<StepResult> {
    const { contract, pool, server, lock, actionTimeoutMs = 5000, onTrace } = options;
    const action = options.action as HttpAction;
    return lock(async () => {
      const traceId = hex(16);
      onTrace?.(traceId);
      const actionSpanId = hex(8);
      const clientSpanId = hex(8);
      await server.take();
      const { body, type } = requestBody(action);
      const headers: Record<string, string> = { ...(type ? { 'content-type': type } : {}), ...action.request.headers, traceparent: `00-${traceId}-${clientSpanId}-01` };
      const startedAt = new Date();
      const t0 = performance.now();
      let error: string | null = null;
      let failure: string | undefined;
      let status = 0;
      let kept: Record<string, string> = {};
      let parsed: unknown = '';
      const captured: Variables = {};
      try {
        const res = await fetch(contract.baseUrl + action.request.path, {
          method: action.request.method,
          headers,
          body,
          redirect: 'manual',
          signal: AbortSignal.timeout(Math.max(actionTimeoutMs, 1000)),
        });
        status = res.status;
        const text = await res.text();
        const wanted = new Set([...keptHeaders, ...Object.values(action.capture ?? {}).flatMap((c) => ('header' in c ? [c.header.toLowerCase()] : []))]);
        kept = Object.fromEntries([...res.headers].filter(([k]) => wanted.has(k)));
        parsed = text;
        if (/json/.test(res.headers.get('content-type') ?? '') && text) {
          try {
            parsed = JSON.parse(text);
          } catch {}
        }
        for (const [name, from] of Object.entries(action.capture ?? {})) {
          const value = 'json' in from ? jsonAt(parsed, from.json) : res.headers.get(from.header) ?? undefined;
          if (value === undefined || value === null) {
            error = `capture ${name} : ${'json' in from ? from.json : `en-tête ${from.header}`} absent de la réponse`;
            break;
          }
          captured[name] = typeof value === 'object' ? JSON.stringify(value) : String(value);
        }
      } catch (e) {
        const code = (e as any)?.cause?.code as string | undefined;
        failure = code && connectionErrors[code] ? connectionErrors[code] : (e as Error).name === 'TimeoutError' ? 'délai dépassé' : String((e as Error).message);
        error = `${action.request.method} ${action.request.path} : ${failure}`;
      }
      const durationMs = Math.round(performance.now() - t0);
      const exchange: HttpExchange = { method: action.request.method, path: action.request.path, status, headers: kept, body: parsed, captured };
      this.last = exchange;
      const network: NetworkEntry[] = [{ method: action.request.method, path: action.request.path, status, type: 'fetch', durationMs, ...(failure ? { failure } : {}) }];
      const expected = failure ? 0 : 1;
      const received = await waitForServerSpans(pool, traceId, expected);
      const warnings = received < expected ? [`traces serveur : ${received} reçue(s) sur ${expected} requête(s) vers l'application après 2 s`] : [];
      const serverScripts = await server.take((url) => Boolean(urlToSource(contract, url)));
      const coverage = await mapCoverage(pool, contract, serverScripts);
      const startNs = BigInt(startedAt.getTime()) * 1000000n;
      const endNs = startNs + BigInt(durationMs) * 1000000n;
      await insertSpans(pool, [
        {
          trace_id: traceId,
          span_id: actionSpanId,
          parent_span_id: null,
          source: 'bench',
          service: 'continuous-test-bench',
          name: action.alias,
          kind: 1,
          start_ns: String(startNs),
          end_ns: String(endNs),
          status_code: error ? 2 : 1,
          attributes: { action, error },
        },
        {
          trace_id: traceId,
          span_id: clientSpanId,
          parent_span_id: actionSpanId,
          source: 'bench',
          service: 'continuous-test-bench',
          name: `${action.request.method} ${action.request.path}`,
          kind: 3,
          start_ns: String(startNs),
          end_ns: String(endNs),
          status_code: failure || status >= 500 ? 2 : 1,
          attributes: { 'http.request.method': action.request.method, 'url.path': action.request.path, 'http.response.status_code': status },
        },
      ]);
      if (!failure && !Object.values(coverage).some((c) => c.side === 'server')) warnings.push('couverture serveur absente : inspecteur non joint');
      const measures: Measures = { url: contract.baseUrl + action.request.path, aria: [], text: [], network, console: [], pageHeight: 0, durationMs, http: exchange };
      return { action, outcome: error ? 'failed' : 'done', error, measures, coverage, traceId, startedAt, durationMs, warnings };
    });
  }
}
