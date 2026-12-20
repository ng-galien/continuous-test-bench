/**
 * Texte d'un parcours HTTP, dans la syntaxe de Hurl (https://hurl.dev) : lecture d'un sous-ensemble, évaluation des
 * requêtes et prédicats sur une réponse, JSONPath (RFC 9535), écriture d'un parcours enregistré.
 * Ajouts du banc, en commentaires : l'alias d'un pas est la ligne de commentaire qui précède sa requête ; une valeur
 * ignorée s'écrit `# jsonpath "$.x" ignorée : raison` dans [Asserts].
 */

export type HurlCapture = { query: string } | { json: string } | { header: string };

export type HurlRequest = {
  method: string;
  /** Chemin et paramètres, variables ${nom}. */
  path: string;
  headers?: Record<string, string>;
  /** Corps JSON d'un pas enregistré avant le texte Hurl. */
  json?: unknown;
  form?: Record<string, string>;
  /** Corps écrit, variables ${nom} ; JSON quand bodyType vaut json. */
  body?: string;
  bodyType?: 'json' | 'text';
  cookies?: Record<string, string>;
};

export type HurlEntry = {
  alias: string;
  request: HurlRequest;
  capture?: Record<string, HurlCapture>;
  status?: number;
  /** Assertions de [Asserts], variables {{nom}}. */
  asserts?: string[];
  /** Assertions écrites par l'agent ; les autres sont déduites. */
  stated?: string[];
  ignored?: { query: string; reason: string }[];
  retry?: { count: number; intervalMs: number };
  /** Ligne de la requête dans le texte reçu ; absente d'un pas enregistré. */
  line?: number;
};

export class HurlError extends Error {
  line: number;
  constructor(line: number, message: string) {
    super(`ligne ${line} : ${message}`);
    this.line = line;
  }
}

export const aliasMax = 40;
export const retryMax = 60;

const methodLine = /^([A-Z]+)\s+(\S.*)$/;
const statusLine = /^HTTP(?:\/[0-9.]+)?\s+(\S+)\s*$/;
const sectionLine = /^\[([A-Za-z]+)\]\s*$/;
const headerLine = /^([A-Za-z0-9!#$%&'*+.^_`|~-]+)\s*:\s?(.*)$/;
const requestSections = ['Query', 'QueryStringParams', 'Form', 'FormParams', 'Cookies', 'Options'];
const responseSections = ['Captures', 'Asserts'];
const refusedSections = ['BasicAuth', 'Multipart', 'MultipartFormData'];
const variableName = /^[A-Za-z_][A-Za-z0-9_]*$/;
export const ignoredLine = /^#\s*(.+?)\s+ignorée\s*:\s*(.+)$/;
/** Compte d'un parcours : `# compte : lecteur`, en tête du texte. */
export const accountLine = /^#\s*compte\s*:\s*(\S+)\s*$/;

/** Compte que nomme la ligne `# compte : nom` d'un texte, avant sa première requête ; null sans elle. */
export function accountOfText(text: string): string | null {
  for (const raw of text.replace(/\r\n/g, '\n').split('\n')) {
    const line = raw.trim();
    if (!line) continue;
    if (!line.startsWith('#')) return null;
    const m = accountLine.exec(line);
    if (m) return m[1];
  }
  return null;
}

/** {{nom}} → ${nom}, forme des variables dans un pas enregistré. */
export const toInternal = (s: string) => s.replace(/\{\{\s*([A-Za-z0-9_-]+)\s*\}\}/g, (_m, n) => '${' + n + '}');
/** ${nom} → {{nom}}. */
export const toHurl = (s: string) => s.replace(/\$\{([A-Za-z0-9_]+)\}/g, (_m, n) => `{{${n}}}`);

/** Ligne sans son commentaire de fin, hors chaînes entre guillemets et expressions /…/. */
export function stripComment(line: string): string {
  let quote = false;
  let regex = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === '\\') {
      i++;
      continue;
    }
    if (!regex && c === '"') quote = !quote;
    else if (!quote && c === '/' && (regex || /\s/.test(line[i - 1] ?? ' '))) regex = !regex;
    else if (!quote && !regex && c === '#' && (i === 0 || /\s/.test(line[i - 1]))) return line.slice(0, i).trimEnd();
  }
  return line.trimEnd();
}

/** Variables {{nom}} d'un texte. */
export const placeholdersIn = (s: string) => [...s.matchAll(/\{\{\s*([A-Za-z0-9_-]+)\s*\}\}/g)].map((m) => m[1]);

/**
 * Lit un texte Hurl ; rend les entrées ou lève HurlError avec la ligne et la raison. Avec `anyOrigin`, une adresse
 * absolue sur une autre origine est admise et gardée entière dans `path` (suite de connexion d'un compte).
 */
export function parseHurl(text: string, baseUrl: string, anyOrigin = false): HurlEntry[] {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const origin = baseUrl.replace(/\/+$/, '');
  const entries: HurlEntry[] = [];
  let entry: HurlEntry | null = null;
  let part: 'request' | 'response' = 'request';
  let section: string | null = null;
  let comments: { line: number; text: string }[] = [];
  const close = () => {
    if (entry) entries.push(entry);
    entry = null;
  };
  for (let i = 0; i < lines.length; i++) {
    const n = i + 1;
    const raw = lines[i];
    const line = raw.trim();
    if (!line) {
      if (!entry) comments = [];
      continue;
    }
    if (line.startsWith('#')) {
      if (!entry && !entries.length && accountLine.test(line)) continue;
      if (entry && section === 'Asserts') {
        const m = ignoredLine.exec(line);
        if (m) {
          parseQuery(m[1], n);
          (entry.ignored ??= []).push({ query: m[1].trim(), reason: m[2].trim() });
          continue;
        }
      }
      comments.push({ line: n, text: line.replace(/^#+\s?/, '').trim() });
      continue;
    }
    const method = statusLine.test(line) ? null : methodLine.exec(line);
    if (method) {
      close();
      const alias = comments.filter((c) => c.line < n).at(-1);
      comments = [];
      if (!alias || !alias.text) throw new HurlError(n, `pas sans alias : écrivez au-dessus de la requête un commentaire de deux à quatre mots, ${aliasMax} caractères au plus.`);
      const length = [...alias.text].length;
      if (length > aliasMax) throw new HurlError(alias.line, `alias trop long (${length} caractères, ${aliasMax} au plus) : « ${alias.text} ».`);
      const url = stripComment(method[2]).trim();
      const own = url.startsWith(origin + '/') || url === origin;
      if (!own && !(anyOrigin && /^https?:\/\/[^/\s]+/.test(url))) throw new HurlError(n, `adresse sur ${origin} attendue : ${url}`);
      const path = own ? url.slice(origin.length) || '/' : url;
      entry = { alias: alias.text, request: { method: method[1], path: toInternal(path) }, line: n };
      checkVariables(path, n);
      part = 'request';
      section = null;
      continue;
    }
    if (!entry) throw new HurlError(n, 'requête attendue : MÉTHODE adresse (GET http://…).');
    const e: HurlEntry = entry;
    const status = statusLine.exec(line);
    if (status && part === 'request') {
      if (!/^\d{3}$/.test(status[1])) throw new HurlError(n, `statut à trois chiffres attendu : ${status[1]}`);
      e.status = Number(status[1]);
      part = 'response';
      section = null;
      continue;
    }
    const sec = sectionLine.exec(line);
    if (sec && (requestSections.includes(sec[1]) || responseSections.includes(sec[1]) || refusedSections.includes(sec[1]))) {
      if (refusedSections.includes(sec[1])) throw new HurlError(n, `section [${sec[1]}] non prise en charge par le banc.`);
      if (part === 'request' && responseSections.includes(sec[1])) throw new HurlError(n, `[${sec[1]}] suit la ligne HTTP <statut>.`);
      if (part === 'response' && requestSections.includes(sec[1])) throw new HurlError(n, `[${sec[1]}] précède la ligne HTTP <statut>.`);
      section = sec[1];
      continue;
    }
    if (sec) throw new HurlError(n, `section inconnue [${sec[1]}].`);
    if ((section === null || part === 'request') && (line.startsWith('{') || line.startsWith('[') || line.startsWith('```') || line.startsWith('"'))) {
      section = null;
      if (part === 'response') throw new HurlError(n, 'corps de réponse non pris en charge : vérifiez-le par [Asserts] (jsonpath, body).');
      if (e.request.body !== undefined || e.request.form) throw new HurlError(n, 'second corps de requête.');
      if (line.startsWith('```')) {
        const end = lines.findIndex((l, k) => k > i && l.trim() === '```');
        if (end < 0) throw new HurlError(n, 'corps ``` sans fin.');
        const content = lines.slice(i + 1, end).join('\n');
        e.request.body = toInternal(content);
        e.request.bodyType = line.slice(3).trim() === 'json' ? 'json' : 'text';
        checkVariables(content, n);
        i = end;
        continue;
      }
      if (line.startsWith('"')) {
        const value = parseQuoted(line, 0, n);
        e.request.body = toInternal(value.value);
        e.request.bodyType = 'text';
        continue;
      }
      const end = jsonEnd(lines, i);
      if (end < 0) throw new HurlError(n, 'corps JSON non fermé.');
      const content = lines.slice(i, end + 1).join('\n');
      const probe = content.replace(/\{\{\s*[A-Za-z0-9_-]+\s*\}\}/g, '0');
      try {
        JSON.parse(probe);
      } catch (err) {
        throw new HurlError(n, `corps JSON invalide : ${(err as Error).message}`);
      }
      checkVariables(content, n);
      e.request.body = toInternal(content);
      e.request.bodyType = 'json';
      i = end;
      continue;
    }
    const text = stripComment(line);
    if (section === null) {
      const h = headerLine.exec(text);
      if (!h) throw new HurlError(n, part === 'request' ? 'en-tête « Nom: valeur », section ou corps attendu.' : 'en-tête « Nom: valeur » ou section [Captures], [Asserts] attendu.');
      checkVariables(h[2], n);
      if (part === 'request') (e.request.headers ??= {})[h[1]] = toInternal(h[2].trim());
      else (e.asserts ??= []).push(`header "${h[1]}" == ${quote(h[2].trim())}`);
      continue;
    }
    const kv = /^([^:\s]+)\s*:\s?(.*)$/.exec(text);
    if (section === 'Asserts') {
      const parsed = parseAssert(text, n);
      for (const name of placeholdersIn(text)) if (!variableName.test(name)) throw new HurlError(n, `nom de variable invalide : ${name}`);
      void parsed;
      (e.asserts ??= []).push(text);
      continue;
    }
    if (!kv) throw new HurlError(n, `« clé: valeur » attendu dans [${section}].`);
    const [, key, value] = kv;
    checkVariables(value, n);
    if (section === 'Captures') {
      if (!variableName.test(key)) throw new HurlError(n, `nom de capture invalide : ${key} (lettres, chiffres, _).`);
      const q = parseQueryWithFilters(value, n);
      if (q.rest.trim()) throw new HurlError(n, `capture : texte en trop « ${q.rest.trim()} ».`);
      (e.capture ??= {})[key] = { query: value.trim() };
    } else if (section === 'Query' || section === 'QueryStringParams') {
      const v = unquoteValue(value, n);
      e.request.path += `${e.request.path.includes('?') ? '&' : '?'}${encodeURIComponent(key)}=${toInternal(encodeURIComponent(v).replace(/%7B%7B/gi, '{{').replace(/%7D%7D/gi, '}}'))}`;
    } else if (section === 'Form' || section === 'FormParams') {
      if (e.request.body !== undefined) throw new HurlError(n, 'second corps de requête.');
      (e.request.form ??= {})[key] = toInternal(unquoteValue(value, n));
    } else if (section === 'Cookies') {
      (e.request.cookies ??= {})[key] = toInternal(unquoteValue(value, n));
    } else if (section === 'Options') {
      if (key === 'retry') {
        const count = Number(value.trim());
        if (!Number.isInteger(count) || count < 0 || count > retryMax) throw new HurlError(n, `retry : entier de 0 à ${retryMax} (attente bornée).`);
        e.retry = { count, intervalMs: e.retry?.intervalMs ?? 1000 };
      } else if (key === 'retry-interval') {
        const m = /^(\d+)(ms|s|m)?$/.exec(value.trim());
        if (!m) throw new HurlError(n, 'retry-interval : durée attendue (500ms, 2s).');
        const ms = Number(m[1]) * (m[2] === 's' ? 1000 : m[2] === 'm' ? 60000 : 1);
        if (ms > 10000) throw new HurlError(n, 'retry-interval : 10 s au plus.');
        e.retry = { count: e.retry?.count ?? 0, intervalMs: ms };
      } else throw new HurlError(n, `option ${key} non prise en charge par le banc (retry, retry-interval).`);
    }
  }
  close();
  if (!entries.length) throw new HurlError(1, 'aucune requête.');
  for (const x of entries) if (x.retry && !x.retry.count) delete x.retry;
  return entries;
}

function checkVariables(text: string, line: number) {
  for (const name of placeholdersIn(text)) if (!variableName.test(name)) throw new HurlError(line, `nom de variable invalide : ${name} (lettres, chiffres, _).`);
}

function jsonEnd(lines: string[], start: number): number {
  let depth = 0;
  let inString = false;
  for (let i = start; i < lines.length; i++) {
    const l = lines[i].replace(/\{\{\s*[A-Za-z0-9_-]+\s*\}\}/g, '0');
    for (let k = 0; k < l.length; k++) {
      const c = l[k];
      if (inString) {
        if (c === '\\') k++;
        else if (c === '"') inString = false;
      } else if (c === '"') inString = true;
      else if (c === '{' || c === '[') depth++;
      else if (c === '}' || c === ']') {
        depth--;
        if (depth === 0) return i;
      }
    }
  }
  return -1;
}

function unquoteValue(value: string, line: number): string {
  const v = value.trim();
  return v.startsWith('"') ? parseQuoted(v, 0, line).value : v;
}

/** Chaîne entre guillemets de Hurl à partir de `at` ; rend sa valeur et la position qui suit. */
export function parseQuoted(s: string, at: number, line: number): { value: string; end: number } {
  if (s[at] !== '"') throw new HurlError(line, `guillemet attendu : ${s.slice(at)}`);
  let out = '';
  for (let i = at + 1; i < s.length; i++) {
    const c = s[i];
    if (c === '"') return { value: out, end: i + 1 };
    if (c === '\\') {
      const x = s[++i];
      if (x === 'u' && s[i + 1] === '{') {
        const close = s.indexOf('}', i);
        const code = parseInt(s.slice(i + 2, close), 16);
        out += code === 0x7b ? BRACE : String.fromCodePoint(code);
        i = close;
      } else out += x === 'n' ? '\n' : x === 't' ? '\t' : x === 'r' ? '\r' : x === 'b' ? '\b' : x === 'f' ? '\f' : x;
    } else out += c;
  }
  throw new HurlError(line, 'chaîne non fermée.');
}

/** Valeur en chaîne de Hurl. */
export const quote = (s: string) =>
  '"' +
  s
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\n/g, '\\n')
    .replace(/\t/g, '\\t')
    .replace(/\r/g, '\\r')
    .replace(/[\u0000-\u001f\u007f]/g, (c) => `\\u{${c.charCodeAt(0).toString(16)}}`)
    .replace(/\uE000/g, '\\u{7b}') +
  '"';

export type Query =
  | { kind: 'status' }
  | { kind: 'body' }
  | { kind: 'header'; arg: string }
  | { kind: 'cookie'; arg: string }
  | { kind: 'jsonpath'; arg: string }
  | { kind: 'regex'; arg: string };
export type Filter = { name: 'count' | 'first' | 'last' | 'toInt' | 'toFloat' | 'toString' } | { name: 'nth'; n: number };
export type Predicate = { not: boolean; func: string; value?: PredicateValue };
export type PredicateValue = { type: 'literal'; value: unknown } | { type: 'regex'; source: string } | { type: 'placeholder'; name: string } | { type: 'template'; text: string };
export type Assert = { query: Query; filters: Filter[]; predicate: Predicate };

const filterNames = ['count', 'first', 'last', 'toInt', 'toFloat', 'toString', 'nth'];
const valuePredicates = ['==', '!=', '<', '<=', '>', '>=', 'contains', 'startsWith', 'endsWith', 'matches', 'includes'];
const plainPredicates = ['exists', 'isEmpty', 'isInteger', 'isFloat', 'isNumber', 'isString', 'isBoolean', 'isList', 'isCollection', 'isObject', 'isIsoDate', 'isUuid'];

function regexLiteral(s: string, at: number, line: number): { source: string; end: number } {
  let i = at + 1;
  let out = '';
  for (; i < s.length; i++) {
    if (s[i] === '\\' && s[i + 1] === '/') {
      out += '/';
      i++;
    } else if (s[i] === '/') return { source: out, end: i + 1 };
    else out += s[i];
  }
  throw new HurlError(line, 'expression /…/ non fermée.');
}

export function parseQuery(text: string, line: number): { query: Query; rest: string } {
  const s = text.trim();
  const word = /^[A-Za-z]+/.exec(s)?.[0] ?? '';
  let rest = s.slice(word.length);
  if (word === 'status' || word === 'body') return { query: { kind: word }, rest };
  if (word === 'header' || word === 'cookie' || word === 'jsonpath' || word === 'regex') {
    rest = rest.trimStart();
    if (word === 'regex' && rest.startsWith('/')) {
      const r = regexLiteral(rest, 0, line);
      return { query: { kind: 'regex', arg: r.source }, rest: rest.slice(r.end) };
    }
    const q = parseQuoted(rest, 0, line);
    if (word === 'jsonpath') parsePath(q.value.replace(/\{\{\s*[A-Za-z0-9_-]+\s*\}\}/g, '0'), line);
    if (word === 'regex') {
      try {
        new RegExp(q.value);
      } catch (e) {
        throw new HurlError(line, `expression régulière invalide : ${(e as Error).message}`);
      }
    }
    return { query: { kind: word, arg: q.value }, rest: rest.slice(q.end) };
  }
  throw new HurlError(line, `requête de réponse non prise en charge : « ${s.split(/\s/)[0]} » (status, header, cookie, body, jsonpath, regex).`);
}

export function parseQueryWithFilters(text: string, line: number): { query: Query; filters: Filter[]; rest: string } {
  const { query, rest: after } = parseQuery(text, line);
  let rest = after;
  const filters: Filter[] = [];
  for (;;) {
    const m = /^\s+([A-Za-z]+)/.exec(rest);
    if (!m || !filterNames.includes(m[1])) break;
    rest = rest.slice(m[0].length);
    if (m[1] === 'nth') {
      const k = /^\s+(-?\d+)/.exec(rest);
      if (!k) throw new HurlError(line, 'nth : rang attendu.');
      filters.push({ name: 'nth', n: Number(k[1]) });
      rest = rest.slice(k[0].length);
    } else filters.push({ name: m[1] as any });
  }
  return { query, filters, rest };
}

export function parseAssert(text: string, line: number): Assert {
  const { query, filters, rest } = parseQueryWithFilters(text, line);
  let s = rest.trim();
  let not = false;
  if (/^not\s/.test(s)) {
    not = true;
    s = s.slice(3).trim();
  }
  const func = /^(==|!=|<=|>=|<|>|[A-Za-z]+)/.exec(s)?.[0];
  if (!func) throw new HurlError(line, `prédicat attendu après la requête : « ${s} ».`);
  s = s.slice(func.length).trim();
  if (plainPredicates.includes(func)) {
    if (s) throw new HurlError(line, `texte en trop après ${func} : « ${s} ».`);
    return { query, filters, predicate: { not, func } };
  }
  if (!valuePredicates.includes(func)) throw new HurlError(line, `prédicat inconnu : ${func}.`);
  if (!s) throw new HurlError(line, `valeur attendue après ${func}.`);
  let value: PredicateValue;
  let end: number;
  if (s.startsWith('"')) {
    const q = parseQuoted(s, 0, line);
    value = /\{\{/.test(q.value) ? { type: 'template', text: q.value } : { type: 'literal', value: unmark(q.value) };
    end = q.end;
  } else if (s.startsWith('/')) {
    const r = regexLiteral(s, 0, line);
    value = { type: 'regex', source: r.source };
    end = r.end;
  } else if (s.startsWith('{{')) {
    const m = /^\{\{\s*([A-Za-z0-9_-]+)\s*\}\}/.exec(s);
    if (!m) throw new HurlError(line, `variable mal écrite : ${s}`);
    value = { type: 'placeholder', name: m[1] };
    end = m[0].length;
  } else {
    const m = /^(true|false|null|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/.exec(s);
    if (!m) throw new HurlError(line, `valeur invalide : « ${s} » (chaîne entre guillemets, nombre, true, false, null, {{variable}}).`);
    value = { type: 'literal', value: JSON.parse(m[1]) };
    end = m[0].length;
  }
  if (s.slice(end).trim()) throw new HurlError(line, `texte en trop : « ${s.slice(end).trim()} ».`);
  if (func === 'matches' && value.type === 'literal' && typeof value.value === 'string') {
    try {
      new RegExp(value.value);
    } catch (e) {
      throw new HurlError(line, `expression régulière invalide : ${(e as Error).message}`);
    }
  }
  return { query, filters, predicate: { not, func, value } };
}

/* JSONPath, RFC 9535 : noms, index, *, descendants, filtres ?<expr> (comparaisons, existence, &&, ||, !). */

type Segment = { descendant: boolean; selectors: Selector[] };
type Selector = { kind: 'name'; name: string } | { kind: 'index'; index: number } | { kind: 'wild' } | { kind: 'filter'; expr: Expr };
type Expr =
  | { kind: 'or'; items: Expr[] }
  | { kind: 'and'; items: Expr[] }
  | { kind: 'not'; item: Expr }
  | { kind: 'cmp'; op: string; left: Operand; right: Operand }
  | { kind: 'test'; path: { root: '@' | '$'; segments: Segment[] } };
type Operand = { kind: 'lit'; value: unknown } | { kind: 'path'; root: '@' | '$'; segments: Segment[] };

export type Node = { path: (string | number)[]; value: unknown };

export function parsePath(text: string, line = 0): Segment[] {
  const p = new PathParser(text, line);
  if (p.s[p.i] !== '$') p.fail('un chemin JSONPath commence par $');
  p.i++;
  const segments = p.segments();
  if (p.i < p.s.length) p.fail(`caractère inattendu « ${p.s[p.i]} »`);
  return segments;
}

class PathParser {
  i = 0;
  readonly s: string;
  readonly line: number;
  constructor(s: string, line: number) {
    this.s = s;
    this.line = line;
  }
  fail(message: string): never {
    throw new HurlError(this.line, `JSONPath ${this.s} : ${message}.`);
  }
  ws() {
    while (/\s/.test(this.s[this.i] ?? '')) this.i++;
  }
  segments(): Segment[] {
    const out: Segment[] = [];
    for (;;) {
      const c = this.s[this.i];
      if (c === '.' && this.s[this.i + 1] === '.') {
        this.i += 2;
        if (this.s[this.i] === '[') out.push({ descendant: true, selectors: this.bracket() });
        else out.push({ descendant: true, selectors: [this.shorthand()] });
      } else if (c === '.') {
        this.i++;
        out.push({ descendant: false, selectors: [this.shorthand()] });
      } else if (c === '[') out.push({ descendant: false, selectors: this.bracket() });
      else return out;
    }
  }
  shorthand(): Selector {
    if (this.s[this.i] === '*') {
      this.i++;
      return { kind: 'wild' };
    }
    const m = /^[A-Za-z_\u0080-\uffff][A-Za-z0-9_\u0080-\uffff]*/.exec(this.s.slice(this.i));
    if (!m) this.fail('nom attendu après .');
    this.i += m[0].length;
    return { kind: 'name', name: m[0] };
  }
  string(): string {
    const q = this.s[this.i];
    let out = '';
    for (this.i++; this.i < this.s.length; this.i++) {
      const c = this.s[this.i];
      if (c === q) {
        this.i++;
        return out;
      }
      if (c === '\\') {
        const x = this.s[++this.i];
        out += x === 'n' ? '\n' : x === 't' ? '\t' : x;
      } else out += c;
    }
    this.fail('chaîne non fermée');
  }
  bracket(): Selector[] {
    this.i++;
    const out: Selector[] = [];
    for (;;) {
      this.ws();
      const c = this.s[this.i];
      if (c === "'" || c === '"') out.push({ kind: 'name', name: this.string() });
      else if (c === '*') {
        this.i++;
        out.push({ kind: 'wild' });
      } else if (c === '?') {
        this.i++;
        out.push({ kind: 'filter', expr: this.or() });
      } else {
        const m = /^-?\d+/.exec(this.s.slice(this.i));
        if (!m) this.fail('sélecteur attendu dans [ ]');
        this.i += m[0].length;
        out.push({ kind: 'index', index: Number(m[0]) });
      }
      this.ws();
      if (this.s[this.i] === ',') {
        this.i++;
        continue;
      }
      if (this.s[this.i] !== ']') this.fail('] attendu');
      this.i++;
      return out;
    }
  }
  or(): Expr {
    const items = [this.and()];
    for (this.ws(); this.s.startsWith('||', this.i); this.ws()) {
      this.i += 2;
      items.push(this.and());
    }
    return items.length === 1 ? items[0] : { kind: 'or' as const, items };
  }
  and(): Expr {
    const items = [this.unary()];
    for (this.ws(); this.s.startsWith('&&', this.i); this.ws()) {
      this.i += 2;
      items.push(this.unary());
    }
    return items.length === 1 ? items[0] : { kind: 'and', items };
  }
  unary(): Expr {
    this.ws();
    if (this.s[this.i] === '!' && this.s[this.i + 1] !== '=') {
      this.i++;
      return { kind: 'not', item: this.unary() };
    }
    if (this.s[this.i] === '(') {
      this.i++;
      const e = this.or();
      this.ws();
      if (this.s[this.i] !== ')') this.fail(') attendu');
      this.i++;
      return e;
    }
    const left = this.operand();
    this.ws();
    const op = /^(==|!=|<=|>=|<|>)/.exec(this.s.slice(this.i))?.[0];
    if (!op) {
      if (left.kind !== 'path') this.fail('comparaison attendue');
      return { kind: 'test', path: { root: left.root, segments: left.segments } };
    }
    this.i += op.length;
    return { kind: 'cmp', op, left, right: this.operand() };
  }
  operand(): Operand {
    this.ws();
    const c = this.s[this.i];
    if (c === '@' || c === '$') {
      this.i++;
      return { kind: 'path', root: c, segments: this.segments() };
    }
    if (c === "'" || c === '"') return { kind: 'lit', value: this.string() };
    const m = /^(true|false|null|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/.exec(this.s.slice(this.i));
    if (!m) this.fail('valeur attendue dans le filtre');
    this.i += m[0].length;
    return { kind: 'lit', value: JSON.parse(m[0]) };
  }
}

function children(node: Node, sel: Selector, root: unknown): Node[] {
  const v = node.value;
  if (sel.kind === 'name') return v && typeof v === 'object' && !Array.isArray(v) && sel.name in v ? [{ path: [...node.path, sel.name], value: (v as any)[sel.name] }] : [];
  if (sel.kind === 'index') {
    if (!Array.isArray(v)) return [];
    const k = sel.index < 0 ? v.length + sel.index : sel.index;
    return k >= 0 && k < v.length ? [{ path: [...node.path, k], value: v[k] }] : [];
  }
  const all: Node[] = Array.isArray(v)
    ? v.map((x, k) => ({ path: [...node.path, k], value: x }))
    : v && typeof v === 'object'
      ? Object.entries(v).map(([k, x]) => ({ path: [...node.path, k], value: x }))
      : [];
  if (sel.kind === 'wild') return all;
  return all.filter((n) => test(sel.expr, n.value, root));
}

function select(segments: Segment[], start: Node[], root: unknown): Node[] {
  let nodes = start;
  for (const seg of segments) {
    const from = seg.descendant ? nodes.flatMap(descendants) : nodes;
    nodes = from.flatMap((n) => seg.selectors.flatMap((sel) => children(n, sel, root)));
  }
  return nodes;
}

function descendants(n: Node): Node[] {
  const out = [n];
  const v = n.value;
  if (Array.isArray(v)) v.forEach((x, k) => out.push(...descendants({ path: [...n.path, k], value: x })));
  else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) out.push(...descendants({ path: [...n.path, k], value: x }));
  return out;
}

const NOTHING = Symbol('nothing');

function operandValue(o: Operand, current: unknown, root: unknown): unknown {
  if (o.kind === 'lit') return o.value;
  const found = select(o.segments, [{ path: [], value: o.root === '@' ? current : root }], root);
  return found.length === 1 ? found[0].value : NOTHING;
}

function compare(op: string, a: unknown, b: unknown): boolean {
  if (op === '==') return deepEqual(a, b);
  if (op === '!=') return !deepEqual(a, b);
  if (a === NOTHING || b === NOTHING) return false;
  if (!((typeof a === 'number' && typeof b === 'number') || (typeof a === 'string' && typeof b === 'string'))) return false;
  return op === '<' ? a < b : op === '<=' ? a <= b : op === '>' ? a > b : a >= b;
}

function test(e: Expr, current: unknown, root: unknown): boolean {
  if (e.kind === 'or') return e.items.some((x) => test(x, current, root));
  if (e.kind === 'and') return e.items.every((x) => test(x, current, root));
  if (e.kind === 'not') return !test(e.item, current, root);
  if (e.kind === 'test') return select(e.path.segments, [{ path: [], value: e.path.root === '@' ? current : root }], root).length > 0;
  return compare(e.op, operandValue(e.left, current, root), operandValue(e.right, current, root));
}

/** Nœuds désignés par un chemin JSONPath dans un document. */
export function jsonPathNodes(doc: unknown, path: string): Node[] {
  return select(parsePath(path), [{ path: [], value: doc }], doc);
}

/** Chemin d'un nœud à la manière de JSONPath sans « $. » : tags[0].books. */
export const nodePath = (path: (string | number)[]) =>
  path.map((p, i) => (typeof p === 'number' ? `[${p}]` : /^[A-Za-z_][A-Za-z0-9_]*$/.test(p) ? `${i ? '.' : ''}${p}` : `['${p}']`)).join('');

export function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== typeof b || a === null || b === null || typeof a !== 'object') return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) return a.length === (b as unknown[]).length && a.every((x, i) => deepEqual(x, (b as unknown[])[i]));
  const ka = Object.keys(a as object);
  const kb = Object.keys(b as object);
  return ka.length === kb.length && ka.every((k) => deepEqual((a as any)[k], (b as any)[k]));
}

/* Évaluation sur une réponse. */

export type Response = { status: number; headers: [string, string][]; setCookies: string[]; text: string; json: unknown };

type Found = { found: boolean; value: unknown };

const cookieAttributes: Record<string, string> = { value: 'Value', expires: 'Expires', 'max-age': 'Max-Age', domain: 'Domain', path: 'Path', secure: 'Secure', httponly: 'HttpOnly', samesite: 'SameSite' };

function cookieQuery(setCookies: string[], arg: string): Found {
  const m = /^([^[]+)(?:\[([^\]]+)\])?$/.exec(arg);
  const name = m?.[1] ?? arg;
  const attr = m?.[2] ?? 'Value';
  const line = [...setCookies].reverse().find((c) => c.split(';')[0].split('=')[0].trim() === name);
  if (!line) return { found: false, value: undefined };
  const [first, ...rest] = line.split(';');
  if (attr === 'Value') return { found: true, value: first.slice(first.indexOf('=') + 1).trim() };
  for (const r of rest) {
    const [k, ...v] = r.split('=');
    if (cookieAttributes[k.trim().toLowerCase()] === attr) return { found: true, value: v.length ? v.join('=').trim() : true };
  }
  return { found: false, value: undefined };
}

export function runQuery(q: Query, r: Response): Found {
  if (q.kind === 'status') return { found: true, value: r.status };
  if (q.kind === 'body') return { found: true, value: r.text };
  if (q.kind === 'header') {
    const values = r.headers.filter(([k]) => k.toLowerCase() === q.arg.toLowerCase()).map(([, v]) => v);
    return values.length ? { found: true, value: values.length === 1 ? values[0] : values } : { found: false, value: undefined };
  }
  if (q.kind === 'cookie') return cookieQuery(r.setCookies, q.arg);
  if (q.kind === 'regex') {
    const m = new RegExp(q.arg).exec(r.text);
    return m && m[1] !== undefined ? { found: true, value: m[1] } : { found: false, value: undefined };
  }
  if (r.json === undefined) return { found: false, value: undefined };
  const nodes = jsonPathNodes(r.json, q.arg);
  if (!nodes.length) return { found: false, value: undefined };
  return { found: true, value: nodes.length === 1 ? nodes[0].value : nodes.map((n) => n.value) };
}

export function applyFilters(found: Found, filters: Filter[]): Found {
  let { value } = found;
  if (!found.found) return found;
  for (const f of filters) {
    if (f.name === 'count') {
      if (!Array.isArray(value)) return { found: false, value: undefined };
      value = value.length;
    } else if (f.name === 'nth' || f.name === 'first' || f.name === 'last') {
      if (!Array.isArray(value)) return { found: false, value: undefined };
      const n = f.name === 'nth' ? f.n : 0;
      const k = f.name === 'first' ? 0 : f.name === 'last' ? value.length - 1 : n < 0 ? value.length + n : n;
      if (k < 0 || k >= value.length) return { found: false, value: undefined };
      value = value[k];
    } else if (f.name === 'toInt') value = Math.trunc(Number(value));
    else if (f.name === 'toFloat') value = Number(value);
    else if (f.name === 'toString') value = typeof value === 'string' ? value : JSON.stringify(value);
  }
  return { found: true, value };
}

/** Valeur d'une variable typée comme Hurl : un nombre ou un booléen écrit en texte redevient nombre ou booléen. */
export function typed(v: string): unknown {
  if (/^-?\d+(\.\d+)?$/.test(v) && !/^-?0\d/.test(v)) return Number(v);
  if (v === 'true' || v === 'false') return v === 'true';
  return v;
}

/** Accolade écrite \\u{7b} dans une chaîne : lue comme du texte, jamais comme le début d'une variable. */
export const BRACE = '\uE000';
/** Texte d'une valeur, accolades doubles marquées pour s'écrire \\u{7b}. */
export const lit = (s: string) => s.replace(/\{(?=\{)/g, BRACE);
const unmark = (s: string) => s.replace(/\uE000/g, '{');

/** Remplace {{nom}} par les valeurs ; une variable inconnue reste écrite ; une accolade écrite \\u{7b} reste du texte. */
export const fill = (text: string, vars: Record<string, string>) => unmark(text.replace(/\{\{\s*([A-Za-z0-9_]+)\s*\}\}/g, (m, n) => (n in vars ? vars[n] : m)));

const isoDate = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function predicateHolds(p: Predicate, found: Found, expected: unknown): boolean {
  const v = found.value;
  switch (p.func) {
    case 'exists':
      return found.found;
    case 'isEmpty':
      return found.found && (v === '' || (Array.isArray(v) && !v.length) || (Boolean(v) && typeof v === 'object' && !Array.isArray(v) && !Object.keys(v as object).length));
    case 'isInteger':
      return typeof v === 'number' && Number.isInteger(v);
    case 'isFloat':
      return typeof v === 'number' && !Number.isInteger(v);
    case 'isNumber':
      return typeof v === 'number';
    case 'isString':
      return typeof v === 'string';
    case 'isBoolean':
      return typeof v === 'boolean';
    case 'isList':
    case 'isCollection':
      return Array.isArray(v);
    case 'isObject':
      return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
    case 'isIsoDate':
      return typeof v === 'string' && isoDate.test(v);
    case 'isUuid':
      return typeof v === 'string' && uuid.test(v);
  }
  if (!found.found) return false;
  switch (p.func) {
    case '==':
    case '!=':
    case '<':
    case '<=':
    case '>':
    case '>=':
      return compare(p.func, v, expected);
    case 'contains':
      return typeof v === 'string' ? typeof expected === 'string' && v.includes(expected) : Array.isArray(v) && v.some((x) => deepEqual(x, expected));
    case 'includes':
      return Array.isArray(v) && v.some((x) => deepEqual(x, expected));
    case 'startsWith':
      return typeof v === 'string' && typeof expected === 'string' && v.startsWith(expected);
    case 'endsWith':
      return typeof v === 'string' && typeof expected === 'string' && v.endsWith(expected);
    case 'matches':
      return typeof v === 'string' && new RegExp(String(expected)).test(v);
  }
  return false;
}

export type CheckResult = { ok: boolean; expected: string; actual: string };

const shown = (v: unknown) => (v === undefined ? 'absent' : JSON.stringify(v));

/** Évalue une assertion écrite sur une réponse, variables {{nom}} remplacées. */
export function check(text: string, r: Response, vars: Record<string, string>): CheckResult {
  const a = parseAssert(text, 0);
  if (a.query.kind !== 'status' && a.query.kind !== 'body') (a.query as any).arg = fill((a.query as any).arg, vars);
  const found = applyFilters(runQuery(a.query, r), a.filters);
  const pv = a.predicate.value;
  const expected =
    pv?.type === 'placeholder' ? (pv.name in vars ? typed(vars[pv.name]) : undefined) : pv?.type === 'template' ? fill(pv.text, vars) : pv?.type === 'regex' ? pv.source : pv?.value;
  const holds = predicateHolds(a.predicate, found, expected);
  const resolved = pv && (pv.type === 'placeholder' || pv.type === 'template') ? ` (${shown(expected)})` : '';
  return { ok: a.predicate.not ? !holds : holds, expected: `${text}${resolved}`, actual: shown(found.value) };
}

/** Lit une capture sur une réponse ; undefined quand la valeur manque. */
export function captureValue(c: HurlCapture, r: Response, vars: Record<string, string>): unknown {
  const text = 'query' in c ? c.query : 'json' in c ? `jsonpath ${quote(c.json)}` : `header ${quote(c.header)}`;
  const q = parseQueryWithFilters(text, 0);
  if (q.query.kind !== 'status' && q.query.kind !== 'body') (q.query as any).arg = fill((q.query as any).arg, vars);
  const found = applyFilters(runQuery(q.query, r), q.filters);
  return found.found ? found.value : undefined;
}

export const captureText = (c: HurlCapture) => ('query' in c ? c.query : 'json' in c ? `jsonpath ${quote(c.json)}` : `header ${quote(c.header)}`);

/** Sorte d'une assertion : liée (égalité à une variable), exacte (égalité), de forme (prédicat de type ou de forme). */
export function assertKind(text: string): 'liée' | 'exacte' | 'forme' {
  try {
    const a = parseAssert(text, 0);
    const v = a.predicate.value;
    if ((a.predicate.func === '==' || a.predicate.func === 'includes' || a.predicate.func === 'contains') && !a.predicate.not) {
      if (v?.type === 'placeholder' || (v?.type === 'template' && /^\{\{\s*[A-Za-z0-9_]+\s*\}\}$/.test(v.text))) return 'liée';
      return 'exacte';
    }
    if (a.query.kind === 'jsonpath' && /\{\{/.test(a.query.arg) && a.predicate.func === 'exists') return 'liée';
    return a.filters.some((f) => f.name === 'count') && a.predicate.func === '==' ? 'exacte' : 'forme';
  } catch {
    return 'exacte';
  }
}

/* Écriture d'un parcours. */

/** Assertion de forme d'une valeur : isInteger, isIsoDate, isUuid, matches /\\S/ … */
export function shapeOf(v: unknown): string {
  if (typeof v === 'number') return Number.isInteger(v) ? 'isInteger' : 'isNumber';
  if (typeof v === 'boolean') return 'isBoolean';
  if (typeof v === 'string') return uuid.test(v) ? 'isUuid' : isoDate.test(v) ? 'isIsoDate' : /^\d{4}-\d{2}-\d{2}$/.test(v) ? 'matches /^\\d{4}-\\d{2}-\\d{2}$/' : 'matches /\\S/';
  if (Array.isArray(v)) return 'isList';
  if (v && typeof v === 'object') return 'isObject';
  return 'exists';
}

/**
 * Forme commune d'une valeur ignorée aux deux passages ; null quand elle manque, change de forme ou n'est pas une valeur simple.
 */
export function sameShape(query: string, body1: unknown, vars1: Record<string, string>, body2: unknown, vars2: Record<string, string>): string | null {
  try {
    const { query: q } = parseQuery(query, 0);
    if (q.kind !== 'jsonpath') return null;
    const a = jsonPathNodes(body1, fill(q.arg, vars1));
    const b = jsonPathNodes(body2, fill(q.arg, vars2));
    if (a.length !== 1 || b.length !== 1 || a[0].value === null || typeof a[0].value === 'object') return null;
    const s1 = shapeOf(a[0].value);
    return s1 === shapeOf(b[0].value) && s1 !== 'exists' ? s1 : null;
  } catch {
    return null;
  }
}

/** Chemin JSONPath d'un nœud : $.items[0].id. */
export function jsonPathOf(path: (string | number)[]): string {
  return '$' + path.map((p) => (typeof p === 'number' ? `[${p}]` : /^[A-Za-z_][A-Za-z0-9_]*$/.test(p) ? `.${p}` : `['${lit(p).replace(/\\/g, '\\\\').replace(/'/g, "\\'")}']`)).join('');
}

/** Littéral de prédicat. */
function literal(v: unknown): string {
  return typeof v === 'string' ? quote(lit(v)) : JSON.stringify(v);
}

type Vars = Record<string, string>;
export type Pass = { body: unknown; headers: Record<string, string>; vars: Vars };

const idKey = /^(id|uuid|key|token)$|(Id|_id|Uuid|Token|_token)$/;

/**
 * Assertions déduites d'un pas : par deux passages, une valeur égale à une variable dans les deux est liée, une valeur
 * qui change est de forme, une valeur stable est exacte. Sans second passage, aucune valeur n'est de forme.
 * `skip` : chemins déjà vérifiés par l'agent ou ignorés ; `ordered` : listes comparées par rang.
 */
export function inferAsserts(first: Pass, second: Pass | null, options: { skip?: string[]; generated?: string[]; ordered?: boolean; ownCaptures?: string[]; volatile?: (path: string, value: unknown) => string | null } = {}): { asserts: string[]; ignored: { query: string; reason: string }[] } {
  const out: string[] = [];
  const ignored: { query: string; reason: string }[] = [];
  const skip = options.skip ?? [];
  const generated = new Set(options.generated ?? []);
  const own = new Set(options.ownCaptures ?? []);
  const skipped = (p: string) => skip.some((s) => p === s || p.startsWith(s + '.') || p.startsWith(s + '['));

  const boundTo = (v1: unknown, v2: unknown, hasSecond: boolean): string | null => {
    if (v1 === null || typeof v1 === 'object' || typeof v1 === 'boolean') return null;
    const s1 = String(v1);
    for (const [name, value] of Object.entries(first.vars)) {
      if (!value || value !== s1 || own.has(name)) continue;
      if (hasSecond && second && String(v2) !== second.vars[name]) continue;
      return name;
    }
    return null;
  };

  const template = (v1: unknown, v2: unknown): string | null => {
    if (typeof v1 !== 'string') return null;
    let t = lit(v1);
    for (const [name, value] of Object.entries(first.vars)) {
      if (!value || own.has(name) || (generated.has(name) ? value.length < 4 : value.length < 2)) continue;
      const esc = value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      t = t.replace(new RegExp(`(?<![0-9A-Za-z])${esc}(?![0-9A-Za-z])`, 'g'), `{{${name}}}`);
    }
    if (t === lit(v1)) return null;
    if (second && typeof v2 === 'string' && fill(t, second.vars) !== v2) return null;
    if (!second && !Object.keys(first.vars).some((n) => generated.has(n) && t.includes(`{{${n}}}`)) && v1.length < 3) return null;
    return t;
  };


  const leaf = (query: string, v1: unknown, v2: unknown, hasSecond: boolean) => {
    if (skipped(query)) return;
    const reason = options.volatile?.(query, v1);
    if (reason) {
      ignored.push({ query: `jsonpath ${quote(query)}`, reason });
      return;
    }
    const q = `jsonpath ${quote(query)}`;
    if (!hasSecond && v1 !== null && typeof v1 !== 'object' && [...own].some((n) => first.vars[n] === String(v1))) return void out.push(`${q} exists`);
    const bound = boundTo(v1, v2, hasSecond);
    if (bound) return void out.push(`${q} == ${typeof v1 === 'number' ? `{{${bound}}}` : `"{{${bound}}}"`}`);
    const t = template(v1, v2);
    if (t) return void out.push(`${q} == ${quote(t)}`);
    if (hasSecond && !deepEqual(v1, v2)) return void out.push(`${q} ${v1 === null || v2 === null ? 'exists' : shapeOf(v1)}`);
    if (v1 && typeof v1 === 'object') return void out.push(`${q} isEmpty`);
    out.push(`${q} == ${literal(v1)}`);
  };

  type Key = { key: string; lit: (v: unknown) => string; peer: (v: unknown, a2: unknown[]) => unknown };

  /** Clé d'une liste d'objets : un champ présent partout, de valeurs distinctes, liées à une variable ou stables. */
  const keyOf = (a1: unknown[], a2: unknown[] | null): Key | null => {
    if (!a1.length || !a1.every((x) => x && typeof x === 'object' && !Array.isArray(x))) return null;
    const at = (x: unknown, k: string) => (x && typeof x === 'object' ? (x as Record<string, unknown>)[k] : undefined);
    const fields = Object.keys(a1[0] as object).filter(
      (k) =>
        /^[A-Za-z_][A-Za-z0-9_]*$/.test(k) && a1.every((x) => ['string', 'number'].includes(typeof at(x, k)) && !/['\\"{}]/.test(String(at(x, k)))) && new Set(a1.map((x) => at(x, k))).size === a1.length,
    );
    const nameOf = (v: unknown) => boundTo(v, undefined, false);
    for (const k of fields) {
      const names = a1.map((x) => nameOf(at(x, k)));
      if (names.some((n) => !n)) continue;
      if (a2 && !names.every((n) => a2.some((y) => String(at(y, k)) === second!.vars[n!]))) continue;
      return {
        key: k,
        lit: (v) => (typeof v === 'number' ? `{{${nameOf(v)}}}` : `'{{${nameOf(v)}}}'`),
        peer: (v, list) => list.find((y) => String(at(y, k)) === second?.vars[nameOf(v)!]),
      };
    }
    for (const k of fields) {
      if (a2 && !(a2.length === a1.length && a1.every((x) => a2.some((y) => at(y, k) === at(x, k))))) continue;
      return { key: k, lit: (v) => (typeof v === 'number' ? String(v) : `'${v}'`), peer: (v, list) => list.find((y) => at(y, k) === v) };
    }
    return null;
  };

  const walk = (path: string, v1: unknown, v2: unknown, hasSecond: boolean) => {
    if (skipped(path)) return;
    if (Array.isArray(v1)) {
      const a2 = hasSecond && Array.isArray(v2) ? v2 : null;
      if (hasSecond && (!a2 || a2.length !== v1.length)) return void out.push(`jsonpath ${quote(path)} isList`);
      out.push(`jsonpath ${quote(path)} count == ${v1.length}`);
      if (!v1.length) return;
      if (!options.ordered && v1.every((x) => x === null || typeof x !== 'object')) {
        const stable = !a2 || v1.every((x) => a2.some((y) => deepEqual(x, y)));
        if (stable) {
          for (const x of new Set(v1)) {
            const bound = boundTo(x, undefined, false);
            out.push(`jsonpath ${quote(path)} contains ${bound ? (typeof x === 'number' ? `{{${bound}}}` : `"{{${bound}}}"`) : literal(x)}`);
          }
          return;
        }
      }
      const key = options.ordered ? null : keyOf(v1, a2);
      if (key) {
        v1.forEach((x) => {
          const kv = (x as any)[key.key];
          const base = `${path}[?@.${key.key}==${key.lit(kv)}]`;
          const peer = a2 ? (key.peer(kv, a2) ?? null) : null;
          for (const [k, x1] of Object.entries(x as object)) {
            if (k === key.key) continue;
            walk(`${base}${/^[A-Za-z_][A-Za-z0-9_]*$/.test(k) ? `.${k}` : `['${lit(k).replace(/\\/g, '\\\\').replace(/'/g, "\\'")}']`}`, x1, (peer as any)?.[k], hasSecond && peer !== null);
          }
        });
        return;
      }
      v1.forEach((x, i) => walk(`${path}[${i}]`, x, a2?.[i], hasSecond));
      return;
    }
    if (v1 && typeof v1 === 'object') {
      const o2 = hasSecond && v2 && typeof v2 === 'object' && !Array.isArray(v2) ? (v2 as Record<string, unknown>) : null;
      const keys = Object.keys(v1);
      if (!keys.length) return leaf(path, v1, v2, hasSecond);
      for (const k of keys) walk(path === '$' ? jsonPathOf([k]) : `${path}${jsonPathOf([k]).slice(1)}`, (v1 as any)[k], o2?.[k], hasSecond && o2 !== null && k in o2);
      return;
    }
    leaf(path, v1, v2, hasSecond);
  };

  for (const [name, value] of Object.entries(first.headers).sort(([a], [b]) => a.localeCompare(b))) {
    const q = `header ${quote(name)}`;
    if (skip.includes(q)) continue;
    const other = second?.headers[name];
    const t = template(value, other);
    if (t) out.push(`${q} == ${quote(t)}`);
    else if (second && other !== value) out.push(`${q} exists`);
    else out.push(`${q} == ${quote(lit(value))}`);
  }
  if (typeof first.body === 'string') {
    if (first.body && !skip.includes('body')) {
      if (second && second.body !== first.body) out.push('body matches /\\S/');
      else if (first.body.length <= 200) out.push(`body == ${quote(lit(first.body))}`);
      else out.push('body isString');
    }
  } else if (first.body !== undefined && first.body !== null) walk('$', first.body, second?.body, Boolean(second));
  return { asserts: out, ignored };
}

/** Chemin vérifié par une assertion ou une valeur ignorée : le texte entre guillemets d'une requête jsonpath, ou la requête. */
export function checkedPath(text: string): string {
  try {
    const { query } = parseQuery(text, 0);
    return query.kind === 'jsonpath' ? query.arg : query.kind === 'header' ? `header ${quote(query.arg.toLowerCase())}` : query.kind;
  } catch {
    return text;
  }
}

function renderJson(text: string): string {
  try {
    const value = JSON.parse(text.replace(/\$\{([A-Za-z0-9_]+)\}/g, '"\u0000$1"'));
    const one = JSON.stringify(value);
    const out = (one.length <= 72 ? one.replace(/,"/g, ', "').replace(/":/g, '": ') : JSON.stringify(value, null, 2)).replace(/\{(?=\{)/g, '\\u007b');
    return out.replace(/"\\u0000([A-Za-z0-9_]+)"/g, '{{$1}}');
  } catch {
    return toHurl(text);
  }
}

/** Texte Hurl d'un parcours enregistré ; adresse absolue sur l'origine du projet. */
export function renderHurl(entries: HurlEntry[], baseUrl: string, account?: string | null): string {
  const origin = baseUrl.replace(/\/+$/, '');
  const blocks = entries.map((e) => {
    const r = e.request;
    const lines = [`# ${e.alias}`, `${r.method} ${origin}${toHurl(r.path)}`];
    for (const [k, v] of Object.entries(r.headers ?? {})) lines.push(`${k}: ${toHurl(v)}`);
    if (e.retry) lines.push('[Options]', `retry: ${e.retry.count}`, `retry-interval: ${e.retry.intervalMs}ms`);
    if (r.cookies) lines.push('[Cookies]', ...Object.entries(r.cookies).map(([k, v]) => `${k}: ${toHurl(v)}`));
    if (r.form) lines.push('[Form]', ...Object.entries(r.form).map(([k, v]) => `${k}: ${toHurl(v)}`));
    if (r.json !== undefined) lines.push(renderJson(JSON.stringify(r.json)));
    else if (r.body !== undefined && r.body !== '') lines.push(r.bodyType === 'json' ? renderJson(r.body) : ['```', toHurl(r.body), '```'].join('\n'));
    if (e.status !== undefined) {
      lines.push(`HTTP ${e.status}`);
      if (e.capture && Object.keys(e.capture).length) lines.push('[Captures]', ...Object.entries(e.capture).map(([k, c]) => `${k}: ${captureText(c)}`));
      if (e.asserts?.length || e.ignored?.length) {
        lines.push('[Asserts]');
        lines.push(...(e.asserts ?? []));
        for (const i of e.ignored ?? []) lines.push(`# ${i.query} ignorée : ${i.reason}`);
      }
    }
    return lines.join('\n');
  });
  return (account ? `# compte : ${account}\n\n` : '') + blocks.join('\n\n') + '\n';
}

/** Bloc de la requête d'une entrée, pour comparer un texte corrigé aux pas enregistrés. */
export function requestBlock(e: HurlEntry, baseUrl: string): string {
  return renderHurl([{ alias: '', request: e.request, retry: e.retry, ...(e.capture ? { status: 0, capture: e.capture } : {}) }], baseUrl);
}

/** Ligne d'une assertion dans l'entrée `i` d'un texte ; la ligne de la requête à défaut. */
export function assertLine(text: string, entries: HurlEntry[], i: number, expected: string): number {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const start = entries[i].line!;
  const end = entries[i + 1]?.line ?? lines.length + 1;
  for (let k = start; k < end; k++) {
    const t = stripComment(lines[k - 1].trim());
    if (t && (expected === t || expected.startsWith(t + ' ('))) return k;
  }
  return start;
}

/**
 * Relecture d'un texte que le banc a écrit : lu comme un texte reçu, chaque assertion vérifiée sur la réponse
 * enregistrée de son pas. Rend les défauts, avec leur ligne ; vide quand le texte se relit et tient.
 */
export function rereadText(text: string, baseUrl: string, steps: { response: Response; vars: Record<string, string> }[]): string[] {
  let entries: HurlEntry[];
  try {
    entries = parseHurl(text, baseUrl);
  } catch (e) {
    return [(e as Error).message];
  }
  const out: string[] = [];
  entries.forEach((e, i) => {
    const step = steps[i];
    if (!step) return;
    if (e.status !== undefined && e.status !== step.response.status) out.push(`ligne ${e.line} : HTTP ${e.status}, enregistré ${step.response.status}`);
    for (const a of e.asserts ?? []) {
      if (/^cookie\s/.test(a) || (/^header\s/.test(a) && !step.response.headers.some(([k]) => k === /"(.*?)"/.exec(a)?.[1]?.toLowerCase()))) continue;
      let c: CheckResult;
      try {
        c = check(a, step.response, step.vars);
      } catch (err) {
        out.push(`ligne ${assertLine(text, entries, i, a)} : ${(err as Error).message}`);
        continue;
      }
      if (!c.ok) out.push(`ligne ${assertLine(text, entries, i, a)} : attendu ${c.expected}, enregistré ${c.actual}`);
    }
  });
  return out;
}
