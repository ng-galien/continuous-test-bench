import { applies, planWidths, resolveRules, type DisplayConfig } from './config.ts';
import type { Hit } from './rules.ts';
import { collectSnapshot, pageFacts, readThresholds, settleLayout, type Box, type CollectOptions, type Snapshot } from './snapshot.ts';

/** Balayage des largeurs d'une page pilotée : relevé à chaque largeur, règles évaluées, image de chaque largeur en défaut. */

/** Page vue par le moteur : le pilote de navigateur la fournit, le moteur ne connaît pas le navigateur. */
export type DisplaySurface = {
  viewport(): { width: number; height: number };
  resize(width: number, height: number): Promise<void>;
  evaluate<A, R>(fn: (arg: A) => R | Promise<R>, arg: A): Promise<R>;
  /** Image JPEG de la page entière, coupée à maxHeight. */
  screenshot(maxHeight: number): Promise<{ jpeg: Uint8Array; width: number; height: number }>;
  /** Écran tactile (pointer: coarse, hover: none) ou retour à l'état d'origine. */
  touch(on: boolean): Promise<void>;
};

/**
 * Ce que le rejeu demande au moteur. full : toutes les largeurs. Sinon la largeur courante, et les largeurs ajoutées
 * quand touched (le pas ou un pas précédent exécute un fichier changé) ou quand la page charge une ressource de
 * changedResources. Une page dont l'empreinte a déjà été mesurée de la même façon dans l'exécution n'est pas remesurée.
 */
export type DisplayPlan = { full: boolean; touched: boolean; changedResources: string[]; seen: { full: Set<string>; current: Set<string> } };

export const newPlan = (full: boolean, changedResources: string[] = []): DisplayPlan => ({ full, touched: false, changedResources, seen: { full: new Set(), current: new Set() } });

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
};

export type DisplayImage = { width: number; jpeg: Uint8Array; imageWidth: number; imageHeight: number };
export type DisplayResult = {
  widths: { width: number; touch: boolean; ms: number }[];
  findings: DisplayFinding[];
  images: DisplayImage[];
  durationMs: number;
  /** all : toutes les largeurs ; current : largeur du parcours ; same : page déjà mesurée dans l'exécution. */
  scope: 'all' | 'current' | 'same';
  /** La page charge une ressource changée. */
  touched: boolean;
  error?: string;
};

const imageMaxHeight = 3000;

/** Défauts d'un relevé : règles actives à cette saisie, exceptions du projet appliquées. */
export function findingsOf(snapshot: Snapshot, config: DisplayConfig, width: number, touch: boolean): DisplayFinding[] {
  const out: DisplayFinding[] = [];
  const seen = new Set<string>();
  const silenced = (rule: string, except: number[]) => except.some((i) => config.exceptions[i]?.rule === rule);
  const toPage = (b: Box): Box => ({ x: b.x + snapshot.document.scrollX, y: b.y + snapshot.document.scrollY, w: b.w, h: b.h });
  for (const r of resolveRules(config)) {
    if (!r.enabled || !applies(r.input, touch)) continue;
    for (const hit of r.rule.evaluate(snapshot, r.params(touch), { design: config.design, touch }) as Hit[]) {
      const e = hit.index >= 0 ? snapshot.elements[hit.index] : null;
      const except = hit.element?.except ?? e?.except ?? [];
      if (silenced(r.rule.id, except)) continue;
      if (hit.other !== undefined && silenced(r.rule.id, snapshot.elements[hit.other].except)) continue;
      const element = hit.element?.key ?? e?.key ?? 'page';
      const key = `${r.rule.id}|${element}|${hit.detail ?? ''}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const box = hit.box ?? e?.visibleRect;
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
      });
    }
  }
  return out;
}

/** Mesure la page aux largeurs que le plan retient puis la rend à sa largeur ; une largeur en défaut garde son image. */
export async function measureDisplay(surface: DisplaySurface, config: DisplayConfig, plan: DisplayPlan = newPlan(true)): Promise<DisplayResult> {
  const t0 = performance.now();
  const start = surface.viewport();
  const result: DisplayResult = { widths: [], findings: [], images: [], durationMs: 0, scope: 'same', touched: false };
  let resized = false;
  let touching = false;
  try {
    const facts = await surface.evaluate(pageFacts, undefined);
    result.touched = facts.resources.some((r) => plan.changedResources.includes(r));
    const all = plan.full || plan.touched || result.touched;
    if (plan.seen.full.has(facts.signature) || (!all && plan.seen.current.has(facts.signature))) return result;
    (all ? plan.seen.full : plan.seen.current).add(facts.signature);
    result.scope = all ? 'all' : 'current';
    const options: CollectOptions = {
      keyAttribute: config.keyAttribute,
      exceptions: config.exceptions.map((x) => x.selector),
      contentSelector: String(config.rules['chrome-height']?.params?.content ?? 'p, ul, ol, table, img, dl, form'),
      headerSelector: String(config.rules['under-header']?.params?.selector ?? ''),
      design: config.design.map((d) => ({ selector: d.selector, property: d.property })),
    };
    const thresholds = all && config.thresholds ? (await surface.evaluate(readThresholds, undefined)).map((t) => t.width) : [];
    const planned = planWidths(config, thresholds);
    const order = all ? [...planned.filter((w) => w === start.width), ...planned.filter((w) => w !== start.width)] : planned.filter((w) => w === start.width);
    for (const width of order) {
      const w0 = performance.now();
      const touch = width < config.touchBelow;
      if (touch !== touching) {
        await surface.touch(touch);
        touching = touch;
      }
      if (width !== start.width) {
        await surface.resize(width, touch ? config.heights.touch : config.heights.pointer);
        resized = true;
      }
      if (width !== start.width || touch) await surface.evaluate(settleLayout, undefined);
      const snapshot = await surface.evaluate(collectSnapshot, options);
      const found = findingsOf(snapshot, config, width, touch);
      if (found.length) {
        const shot = await surface.screenshot(imageMaxHeight);
        result.images.push({ width, jpeg: shot.jpeg, imageWidth: shot.width, imageHeight: shot.height });
      }
      result.findings.push(...found);
      result.widths.push({ width, touch, ms: Math.round(performance.now() - w0) });
    }
  } catch (e) {
    result.error = String((e as Error).message || e).split('\n')[0];
  } finally {
    if (touching) await surface.touch(false).catch(() => {});
    if (resized) await surface.resize(start.width, start.height).catch(() => {});
    if (resized || touching) await surface.evaluate(settleLayout, undefined).catch(() => {});
    result.durationMs = Math.round(performance.now() - t0);
  }
  return result;
}
