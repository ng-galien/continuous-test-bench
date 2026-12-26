import { applies, heightOf, planWidths, resolveRules, type DisplayConfig } from './config.ts';
import { evaluateConformancePage, evaluateFormFieldsPage } from './conformance.ts';
import { designRuleId, type ConformancePageOptions, type FormFieldPageOptions, type Hit, type PageFinding, type Severity } from './rules.ts';
import {
  collectSnapshot,
  readContainers,
  readThresholds,
  restoreTextsPage,
  settleLayout,
  stressTextsPage,
  type Box,
  type CollectOptions,
  type ContainerWidth,
  type Snapshot,
} from './snapshot.ts';
import { evaluateComponentUnity, readComponentUnityPage, type UnityMeasure } from './unity.ts';

/** Balayage des largeurs d'une page pilotée : relevé à chaque largeur, règles évaluées, image de chaque largeur en défaut. */

/** Page vue par le moteur : le pilote de navigateur la fournit, le moteur ne connaît pas le navigateur. */
export type DisplaySurface = {
  viewport(): { width: number; height: number };
  /** Vrai quand la page est déjà à un format tactile, où la mesure la ramène. */
  touching?(): boolean;
  resize(width: number, height: number): Promise<void>;
  evaluate<A, R>(fn: (arg: A) => R | Promise<R>, arg: A): Promise<R>;
  /** Image JPEG de la page entière, coupée à maxHeight. */
  screenshot(maxHeight: number): Promise<{ jpeg: Uint8Array; width: number; height: number }>;
  /** Écran tactile (pointer: coarse, hover: none) ou retour à l'état d'origine. */
  touch(on: boolean): Promise<void>;
  /**
   * Attend, au plus le plafond du banc, la fin des animations et transitions de durée finie de la page, de ses cadres et
   * de ses racines d'ombre ouvertes ; `capped` quand le plafond a été atteint.
   */
  settle(): Promise<{ capped: boolean }>;
  /** Appelé après chaque largeur mesurée (step sur of), puis après le retour à la largeur de départ (restored). */
  checkpoint?(at: { width: number; touch: boolean; step: number; of: number; restored?: true }): Promise<void>;
};

export type DisplayFinding = {
  rule: string;
  title: string;
  width: number;
  touch: boolean;
  /** Élément en défaut, « page » pour la page entière. */
  element: string;
  label: string;
  value: string;
  expected: string;
  detail?: string;
  /** Rectangle de l'élément dans l'image de la largeur, en px de page. */
  box?: Box;
  /** Sévérité du constat : error (défaut) fait basculer le rejeu en écarts ; indicator informe seulement. */
  severity?: Severity;
};

export type DisplayImage = { width: number; jpeg: Uint8Array; imageWidth: number; imageHeight: number };
export type DisplayResult = {
  widths: { width: number; touch: boolean; ms: number }[];
  findings: DisplayFinding[];
  images: DisplayImage[];
  durationMs: number;
  error?: string;
  /** Attente des animations et transitions avant les relevés de la mesure, sommée ; capped quand un plafond a été atteint. */
  settle?: { renderingMs: number; capped: boolean };
  /**
   * Mesure à part : temps pour amener la page de mesure à l'état du parcours (`followMs`), pas rejoués pour cela,
   * pages de mesure ouvertes (0 : celle du pas précédent servait encore), différence qui a fait reconstruire la page de
   * mesure, et temps de la vérification d'après mesure.
   */
  apart?: { followMs: number; replayed: number; opened: number; rebuiltFor?: string; afterMs: number };
  /** Relevés en mémoire pour l'agrégation inter-pas (non persistés en base). */
  snapshots?: { width: number; touch: boolean; snapshot: Snapshot }[];
  /** Mesures d'unité visuelle en mémoire pour l'agrégation inter-pas (non persistées en base). */
  unityMeasures?: UnityMeasure[];
};

export type PageEvaluators = {
  conformance?: (options: ConformancePageOptions) => PageFinding[];
  formFields?: (options: FormFieldPageOptions) => Promise<PageFinding[]>;
};

const imageMaxHeight = 3000;

/** Défauts d'un relevé : règles actives à cette saisie, exceptions du projet appliquées. */
export function findingsOf(snapshot: Snapshot, config: DisplayConfig, width: number, touch: boolean): DisplayFinding[] {
  const out: DisplayFinding[] = [];
  const seen = new Set<string>();
  const phone = width < (config.phoneBelow ?? config.touchBelow);
  const silenced = (rule: string, except: number[]) => except.some((i) => config.exceptions[i]?.rule === rule);
  const toPage = (b: Box): Box => ({ x: b.x + snapshot.document.scrollX, y: b.y + snapshot.document.scrollY, w: b.w, h: b.h });
  for (const r of resolveRules(config)) {
    if (!r.enabled || r.rule.mode === 'page' || r.rule.mode === 'cross-view' || !applies(r.input, touch)) continue;
    for (const hit of r.rule.evaluate(snapshot, r.params(touch), { design: config.design, touch, phone }) as Hit[]) {
      const e = hit.index >= 0 ? snapshot.elements[hit.index] : null;
      const except = hit.element?.except ?? e?.except ?? [];
      if (silenced(r.rule.id, except)) continue;
      if (hit.other !== undefined && silenced(r.rule.id, snapshot.elements[hit.other].except)) continue;
      const element = hit.element?.key ?? e?.key ?? 'page';
      const key = `${r.rule.id}|${element}|${hit.detail ?? ''}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const box = hit.box ?? e?.visibleRect;
      const severity = hit.severity ?? r.severity;
      out.push({
        rule: r.rule.id,
        title: r.rule.title,
        width,
        touch,
        element,
        label: hit.element?.label ?? e?.label ?? '',
        value: hit.value,
        expected: hit.expected,
        ...(hit.detail ? { detail: hit.detail } : {}),
        ...(box ? { box: toPage(box) } : {}),
        ...(severity === 'indicator' ? { severity } : {}),
      });
    }
  }
  return out;
}

/** Ramène les seuils `@container` aux largeurs de fenêtre approximatives qui les déclenchent. */
function containerViewportWidths(
  thresholds: { width: number; kind?: 'media' | 'container'; container?: string | null }[],
  containers: ContainerWidth[],
  low: number,
  high: number,
): number[] {
  const out: number[] = [];
  for (const t of thresholds) {
    if (t.kind !== 'container') continue;
    for (const c of containers) {
      if (t.container && !c.names.includes(t.container)) continue;
      const viewport = Math.round(c.viewport + (t.width - c.width));
      if (viewport > low && viewport <= high) out.push(viewport);
    }
  }
  return out;
}

function collectOptionsOf(config: DisplayConfig): CollectOptions {
  const hiddenNameParams = config.rules['hidden-name']?.params;
  const hiddenNameSelector = typeof hiddenNameParams?.selector === 'string' ? hiddenNameParams.selector : '';
  const hiddenNameExcludeSelector = typeof hiddenNameParams?.excludeSelector === 'string' ? hiddenNameParams.excludeSelector : '';
  const listRowParams = config.rules['list-row-component']?.params;
  const rowSelector = typeof listRowParams?.rowSelector === 'string' ? listRowParams.rowSelector.trim() : '';
  const hasExtended = Boolean(
    config.ignoreSelectors?.length ||
      config.stateLabelSelector ||
      config.fieldSelector ||
      config.horizontalScrollSelector ||
      config.flowSelector ||
      config.trailingPillSelector ||
      config.secondarySelector ||
      hiddenNameSelector ||
      hiddenNameExcludeSelector ||
      rowSelector,
  );
  return {
    keyAttribute: config.keyAttribute,
    exceptions: config.exceptions.map((x) => x.selector),
    contentSelector: String(config.rules['chrome-height']?.params?.content ?? 'p, ul, ol, table, img, dl, form'),
    headerSelector: String(config.rules['under-header']?.params?.selector ?? ''),
    design: config.design.map((d) => ({
      selector: d.selector,
      property: d.property,
      ...(d.pseudo ? { pseudo: d.pseudo } : {}),
      ...(d.variants?.length ? { variants: d.variants } : {}),
      ...(d.expected !== undefined ? { expected: d.expected } : {}),
    })),
    ...(hasExtended
      ? {
          ...(config.ignoreSelectors?.length ? { ignoreSelectors: config.ignoreSelectors } : {}),
          ...(config.stateLabelSelector ? { stateLabelSelector: config.stateLabelSelector } : {}),
          ...(config.fieldSelector ? { fieldSelector: config.fieldSelector } : {}),
          ...(config.horizontalScrollSelector ? { horizontalScrollSelector: config.horizontalScrollSelector } : {}),
          ...(config.flowSelector ? { flowSelector: config.flowSelector } : {}),
          ...(config.trailingPillSelector ? { trailingPillSelector: config.trailingPillSelector } : {}),
          ...(config.secondarySelector ? { secondarySelector: config.secondarySelector } : {}),
          ...(hiddenNameSelector ? { hiddenNameSelector } : {}),
          ...(hiddenNameExcludeSelector ? { hiddenNameExcludeSelector } : {}),
          ...(rowSelector ? { rowSelector } : {}),
        }
      : {}),
  };
}

let defaultEvaluators: PageEvaluators = {
  conformance: evaluateConformancePage,
  formFields: evaluateFormFieldsPage,
};

/** Lit le chemin courant et détecte si un élément ouvert est affiché. Passée à l'évaluation dans la page. */
export function readDisplayContext(itemSelector: string): { pathname: string; item: boolean } {
  const pathname = typeof location !== 'undefined' ? location.pathname : '';
  let item = false;
  if (itemSelector) {
    try {
      item = Boolean(document.querySelector(itemSelector));
    } catch {
      item = false;
    }
  }
  return { pathname, item };
}

export function configurePageEvaluators(evaluators: PageEvaluators): void {
  defaultEvaluators = evaluators;
}

/**
 * Mesure la page à toutes les largeurs du projet puis la rend à sa largeur ; une largeur en défaut garde son image.
 * Chaque pas est mesuré : le banc ne sait pas désigner sûrement les pas où un changement agit.
 */
export async function measureDisplay(
  surface: DisplaySurface,
  config: DisplayConfig,
  evaluators: PageEvaluators = defaultEvaluators,
): Promise<DisplayResult> {
  const t0 = performance.now();
  const start = surface.viewport();
  const result: DisplayResult = { widths: [], findings: [], images: [], durationMs: 0 };
  let resized = false;
  const startTouch = surface.touching?.() ?? false;
  let touching = startTouch;
  let current = { width: start.width, touch: startTouch };
  const settled = { renderingMs: 0, capped: false };
  const settle = async () => {
    const s0 = performance.now();
    try {
      if ((await surface.settle()).capped) settled.capped = true;
    } finally {
      settled.renderingMs += Math.round(performance.now() - s0);
    }
  };
  try {
    // La page est relevée une fois ses animations finies : un panneau qui s'ouvre n'est pas mesuré à mi-course.
    await settle();
    const resolved = resolveRules(config);
    const options = collectOptionsOf(config);
    const phoneBelow = config.phoneBelow ?? config.touchBelow;
    const unityRule = resolved.find((r) => r.rule.id === 'component-unity' && r.enabled);
    const sizeRule = resolved.find((r) => r.rule.id === 'component-size-consistency' && r.enabled);
    const formFieldRule = resolved.find((r) => r.rule.id === 'form-field' && r.enabled);
    const pageRules = resolved.filter((r) => r.enabled && r.rule.mode === 'page' && r.rule.id !== 'form-field');
    const ruleById = new Map(resolved.map((r) => [r.rule.id, r]));

    const rawThresholds = config.thresholds ? await surface.evaluate(readThresholds, undefined) : [];
    const mediaWidths = rawThresholds.filter((t) => !t.kind || t.kind === 'media').map((t) => t.width);
    const containerThresholds = rawThresholds.filter((t) => t.kind === 'container');
    let extraWidths: number[] = [];
    if (containerThresholds.length) {
      const containers = await surface.evaluate(readContainers, undefined);
      const low = config.widths[0];
      const high = config.widths[config.widths.length - 1];
      extraWidths = containerViewportWidths(containerThresholds, containers ?? [], low, high);
    }
    const planned = planWidths(config, [...mediaWidths, ...extraWidths]);
    const order = [...planned.filter((w) => w === start.width), ...planned.filter((w) => w !== start.width)];
    const unityMeasures: UnityMeasure[] = [];
    const snapshots: { width: number; touch: boolean; snapshot: Snapshot }[] = [];

    for (const width of order) {
      const w0 = performance.now();
      const touch = width < config.touchBelow;
      const phone = width < phoneBelow;
      current = { width, touch };
      if (touch !== touching) {
        await surface.touch(touch);
        touching = touch;
      }
      if (width !== start.width) {
        await surface.resize(width, heightOf(config, width));
        resized = true;
      }
      if (width !== start.width || touch) {
        await surface.evaluate(settleLayout, undefined);
        // Un changement de largeur ou de saisie peut lancer des transitions : la largeur est relevée une fois posée.
        await settle();
      }
      const touchMinimum = Number(ruleById.get('touch-target')?.params(touch).minimum) || 0;
      const snapshot = await surface.evaluate(collectSnapshot, touch && touchMinimum ? { ...options, touchMinimum } : options);
      if (sizeRule) snapshots.push({ width, touch, snapshot });
      const found = findingsOf(snapshot, config, width, touch);
      for (const element of snapshot.closedModals ?? []) {
        if (result.findings.some((f) => f.rule === displayMeasureRule && f.element === element)) continue;
        result.findings.push({
          rule: displayMeasureRule,
          title: 'Fenêtre fermée encore marquée modale',
          width,
          touch,
          element,
          label: 'aria-modal',
          value: 'aria-modal="true" sur un élément caché',
          expected: 'aria-modal retiré à la fermeture',
          detail: 'la page derrière lui est mesurée',
          severity: 'indicator',
        });
      }
      await surface.checkpoint?.({ width, touch, step: order.indexOf(width) + 1, of: order.length });

      if (pageRules.length && evaluators.conformance) {
        const activeRules: Record<string, Record<string, unknown>> = {};
        for (const r of pageRules) {
          if (applies(r.input, touch)) activeRules[r.rule.id] = r.params(touch);
        }
        if (Object.keys(activeRules).length) {
          const itemSelector = config.itemSelector || String(activeRules['search-on-item']?.itemSelector ?? '');
          const ctx = await surface.evaluate(readDisplayContext, itemSelector);
          const pageOptions: ConformancePageOptions = {
            keyAttribute: config.keyAttribute,
            touch,
            phone,
            item: Boolean(ctx?.item),
            pathname: ctx?.pathname ?? '',
            ignoreSelectors: config.ignoreSelectors ?? [],
            stateLabelSelector: config.stateLabelSelector ?? '',
            fieldSelector: config.fieldSelector ?? '',
            horizontalScrollSelector: config.horizontalScrollSelector ?? '',
            headerSelector: String(config.rules['under-header']?.params?.selector ?? ''),
            contentSelector: String(config.rules['chrome-height']?.params?.content ?? 'p, ul, ol, table, img, dl, form'),
            itemSelector,
            exceptions: config.exceptions.map((x) => ({ rule: x.rule, selector: x.selector })),
            ...(config.iconRules ? { iconRules: config.iconRules } : {}),
            ...(config.explanations ? { explanations: config.explanations } : {}),
            rules: activeRules,
          };
          const pageFindings = await surface.evaluate(evaluators.conformance, pageOptions);
          for (const pf of pageFindings ?? []) {
            const rule = ruleById.get(pf.rule);
            if (!rule) continue;
            found.push({
              rule: pf.rule,
              title: rule.rule.title,
              width,
              touch,
              element: pf.element,
              label: pf.label ?? '',
              value: pf.value,
              expected: pf.expected,
              ...(pf.detail ? { detail: pf.detail } : {}),
              ...(pf.box ? { box: pf.box } : {}),
              ...(rule.severity === 'indicator' ? { severity: rule.severity } : {}),
            });
          }
        }
      }

      if (formFieldRule && applies(formFieldRule.input, touch) && config.formField && evaluators.formFields) {
        const ffOptions: FormFieldPageOptions = {
          keyAttribute: config.keyAttribute,
          ignoreSelectors: config.ignoreSelectors ?? [],
          exceptions: config.exceptions.filter((x) => x.rule === 'form-field').map((x) => x.selector),
          field: config.formField,
        };
        const ffFindings = await surface.evaluate(evaluators.formFields, ffOptions);
        for (const pf of ffFindings ?? []) {
          found.push({
            rule: pf.rule,
            title: formFieldRule.rule.title,
            width,
            touch,
            element: pf.element,
            label: pf.label ?? '',
            value: pf.value,
            expected: pf.expected,
            ...(pf.detail ? { detail: pf.detail } : {}),
            ...(pf.box ? { box: pf.box } : {}),
            ...(formFieldRule.severity === 'indicator' ? { severity: formFieldRule.severity } : {}),
          });
        }
      }

      if (unityRule && applies(unityRule.input, touch) && config.unityComponents && Object.keys(config.unityComponents).length) {
        const measured = await surface.evaluate(readComponentUnityPage, {
          keyAttribute: config.keyAttribute,
          touch,
          phone,
          ignoreSelectors: config.ignoreSelectors ?? [],
          components: config.unityComponents,
        });
        for (const m of measured ?? []) unityMeasures.push({ ...m, width, touch });
      }

      if (config.stressText) {
        let stressed = 0;
        try {
          stressed = await surface.evaluate(stressTextsPage, config.stressText);
          if (stressed > 0) {
            await surface.evaluate(settleLayout, undefined);
            const stressedSnapshot = await surface.evaluate(collectSnapshot, options);
            const seen = new Set(found.map((f) => `${f.rule}|${f.element}|${f.detail ?? ''}`));
            for (const f of findingsOf(stressedSnapshot, config, width, touch)) {
              const key = `${f.rule}|${f.element}|${f.detail ?? ''}`;
              if (seen.has(key)) continue;
              seen.add(key);
              found.push({ ...f, detail: f.detail ? `${f.detail} (textes longs)` : 'textes longs' });
            }
          }
        } finally {
          const restored = await surface.evaluate(restoreTextsPage, undefined).catch(() => 0);
          if (restored > 0 || stressed > 0) await surface.evaluate(settleLayout, undefined).catch(() => {});
        }
      }

      if (found.length) {
        const shot = await surface.screenshot(imageMaxHeight);
        result.images.push({ width, jpeg: shot.jpeg, imageWidth: shot.width, imageHeight: shot.height });
      }
      result.findings.push(...found);
      result.widths.push({ width, touch, ms: Math.round(performance.now() - w0) });
    }

    if (unityRule && unityMeasures.length) {
      for (const uf of evaluateComponentUnity(unityMeasures, config.exceptions, unityRule.severity)) {
        result.findings.push({
          rule: uf.rule,
          title: uf.title,
          width: uf.width,
          touch: uf.touch,
          element: uf.element,
          label: uf.label,
          value: uf.value,
          expected: uf.expected,
          ...(uf.detail ? { detail: uf.detail } : {}),
          ...(uf.severity === 'indicator' ? { severity: uf.severity } : {}),
        });
      }
      result.unityMeasures = unityMeasures;
    }
    if (sizeRule && snapshots.length) {
      result.snapshots = snapshots;
    }
  } catch (e) {
    result.error = String((e as Error).message || e).split('\n')[0];
    // Une mesure interrompue n'est jamais un contrôle propre : elle compte comme un défaut du pas.
    result.findings.push({
      rule: displayMeasureRule,
      title: 'Mesure d’affichage incomplète',
      width: current.width,
      touch: current.touch,
      element: 'page',
      label: 'mesure',
      value: result.error,
      expected: `les ${config.widths.length} largeurs du projet mesurées`,
    });
  } finally {
    const moved = resized || touching !== startTouch;
    if (touching !== startTouch) await surface.touch(startTouch).catch(() => {});
    if (resized) await surface.resize(start.width, start.height).catch(() => {});
    if (moved) await surface.evaluate(settleLayout, undefined).catch(() => {});
    if (moved) await settle().catch(() => {});
    if (moved) await surface.checkpoint?.({ width: start.width, touch: startTouch, step: 0, of: 0, restored: true }).catch(() => {});
    result.durationMs = Math.round(performance.now() - t0);
    result.settle = settled;
  }
  return result;
}

/** Constat d'une mesure d'affichage interrompue par une erreur. */
export const displayMeasureRule = 'display-measure';

export { designRuleId };
