import {
  designRuleId,
  displayRules,
  type BorderRule,
  type DesignEntry,
  type DisplayRule,
  type ExplanationsConfig,
  type FormFieldConfig,
  type IconRulesConfig,
  type Input,
  type Params,
  type Severity,
  type UnityComponentConfig,
} from './rules.ts';
import type { StressTextOptions } from './snapshot.ts';

/** Configuration d'affichage d'un projet : largeurs, règles et leurs paramètres, valeurs de référence, exceptions. */

type ScalarSetting = number | string | boolean;
export type ParamSetting = ScalarSetting | { touch: ScalarSetting; pointer: ScalarSetting } | string[] | Record<string, unknown> | unknown[];

export type RuleSetting = {
  enabled?: boolean;
  input?: Input;
  severity?: Severity;
  params?: Record<string, ParamSetting>;
};

export type DisplayException = {
  rule: string;
  selector: string;
  reason: string;
  views?: string[];
};

export type DisplayConfig = {
  version: 1;
  /** Largeurs mesurées à chaque pas. */
  widths: number[];
  /** Hauteur de la fenêtre au doigt et à la souris ; `at` : hauteur d'une largeur précise (téléphone couché). */
  heights: { touch: number; pointer: number; at?: Record<string, number> };
  /** Une largeur inférieure se mesure au doigt. */
  touchBelow: number;
  /** Une largeur inférieure se mesure en mode téléphone (défaut : touchBelow). */
  phoneBelow?: number;
  /** `apart` : chaque largeur se mesure dans une page à part, amenée à l'état du parcours ; la page du parcours n'est jamais redimensionnée. */
  measure?: 'apart';
  /** Ajoute les deux largeurs qui encadrent chaque seuil CSS (@media / @container), entre la plus petite et la plus grande largeur. */
  thresholds: boolean;
  /** Attribut qui nomme un élément dans un défaut (data-testid par exemple). */
  keyAttribute: string;
  ignoreSelectors?: string[];
  /**
   * Zones passagères (notifications qui se retirent seules) : le texte de chaque notification apparue pendant un pas est
   * relevé et comparé ; la zone est exclue de l'arbre d'accessibilité et du texte comparés et de la mesure d'affichage,
   * qui attend qu'elle soit vide, au plus `transientWaitMs`.
   */
  transientSelectors?: string[];
  /** Attente au plus de zones passagères vides, à la fin de chaque pas et avant la mesure d'affichage (défaut 5000 ms). */
  transientWaitMs?: number;
  stateLabelSelector?: string;
  fieldSelector?: string;
  horizontalScrollSelector?: string;
  flowSelector?: string;
  trailingPillSelector?: string;
  secondarySelector?: string;
  itemSelector?: string;
  stressText?: StressTextOptions;
  formField?: FormFieldConfig;
  iconRules?: IconRulesConfig;
  unityComponents?: Record<string, UnityComponentConfig>;
  explanations?: ExplanationsConfig;
  rules: Record<string, RuleSetting>;
  design: DesignEntry[];
  exceptions: DisplayException[];
};

export type ResolvedRule = {
  rule: DisplayRule;
  enabled: boolean;
  input: Input;
  severity: Severity;
  params: (touch: boolean) => Params;
};

const inputs: Input[] = ['all', 'touch', 'pointer'];
const designWhens = ['all', 'touch', 'pointer', 'finger', 'mouse', 'pointer-wide'];
const severities: Severity[] = ['error', 'indicator'];

function fail(message: string): never {
  throw new Error(`configuration d'affichage : ${message}`);
}

const isObject = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const text = (v: unknown, where: string) => (typeof v === 'string' && v.trim() ? v : fail(`${where} : texte attendu`));
const optText = (v: unknown, where: string) => {
  if (v !== undefined && typeof v !== 'string') fail(`${where} : texte attendu`);
  return v;
};
const optTextArray = (v: unknown, where: string) => {
  if (v === undefined) return undefined;
  if (!Array.isArray(v) || !v.every((x) => typeof x === 'string' && x.trim().length > 0)) fail(`${where} : liste de textes non vides attendue`);
  return v as string[];
};
const checkBorderRule = (v: unknown, where: string): BorderRule | null => {
  if (v === null) return null;
  if (!isObject(v)) fail(`${where} : { color, width } ou null attendu`);
  text(v.color, `${where}.color`);
  if (typeof v.width !== 'number' || !Number.isFinite(v.width) || v.width < 0) fail(`${where}.width : nombre positif attendu`);
  return { color: v.color as string, width: v.width };
};

const knownKeys = [
  '$schema',
  'version',
  'description',
  'widths',
  'heights',
  'touchBelow',
  'phoneBelow',
  'measure',
  'thresholds',
  'keyAttribute',
  'ignoreSelectors',
  'transientSelectors',
  'transientWaitMs',
  'stateLabelSelector',
  'fieldSelector',
  'horizontalScrollSelector',
  'flowSelector',
  'trailingPillSelector',
  'secondarySelector',
  'itemSelector',
  'stressText',
  'formField',
  'iconRules',
  'unityComponents',
  'explanations',
  'rules',
  'design',
  'exceptions',
];

/** Lit et vérifie la configuration ; une règle, un paramètre ou une clé inconnus sont refusés. */
export function parseDisplayConfig(raw: unknown): DisplayConfig {
  if (!isObject(raw)) fail('objet attendu');
  for (const k of Object.keys(raw)) if (!knownKeys.includes(k)) fail(`clé inconnue ${k} ; clés admises : ${knownKeys.join(', ')}`);
  if (raw.version !== 1) fail('version 1 attendue');
  const widths = raw.widths;
  if (!Array.isArray(widths) || !widths.length || !widths.every((w) => Number.isInteger(w) && w >= 200 && w <= 4000)) {
    fail('widths : liste de largeurs entières entre 200 et 4000');
  }
  const heights = isObject(raw.heights) ? raw.heights : fail('heights : { touch, pointer } attendu');
  for (const k of ['touch', 'pointer']) if (!Number.isInteger(heights[k])) fail(`heights.${k} : entier attendu`);
  const heightAt = heights.at === undefined ? {} : isObject(heights.at) ? heights.at : fail('heights.at : { largeur: hauteur } attendu');
  for (const [width, height] of Object.entries(heightAt)) {
    if (!widths.includes(Number(width))) fail(`heights.at.${width} : largeur absente de widths`);
    if (!Number.isInteger(height) || (height as number) < 200) fail(`heights.at.${width} : entier d'au moins 200 attendu`);
  }
  if (!Number.isInteger(raw.touchBelow)) fail('touchBelow : entier attendu');
  if (raw.phoneBelow !== undefined && !Number.isInteger(raw.phoneBelow)) fail('phoneBelow : entier attendu');
  if (raw.measure !== undefined && raw.measure !== 'apart') fail('measure : "apart" attendu');
  if (raw.transientWaitMs !== undefined && !(Number.isInteger(raw.transientWaitMs) && (raw.transientWaitMs as number) >= 0 && (raw.transientWaitMs as number) <= 60000)) {
    fail('transientWaitMs : entier entre 0 et 60000 attendu');
  }

  const rules = raw.rules === undefined ? {} : isObject(raw.rules) ? raw.rules : fail('rules : objet attendu');
  for (const [id, setting] of Object.entries(rules)) {
    const rule = displayRules.find((r) => r.id === id) ?? fail(`règle inconnue ${id} ; règles : ${displayRules.map((r) => r.id).join(', ')}`);
    if (!isObject(setting)) fail(`${id} : objet attendu`);
    for (const k of Object.keys(setting)) if (!['enabled', 'input', 'severity', 'params'].includes(k)) fail(`${id} : clé inconnue ${k} (enabled, input, severity, params)`);
    if (setting.enabled !== undefined && typeof setting.enabled !== 'boolean') fail(`${id}.enabled : booléen attendu`);
    if (setting.input !== undefined && !inputs.includes(setting.input as Input)) fail(`${id}.input : ${inputs.join(', ')}`);
    if (setting.severity !== undefined && !severities.includes(setting.severity as Severity)) fail(`${id}.severity : ${severities.join(', ')}`);
    for (const [name, value] of Object.entries(isObject(setting.params) ? setting.params : {})) {
      if (!(name in rule.params)) fail(`${id} : paramètre inconnu ${name} ; paramètres : ${Object.keys(rule.params).join(', ') || 'aucun'}`);
      const def = rule.params[name];
      if (Array.isArray(def)) {
        if (!Array.isArray(value)) fail(`${id}.${name} : liste attendue`);
      } else if (isObject(def)) {
        if (!isObject(value)) fail(`${id}.${name} : objet attendu`);
      } else {
        const expectedType = typeof def;
        const ok = (v: unknown) => typeof v === expectedType;
        if (!(ok(value) || (isObject(value) && ok(value.touch) && ok(value.pointer)))) {
          fail(`${id}.${name} : ${expectedType} ou { touch, pointer }`);
        }
      }
    }
  }

  const design = raw.design === undefined ? [] : Array.isArray(raw.design) ? raw.design : fail('design : liste attendue');
  design.forEach((d, i) => {
    if (!isObject(d)) fail(`design[${i}] : objet attendu`);
    for (const k of ['name', 'selector', 'property', 'expected']) text(d[k], `design[${i}].${k}`);
    optText(d.component, `design[${i}].component`);
    optText(d.pseudo, `design[${i}].pseudo`);
    if (d.input !== undefined && !inputs.includes(d.input as Input)) fail(`design[${i}].input : ${inputs.join(', ')}`);
    if (d.when !== undefined && !designWhens.includes(d.when as string)) fail(`design[${i}].when : ${designWhens.join(', ')}`);
    if (d.status !== undefined && d.status !== 'retenu' && d.status !== 'contradiction') fail(`design[${i}].status : retenu ou contradiction`);
    if (d.variants !== undefined) {
      if (!Array.isArray(d.variants)) fail(`design[${i}].variants : liste attendue`);
      d.variants.forEach((v, j) => {
        if (!isObject(v)) fail(`design[${i}].variants[${j}] : objet attendu`);
        for (const k of ['name', 'label', 'expected']) text(v[k], `design[${i}].variants[${j}].${k}`);
        optText(v.source, `design[${i}].variants[${j}].source`);
      });
    }
    if (d.source !== undefined) {
      if (!isObject(d.source)) fail(`design[${i}].source : objet attendu`);
      text(d.source.doc, `design[${i}].source.doc`);
    }
    if (d.decision !== undefined) {
      if (!isObject(d.decision)) fail(`design[${i}].decision : objet attendu`);
      text(d.decision.date, `design[${i}].decision.date`);
      text(d.decision.words, `design[${i}].decision.words`);
    }
  });

  const exceptions = raw.exceptions === undefined ? [] : Array.isArray(raw.exceptions) ? raw.exceptions : fail('exceptions : liste attendue');
  exceptions.forEach((x, i) => {
    if (!isObject(x)) fail(`exceptions[${i}] : objet attendu`);
    if (!displayRules.some((r) => r.id === x.rule)) fail(`exceptions[${i}] : règle inconnue ${String(x.rule)}`);
    text(x.selector, `exceptions[${i}].selector`);
    text(x.reason, `exceptions[${i}].reason : une exception porte sa raison`);
    optTextArray(x.views, `exceptions[${i}].views`);
  });

  let stressText: StressTextOptions | undefined;
  if (raw.stressText !== undefined) {
    if (!isObject(raw.stressText)) fail('stressText : objet attendu');
    text(raw.stressText.selector, 'stressText.selector');
    const samples = optTextArray(raw.stressText.samples, 'stressText.samples');
    if (!samples?.length) fail('stressText.samples : au moins un texte attendu');
    stressText = {
      selector: raw.stressText.selector as string,
      samples,
      ...(optText(raw.stressText.excludeSelector, 'stressText.excludeSelector') ? { excludeSelector: raw.stressText.excludeSelector as string } : {}),
      ...(typeof raw.stressText.minLength === 'number' ? { minLength: raw.stressText.minLength } : {}),
      ...(typeof raw.stressText.maxLength === 'number' ? { maxLength: raw.stressText.maxLength } : {}),
      ...(optText(raw.stressText.numericPattern, 'stressText.numericPattern') ? { numericPattern: raw.stressText.numericPattern as string } : {}),
    };
  }

  let formField: FormFieldConfig | undefined;
  if (raw.formField !== undefined) {
    if (!isObject(raw.formField)) fail('formField : objet attendu');
    text(raw.formField.boxSelector, 'formField.boxSelector');
    text(raw.formField.controlSelector, 'formField.controlSelector');
    formField = {
      boxSelector: raw.formField.boxSelector as string,
      controlSelector: raw.formField.controlSelector as string,
      ...(optText(raw.formField.readOnlySelector, 'formField.readOnlySelector') ? { readOnlySelector: raw.formField.readOnlySelector as string } : {}),
      ...(optText(raw.formField.invalidSelector, 'formField.invalidSelector') ? { invalidSelector: raw.formField.invalidSelector as string } : {}),
      ...(optText(raw.formField.labelSelector, 'formField.labelSelector') ? { labelSelector: raw.formField.labelSelector as string } : {}),
      ...(optText(raw.formField.emptySelector, 'formField.emptySelector') ? { emptySelector: raw.formField.emptySelector as string } : {}),
      ...(optText(raw.formField.compositeSelector, 'formField.compositeSelector') ? { compositeSelector: raw.formField.compositeSelector as string } : {}),
      ...(optText(raw.formField.inputSelector, 'formField.inputSelector') ? { inputSelector: raw.formField.inputSelector as string } : {}),
      rest: checkBorderRule(raw.formField.rest ?? null, 'formField.rest'),
      focus: checkBorderRule(raw.formField.focus ?? null, 'formField.focus'),
      error: checkBorderRule(raw.formField.error ?? null, 'formField.error'),
      ...(optText(raw.formField.labelColor, 'formField.labelColor') ? { labelColor: raw.formField.labelColor as string } : {}),
      ...(raw.formField.allowBackground !== undefined ? { allowBackground: Boolean(raw.formField.allowBackground) } : {}),
      ...(typeof raw.formField.maxTransitionMs === 'number' ? { maxTransitionMs: raw.formField.maxTransitionMs } : {}),
    };
    if (raw.formField.empty !== undefined) {
      if (!isObject(raw.formField.empty)) fail('formField.empty : objet attendu');
      text(raw.formField.empty.text, 'formField.empty.text');
      text(raw.formField.empty.color, 'formField.empty.color');
      optText(raw.formField.empty.fontStyle, 'formField.empty.fontStyle');
      formField.empty = raw.formField.empty as FormFieldConfig['empty'];
    }
  }

  let iconRules: IconRulesConfig | undefined;
  if (raw.iconRules !== undefined) {
    if (!isObject(raw.iconRules)) fail('iconRules : objet attendu');
    if (raw.iconRules.fingerprints !== undefined && !isObject(raw.iconRules.fingerprints)) fail('iconRules.fingerprints : objet attendu');
    iconRules = {
      ...(raw.iconRules.fingerprints ? { fingerprints: raw.iconRules.fingerprints as Record<string, string> } : {}),
      ...(optTextArray(raw.iconRules.filledWeights, 'iconRules.filledWeights') ? { filledWeights: raw.iconRules.filledWeights as string[] } : {}),
      ...(optTextArray(raw.iconRules.disallowedWeights, 'iconRules.disallowedWeights') ? { disallowedWeights: raw.iconRules.disallowedWeights as string[] } : {}),
      ...(optText(raw.iconRules.weightExemptSelector, 'iconRules.weightExemptSelector') ? { weightExemptSelector: raw.iconRules.weightExemptSelector as string } : {}),
      ...(optText(raw.iconRules.chevronPattern, 'iconRules.chevronPattern') ? { chevronPattern: raw.iconRules.chevronPattern as string } : {}),
      ...(optText(raw.iconRules.menuToggleSelector, 'iconRules.menuToggleSelector') ? { menuToggleSelector: raw.iconRules.menuToggleSelector as string } : {}),
      ...(optText(raw.iconRules.plusPattern, 'iconRules.plusPattern') ? { plusPattern: raw.iconRules.plusPattern as string } : {}),
      ...(optText(raw.iconRules.commandSelector, 'iconRules.commandSelector') ? { commandSelector: raw.iconRules.commandSelector as string } : {}),
    };
  }

  let unityComponents: Record<string, UnityComponentConfig> | undefined;
  if (raw.unityComponents !== undefined) {
    if (!isObject(raw.unityComponents)) fail('unityComponents : objet attendu');
    for (const [name, def] of Object.entries(raw.unityComponents)) {
      if (!isObject(def)) fail(`unityComponents.${name} : objet attendu`);
      text(def.selector, `unityComponents.${name}.selector`);
    }
    unityComponents = raw.unityComponents as Record<string, UnityComponentConfig>;
  }

  let explanations: ExplanationsConfig | undefined;
  if (raw.explanations !== undefined) {
    if (!isObject(raw.explanations)) fail('explanations : objet attendu');
    if (!Array.isArray(raw.explanations.entries)) fail('explanations.entries : liste attendue');
    raw.explanations.entries.forEach((e, i) => {
      if (!isObject(e)) fail(`explanations.entries[${i}] : objet attendu`);
      text(e.key, `explanations.entries[${i}].key`);
      text(e.pattern, `explanations.entries[${i}].pattern`);
    });
    explanations = {
      entries: raw.explanations.entries as ExplanationsConfig['entries'],
      ...(optText(raw.explanations.excludeSelector, 'explanations.excludeSelector') ? { excludeSelector: raw.explanations.excludeSelector as string } : {}),
      ...(optTextArray(raw.explanations.excludePaths, 'explanations.excludePaths') ? { excludePaths: raw.explanations.excludePaths as string[] } : {}),
      ...(typeof raw.explanations.minLength === 'number' ? { minLength: raw.explanations.minLength } : {}),
    };
  }

  return {
    version: 1,
    widths: [...new Set(widths as number[])].sort((a, b) => a - b),
    heights: { touch: heights.touch as number, pointer: heights.pointer as number, ...(Object.keys(heightAt).length ? { at: heightAt as Record<string, number> } : {}) },
    touchBelow: raw.touchBelow as number,
    ...(raw.phoneBelow !== undefined ? { phoneBelow: raw.phoneBelow as number } : {}),
    ...(raw.measure === 'apart' ? { measure: 'apart' as const } : {}),
    thresholds: raw.thresholds === true,
    keyAttribute: typeof raw.keyAttribute === 'string' ? raw.keyAttribute : '',
    ...(optTextArray(raw.ignoreSelectors, 'ignoreSelectors') ? { ignoreSelectors: raw.ignoreSelectors as string[] } : {}),
    ...(optTextArray(raw.transientSelectors, 'transientSelectors') ? { transientSelectors: raw.transientSelectors as string[] } : {}),
    ...(raw.transientWaitMs !== undefined ? { transientWaitMs: raw.transientWaitMs as number } : {}),
    ...(optText(raw.stateLabelSelector, 'stateLabelSelector') ? { stateLabelSelector: raw.stateLabelSelector as string } : {}),
    ...(optText(raw.fieldSelector, 'fieldSelector') ? { fieldSelector: raw.fieldSelector as string } : {}),
    ...(optText(raw.horizontalScrollSelector, 'horizontalScrollSelector') ? { horizontalScrollSelector: raw.horizontalScrollSelector as string } : {}),
    ...(optText(raw.flowSelector, 'flowSelector') ? { flowSelector: raw.flowSelector as string } : {}),
    ...(optText(raw.trailingPillSelector, 'trailingPillSelector') ? { trailingPillSelector: raw.trailingPillSelector as string } : {}),
    ...(optText(raw.secondarySelector, 'secondarySelector') ? { secondarySelector: raw.secondarySelector as string } : {}),
    ...(optText(raw.itemSelector, 'itemSelector') ? { itemSelector: raw.itemSelector as string } : {}),
    ...(stressText ? { stressText } : {}),
    ...(formField ? { formField } : {}),
    ...(iconRules ? { iconRules } : {}),
    ...(unityComponents ? { unityComponents } : {}),
    ...(explanations ? { explanations } : {}),
    rules: rules as Record<string, RuleSetting>,
    design: design as DesignEntry[],
    exceptions: exceptions as DisplayException[],
  };
}

function hasFingerprints(config: DisplayConfig): boolean {
  return Boolean(config.iconRules?.fingerprints && Object.keys(config.iconRules.fingerprints).length > 0);
}

function nonEmptyArray(v: unknown): boolean {
  return Array.isArray(v) && v.length > 0;
}

function autoEnabled(rule: DisplayRule, config: DisplayConfig, params: Record<string, unknown>): boolean {
  switch (rule.id) {
    case 'under-header':
      return Boolean(params.selector);
    case designRuleId:
      return config.design.length > 0;
    case 'component-unity':
      return Boolean(config.unityComponents && Object.keys(config.unityComponents).length > 0);
    case 'form-field':
      return Boolean(config.formField);
    case 'explanation-text':
      return Boolean(config.explanations?.entries?.length);
    case 'filled-icon':
    case 'icon-weight':
    case 'disclosure-chevron':
    case 'unlabelled-create':
      return hasFingerprints(config);
    case 'plus-not-add':
      return hasFingerprints(config) && Boolean(params.additionPattern);
    case 'font-family':
      return Boolean(params.expected);
    case 'forbidden-text':
      return nonEmptyArray(params.patterns);
    case 'disclosure-mark':
      return Boolean(params.badgeSelector);
    case 'local-list':
      return Boolean(params.rowSelector || params.rowSlot);
    case 'list-row-component':
      return Boolean(params.rowSlot || params.rowSelector);
    case 'field-form':
      return Boolean(config.fieldSelector || params.fieldSelector);
    case 'state-pill':
      return Boolean(config.stateLabelSelector || params.selector);
    case 'header-first-line':
    case 'title-after-commands':
      return Boolean(params.firstLineSelector);
    case 'search-on-item':
      return Boolean(config.itemSelector || params.itemSelector);
    case 'bottom-bar':
    case 'header-line-height':
    case 'item-more-menu':
    case 'create-position':
    case 'type-icon-pad':
      return Boolean(params.selector);
    case 'writing-modes':
    case 'editor-tools':
      return Boolean(params.editSelector || params.finishSelector);
    case 'pointer-scale':
      return Boolean(params.menuLabelSelector && params.rowTitleSelector);
    case 'large-row':
      return Boolean(params.selector && params.largeSelector);
    case 'row-height':
      return Boolean(params.rowSelector);
    default:
      return rule.defaultEnabled ?? true;
  }
}

export function resolveRules(config: DisplayConfig): ResolvedRule[] {
  return displayRules.map((rule) => {
    const setting = config.rules[rule.id] ?? {};
    const mergedParams = { ...rule.params, ...(setting.params ?? {}) };
    return {
      rule,
      enabled: setting.enabled !== undefined ? setting.enabled : autoEnabled(rule, config, mergedParams),
      input: setting.input ?? rule.input,
      severity: setting.severity ?? rule.defaultSeverity ?? 'error',
      params: (touch) =>
        Object.fromEntries(
          Object.entries(mergedParams).map(([name, value]) => [
            name,
            isObject(value) && 'touch' in value && 'pointer' in value ? (touch ? value.touch : value.pointer) : value,
          ]),
        ),
    };
  });
}

export const applies = (input: Input, touch: boolean) => input === 'all' || (input === 'touch') === touch;

/** Hauteur de la fenêtre à une largeur : celle déclarée pour elle, sinon celle de sa saisie. */
export const heightOf = ({ heights, touchBelow }: Pick<DisplayConfig, 'heights' | 'touchBelow'>, width: number): number =>
  heights.at?.[String(width)] ?? (width < touchBelow ? heights.touch : heights.pointer);

/** Largeurs à mesurer : celles déclarées, et les deux largeurs qui encadrent chaque seuil compris entre elles. */
export function planWidths(config: DisplayConfig, thresholds: number[]): number[] {
  const low = config.widths[0];
  const high = config.widths[config.widths.length - 1];
  const framing = config.thresholds ? thresholds.filter((t) => t > low && t <= high).flatMap((t) => [t - 1, t]) : [];
  return [...new Set([...config.widths, ...framing])].sort((a, b) => a - b);
}

const shown = (v: unknown) => (isObject(v) && 'touch' in v && 'pointer' in v ? { doigt: v.touch, souris: v.pointer } : v);
const INPUT: Record<Input, string> = { all: 'doigt et souris', touch: 'doigt', pointer: 'souris' };

/** Règles en vigueur pour le projet : la seule lecture des règles, des valeurs et des exceptions. */
export function rulesInForce(config: DisplayConfig) {
  return {
    widths: config.widths.map((w) => ({ width: w, input: w < config.touchBelow ? 'doigt' : 'souris', height: heightOf(config, w) })),
    thresholds: config.thresholds ? `seuils CSS de ${config.widths[0]} à ${config.widths[config.widths.length - 1]} px encadrés` : 'non lus',
    rules: resolveRules(config).map((r) => {
      const setting = config.rules[r.rule.id]?.params ?? {};
      const params = Object.fromEntries(Object.entries({ ...r.rule.params, ...setting }).map(([k, v]) => [k, shown(v)]));
      const exceptions = config.exceptions.filter((x) => x.rule === r.rule.id).map(({ selector, reason, views }) => ({ selector, reason, ...(views?.length ? { views } : {}) }));
      return {
        id: r.rule.id,
        title: r.rule.title,
        statement: r.rule.statement,
        state: r.enabled ? 'en vigueur' : 'inactive',
        severity: r.severity,
        input: INPUT[r.input],
        ...(Object.keys(params).length ? { params } : {}),
        ...(r.rule.id === designRuleId
          ? {
              values: config.design.map((d) => ({
                name: d.name,
                ...(d.component ? { component: d.component } : {}),
                selector: d.selector,
                ...(d.pseudo ? { pseudo: d.pseudo } : {}),
                property: d.property,
                expected: d.expected,
                input: INPUT[d.input ?? 'all'],
                ...(d.when ? { when: d.when } : {}),
                ...(d.status ? { status: d.status } : {}),
              })),
            }
          : {}),
        ...(exceptions.length ? { exceptions } : {}),
      };
    }),
  };
}

/** Règles en vigueur en texte, pour la commande. */
export function rulesText(config: DisplayConfig): string {
  const f = rulesInForce(config);
  const value = (v: unknown) =>
    Array.isArray(v)
      ? JSON.stringify(v)
      : isObject(v)
        ? Object.entries(v).map(([k, x]) => `${k} ${typeof x === 'object' ? JSON.stringify(x) : x}`).join(', ')
        : String(v);
  const lines = [`Largeurs : ${f.widths.map((w) => `${w.width} (${w.input})`).join(', ')} ; ${f.thresholds}`, ''];
  for (const r of f.rules) {
    lines.push(`${r.id.padEnd(26)} ${r.title.padEnd(28)} ${r.state.padEnd(11)} ${r.severity.padEnd(9)} ${r.input}`);
    lines.push(`  ${r.statement}`);
    if (r.params) lines.push(`  ${Object.entries(r.params).map(([k, v]) => `${k} : ${value(v)}`).join(' ; ')}`);
    for (const d of r.values ?? []) lines.push(`  ${d.name} : ${d.selector} ${d.property} = ${d.expected} (${d.when ?? d.input})`);
    for (const x of r.exceptions ?? []) lines.push(`  exception ${x.selector}${x.views?.length ? ` [${x.views.join(', ')}]` : ''} : ${x.reason}`);
  }
  return lines.join('\n');
}

/** Un site externe ne s'ouvre que dans une page à la fois : la page de mesure à part, qui le chargerait une seconde fois, n'y est pas ouverte. */
export const apartRefusedOnSite = '"measure": "apart" sans effet sur un site externe, dont le banc n’ouvre qu’une page à la fois ; les largeurs se mesurent sur la page du parcours';
export const apartNotice = (contract: { site?: unknown }, display: Pick<DisplayConfig, 'measure'> | null): string | null => (contract.site !== undefined && display?.measure === 'apart' ? apartRefusedOnSite : null);
