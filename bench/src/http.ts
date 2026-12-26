import type { HttpExchange, Measures, NetworkEntry, Variables } from './compare.ts';
import type { Contract } from './config.ts';
import type { Runner, StepOptions, StepResult } from './driver.ts';
import { aliasMax, binaryBody, binaryText, captureText, captureValue, check, isBinary, type BinaryBody, type CheckResult, type HurlCapture, type HurlEntry, type Response } from './hurl.ts';
import type { TakenCoverage } from './inspector.ts';
import { insertSpans } from './otlp.ts';
import { readSecrets } from './settings/secrets.ts';
import { urlToSource } from './sources.ts';
import { hrNs } from './clock.ts';
import {
  defaultSpanWaitMs,
  hasRemoteCoverageCollector,
  hex,
  mapCoverage,
  mergeStepCoverage,
  resolveRemoteCoverage,
  settleTrace,
  takeRemoteCoverage,
  trackTrace,
  waitForRemoteCoverage,
  waitForServerSpans,
} from './step-trace.ts';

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
        bodyType: { enum: ['json', 'text', 'hex', 'base64'] },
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
    as: { type: 'string', pattern: '^[a-z0-9][a-z0-9-]*$' },
  },
  additionalProperties: false,
} as const;

export const hurlVocabulary =
  'parcours HTTP : hurl, un texte à la syntaxe de Hurl (hurl.dev), adresses absolues sur l\'origine du projet ; chaque requête précédée de son alias en commentaire (# Créer un livre, 40 caractères au plus) ; ' +
  'variables {{nom}} ; [Captures] nom: jsonpath "$.id" | header "Location" | cookie "sid" | regex "n°(\\d+)" ; [Asserts] (réponse binaire : bytes startsWith hex,255044462d; · bytes count == n · sha256 == hex,…;) ; [Options] retry: 10, retry-interval: 500ms ; ' +
  'une valeur ignorée : # jsonpath "$.x" ignorée : raison';

export function describeHttpAction(action: HttpAction): string {
  return `${action.alias} (${action.request.method} ${action.request.path})${action.as ? ` · compte ${action.as}` : ''}`;
}

/** Secrets du projet par readSecrets : le fichier que nomme son contrat, puis CTB_SECRET_<nom> ; fichier fautif : SettingsError. */
export function loadSecrets(contract: Contract): Record<string, string> {
  return readSecrets(contract).values;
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

type JarCookie = { name: string; value: string; path: string; created: number };

/**
 * Pot à cookies d'un parcours HTTP, réglé sur celui de hurl 8 : un cookie se range par nom et chemin ; Max-Age nul ou
 * négatif, ou Expires passée, le retire ; il part vers les adresses que couvre son chemin ; ordre de curl : chemin, puis nom le plus long, puis le plus récent.
 */
export class CookieJar {
  private cookies = new Map<string, JarCookie>();
  private made = 0;

  receive(setCookie: string, requestPath: string): void {
    const [pair, ...attributes] = setCookie.split(';');
    const at = pair.indexOf('=');
    if (at <= 0) return;
    const name = pair.slice(0, at).trim();
    const value = pair.slice(at + 1).trim();
    let path = '';
    let maxAge: number | undefined;
    let expires: number | undefined;
    for (const attribute of attributes) {
      const eq = attribute.indexOf('=');
      const key = (eq < 0 ? attribute : attribute.slice(0, eq)).trim().toLowerCase();
      const v = eq < 0 ? '' : attribute.slice(eq + 1).trim();
      if (key === 'path' && v.startsWith('/')) path = v;
      else if (key === 'max-age' && /^-?\d+$/.test(v)) maxAge = Number(v);
      else if (key === 'expires' && !Number.isNaN(Date.parse(v))) expires = Date.parse(v);
    }
    if (!path) {
      const dir = requestPath.slice(0, requestPath.lastIndexOf('/'));
      path = requestPath.startsWith('/') && dir ? dir : '/';
    }
    const key = `${path}\t${name}`;
    const expired = maxAge !== undefined ? maxAge <= 0 : expires !== undefined && expires <= Date.now();
    if (expired) this.cookies.delete(key);
    else this.cookies.set(key, { name, value, path, created: this.cookies.get(key)?.created ?? ++this.made });
  }

  /** Cookies dus à une adresse de ce chemin, « nom=valeur » dans l'ordre d'envoi. */
  for(requestPath: string): string[] {
    const covers = (path: string) => requestPath === path || (requestPath.startsWith(path) && (path.endsWith('/') || requestPath[path.length] === '/'));
    return [...this.cookies.values()]
      .filter((c) => covers(c.path))
      .sort((a, b) => b.path.length - a.path.length || b.name.length - a.name.length || b.created - a.created)
      .map((c) => `${c.name}=${c.value}`);
  }
}

/**
 * En-tête Cookie envoyé comme par hurl 8 : les cookies du pot, puis ceux de [Cookies] ; un en-tête Cookie écrit dans
 * la requête suit ces cookies et, comme chez hurl, la section [Cookies] est alors laissée de côté.
 */
export function cookieHeader(fromJar: string[], section: Record<string, string>, written: string | undefined): string | undefined {
  const sent = written === undefined ? [...fromJar, ...Object.entries(section).map(([k, v]) => `${k}=${v}`)] : [...fromJar, written];
  return sent.length ? sent.join('; ') : undefined;
}

export class HttpClient implements Runner {
  readonly kind = 'http';
  private last: HttpExchange | null = null;
  /** Cookies reçus, renvoyés aux entrées suivantes. */
  private jar = new CookieJar();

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
    const traceId = trackTrace(hex(16));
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
    const octets = r.bodyType === 'hex' || r.bodyType === 'base64';
    const body = rawBody === undefined ? undefined : octets ? Buffer.from(rawBody, r.bodyType as 'hex' | 'base64') : r.form ? rawBody : fillIn(rawBody);
    const given = Object.fromEntries(Object.entries(r.headers ?? {}).map(([k, v]) => [k, fillIn(v)]));
    const requestPath = new URL(contract.baseUrl + path).pathname;
    const givenCookie = Object.keys(given).find((k) => k.toLowerCase() === 'cookie');
    const { [givenCookie ?? '']: written, ...others } = given;
    const cookie = cookieHeader(
      this.jar.for(requestPath),
      Object.fromEntries(Object.entries(r.cookies ?? {}).map(([k, v]) => [k, fillIn(v)])),
      givenCookie ? written : undefined,
    );
    const headers: Record<string, string> = {
      ...(type ? { 'content-type': type } : {}),
      ...(givenCookie ? others : given),
      ...(cookie !== undefined ? { cookie } : {}),
      traceparent: `00-${traceId}-${clientSpanId}-01`,
    };
    const startedAt = new Date();
    const t0 = performance.now();
    let error: string | null = null;
    let failure: string | undefined;
    let status = 0;
    let kept: Record<string, string> = {};
    let parsed: unknown = '';
    let binary: BinaryBody | undefined;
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
        const bytes = Buffer.from(await res.arrayBuffer());
        const contentType = res.headers.get('content-type') ?? '';
        binary = isBinary(contentType, bytes) ? binaryBody(contentType.split(';')[0].trim(), bytes) : undefined;
        const text = binary ? '' : hideSecrets(bytes.toString('utf8'), secrets);
        const setCookies = res.headers.getSetCookie();
        for (const c of setCookies) this.jar.receive(c, requestPath);
        const wanted = new Set([...keptHeaders, ...Object.values(action.capture ?? {}).flatMap((c) => ('header' in c ? [c.header.toLowerCase()] : 'query' in c && /^header\s/.test(c.query) ? [/"(.*)"/.exec(c.query)?.[1]?.toLowerCase() ?? ''] : []))]);
        kept = Object.fromEntries([...res.headers].filter(([k]) => wanted.has(k)).map(([k, v]) => [k, hideSecrets(v, secrets)]));
        parsed = binary ? binaryText(binary) : text;
        let json: unknown = undefined;
        if (!binary && /json/.test(contentType) && text) {
          try {
            json = JSON.parse(text);
            // Une valeur que la base ne range pas (\u0000, demi-paire isolée) : le corps se garde en texte.
            parsed = jsonbSafe(json) ? json : text;
          } catch {}
        }
        const response: Response = { status, headers: [...res.headers], setCookies, text, json, bytes, ...(binary ? { binary } : {}) };
        for (const [name, from] of Object.entries(action.capture ?? {})) {
          const value = captureValue(from, response, vars);
          if (value === undefined || value === null) {
            error = `capture ${name} : ${captureText(from)} absent de la réponse ; ${receivedText(status, parsed)}`;
            break;
          }
          captured[name] = hideSecrets(Buffer.isBuffer(value) ? value.toString('hex') : typeof value === 'object' ? JSON.stringify(value) : String(value), secrets);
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
    const t1 = performance.now();
    const durationMs = Math.round(t1 - t0);
    const hidden = options.hidden ?? {};
    const shownPath = hideSecrets(hideSecrets(path, secrets), hidden);
    if (error) error = withoutNul(error);
    const exchange: HttpExchange = withoutNul({
      method: r.method,
      path: shownPath,
      status,
      headers: kept,
      body: parsed,
      ...(binary ? { binary } : {}),
      captured,
      ...(failed ? { failed } : {}),
      ...(attempts > 1 ? { attempts } : {}),
    });
    this.last = exchange;
    const network: NetworkEntry[] = [{ method: r.method, path: shownPath, status, type: 'fetch', durationMs, ...(failure ? { failure } : {}) }];
    // Une route du banc (/__ctb/…, bouchons compris) n'émet pas de trace serveur, ni un projet qui n'en déclare pas : aucune n'est attendue.
    const internal = /^\/__ctb\//.test(new URL(path, contract.baseUrl).pathname);
    const expected = internal || !contract.traces ? 0 : failure ? Math.max(0, attempts - 1) : attempts;
    const spanWaitMs = defaultSpanWaitMs(contract.baseUrl);
    const received = await waitForServerSpans(pool, traceId, expected, spanWaitMs).catch(() => 0);
    if (!failure && expected > 0 && hasRemoteCoverageCollector()) {
      await waitForRemoteCoverage(traceId).catch(() => 0);
    }
    const serverScripts = await server.release(holder, (url) => Boolean(urlToSource(contract, url)));
    const warnings = received < expected ? [`traces serveur : ${received} reçue(s) sur ${expected} requête(s) vers l'application après ${spanWaitMs} ms`] : [];
    const localCoverage = await mapCoverage(pool, contract, serverScripts);
    const remoteCoverage = await resolveRemoteCoverage(pool, contract, takeRemoteCoverage(traceId));
    const coverage = mergeStepCoverage(localCoverage, remoteCoverage);
    const startNs = hrNs(t0);
    const endNs = hrNs(t1);
    await insertSpans(pool, [
      {
        trace_id: traceId,
        span_id: actionSpanId,
        parent_span_id: null,
        source: 'bench',
        service: 'continuous-test-bench',
        name: action.as ? `${action.alias} · compte ${action.as}` : action.alias,
        kind: 1,
        start_ns: String(startNs),
        end_ns: String(endNs),
        status_code: error ? 2 : 1,
        // Pas joué sous un autre compte que celui du parcours : le compte, attribut OpenTelemetry de l'utilisateur final.
        attributes: hideIn({ action, error, ...(action.as ? { 'enduser.id': action.as } : {}) }, hidden),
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
    settleTrace(traceId);
    const serverCoverageExpected = contract.coverage === undefined || Boolean(contract.coverage.server) || hasRemoteCoverageCollector();
    // Une route du banc (/__ctb/…) n'est pas du code du produit : sans couverture serveur, rien ne manque.
    if (!failure && !internal && serverCoverageExpected && !Object.values(coverage).some((c) => c.side === 'server')) {
      warnings.push(
        `couverture serveur absente : ${(serverScripts as TakenCoverage).missed ?? (hasRemoteCoverageCollector() ? 'aucune donnée reçue pour cette trace' : 'inspecteur non joint')}`,
      );
    }
    const measures: Measures = { url: contract.baseUrl + shownPath, aria: [], text: [], network, console: [], pageHeight: 0, durationMs, http: exchange };
    return { action, outcome: error ? 'failed' : 'done', error, measures, coverage, traceId, startedAt, durationMs, warnings };
  }
}

/** Échappement JSON que jsonb refuse : \u0000, ou une demi-paire de substitution isolée. */
const jsonbRefused = /(?<!\\)(?:\\\\)*\\u(?:0000|d[89a-f][0-9a-f]{2})/i;

/** Valeur JSON que PostgreSQL range en jsonb. */
export function jsonbSafe(value: unknown): boolean {
  return !jsonbRefused.test(JSON.stringify(value) ?? '');
}

/** Valeur dont chaque caractère nul ou demi-paire isolée, que PostgreSQL refuse en texte comme en jsonb, devient U+FFFD. */
export function withoutNul<T>(value: T): T {
  if (typeof value === 'string') return value.toWellFormed().replace(/\u0000/g, '\uFFFD') as T;
  if (Array.isArray(value)) return value.map(withoutNul) as T;
  if (value && typeof value === 'object' && !Buffer.isBuffer(value)) return Object.fromEntries(Object.entries(value).map(([k, v]) => [withoutNul(k), withoutNul(v)])) as T;
  return value;
}

/** Taille du début de corps reçu cité dans un échec de capture ou d'assertion. */
export const receivedBodyMax = 300;

/** Réponse reçue en clair pour un échec de pas : statut et début du corps, borné. */
export function receivedText(status: number, body: unknown): string {
  const text = typeof body === 'string' ? body : JSON.stringify(body) ?? '';
  const flat = text.replace(/\s+/g, ' ').trim();
  const shown = [...flat].length > receivedBodyMax ? `${[...flat].slice(0, receivedBodyMax).join('')}…` : flat;
  return `reçu HTTP ${status}, corps ${shown ? `« ${shown} »` : 'vide'}`;
}

/** Noms d'accréditation entiers, comparés sans casse ni séparateur (access_token, X-Api-Key, connect.sid). */
const credentialNames = new Set([
  'token', 'jwt', 'bearer', 'secret', 'password', 'passwd', 'pwd', 'passphrase', 'apikey', 'accesskey', 'secretkey', 'privatekey',
  'sid', 'sessid', 'phpsessid', 'jsessionid', 'connectsid', 'session', 'sessionid', 'auth', 'authorization', 'credential', 'credentials',
  'signature', 'sig', 'otp', 'cookie', 'setcookie',
]);
const credentialEndings = ['token', 'secret', 'password', 'apikey', 'sessionid'];

/** Le nom désigne une accréditation : nom entier de la liste, ou nom qui finit par token, secret, password, apikey, sessionid. */
export function isCredentialName(name: string): boolean {
  const n = name.toLowerCase().replace(/[^a-z0-9]/g, '');
  return Boolean(n) && (credentialNames.has(n) || credentialEndings.some((e) => n.endsWith(e)));
}

/** La source d'une capture rend un jeton : cookie, en-tête ou dernière clé d'un chemin JSON nommés comme une accréditation. */
function credentialSource(c: HttpCapture): boolean {
  const text = 'query' in c ? c.query : 'json' in c ? `jsonpath "${c.json}"` : `header "${c.header}"`;
  const kind = /^\s*(\w+)/.exec(text)?.[1] ?? '';
  const arg = /"((?:[^"\\]|\\.)*)"/.exec(text)?.[1] ?? '';
  if (kind === 'cookie') return true;
  if (kind === 'header') return isCredentialName(arg);
  if (kind === 'jsonpath') {
    const last = /([A-Za-z0-9_-]+)['"\]]*\s*$/.exec(arg.replace(/\\"/g, '"'))?.[1];
    return Boolean(last && isCredentialName(last));
  }
  return false;
}

const decoded = (text: string) => {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
};

/** Variables employées comme accréditation dans une requête : en-tête, cookie, paramètre d'adresse, champ ou clé JSON nommés comme une accréditation. */
function credentialUses(r: HttpAction['request']): string[] {
  const uses = (text: string) => [...text.matchAll(/\$\{([A-Za-z0-9_]+)\}/g)].map((m) => m[1]);
  const out: string[] = [];
  for (const [k, v] of Object.entries(r.headers ?? {})) if (isCredentialName(k)) out.push(...uses(v));
  for (const v of Object.values(r.cookies ?? {})) out.push(...uses(v));
  for (const [k, v] of Object.entries(r.form ?? {})) if (isCredentialName(k)) out.push(...uses(v));
  const pairs = (text: string) => {
    for (const m of text.matchAll(/(?:^|[?&])([^=&?#]+)=([^&#]*)/g)) if (isCredentialName(decoded(m[1]))) out.push(...uses(m[2]));
  };
  pairs(r.path.includes('?') ? r.path.slice(r.path.indexOf('?')) : '');
  const keyed = (text: string) => {
    for (const m of text.matchAll(/"([^"]+)"\s*:\s*"([^"]*)"/g)) if (isCredentialName(m[1])) out.push(...uses(m[2]));
  };
  if (r.json !== undefined) keyed(JSON.stringify(r.json));
  if (r.body !== undefined) {
    keyed(r.body);
    if (r.bodyType !== 'json') pairs(r.body);
  }
  return out;
}

/**
 * Variables sensibles d'un parcours HTTP : captures d'un pas dont la requête porte un secret ; variables employées dans
 * un en-tête d'autorisation ou comme accréditation ailleurs (cookie, paramètre d'adresse, champ, clé JSON) ; captures
 * dont le nom ou la source désigne un jeton. Leur valeur se masque comme celle d'un secret dans ce que le banc écrit et montre.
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
    for (const n of credentialUses(r)) if (!(n in secrets)) names.add(n);
    for (const [name, from] of Object.entries(a.capture ?? {})) if (isCredentialName(name) || credentialSource(from)) names.add(name);
  }
  return [...names];
}

/** Valeur de forme JWT : trois segments base64url, le premier un en-tête JSON. */
const jwtShape = /^eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*$/;

/** Valeurs à masquer : celles des variables sensibles connues, et toute valeur de forme JWT. */
export const hiddenValues = (names: string[], values: Record<string, string>) =>
  Object.fromEntries(Object.entries(values).filter(([n, v]) => v && (names.includes(n) || (typeof v === 'string' && jwtShape.test(v)))));

/** Valeur JSON dont chaque valeur masquée est remplacée par {{nom}}. */
export function hideIn<T>(value: T, hidden: Record<string, string>): T {
  if (value === undefined || !Object.values(hidden).some((v) => v && v.length >= 4)) return value;
  return JSON.parse(hideSecrets(JSON.stringify(value), Object.fromEntries(Object.entries(hidden).map(([k, v]) => [k, JSON.stringify(v).slice(1, -1)]))));
}
