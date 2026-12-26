import { diffArrays } from 'diff';
import type { Invariants, Rules, Tolerance } from './config.ts';
import type { BinaryBody } from './hurl.ts';
import type { Vitals } from './site/vitals.ts';
import { leftOut, livingRule, withoutLiving } from './living.ts';

export type NetworkEntry = {
  method: string;
  path: string;
  origin?: string;
  status: number;
  type: string;
  durationMs: number;
  failure?: string;
  /** Requête partie avec sa page (keepalive, sendBeacon au départ du document) : poursuivie par le navigateur, sans réponse lue par la page. */
  departed?: true;
  /** Requête vivante (règle volatile `whole`) : ni comparée, ni comptée par les invariants, ni attendue. */
  living?: true;
  /** Réponse posée par un double du parcours : son échec est voulu, il n'est pas celui du site. */
  doubled?: true;
};

/**
 * Attente de stabilisation d'un pas. transientMs : attente de zones passagères vides (display.json transientSelectors),
 * transientCapped quand son plafond a été atteint avec une notification encore affichée.
 */
/**
 * Attente de stabilisation d'un pas : calme du réseau, rendu (tâches en file, animations et transitions de durée finie),
 * notifications passagères ; `displayMs`, animations attendues par la mesure d'affichage (page de mesure, chaque largeur).
 */
export type SettleTime = { networkMs: number; renderingMs: number; capped: boolean; transientMs?: number; transientCapped?: boolean; displayMs?: number; displayCapped?: boolean };

export type Measures = {
  url: string;
  aria: string[];
  text: string[];
  network: NetworkEntry[];
  console: string[];
  pageHeight: number;
  durationMs: number;
  /** Attente de stabilisation du pas, sommée sur ses attentes : calme du réseau, puis rendu ; capped quand un plafond a été atteint. */
  settle?: SettleTime;
  /** Temps de page joué par le pas, en ms, quand le banc tient l'horloge ; le rejeu joue la même durée. */
  playedMs?: number;
  /** Fichiers déposés par une action `upload` : chemin relatif au dossier bench/, taille en octets, type. */
  uploaded?: { file: string; size: number; type: string }[];
  /** Chargement et réactivité de la page d'un site externe, cumulés depuis son ouverture. */
  vitals?: Vitals;
  /** Texte de chaque notification apparue pendant le pas dans une zone passagère déclarée, dans l'ordre d'apparition. */
  transient?: string[];
  /** Échange d'un pas HTTP : les mesures de page restent vides. */
  http?: HttpExchange;
};

/**
 * Requête envoyée et réponse reçue par un pas HTTP ; le corps est la valeur JSON lue, ou le texte. Un corps binaire est
 * gardé par son relevé (binary) et son corps est alors ce relevé en clair (binaryText), jamais son texte.
 */
export type HttpExchange = {
  method: string;
  path: string;
  status: number;
  headers: Record<string, string>;
  body: unknown;
  binary?: BinaryBody;
  captured: Variables;
  /** Assertions du pas qui ne tiennent pas ; absent d'un pas sans assertions, comparé à son enregistrement entier. */
  failed?: { expected: string; actual: string }[];
  /** Envois d'une requête reprise jusqu'à ce que ses assertions tiennent. */
  attempts?: number;
};

export type Deviation = {
  measure: string;
  class: 'strict' | 'budget' | 'invariant';
  kind: string;
  reference: unknown;
  observed: unknown;
};

export type VolatileIgnored = { measure: string; rules: string[]; reference: string; observed: string };

export type StepComparison = { deviations: Deviation[]; volatileIgnored: VolatileIgnored[] };

export type Variables = Record<string, string>;

/** Valeur d'une ligne : après « clé: » pour un corps ou un en-tête, la ligne entière ailleurs. */
const wholeOf = (line: string, measure: string) => (measure === 'body' || measure === 'headers' ? line.slice(line.indexOf(': ') + 2) : line).trim();

/**
 * Variables présentes dans une valeur : une variable générée (préfixe et suffixe aléatoire) partout où elle apparaît,
 * une variable capturée seulement quand elle est la valeur entière (« 1 » ne masque pas 127.0.0.1).
 */
export function variablesIn(value: string, measure: string, variables: Variables, captured: string[] = []): string[] {
  const whole = wholeOf(value, measure);
  return Object.entries(variables)
    .filter(([name, v]) => v && (captured.includes(name) ? whole === v || whole === JSON.stringify(v) : value.includes(v)))
    .map(([name]) => name);
}

const uuid = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}';
/** Adresse que la page fabrique (`blob:`), tirée au hasard à chaque ouverture ; copie dans bin/browser-projection-runtime.ts. */
const blobAddress = new RegExp(`blob:(?:https?://[^/\\s"]+|null)/${uuid}`, 'gi');
/** Une requête `blob:` garde l'origine de sa page dans son chemin : `https://site.example/<uuid>`. */
const blobPath = new RegExp(`^(?:https?://[^/]+|null)/${uuid}$`, 'i');
export const isBlobRequest = ({ method, path }: Pick<NetworkEntry, 'method' | 'path'>): boolean => method === 'GET' && blobPath.test(path);

export function mask(value: string, measure: string, rules: Rules, variables: Variables, captured: string[] = []): { masked: string; rules: string[] } {
  let masked = value.replace(blobAddress, '⟨blob⟩');
  for (const name of variablesIn(value, measure, variables, captured)) {
    const v = variables[name];
    const keyed = measure === 'body' || measure === 'headers';
    masked = captured.includes(name) ? (keyed ? masked.slice(0, masked.indexOf(': ') + 2) : '') + '${' + name + '}' : masked.split(v).join('${' + name + '}');
  }
  const applied: string[] = [];
  for (const rule of rules.volatile) {
    if (rule.whole || !rule.measures.includes(measure)) continue;
    const re = new RegExp(rule.pattern, 'g');
    if (re.test(masked)) {
      applied.push(rule.name);
      masked = masked.replace(new RegExp(rule.pattern, 'g'), `⟨${rule.name}⟩`);
    }
  }
  return { masked, rules: applied };
}

/**
 * Clé de regroupement d'un écart : ses valeurs masquées par les règles volatiles, pour qu'un même écart dont seule une
 * valeur volatile diffère (une date-heure) tombe dans un seul groupe ; rend aussi les règles appliquées.
 */
export function deviationKey(d: { measure: string; class: string; kind: string; reference: unknown; observed: unknown }, rules?: Rules) {
  const applied = new Set<string>();
  const masked = (v: unknown) => {
    if (!rules || typeof v !== 'string') return v;
    const m = mask(v, d.measure, rules, {});
    m.rules.forEach((r) => applied.add(r));
    return m.masked;
  };
  const key = JSON.stringify([d.measure, d.class, d.kind, masked(d.reference), masked(d.observed)]);
  return { key, rules: [...applied] };
}

function compareLines(
  measure: string,
  ref: string[],
  obs: string[],
  rules: Rules,
  refVars: Variables,
  obsVars: Variables,
  out: StepComparison,
  captured: string[] = [],
) {
  const living = { reference: withoutLiving(ref, measure, rules), observed: withoutLiving(obs, measure, rules) };
  out.volatileIgnored.push(...leftOut(measure, living.reference, living.observed));
  ref = living.reference.kept;
  obs = living.observed.kept;
  const refMasked = ref.map((l) => mask(l, measure, rules, refVars, captured));
  const obsMasked = obs.map((l) => mask(l, measure, rules, obsVars, captured));
  const parts = diffArrays(
    refMasked.map((m) => m.masked),
    obsMasked.map((m) => m.masked),
  );
  let i = 0;
  let j = 0;
  for (let p = 0; p < parts.length; p++) {
    const part = parts[p];
    const n = part.value.length;
    if (!part.added && !part.removed) {
      for (let k = 0; k < n; k++) {
        const r = ref[i + k];
        const o = obs[j + k];
        if (r !== o) {
          const applied = [...new Set([...refMasked[i + k].rules, ...obsMasked[j + k].rules])];
          if (applied.length) out.volatileIgnored.push({ measure, rules: applied, reference: r, observed: o });
        }
      }
      i += n;
      j += n;
    } else if (part.removed) {
      const next = parts[p + 1];
      if (next?.added) {
        const m = next.value.length;
        if (measure === 'aria') {
          for (const [r, o] of alignAria(part.value, next.value)) {
            if (r !== null && o !== null) out.deviations.push({ measure, class: 'strict', kind: 'changed', reference: ref[i + r], observed: obs[j + o] });
            else if (r !== null) out.deviations.push({ measure, class: 'strict', kind: 'removed', reference: ref[i + r], observed: null });
            else out.deviations.push({ measure, class: 'strict', kind: 'added', reference: null, observed: obs[j + o!] });
          }
        } else {
          const paired = Math.min(n, m);
          for (let k = 0; k < paired; k++) {
            out.deviations.push({ measure, class: 'strict', kind: 'changed', reference: ref[i + k], observed: obs[j + k] });
          }
          for (let k = paired; k < n; k++) {
            out.deviations.push({ measure, class: 'strict', kind: 'removed', reference: ref[i + k], observed: null });
          }
          for (let k = paired; k < m; k++) {
            out.deviations.push({ measure, class: 'strict', kind: 'added', reference: null, observed: obs[j + k] });
          }
        }
        i += n;
        j += m;
        p++;
      } else {
        for (let k = 0; k < n; k++) {
          out.deviations.push({ measure, class: 'strict', kind: 'removed', reference: ref[i + k], observed: null });
        }
        i += n;
      }
    } else {
      for (let k = 0; k < n; k++) {
        out.deviations.push({ measure, class: 'strict', kind: 'added', reference: null, observed: obs[j + k] });
      }
      j += n;
    }
  }
}

type AriaNode = { depth: number; role: string; name: string };

/** Lit une ligne d'arbre d'accessibilité : profondeur, rôle, nom (entre guillemets ou valeur après « : »). */
export function parseAriaLine(line: string): AriaNode {
  const m = /^(\s*)- ([^\s:"]+)(?: "((?:[^"\\]|\\.)*)")?(.*)$/.exec(line);
  if (!m) return { depth: (/^\s*/.exec(line)?.[0].length ?? 0) / 2, role: '', name: line.trim() };
  const rest = m[4];
  const value = /^(?: \[[^\]]*\])*: (.*)$/.exec(rest)?.[1];
  return { depth: m[1].length / 2, role: m[2], name: m[3] ?? value ?? '' };
}

function similarity(a: AriaNode, b: AriaNode): number {
  const sameRole = a.role === b.role;
  const sameName = a.name !== '' && a.name === b.name;
  const nearName = !sameName && a.name !== '' && b.name !== '' && (a.name.startsWith(b.name) || b.name.startsWith(a.name));
  if (!sameName && !(sameRole && (nearName || a.depth === b.depth))) return 0;
  return (sameRole ? 3 : 0) + (sameName ? 2 : nearName ? 1 : 0) + (a.depth === b.depth ? 1 : 0);
}

/**
 * Aligne un bloc de lignes retirées sur un bloc de lignes ajoutées : un nœud de même nom, ou de même rôle à la même
 * profondeur ou d'un nom voisin, est apparié (changé), de préférence à la même profondeur ; les autres sont retirés ou ajoutés. L'ordre des lignes est conservé.
 */
export function alignAria(removed: string[], added: string[]): [number | null, number | null][] {
  const a = removed.map(parseAriaLine);
  const b = added.map(parseAriaLine);
  const n = a.length;
  const m = b.length;
  const score: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let x = n - 1; x >= 0; x--) {
    for (let y = m - 1; y >= 0; y--) {
      const s = similarity(a[x], b[y]);
      score[x][y] = Math.max(score[x + 1][y], score[x][y + 1], s ? s + score[x + 1][y + 1] : 0);
    }
  }
  const ops: [number | null, number | null][] = [];
  let x = 0;
  let y = 0;
  while (x < n || y < m) {
    if (x < n && y < m) {
      const s = similarity(a[x], b[y]);
      if (s && score[x][y] === s + score[x + 1][y + 1]) {
        ops.push([x++, y++]);
        continue;
      }
      if (score[x][y] === score[x + 1][y]) ops.push([x++, null]);
      else ops.push([null, y++]);
    } else if (x < n) ops.push([x++, null]);
    else ops.push([null, y++]);
  }
  return ops;
}

/** Différence brute de deux listes de lignes, sans règle de volatilité : lignes ajoutées, retirées ou changées. */
export function lineChanges(measure: string, before: string[], after: string[]): Deviation[] {
  const out: StepComparison = { deviations: [], volatileIgnored: [] };
  const none: Rules = { version: 0, volatile: [], budgets: {} as Rules['budgets'] };
  compareLines(measure, before, after, none, {}, {}, out);
  return out.deviations;
}

/** Requête comparée : méthode et chemin masqués (règles volatiles, variables), et son issue. */
export function signature(e: NetworkEntry, rules: Rules, vars: Variables): { key: string; status: string } {
  return { key: `${e.method} ${mask(e.path, 'network', rules, vars).masked}`, status: e.failure ? `échec ${e.failure}` : e.departed ? departedStatus : String(e.status) };
}

const departedStatus = 'partie avec la page';

/**
 * Même issue de requête : statuts égaux, ou requête partie avec sa page d'un côté et réponse reçue de l'autre (une requête
 * émise au départ de la page est tantôt vue répondue, tantôt poursuivie hors de la page) ; un échec reste un échec.
 */
function sameOutcome(a: string, b: string): boolean {
  if (a === b) return true;
  const answered = (s: string) => /^\d+$/.test(s) && s !== '0';
  return (a === departedStatus && answered(b)) || (b === departedStatus && answered(a));
}

/** Requêtes d'icône navigateur automatiques (headed vs headless) : ignorées à la comparaison réseau. */
export function isBrowserIconRequest(e: Pick<NetworkEntry, 'method' | 'path'>): boolean {
  return e.method === 'GET' && /^\/(?:favicon\.ico|icon\.svg|apple-touch-icon[^/]*)(?:[?#]|$)/i.test(e.path);
}

/** Requêtes à comparer : celles qu'aucune règle ne dit vivantes, sans les adresses que la page fabrique. */
const comparable = (entries: NetworkEntry[], rules: Rules) => entries.filter((e) => !e.living && !isBlobRequest(e) && livingRule(e.path, 'network', rules) === null);

function compareNetwork(ref: NetworkEntry[], obs: NetworkEntry[], rules: Rules, refVars: Variables, obsVars: Variables, out: StepComparison) {
  const pending = obs.filter((e) => !isBrowserIconRequest(e)).map((e) => signature(e, rules, obsVars));
  const unmatched: { key: string; status: string }[] = [];
  for (const r of ref.filter((e) => !isBrowserIconRequest(e)).map((e) => signature(e, rules, refVars))) {
    const exact = pending.findIndex((o) => o.key === r.key && sameOutcome(o.status, r.status));
    if (exact >= 0) {
      pending.splice(exact, 1);
      continue;
    }
    unmatched.push(r);
  }
  for (const r of unmatched) {
    const sameKey = pending.findIndex((o) => o.key === r.key);
    if (sameKey >= 0) {
      const [o] = pending.splice(sameKey, 1);
      out.deviations.push({ measure: 'network', class: 'strict', kind: 'changed', reference: `${r.key} → ${r.status}`, observed: `${o.key} → ${o.status}` });
    } else {
      out.deviations.push({ measure: 'network', class: 'strict', kind: 'removed', reference: `${r.key} → ${r.status}`, observed: null });
    }
  }
  for (const o of pending) {
    out.deviations.push({ measure: 'network', class: 'strict', kind: 'added', reference: null, observed: `${o.key} → ${o.status}` });
  }
}

export function allowed(reference: number, tolerance: Tolerance): number {
  return reference + Math.max(reference * tolerance.ratio, tolerance.absolute);
}

function budget(measure: string, reference: number, observed: number, tolerance: Tolerance, out: StepComparison) {
  const limit = allowed(reference, tolerance);
  if (observed > limit) {
    out.deviations.push({ measure, class: 'budget', kind: 'exceeded', reference, observed: { value: observed, allowed: Math.round(limit) } });
  }
}

/** Corps aplati en lignes « chemin: valeur JSON », clés triées (la base range les clés à sa façon) ; chemin à la manière de JSONPath sans « $. ». */
export function bodyEntries(body: unknown): { path: string; value: string }[] {
  if (typeof body === 'string') return body.split('\n').filter((l) => l.trim()).map((l) => ({ path: '', value: l }));
  const out: { path: string; value: string }[] = [];
  const walk = (v: unknown, at: string) => {
    if (Array.isArray(v)) {
      if (!v.length) out.push({ path: at || '$', value: '[]' });
      v.forEach((x, i) => walk(x, `${at}[${i}]`));
    } else if (v && typeof v === 'object') {
      const keys = Object.keys(v).sort();
      if (!keys.length) out.push({ path: at || '$', value: '{}' });
      for (const k of keys) walk((v as Record<string, unknown>)[k], at ? `${at}.${k}` : k);
    } else out.push({ path: at || '$', value: JSON.stringify(v ?? null) });
  };
  if (body !== undefined && body !== null && body !== '') walk(body, '');
  return out;
}

/** Une valeur capturée n'est masquée que lorsqu'elle est la valeur entière : « 57 » ne masque pas « 157 ». */
function bodyLines(body: unknown, captured: Variables): string[] {
  const names = Object.entries(captured);
  return bodyEntries(body).map(({ path, value }) => {
    const hit = names.find(([, v]) => value === JSON.stringify(v) || value === v);
    return `${path ? `${path}: ` : ''}${hit ? '${' + hit[0] + '}' : value}`;
  });
}

const split = (vars: Variables, captured: string[]) => {
  const generated: Variables = {};
  const taken: Variables = {};
  for (const [k, v] of Object.entries(vars)) (captured.includes(k) ? taken : generated)[k] = v;
  return { generated, taken };
};

/** Assertions et valeurs ignorées d'un pas HTTP écrit en texte Hurl. */
export type Checked = { asserts?: string[]; ignored?: { query: string }[] };

/** Chemin d'une requête jsonpath, rangs et filtres confondus : $.items[?@.id==1].title → items[*].title. */
export function generalPath(query: string): string | null {
  const m = /^jsonpath\s+"((?:[^"\\]|\\.)*)"/.exec(query.trim());
  if (!m) return null;
  return m[1]
    .replace(/\[\?(?:[^\[\]]|\[[^\]]*\])*\]/g, '[*]')
    .replace(/\[(?:-?\d+|\*)\]/g, '[*]')
    .replace(/\['([^']+)'\]/g, '.$1')
    .replace(/^\$\.?/, '');
}

/**
 * Forme de la réponse d'un pas écrit en texte Hurl, comparée à la réponse enregistrée : un champ absent de
 * l'enregistrement est ajouté ; une liste dont le nombre d'éléments change sans assertion count ni isList sur elle aussi.
 * Rangs confondus : une liste se compare sans ordre. Une valeur ignorée et ce qu'elle contient ne comptent pas.
 */
export function shapeDeviations(refBody: unknown, obsBody: unknown, checked: Checked = {}): Deviation[] {
  if (!refBody || typeof refBody !== 'object' || !obsBody || typeof obsBody !== 'object') return [];
  const ignored = (checked.ignored ?? []).map((i) => generalPath(i.query)).filter((p): p is string => p !== null);
  const counted = new Set(
    (checked.asserts ?? []).filter((a) => /\s(count\s|isList\b|isCollection\b)/.test(a)).map(generalPath).filter((p): p is string => p !== null),
  );
  const under = (p: string, roots: string[]) => roots.some((r) => r === '' || p === r || p.startsWith(r + '.') || p.startsWith(r + '['));
  type Shape = { nodes: Map<string, { at: string; value: unknown }>; lengths: Map<string, { n: number; at: string }> };
  const shapeOf = (body: unknown): Shape => {
    const nodes = new Map<string, { at: string; value: unknown }>();
    const lengths = new Map<string, { n: number; at: string }>();
    const walk = (v: unknown, at: string, general: string) => {
      if (Array.isArray(v)) {
        const l = lengths.get(general);
        lengths.set(general, { n: (l?.n ?? 0) + v.length, at: l?.at ?? at });
        if (v.length && !nodes.has(`${general}[*]`)) nodes.set(`${general}[*]`, { at: `${at}[0]`, value: v[0] });
        v.forEach((x, i) => walk(x, `${at}[${i}]`, `${general}[*]`));
      } else if (v && typeof v === 'object') {
        for (const [k, x] of Object.entries(v)) {
          const g = general ? `${general}.${k}` : k;
          const c = at ? `${at}.${k}` : k;
          if (!nodes.has(g)) nodes.set(g, { at: c, value: x });
          walk(x, c, g);
        }
      }
    };
    walk(body, '', '');
    return { nodes, lengths };
  };
  const ref = shapeOf(refBody);
  const obs = shapeOf(obsBody);
  const out: Deviation[] = [];
  for (const [g, node] of obs.nodes) {
    if (ref.nodes.has(g) || under(g, ignored)) continue;
    const parent = g.replace(/(\.[^.[\]]+|\[\*\])$/, '');
    if (parent !== g && parent && !ref.nodes.has(parent) && !ref.lengths.has(parent)) continue;
    out.push({ measure: 'body', class: 'strict', kind: 'added', reference: null, observed: `${node.at}: ${JSON.stringify(node.value)}` });
  }
  for (const [g, l] of obs.lengths) {
    const r = ref.lengths.get(g);
    if (!r || r.n === l.n || counted.has(g) || under(g, ignored)) continue;
    out.push({ measure: 'body', class: 'strict', kind: 'changed', reference: `${g || '$'}: ${r.n} élément${r.n > 1 ? 's' : ''}`, observed: `${l.at || '$'}: ${l.n} élément${l.n > 1 ? 's' : ''}` });
  }
  return out;
}

/** Mesure d'une assertion : statut, en-têtes (header, cookie) ou corps. */
const measureOfAssert = (text: string) => (/^status\b/.test(text) ? 'status' : /^(header|cookie)\b/.test(text) ? 'headers' : 'body');

/**
 * Pas HTTP : statut, puis les assertions du pas quand il en porte ; sinon en-têtes retenus et corps entier, les
 * variables capturées masquées valeur par valeur.
 */
function compareHttp(ref: Measures, obs: Measures, rules: Rules, refVars: Variables, obsVars: Variables, captured: string[], out: StepComparison, checked?: Checked) {
  const r = ref.http!;
  const o = obs.http;
  if (!o) {
    out.deviations.push({ measure: 'status', class: 'strict', kind: 'removed', reference: r.status, observed: null });
    return;
  }
  if (r.status !== o.status) out.deviations.push({ measure: 'status', class: 'strict', kind: 'changed', reference: r.status, observed: o.status });
  if (o.failed) {
    for (const f of o.failed) out.deviations.push({ measure: measureOfAssert(f.expected), class: 'strict', kind: 'changed', reference: f.expected, observed: f.actual });
    out.deviations.push(...shapeDeviations(r.body, o.body, checked));
    budget('latencyMs', ref.durationMs, obs.durationMs, rules.budgets.latencyMs, out);
    return;
  }
  const rv = split(refVars, captured);
  const ov = split(obsVars, captured);
  const headerLines = (h: Record<string, string>) => Object.entries(h).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${k}: ${v}`);
  compareLines('headers', headerLines(r.headers), headerLines(o.headers), rules, refVars, obsVars, out, captured);
  if (r.binary || o.binary) {
    // Corps binaire : type (en-tête content-type) et statut stricts ; taille et empreinte observées, jugées par les seules assertions.
    if (!r.binary || !o.binary) out.deviations.push({ measure: 'body', class: 'strict', kind: 'changed', reference: r.binary ? 'corps binaire' : 'corps textuel', observed: o.binary ? 'corps binaire' : 'corps textuel' });
  } else compareLines('body', bodyLines(r.body, rv.taken), bodyLines(o.body, ov.taken), rules, rv.generated, ov.generated, out);
  budget('latencyMs', ref.durationMs, obs.durationMs, rules.budgets.latencyMs, out);
}

export function compareStep(ref: Measures, obs: Measures, rules: Rules, refVars: Variables, obsVars: Variables, captured: string[] = [], checked?: Checked): StepComparison {
  const out: StepComparison = { deviations: [], volatileIgnored: [] };
  if (ref.http) {
    compareHttp(ref, obs, rules, refVars, obsVars, captured, out, checked);
    return out;
  }
  compareLines('url', [ref.url], [obs.url], rules, refVars, obsVars, out);
  compareLines('aria', ref.aria, obs.aria, rules, refVars, obsVars, out);
  compareLines('text', ref.text, obs.text, rules, refVars, obsVars, out);
  compareLines('console', ref.console, obs.console, rules, refVars, obsVars, out);
  // Une référence enregistrée sans zone passagère déclarée n'a rien relevé : rien à comparer.
  if (ref.transient) compareLines('transient', ref.transient, obs.transient ?? [], rules, refVars, obsVars, out);
  const network = { ref: comparable(ref.network, rules), obs: comparable(obs.network, rules) };
  compareNetwork(network.ref, network.obs, rules, refVars, obsVars, out);
  budget('requests', network.ref.length, network.obs.length, rules.budgets.requests, out);
  budget('latencyMs', ref.durationMs, obs.durationMs, rules.budgets.latencyMs, out);
  budget('pageHeight', ref.pageHeight, obs.pageHeight, rules.budgets.pageHeight, out);
  return out;
}

/** Écran d'un pas de navigateur conforme à la référence : adresse, arbre d'accessibilité et texte, règles volatiles appliquées. */
export function screenMatches(ref: Pick<Measures, 'url' | 'aria' | 'text'>, obs: Pick<Measures, 'url' | 'aria' | 'text'>, rules: Rules, refVars: Variables, obsVars: Variables): boolean {
  const out: StepComparison = { deviations: [], volatileIgnored: [] };
  compareLines('url', [ref.url], [obs.url], rules, refVars, obsVars, out);
  compareLines('aria', ref.aria, obs.aria, rules, refVars, obsVars, out);
  compareLines('text', ref.text, obs.text, rules, refVars, obsVars, out);
  return out.deviations.length === 0;
}

/** Statut écrit par l'auteur du pas HTTP (ligne HTTP <statut> du texte Hurl) ; aucun pour un pas de navigateur. */
function statedStatus(action: unknown): number | undefined {
  const status = action && typeof action === 'object' && 'request' in action ? (action as { status?: unknown }).status : undefined;
  return typeof status === 'number' ? status : undefined;
}

/** Invariants d'un pas : un pas qui laisse passer le temps suit le budget que le contrat lui donne. */
export function stepInvariants(inv: Invariants, contract: { steps?: { budgetMs?: number } }, action: unknown): Invariants {
  const max = contract.steps?.budgetMs;
  const waits = typeof action === 'object' && action !== null && ['wait', 'hold', 'state'].some((key) => key in action);
  return max !== undefined && waits ? { ...inv, latencyPerStepMs: { max } } : inv;
}

/**
 * Invariants globaux d'un pas. Le statut d'un pas HTTP que l'auteur écrit (HTTP 503) est attendu : la réponse de ce
 * statut ne viole pas l'invariant de requête en échec ; tout autre statut au-delà du seuil le viole. Une réponse doublée par
 * le parcours ne le viole jamais.
 */
export function checkInvariants(m: Measures, inv: Invariants, action?: unknown): Deviation[] {
  const breaches: Deviation[] = [];
  if (m.console.length > inv.consoleErrors.max) {
    breaches.push({ measure: 'console', class: 'invariant', kind: 'console-error', reference: `au plus ${inv.consoleErrors.max}`, observed: m.console });
  }
  const expected = m.http ? statedStatus(action) : undefined;
  const network = m.network.filter((e) => !e.living);
  const failed = network.filter((e) => !e.doubled && (e.failure || (e.status >= inv.failedRequests.minStatus && e.status !== expected)));
  if (failed.length) {
    breaches.push({
      measure: 'network',
      class: 'invariant',
      kind: 'failed-request',
      reference: `aucune requête en échec ni de statut ${inv.failedRequests.minStatus} ou plus`,
      observed: failed.map((e) => `${e.method} ${e.path} → ${e.failure || e.status}`),
    });
  }
  if (network.length > inv.requestsPerStep.max) {
    breaches.push({ measure: 'requests', class: 'invariant', kind: 'budget', reference: `au plus ${inv.requestsPerStep.max}`, observed: network.length });
  }
  if (m.durationMs > inv.latencyPerStepMs.max) {
    breaches.push({ measure: 'latencyMs', class: 'invariant', kind: 'budget', reference: `au plus ${inv.latencyPerStepMs.max}`, observed: m.durationMs });
  }
  return breaches;
}

type RunDeviation = { id?: number; step: number; action: string; measure: string; class: string; kind: string; reference: unknown; observed: unknown; traceId: string; changedFunctions: unknown[] };

/** Écarts identiques regroupés ; avec les règles, une valeur volatile qui diffère d'un écart à l'autre ne sépare pas le groupe (volatile : règles appliquées). */
export function groupDeviations(deviations: RunDeviation[], rules?: Rules) {
  const groups: any[] = [];
  for (const d of deviations) {
    const { key, rules: applied } = deviationKey(d, rules);
    const g = groups.find((x) => x.key === key);
    if (g) {
      g.ids.push(d.id);
      g.steps.push(d.step);
      g.traceIds.push(d.traceId);
      if (applied.length && (g.reference !== d.reference || g.observed !== d.observed)) g.volatile = applied;
      for (const f of d.changedFunctions as any[]) if (!g.changedFunctions.some((x: any) => x.file === f.file && x.function === f.function)) g.changedFunctions.push(f);
    } else {
      groups.push({ key, ids: [d.id], steps: [d.step], firstAction: d.action, measure: d.measure, class: d.class, kind: d.kind, reference: d.reference, observed: d.observed, traceIds: [d.traceId], changedFunctions: [...(d.changedFunctions as any[])] });
    }
  }
  return groups.map(({ key, ...g }) => g);
}

