import { designRuleId, displayRules, type DesignEntry, type DisplayRule, type Input, type Params } from './rules.ts';

/** Configuration d'affichage d'un projet : largeurs, règles et leurs paramètres, valeurs de référence, exceptions. */

type ParamSetting = number | string | { touch: number | string; pointer: number | string };

export type RuleSetting = { enabled?: boolean; input?: Input; params?: Record<string, ParamSetting> };
export type DisplayException = { rule: string; selector: string; reason: string };

export type DisplayConfig = {
  version: 1;
  /** Largeurs mesurées à chaque pas. */
  widths: number[];
  /** Hauteur de la fenêtre au doigt et à la souris. */
  heights: { touch: number; pointer: number };
  /** Une largeur inférieure se mesure au doigt. */
  touchBelow: number;
  /** Ajoute les deux largeurs qui encadrent chaque seuil des feuilles de style, entre la plus petite et la plus grande largeur. */
  thresholds: boolean;
  /** Attribut qui nomme un élément dans un défaut (data-testid par exemple). */
  keyAttribute: string;
  rules: Record<string, RuleSetting>;
  design: DesignEntry[];
  exceptions: DisplayException[];
};

export type ResolvedRule = { rule: DisplayRule; enabled: boolean; input: Input; params: (touch: boolean) => Params };

const inputs: Input[] = ['all', 'touch', 'pointer'];

function fail(message: string): never {
  throw new Error(`configuration d'affichage : ${message}`);
}

const isObject = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const text = (v: unknown, where: string) => (typeof v === 'string' && v.trim() ? v : fail(`${where} : texte attendu`));

/** Lit et vérifie la configuration ; une règle, un paramètre ou une clé inconnus sont refusés. */
export function parseDisplayConfig(raw: unknown): DisplayConfig {
  if (!isObject(raw)) fail('objet attendu');
  const known = ['$schema', 'version', 'widths', 'heights', 'touchBelow', 'thresholds', 'keyAttribute', 'rules', 'design', 'exceptions', 'description'];
  for (const k of Object.keys(raw)) if (!known.includes(k)) fail(`clé inconnue ${k} ; clés admises : ${known.join(', ')}`);
  if (raw.version !== 1) fail('version 1 attendue');
  const widths = raw.widths;
  if (!Array.isArray(widths) || !widths.length || !widths.every((w) => Number.isInteger(w) && w >= 200 && w <= 4000)) fail('widths : liste de largeurs entières entre 200 et 4000');
  const heights = isObject(raw.heights) ? raw.heights : fail('heights : { touch, pointer } attendu');
  for (const k of ['touch', 'pointer']) if (!Number.isInteger(heights[k])) fail(`heights.${k} : entier attendu`);
  if (!Number.isInteger(raw.touchBelow)) fail('touchBelow : entier attendu');
  const rules = raw.rules === undefined ? {} : isObject(raw.rules) ? raw.rules : fail('rules : objet attendu');
  for (const [id, setting] of Object.entries(rules)) {
    const rule = displayRules.find((r) => r.id === id) ?? fail(`règle inconnue ${id} ; règles : ${displayRules.map((r) => r.id).join(', ')}`);
    if (!isObject(setting)) fail(`${id} : objet attendu`);
    for (const k of Object.keys(setting)) if (!['enabled', 'input', 'params'].includes(k)) fail(`${id} : clé inconnue ${k} (enabled, input, params)`);
    if (setting.enabled !== undefined && typeof setting.enabled !== 'boolean') fail(`${id}.enabled : booléen attendu`);
    if (setting.input !== undefined && !inputs.includes(setting.input as Input)) fail(`${id}.input : ${inputs.join(', ')}`);
    for (const [name, value] of Object.entries(isObject(setting.params) ? setting.params : {})) {
      if (!(name in rule.params)) fail(`${id} : paramètre inconnu ${name} ; paramètres : ${Object.keys(rule.params).join(', ') || 'aucun'}`);
      const ok = (v: unknown) => typeof v === typeof rule.params[name];
      if (!(ok(value) || (isObject(value) && ok(value.touch) && ok(value.pointer)))) fail(`${id}.${name} : ${typeof rule.params[name]} ou { touch, pointer }`);
    }
  }
  const design = raw.design === undefined ? [] : Array.isArray(raw.design) ? raw.design : fail('design : liste attendue');
  design.forEach((d, i) => {
    if (!isObject(d)) fail(`design[${i}] : objet attendu`);
    for (const k of ['name', 'selector', 'property', 'expected']) text(d[k], `design[${i}].${k}`);
    if (d.input !== undefined && !inputs.includes(d.input as Input)) fail(`design[${i}].input : ${inputs.join(', ')}`);
  });
  const exceptions = raw.exceptions === undefined ? [] : Array.isArray(raw.exceptions) ? raw.exceptions : fail('exceptions : liste attendue');
  exceptions.forEach((x, i) => {
    if (!isObject(x)) fail(`exceptions[${i}] : objet attendu`);
    if (!displayRules.some((r) => r.id === x.rule)) fail(`exceptions[${i}] : règle inconnue ${String(x.rule)}`);
    text(x.selector, `exceptions[${i}].selector`);
    text(x.reason, `exceptions[${i}].reason : une exception porte sa raison`);
  });
  return {
    version: 1,
    widths: [...new Set(widths as number[])].sort((a, b) => a - b),
    heights: { touch: heights.touch as number, pointer: heights.pointer as number },
    touchBelow: raw.touchBelow as number,
    thresholds: raw.thresholds === true,
    keyAttribute: typeof raw.keyAttribute === 'string' ? raw.keyAttribute : '',
    rules: rules as Record<string, RuleSetting>,
    design: design as DesignEntry[],
    exceptions: exceptions as DisplayException[],
  };
}

export function resolveRules(config: DisplayConfig): ResolvedRule[] {
  return displayRules.map((rule) => {
    const setting = config.rules[rule.id] ?? {};
    return {
      rule,
      enabled: (setting.enabled ?? true) && (rule.id !== designRuleId || config.design.length > 0) && (rule.id !== 'under-header' || Boolean(setting.params?.selector)),
      input: setting.input ?? rule.input,
      params: (touch) =>
        Object.fromEntries(
          Object.entries({ ...rule.params, ...(setting.params ?? {}) }).map(([name, value]) => [name, typeof value === 'object' ? (touch ? value.touch : value.pointer) : value]),
        ),
    };
  });
}

export const applies = (input: Input, touch: boolean) => input === 'all' || (input === 'touch') === touch;

/** Largeurs à mesurer : celles déclarées, et les deux largeurs qui encadrent chaque seuil compris entre elles. */
export function planWidths(config: DisplayConfig, thresholds: number[]): number[] {
  const low = config.widths[0];
  const high = config.widths[config.widths.length - 1];
  const framing = config.thresholds ? thresholds.filter((t) => t > low && t <= high).flatMap((t) => [t - 1, t]) : [];
  return [...new Set([...config.widths, ...framing])].sort((a, b) => a - b);
}

const shown = (v: ParamSetting) => (typeof v === 'object' ? { doigt: v.touch, souris: v.pointer } : v);
const INPUT: Record<Input, string> = { all: 'doigt et souris', touch: 'doigt', pointer: 'souris' };

/** Règles en vigueur pour le projet : la seule lecture des règles, des valeurs et des exceptions. */
export function rulesInForce(config: DisplayConfig) {
  return {
    widths: config.widths.map((w) => ({ width: w, input: w < config.touchBelow ? 'doigt' : 'souris', height: w < config.touchBelow ? config.heights.touch : config.heights.pointer })),
    thresholds: config.thresholds ? `seuils CSS de ${config.widths[0]} à ${config.widths[config.widths.length - 1]} px encadrés` : 'non lus',
    rules: resolveRules(config).map((r) => {
      const setting = config.rules[r.rule.id]?.params ?? {};
      const params = Object.fromEntries(Object.entries({ ...r.rule.params, ...setting }).map(([k, v]) => [k, shown(v)]));
      const exceptions = config.exceptions.filter((x) => x.rule === r.rule.id).map(({ selector, reason }) => ({ selector, reason }));
      return {
        id: r.rule.id,
        title: r.rule.title,
        statement: r.rule.statement,
        state: r.enabled ? 'en vigueur' : 'inactive',
        input: INPUT[r.input],
        ...(Object.keys(params).length ? { params } : {}),
        ...(r.rule.id === designRuleId ? { values: config.design.map((d) => ({ name: d.name, selector: d.selector, property: d.property, expected: d.expected, input: INPUT[d.input ?? 'all'] })) } : {}),
        ...(exceptions.length ? { exceptions } : {}),
      };
    }),
  };
}

/** Règles en vigueur en texte, pour la commande. */
export function rulesText(config: DisplayConfig): string {
  const f = rulesInForce(config);
  const value = (v: unknown) => (typeof v === 'object' && v ? Object.entries(v).map(([k, x]) => `${k} ${x}`).join(', ') : String(v));
  const lines = [`Largeurs : ${f.widths.map((w) => `${w.width} (${w.input})`).join(', ')} ; ${f.thresholds}`, ''];
  for (const r of f.rules) {
    lines.push(`${r.id.padEnd(18)} ${r.title.padEnd(26)} ${r.state.padEnd(11)} ${r.input}`);
    lines.push(`  ${r.statement}`);
    if (r.params) lines.push(`  ${Object.entries(r.params).map(([k, v]) => `${k} : ${value(v)}`).join(' ; ')}`);
    for (const d of r.values ?? []) lines.push(`  ${d.name} : ${d.selector} ${d.property} = ${d.expected} (${d.input})`);
    for (const x of r.exceptions ?? []) lines.push(`  exception ${x.selector} : ${x.reason}`);
  }
  return lines.join('\n');
}
