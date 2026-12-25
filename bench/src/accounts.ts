import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { browserLogin, describeBrowserAction, type BrowserAction, type SessionCookie } from './browser.ts';
import { ajv, BenchError } from './common.ts';
import { drawsOnGpu, initScriptsOf } from './config.ts';
import { browserInputSchema, type DriverKind } from './driver.ts';
import { hideSecrets, loadSecrets, requestBody, type HttpAction } from './http.ts';
import { captureValue, check, HurlError, parseHurl, portableHurl, type Response } from './hurl.ts';
import type { Project } from './project.ts';
import { event } from './state.ts';
import { hex, trackTrace } from './step-trace.ts';

/**
 * Comptes d'un projet : le fichier que nomme `accounts` dans son contrat, {"nom": façon d'obtenir la session}. Le banc
 * obtient la session d'un compte avant le premier pas d'un parcours, la garde en mémoire jusqu'à son expiration, la
 * renouvelle, et l'injecte : variables {{account_token}} et {{account_cookie}} d'un pas HTTP, cookies du navigateur.
 */

export type OAuth = {
  token?: string;
  issuer?: string;
  grant: 'client_credentials' | 'password';
  client: string;
  secret?: string;
  user?: string;
  password?: string;
  scope?: string;
};

export type Account = { oauth?: OAuth; token?: string; hurl?: string; browser?: BrowserAction[]; header?: string };
export type Accounts = Record<string, Account>;

export type AccountSession = {
  account: string;
  method: 'oauth' | 'token' | 'hurl' | 'browser' | 'anonyme';
  token?: string;
  cookies: SessionCookie[];
  /** En-tête qui porte le jeton. */
  header: string;
  /** Fin de validité en ms ; null : sans expiration connue. */
  expiresAt: number | null;
  /** Processus de l'application qui a délivré la session, quand la connexion passe par son origine. */
  pid: number | null;
  obtainedAt: number;
};

/** Variables qu'un compte fournit à un parcours HTTP. */
export const accountVariableNames = ['account_token', 'account_cookie'] as const;

const accountName = /^[a-z0-9][a-z0-9-]*$/;
const headerName = /^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/;
const methods = ['oauth', 'token', 'hurl', 'browser'] as const;
const oauthKeys = ['token', 'issuer', 'grant', 'client', 'secret', 'user', 'password', 'scope'];
const validateBrowser = ajv.compile(browserInputSchema);

/** Fichier des comptes d'un projet, chemin relatif au dossier du projet (bench/accounts.json). */
const shownFile = (b: Pick<Project, 'contract'>) => path.relative(b.contract.dir, b.contract.accounts!).split(path.sep).join('/');

/** Configuration des comptes vérifiée ; lève BenchError avec le compte et la raison. */
export function parseAccounts(raw: unknown, dir: string, file = 'comptes'): Accounts {
  const fail = (m: string): never => {
    throw new BenchError(`${file} : ${m}`);
  };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) fail('objet {"nom": façon} attendu.');
  const out: Accounts = {};
  for (const [name, spec] of Object.entries(raw as Record<string, unknown>)) {
    if (name === '$schema' && typeof spec === 'string') continue;
    if (name === 'version' && typeof spec === 'number') {
      if (spec !== 1) fail(`version ${spec} non prise en charge ; version 1 attendue.`);
      continue;
    }
    const at = (m: string) => fail(`${name} : ${m}`);
    if (!accountName.test(name)) fail(`nom de compte invalide : ${name} (minuscules, chiffres, tirets).`);
    if (!spec || typeof spec !== 'object' || Array.isArray(spec)) at('objet attendu.');
    const s = spec as Record<string, unknown>;
    const unknown = Object.keys(s).filter((k) => !(methods as readonly string[]).includes(k) && k !== 'header');
    if (unknown.length) at(`clé inconnue ${unknown.join(', ')} ; clés admises : ${methods.join(', ')}, header.`);
    const used = methods.filter((m) => m in s);
    if (used.length > 1) at(`une seule façon, ${used.join(' et ')} données.`);
    if (s.header !== undefined && (typeof s.header !== 'string' || !headerName.test(s.header))) at('header : nom d\'en-tête attendu.');
    if (s.header !== undefined && (used[0] === 'browser' || !used.length)) at('header sans jeton.');
    if ('token' in s && (typeof s.token !== 'string' || !s.token)) at('token : texte attendu, {{secret}} de préférence.');
    if ('hurl' in s) {
      if (typeof s.hurl !== 'string' || !s.hurl.endsWith('.hurl')) at('hurl : chemin d\'un fichier .hurl attendu.');
      const rel = path.posix.normalize(String(s.hurl));
      if (rel.startsWith('..') || path.isAbsolute(rel)) at(`hurl : chemin hors du dossier du projet : ${s.hurl}.`);
      const abs = path.join(dir, rel);
      if (!fs.existsSync(abs)) at(`hurl : fichier absent : ${rel}.`);
      try {
        parseHurl(fs.readFileSync(abs, 'utf8'), 'http://127.0.0.1', true);
      } catch (e) {
        if (e instanceof HurlError) at(`${rel}, ${e.message}`);
        throw e;
      }
    }
    if ('browser' in s) {
      if (!Array.isArray(s.browser) || !s.browser.length) at('browser : liste d\'actions attendue.');
      for (const [i, a] of (s.browser as unknown[]).entries()) if (!validateBrowser(a)) at(`browser, action ${i + 1} : action de navigateur attendue (goto, click, fill, select, press).`);
    }
    if ('oauth' in s) {
      const o = s.oauth as Record<string, unknown>;
      if (!o || typeof o !== 'object' || Array.isArray(o)) at('oauth : objet attendu.');
      const extra = Object.keys(o).filter((k) => !oauthKeys.includes(k));
      if (extra.length) at(`oauth : clé inconnue ${extra.join(', ')} ; clés admises : ${oauthKeys.join(', ')}.`);
      if ((o.token === undefined) === (o.issuer === undefined)) at('oauth : token (adresse du jeton) ou issuer (découverte OpenID), l\'un des deux.');
      for (const k of ['token', 'issuer'] as const) if (o[k] !== undefined && !/^https?:\/\/\S+$/.test(String(o[k]))) at(`oauth : ${k} : adresse http(s) attendue.`);
      if (o.grant !== 'client_credentials' && o.grant !== 'password') at('oauth : grant attendu, client_credentials ou password.');
      if (typeof o.client !== 'string' || !o.client) at('oauth : client attendu.');
      if (o.grant === 'password' && (typeof o.user !== 'string' || typeof o.password !== 'string')) at('oauth : user et password attendus pour le grant password.');
      for (const k of ['secret', 'scope', 'user', 'password'] as const) if (o[k] !== undefined && typeof o[k] !== 'string') at(`oauth : ${k} : texte attendu.`);
    }
    out[name] = s as Account;
  }
  return out;
}

/** Comptes déclarés par le projet, relus à chaque appel ; aucun sans fichier nommé. */
export function loadAccounts(b: Pick<Project, 'contract'>): Accounts {
  if (!b.contract.accounts) return {};
  const file = shownFile(b);
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(b.contract.accounts, 'utf8'));
  } catch (e) {
    throw new BenchError(`${file} : ${(e as NodeJS.ErrnoException).code === 'ENOENT' ? 'fichier absent' : `JSON invalide : ${(e as Error).message}`}.`);
  }
  return parseAccounts(raw, b.contract.dir, file);
}

/** Compte d'un nom, déclaré par le projet ; refus avec les comptes déclarés. */
export function accountOf(b: Pick<Project, 'contract'>, name: string): Account {
  const accounts = loadAccounts(b);
  if (!(name in accounts)) {
    const names = Object.keys(accounts);
    throw new BenchError(`Compte inconnu : ${name}. ${names.length ? `Comptes du projet : ${names.join(', ')}.` : 'Le projet ne déclare aucun compte (accounts dans son contrat).'}`);
  }
  return accounts[name];
}

/** Nom du couple parcours et compte : notes-suppression@lecteur ; le parcours seul sans compte. */
export const coupleName = (journey: string, account?: string | null) => (account ? `${journey}@${account}` : journey);

/** Parcours et compte d'un nom de couple. */
export function splitCouple(name: string): { journey: string; account: string | null } {
  const at = name.indexOf('@');
  return at < 0 ? { journey: name, account: null } : { journey: name.slice(0, at), account: name.slice(at + 1) };
}

/** Erreur de connexion d'un compte : panne du fournisseur ou refus ; l'exécution se termine en erreur, sans écart. */
export class AccountError extends BenchError {
  name = 'AccountError';
}

const fillSecrets = (text: string, secrets: Record<string, string>) =>
  text.replace(/\{\{\s*([A-Za-z0-9_]+)\s*\}\}/g, (_m, n) => {
    if (!(n in secrets)) throw new Error(`secret inconnu : {{${n}}}`);
    return secrets[n];
  });

const fetchError = (url: string, e: unknown) => {
  const code = (e as any)?.cause?.code as string | undefined;
  return `fournisseur injoignable (${url}) : ${code ?? ((e as Error).name === 'TimeoutError' ? 'délai dépassé' : (e as Error).message)}`;
};

type Connection = { traceId: string; origins: Set<string> };

async function connectionFetch(connection: Connection, url: string | URL, init: RequestInit) {
  connection.origins.add(new URL(url).origin);
  const headers = new Headers(init.headers);
  headers.set('traceparent', `00-${connection.traceId}-${hex(8)}-01`);
  const res = await fetch(url, { ...init, headers });
  if (res.url) connection.origins.add(new URL(res.url).origin);
  return res;
}

async function oauthLogin(o: OAuth, secrets: Record<string, string>, connection: Connection): Promise<{ token: string; expiresAt: number | null }> {
  const v = (s: string | undefined) => (s === undefined ? undefined : fillSecrets(s, secrets));
  let endpoint = o.token;
  if (!endpoint) {
    const discovery = `${o.issuer!.replace(/\/+$/, '')}/.well-known/openid-configuration`;
    let doc: any;
    try {
      const res = await connectionFetch(connection, discovery, { signal: AbortSignal.timeout(5000) });
      if (!res.ok) throw new Error(`découverte OpenID : HTTP ${res.status} (${discovery})`);
      doc = await res.json();
    } catch (e) {
      if (/^découverte/.test((e as Error).message)) throw e;
      throw new Error(fetchError(discovery, e));
    }
    endpoint = doc?.token_endpoint;
    if (typeof endpoint !== 'string') throw new Error(`découverte OpenID sans token_endpoint (${discovery})`);
  }
  const form = new URLSearchParams({ grant_type: o.grant });
  if (o.scope) form.set('scope', o.scope);
  if (o.grant === 'password') {
    form.set('username', v(o.user)!);
    form.set('password', v(o.password)!);
  }
  const headers: Record<string, string> = { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' };
  const secret = v(o.secret);
  if (secret !== undefined) headers.authorization = `Basic ${Buffer.from(`${encodeURIComponent(o.client)}:${encodeURIComponent(secret)}`).toString('base64')}`;
  else form.set('client_id', o.client);
  let res: globalThis.Response;
  try {
    res = await connectionFetch(connection, endpoint, { method: 'POST', headers, body: form.toString(), signal: AbortSignal.timeout(5000) });
  } catch (e) {
    throw new Error(fetchError(endpoint, e));
  }
  const text = await res.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {}
  if (!res.ok) throw new Error(`connexion refusée : HTTP ${res.status}${json?.error ? ` ${json.error}` : ''}${json?.error_description ? ` (${json.error_description})` : ''}`);
  if (typeof json?.access_token !== 'string') throw new Error(`réponse du fournisseur sans access_token (HTTP ${res.status})`);
  const expiresIn = Number(json.expires_in);
  return { token: json.access_token, expiresAt: Number.isFinite(expiresIn) && expiresIn > 0 ? Date.now() + expiresIn * 1000 : null };
}

function cookieOf(setCookie: string, url: URL): SessionCookie | null {
  const [pair, ...attrs] = setCookie.split(';');
  const at = pair.indexOf('=');
  if (at <= 0) return null;
  const cookie: SessionCookie = { name: pair.slice(0, at).trim(), value: pair.slice(at + 1).trim(), domain: url.hostname, path: '/', expires: -1 };
  for (const a of attrs) {
    const [k, ...rest] = a.split('=');
    const key = k.trim().toLowerCase();
    const value = rest.join('=').trim();
    if (key === 'max-age' && Number.isFinite(Number(value))) cookie.expires = Math.floor(Date.now() / 1000) + Number(value);
    else if (key === 'expires' && cookie.expires < 0 && !Number.isNaN(Date.parse(value))) cookie.expires = Math.floor(Date.parse(value) / 1000);
    else if (key === 'path' && value) cookie.path = value;
    else if (key === 'httponly') cookie.httpOnly = true;
  }
  return cookie;
}

/** Suite de connexion en texte Hurl : jouée sans mesure ; la capture account_token donne le jeton, les cookies reçus la session. */
async function hurlLogin(b: Project, file: string, secrets: Record<string, string>, connection: Connection): Promise<{ token?: string; cookies: SessionCookie[]; onApp: boolean }> {
  const entries = parseHurl(fs.readFileSync(path.join(b.contract.dir, file), 'utf8'), b.contract.baseUrl, true);
  const vars: Record<string, string> = { ...secrets };
  const jar = new Map<string, SessionCookie>();
  const fillIn = (text: string) =>
    text.replace(/\$\{([A-Za-z0-9_]+)\}/g, (_m, n) => {
      if (!(n in vars)) throw new Error(`variable inconnue {{${n}}}`);
      return vars[n];
    });
  let onApp = false;
  for (const e of entries) {
    const r = e.request;
    const url = new URL(/^https?:/.test(r.path) ? fillIn(r.path) : b.contract.baseUrl + fillIn(r.path));
    if (url.origin === new URL(b.contract.baseUrl).origin) onApp = true;
    const { body, type } = requestBody(r.form ? { ...r, form: Object.fromEntries(Object.entries(r.form).map(([k, v]) => [k, fillIn(v)])) } : r);
    const cookies = [...jar.values()].filter((c) => c.domain === url.hostname).map((c) => `${c.name}=${c.value}`);
    for (const [k, v] of Object.entries(r.cookies ?? {})) cookies.push(`${k}=${fillIn(v)}`);
    const headers: Record<string, string> = {
      ...(type ? { 'content-type': type } : {}),
      ...(cookies.length ? { cookie: cookies.join('; ') } : {}),
      ...Object.fromEntries(Object.entries(r.headers ?? {}).map(([k, v]) => [k, fillIn(v)])),
    };
    let res: globalThis.Response;
    try {
      res = await connectionFetch(connection, url, { method: r.method, headers, body: body === undefined || r.form ? body : fillIn(body), redirect: 'manual', signal: AbortSignal.timeout(5000) });
    } catch (err) {
      throw new Error(`${e.alias} : ${fetchError(url.origin + url.pathname, err)}`);
    }
    const text = await res.text();
    let json: unknown;
    if (/json/.test(res.headers.get('content-type') ?? '')) {
      try {
        json = JSON.parse(text);
      } catch {}
    }
    const response: Response = { status: res.status, headers: [...res.headers], setCookies: res.headers.getSetCookie(), text, json };
    for (const c of response.setCookies) {
      const cookie = cookieOf(c, url);
      if (cookie) jar.set(cookie.name, cookie);
    }
    if (e.status !== undefined && e.status !== res.status) throw new Error(`${e.alias} : connexion refusée, HTTP ${res.status}, attendu ${e.status}`);
    for (const [name, from] of Object.entries(e.capture ?? {})) {
      const value = captureValue(from, response, vars);
      if (value === undefined || value === null) throw new Error(`${e.alias} : capture ${name} absente de la réponse (HTTP ${res.status})`);
      vars[name] = typeof value === 'object' ? JSON.stringify(value) : String(value);
    }
    const unmet = (e.asserts ?? []).map((a) => check(a, response, vars)).filter((c) => !c.ok);
    if (unmet.length) throw new Error(`${e.alias} : connexion refusée, ${unmet.map((c) => `attendu ${c.expected}, observé ${c.actual}`).join(' ; ')}`);
  }
  const token = vars.account_token;
  if (!token && !jar.size) throw new Error('suite de connexion sans capture account_token ni cookie reçu');
  return { ...(token ? { token } : {}), cookies: [...jar.values()], onApp };
}

const cookieExpiry = (cookies: SessionCookie[]) => {
  const ends = cookies.filter((c) => c.expires > 0).map((c) => c.expires * 1000);
  return ends.length ? Math.min(...ends) : null;
};

async function obtain(b: Project, name: string, spec: Account, connection: Connection): Promise<AccountSession> {
  const secrets = loadSecrets(b.contract);
  const header = spec.header ?? 'Authorization';
  const base = { account: name, header, cookies: [] as SessionCookie[], pid: null as number | null, obtainedAt: Date.now() };
  if (spec.oauth) return { ...base, method: 'oauth', ...(await oauthLogin(spec.oauth, secrets, connection)) };
  if (spec.token !== undefined) return { ...base, method: 'token', token: fillSecrets(spec.token, secrets), expiresAt: null };
  const owner = {};
  if (spec.hurl) {
    const onApp = parseHurl(fs.readFileSync(path.join(b.contract.dir, spec.hurl), 'utf8'), b.contract.baseUrl, true).some((e) => !/^https?:/.test(e.request.path));
    if (onApp) await b.server.hold(owner);
    try {
      const s = await hurlLogin(b, spec.hurl, secrets, connection);
      return { ...base, method: 'hurl', ...s, expiresAt: cookieExpiry(s.cookies), pid: s.onApp ? (b.server.pid ?? null) : null };
    } finally {
      if (onApp) await b.server.release(owner);
    }
  }
  if (spec.browser) {
    const shown = spec.browser.map((a) => describeBrowserAction(a));
    const actions = JSON.parse(fillSecrets(JSON.stringify(spec.browser), Object.fromEntries(Object.entries(secrets).map(([k, v]) => [k, JSON.stringify(v).slice(1, -1)])))) as BrowserAction[];
    await b.server.hold(owner);
    try {
      const { cookies, path: page, alerts, origins } = await browserLogin(await b.browsers.get(false, drawsOnGpu(b.contract)), b.contract.baseUrl, actions, shown, connection.traceId, undefined, initScriptsOf(b.contract));
      for (const origin of origins) connection.origins.add(origin);
      if (!cookies.length) throw new Error(`${alerts.length ? `${alerts.join(' ; ')} ` : ''}(connexion de navigateur sans cookie, page ${page})`);
      return { ...base, method: 'browser', cookies, expiresAt: cookieExpiry(cookies), pid: b.server.pid ?? null };
    } finally {
      await b.server.release(owner);
    }
  }
  return { ...base, method: 'anonyme', expiresAt: null };
}

/** Marge de renouvellement : une minute, ou la moitié de la durée de la session quand elle est plus courte. */
export const renewMargin = (s: Pick<AccountSession, 'obtainedAt' | 'expiresAt'>) => (s.expiresAt === null ? 0 : Math.min(60000, (s.expiresAt - s.obtainedAt) / 2));

/** Session encore valable : avant sa marge de renouvellement, délivrée par le processus courant de l'application. */
export function stillValid(s: AccountSession, now: number, pid: number | null | undefined): boolean {
  if (s.expiresAt !== null && now >= s.expiresAt - renewMargin(s)) return false;
  return s.pid === null || !pid || s.pid === pid;
}

const keyOf = (spec: Account, secrets: Record<string, string>) => crypto.createHash('sha256').update(JSON.stringify([spec, secrets])).digest('hex');

/**
 * Session d'un compte pour un parcours de la sorte `kind` : celle gardée en mémoire quand elle vaut encore, sinon une
 * session neuve. Une panne du fournisseur ou un refus lève AccountError, « compte lecteur : connexion impossible : … ».
 */
export async function accountSession(b: Project, name: string, kind: DriverKind | null): Promise<AccountSession> {
  const spec = accountOf(b, name);
  const secrets = loadSecrets(b.contract);
  const key = keyOf(spec, secrets);
  const kept = b.accountSessions.get(name);
  const reused = kept && kept.key === key ? await kept.session.then((s) => (stillValid(s, Date.now(), b.server.pid) ? s : null), () => null) : null;
  let session = reused;
  if (!session) {
    let current = b.accountSessions.get(name);
    if (!current || current === kept) {
      const renewed = Boolean(kept && kept.key === key);
      const entry: { key: string; session: Promise<AccountSession> } = { key, session: Promise.resolve(null as unknown as AccountSession) };
      const connection: Connection = { traceId: trackTrace(hex(16)), origins: new Set() };
      entry.session = obtain(b, name, spec, connection).then(
        async (s) => {
          const projectOrigins = new Set([...b.shared.projects.values()].map((project) => new URL(project.contract.baseUrl).origin));
          const origins = [...connection.origins].filter((origin) => projectOrigins.has(origin));
          await event(b, 'account-session', { detail: { account: name, method: s.method, renewed, expiresAt: s.expiresAt ? new Date(s.expiresAt) : null, traceId: connection.traceId, origins } }).catch(() => {});
          return s;
        },
        async (e: Error) => {
          if (b.accountSessions.get(name) === entry) b.accountSessions.delete(name);
          const cause = hideSecrets(String(e.message || e), secrets);
          await event(b, 'account-failed', { detail: { account: name, cause } }).catch(() => {});
          throw new AccountError(`compte ${name} : connexion impossible : ${cause}`);
        },
      );
      b.accountSessions.set(name, entry);
      current = entry;
    }
    session = await current.session;
  }
  if (kind === 'browser' && session.method !== 'anonyme' && !session.cookies.length) {
    throw new AccountError(`compte ${name} : session sans cookie, réservée aux parcours HTTP.`);
  }
  return session;
}

/** Valeurs que la session fournit à un pas HTTP : {{account_token}}, {{account_cookie}} (cookies de l'origine du projet). */
export function accountVariables(s: AccountSession | null, baseUrl: string): Record<string, string> {
  if (!s) return {};
  const host = new URL(baseUrl).hostname;
  const cookies = s.cookies.filter((c) => c.domain.replace(/^\./, '') === host).map((c) => `${c.name}=${c.value}`);
  return { ...(s.token ? { account_token: s.token } : {}), ...(cookies.length ? { account_cookie: cookies.join('; ') } : {}) };
}

/** Pas HTTP sous compte : l'en-tête du jeton, ou Cookie, porte la variable du compte quand la requête ne le donne pas. */
export function withAccount(action: HttpAction, s: AccountSession | null, baseUrl: string): HttpAction {
  if (!s) return action;
  const vars = accountVariables(s, baseUrl);
  const headers = action.request.headers ?? {};
  const has = (h: string) => Object.keys(headers).some((k) => k.toLowerCase() === h.toLowerCase());
  let added: Record<string, string> = {};
  if (vars.account_token && !has(s.header)) added = { [s.header]: s.header.toLowerCase() === 'authorization' ? 'Bearer ${account_token}' : '${account_token}' };
  else if (!vars.account_token && vars.account_cookie && !has('cookie')) added = { Cookie: '${account_cookie}' };
  if (!Object.keys(added).length) return action;
  return { ...action, request: { ...action.request, headers: { ...added, ...headers } } };
}

/** Description courte de la façon d'un compte, sans valeur secrète. */
export function describeAccount(spec: Account): string {
  if (spec.oauth) return `OAuth 2, ${spec.oauth.grant}, client ${spec.oauth.client}`;
  if (spec.token !== undefined) return `jeton fixe, en-tête ${spec.header ?? 'Authorization'}`;
  if (spec.hurl) return `suite Hurl ${spec.hurl}`;
  if (spec.browser) return `connexion de navigateur, ${spec.browser.length} actions`;
  return 'anonyme';
}

/**
 * Texte d'un parcours HTTP rejouable seul par l'outil hurl : la connexion du compte écrite en tête (jeton OAuth 2,
 * suite Hurl du projet ou jeton fixe {{secret}}), secrets en {{nom}}, assertions écrites pour leur sens sous hurl. Une
 * session que hurl ne peut pas obtenir seul (connexion de navigateur, variable de compte sans capture) lève BenchError
 * avec la raison. Rend aussi les secrets que le texte nomme.
 */
export function operatorHurl(b: Pick<Project, 'contract'>, account: string | null, text: string): { text: string; secrets: string[] } {
  let login = '';
  let body = text.replace(/^#\s*compte\s*:.*\n+/, '');
  try {
    body = portableHurl(body);
  } catch (e) {
    if (e instanceof HurlError) throw new BenchError(`Texte non rejouable seul par hurl : ${e.message}`);
    throw e;
  }
  if (account) {
    const spec = accountOf(b, account);
    if (spec.browser) throw new BenchError(`compte ${account} : connexion de navigateur, sans équivalent Hurl : ce parcours ne se rejoue pas seul par hurl ; rejouez-le par ctb replay <parcours>@${account}.`);
    if (spec.oauth) {
      const o = spec.oauth;
      const lines: string[] = [];
      let endpoint = o.token;
      if (!endpoint) {
        lines.push('# Découvrir le fournisseur', `GET ${o.issuer!.replace(/\/+$/, '')}/.well-known/openid-configuration`, 'HTTP 200', '[Captures]', 'token_endpoint: jsonpath "$.token_endpoint"', '');
        endpoint = '{{token_endpoint}}';
      }
      lines.push('# Demander un jeton', `POST ${endpoint}`);
      if (o.secret !== undefined) lines.push('[BasicAuth]', `${o.client}: ${o.secret}`);
      lines.push('[Form]', `grant_type: ${o.grant}`);
      if (o.secret === undefined) lines.push(`client_id: ${o.client}`);
      if (o.grant === 'password') lines.push(`username: ${o.user}`, `password: ${o.password}`);
      if (o.scope) lines.push(`scope: ${o.scope}`);
      lines.push('HTTP 200', '[Captures]', 'account_token: jsonpath "$.access_token"');
      login = lines.join('\n');
    } else if (spec.hurl) {
      login = fs.readFileSync(path.join(b.contract.dir, spec.hurl), 'utf8').trim();
      // hurl garde les cookies reçus pendant la connexion et les renvoie lui-même aux requêtes suivantes.
      if (!captures(login, 'account_cookie')) body = body.replace(/^[ \t]*cookie[ \t]*:[ \t]*\{\{\s*account_cookie\s*\}\}[ \t]*\n/gim, '');
    } else if (spec.token !== undefined) {
      const named = /^\{\{\s*([A-Za-z0-9_]+)\s*\}\}$/.exec(spec.token);
      if (!named) throw new BenchError(`compte ${account} : jeton écrit en clair dans les comptes ; écrivez-le {{secret}}.`);
      body = body.split('{{account_token}}').join(`{{${named[1]}}}`);
    }
    const missing = accountVariableNames.filter((n) => new RegExp(`\\{\\{\\s*${n}\\s*\\}\\}`).test(body) && !captures(login, n));
    if (missing.length) {
      throw new BenchError(
        `compte ${account} (${describeAccount(spec)}) : ${missing.map((n) => `{{${n}}}`).join(' et ')} sans valeur dans le texte rejouable seul : ` +
          `la connexion ne la capture pas ; ce parcours se rejoue par ctb replay <parcours>@${account}.`,
      );
    }
  }
  const out = [account ? `# compte : ${account}` : '', login, body.trim()].filter(Boolean).join('\n\n') + '\n';
  const secrets = Object.keys(loadSecrets(b.contract)).filter((n) => out.includes(`{{${n}}}`));
  return { text: out, secrets };
}

/** Le texte de connexion capture la variable `name`. */
const captures = (login: string, name: string) => new RegExp(`^\\s*${name}\\s*:`, 'm').test(login);
