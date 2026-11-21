import fs from 'node:fs';
import type { HttpExchange, Measures, NetworkEntry, Variables } from './compare.ts';
import type { Contract } from './config.ts';
import type { Runner, StepOptions, StepResult } from './driver.ts';
import { aliasMax, captureText, captureValue, check, type CheckResult, type HurlCapture, type HurlEntry, type Response } from './hurl.ts';
import { insertSpans } from './otlp.ts';
import { urlToSource } from './sources.ts';
import { hex, mapCoverage, waitForServerSpans } from './step-trace.ts';

/**
 * Pilote HTTP : un pas est une entrée d'un texte Hurl (hurl.ts), nommée par son alias : requête, captures réemployées
 * ensuite, assertions vérifiées sur la réponse, reprise bornée jusqu'à ce qu'elles tiennent. Les entrées d'un même
 * pilote partagent leurs cookies, comme les entrées d'un fichier Hurl.
 */

export type HttpAction = HurlEntry;
export type HttpCapture = HurlCapture;
export { aliasMax };

/** En-têtes de réponse retenus dans les mesures, en plus de ceux que nomme une capture. */
export const keptHeaders = ['content-type', 'location'];

const stringMap = { type: 'object', additionalProperties: { type: 'string' } } as const;

/** Forme enregistrée d'un pas HTTP, lue d'un texte Hurl ; un agent ne l'écrit pas. */
export const httpActionSchema = {
  required: ['alias', 'request'],
  properties: {
    alias: { type: 'string', minLength: 1, maxLength: aliasMax },
    request: {
      type: 'object',
      required: ['method', 'path'],
      properties: {
        method: { type: 'string', pattern: '^[A-Z]+$' },
        path: { type: 'string', pattern: '^/' },
        headers: stringMap,
        json: {},
        form: stringMap,
        body: { type: 'string' },
        bodyType: { enum: ['json', 'text'] },
        cookies: stringMap,
      },
      additionalProperties: false,
    },
    capture: { type: 'object', propertyNames: { pattern: '^[a-zA-Z0-9_]+$' }, additionalProperties: { type: 'object' } },
    status: { type: 'integer' },
    asserts: { type: 'array', items: { type: 'string' } },
    stated: { type: 'array', items: { type: 'string' } },
    ignored: { type: 'array', items: { type: 'object', required: ['query', 'reason'], properties: { query: { type: 'string' }, reason: { type: 'string' } } } },
    retry: { type: 'object', required: ['count', 'intervalMs'], properties: { count: { type: 'integer' }, intervalMs: { type: 'integer' } } },
  },
  additionalProperties: false,
} as const;

export const hurlVocabulary =
  'parcours HTTP : hurl, un texte à la syntaxe de Hurl (hurl.dev), adresses absolues sur l\'origine du projet ; chaque requête précédée de son alias en commentaire (# Créer un livre, 40 caractères au plus) ; ' +
  'variables {{nom}} ; [Captures] nom: jsonpath "$.id" | header "Location" | cookie "sid" | regex "n°(\\d+)" ; [Asserts] ; [Options] retry: 10, retry-interval: 500ms ; ' +
  'une valeur ignorée : # jsonpath "$.x" ignorée : raison';

export function describeHttpAction(action: HttpAction): string {
  return `${action.alias} (${action.request.method} ${action.request.path})`;
}

/** Secrets du projet, lus du fichier que nomme son contrat ; aucun sans fichier. */
export function loadSecrets(contract: Contract): Record<string, string> {
  if (!contract.secrets) return {};
  try {
    return JSON.parse(fs.readFileSync(contract.secrets, 'utf8'));
  } catch {
    return {};
  }
}

/** Valeurs des secrets remplacées par {{nom}}. */
export function hideSecrets(text: string, secrets: Record<string, string>): string {
  let out = text;
  for (const [name, value] of Object.entries(secrets)) if (value && value.length >= 4) out = out.split(value).join(`{{${name}}}`);
  return out;
}

const connectionErrors: Record<string, string> = {
  ECONNREFUSED: 'net::ERR_CONNECTION_REFUSED',
  ECONNRESET: 'net::ERR_CONNECTION_RESET',
  UND_ERR_SOCKET: 'net::ERR_CONNECTION_CLOSED',
  EPIPE: 'net::ERR_CONNECTION_CLOSED',
};

export function requestBody(r: HttpAction['request']): { body?: string; type?: string } {
  if (r.json !== undefined) return { body: JSON.stringify(r.json), type: 'application/json' };
  if (r.form) return { body: new URLSearchParams(r.form).toString(), type: 'application/x-www-form-urlencoded' };
  if (r.body !== undefined) return { body: r.body, ...(r.bodyType === 'json' ? { type: 'application/json' } : {}) };
  return {};
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export class HttpClient implements Runner {
  readonly kind = 'http';
  private last: HttpExchange | null = null;
  /** Cookies reçus, renvoyés aux entrées suivantes. */
  private jar = new Map<string, string>();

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
    const { contract, pool, server, actionTimeoutMs = 5000, onTrace } = options;
    const action = options.action as HttpAction;
    const vars = { ...(options.variables ?? {}) };
    const secrets = loadSecrets(contract);
    const traceId = hex(16);
    onTrace?.(traceId);
    const actionSpanId = hex(8);
    const clientSpanId = hex(8);
    const holder = {};
    await server.hold(holder);
    const unknown = new Set<string>();
    const fillIn = (text: string) =>
      text.replace(/\$\{([A-Za-z0-9_]+)\}/g, (m, n) => {
        if (n in secrets) return secrets[n];
        if (n in vars) return vars[n];
        unknown.add(n);
        return m;
      });
    const r = action.request;
    const path = fillIn(r.path);
    const { body: rawBody, type } = requestBody(r.form ? { ...r, form: Object.fromEntries(Object.entries(r.form).map(([k, v]) => [k, fillIn(v)])) } : r);
    const body = rawBody === undefined ? undefined : r.form ? rawBody : fillIn(rawBody);
    const given = Object.fromEntries(Object.entries(r.headers ?? {}).map(([k, v]) => [k, fillIn(v)]));
    const cookies = new Map([...this.jar, ...Object.entries(r.cookies ?? {}).map(([k, v]) => [k, fillIn(v)] as [string, string])]);
    const givenCookie = Object.keys(given).find((k) => k.toLowerCase() === 'cookie');
    const jarText = [...cookies].map(([k, v]) => `${k}=${v}`).join('; ');
    const headers: Record<string, string> = {
      ...(type ? { 'content-type': type } : {}),
      ...(cookies.size && !givenCookie ? { cookie: jarText } : {}),
      ...given,
      ...(cookies.size && givenCookie ? { [givenCookie]: `${given[givenCookie]}; ${jarText}` } : {}),
      traceparent: `00-${traceId}-${clientSpanId}-01`,
    };
    const startedAt = new Date();
    const t0 = performance.now();
    let error: string | null = null;
    let failure: string | undefined;
    let status = 0;
    let kept: Record<string, string> = {};
    let parsed: unknown = '';
    let captured: Variables = {};
    let failed: CheckResult[] | undefined;
    let attempts = 0;
    const tries = 1 + (action.retry?.count ?? 0);
    if (unknown.size) error = `variable inconnue : ${[...unknown].map((n) => `{{${n}}}`).join(', ')}`;
    while (!error && attempts < tries) {
      attempts++;
      error = null;
      captured = {};
      try {
        const res = await fetch(contract.baseUrl + path, {
          method: r.method,
          headers,
          body,
          redirect: 'manual',
          signal: AbortSignal.timeout(Math.max(actionTimeoutMs, 1000)),
        });
        status = res.status;
        const text = hideSecrets(await res.text(), secrets);
        const setCookies = res.headers.getSetCookie();
        for (const c of setCookies) {
          const [pair] = c.split(';');
          const at = pair.indexOf('=');
          if (at > 0) this.jar.set(pair.slice(0, at).trim(), pair.slice(at + 1).trim());
        }
        const wanted = new Set([...keptHeaders, ...Object.values(action.capture ?? {}).flatMap((c) => ('header' in c ? [c.header.toLowerCase()] : 'query' in c && /^header\s/.test(c.query) ? [/"(.*)"/.exec(c.query)?.[1]?.toLowerCase() ?? ''] : []))]);
        kept = Object.fromEntries([...res.headers].filter(([k]) => wanted.has(k)).map(([k, v]) => [k, hideSecrets(v, secrets)]));
        parsed = text;
        let json: unknown = undefined;
        if (/json/.test(res.headers.get('content-type') ?? '') && text) {
          try {
            json = parsed = JSON.parse(text);
          } catch {}
        }
        const response: Response = { status, headers: [...res.headers], setCookies, text, json };
        for (const [name, from] of Object.entries(action.capture ?? {})) {
          const value = captureValue(from, response, vars);
          if (value === undefined || value === null) {
            error = `capture ${name} : ${captureText(from)} absent de la réponse`;
            break;
          }
          captured[name] = hideSecrets(typeof value === 'object' ? JSON.stringify(value) : String(value), secrets);
        }
        if (action.asserts) {
          const scope = { ...vars, ...captured };
          failed = action.asserts.map((a) => check(a, response, scope)).filter((c) => !c.ok);
        }
        const settled = !error && (action.status === undefined || action.status === status) && !failed?.length;
        if (settled || attempts >= tries) break;
      } catch (e) {
        const code = (e as any)?.cause?.code as string | undefined;
        failure = code && connectionErrors[code] ? connectionErrors[code] : (e as Error).name === 'TimeoutError' ? 'délai dépassé' : String((e as Error).message);
        error = `${r.method} ${r.path} : ${failure}`;
        break;
      }
      error = null;
      await sleep(action.retry!.intervalMs);
    }
    const durationMs = Math.round(performance.now() - t0);
    const hidden = options.hidden ?? {};
    const shownPath = hideSecrets(hideSecrets(path, secrets), hidden);
    const exchange: HttpExchange = {
      method: r.method,
      path: shownPath,
      status,
      headers: kept,
      body: parsed,
      captured,
      ...(failed ? { failed } : {}),
      ...(attempts > 1 ? { attempts } : {}),
    };
    this.last = exchange;
    const network: NetworkEntry[] = [{ method: r.method, path: shownPath, status, type: 'fetch', durationMs, ...(failure ? { failure } : {}) }];
    const expected = failure ? Math.max(0, attempts - 1) : attempts;
    const received = await waitForServerSpans(pool, traceId, expected).catch(() => 0);
    const serverScripts = await server.release(holder, (url) => Boolean(urlToSource(contract, url)));
    const warnings = received < expected ? [`traces serveur : ${received} reçue(s) sur ${expected} requête(s) vers l'application après 2 s`] : [];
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
        attributes: hideIn({ action, error }, hidden),
      },
      {
        trace_id: traceId,
        span_id: clientSpanId,
        parent_span_id: actionSpanId,
        source: 'bench',
        service: 'continuous-test-bench',
        name: `${r.method} ${r.path}`,
        kind: 3,
        start_ns: String(startNs),
        end_ns: String(endNs),
        status_code: failure || status >= 500 ? 2 : 1,
        attributes: { 'http.request.method': r.method, 'url.path': r.path, 'http.response.status_code': status },
      },
    ]);
    if (!failure && !Object.values(coverage).some((c) => c.side === 'server')) warnings.push('couverture serveur absente : inspecteur non joint');
    const measures: Measures = { url: contract.baseUrl + shownPath, aria: [], text: [], network, console: [], pageHeight: 0, durationMs, http: exchange };
    return { action, outcome: error ? 'failed' : 'done', error, measures, coverage, traceId, startedAt, durationMs, warnings };
  }
}

/**
 * Variables sensibles d'un parcours HTTP : captures d'un pas dont la requête porte un secret, variables employées dans
 * un en-tête d'autorisation. Leur valeur se masque comme celle d'un secret dans ce que le banc écrit et montre.
 */
export function sensitiveNames(actions: unknown[], secrets: Record<string, string>): string[] {
  const names = new Set<string>();
  const uses = (text: string) => [...text.matchAll(/\$\{([A-Za-z0-9_]+)\}/g)].map((m) => m[1]);
  for (const a of actions as HttpAction[]) {
    if (!a || typeof a !== 'object' || !('request' in a)) continue;
    const r = a.request;
    const sent = JSON.stringify([r.path, r.headers ?? {}, r.body ?? '', r.json ?? null, r.form ?? {}, r.cookies ?? {}]);
    if (uses(sent).some((n) => n in secrets)) for (const name of Object.keys(a.capture ?? {})) names.add(name);
    for (const [k, v] of Object.entries(r.headers ?? {})) if (/^(proxy-)?authorization$/i.test(k)) for (const n of uses(v)) if (!(n in secrets)) names.add(n);
  }
  return [...names];
}

/** Valeurs à masquer : celles des variables sensibles connues. */
export const hiddenValues = (names: string[], values: Record<string, string>) =>
  Object.fromEntries(names.filter((n) => values[n]).map((n) => [n, values[n]]));

/** Valeur JSON dont chaque valeur masquée est remplacée par {{nom}}. */
export function hideIn<T>(value: T, hidden: Record<string, string>): T {
  if (value === undefined || !Object.values(hidden).some((v) => v && v.length >= 4)) return value;
  return JSON.parse(hideSecrets(JSON.stringify(value), Object.fromEntries(Object.entries(hidden).map(([k, v]) => [k, JSON.stringify(v).slice(1, -1)]))));
}
