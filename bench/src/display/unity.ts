import type { DisplayRule, Severity, UnityComponentConfig } from './rules.ts';
import type { Snapshot } from './snapshot.ts';

/** Unité visuelle et cohérence de taille des composants partagés, entre largeurs et entre pas d'un parcours. */

export type UnityMeasure = {
  component: string;
  variant: string;
  signature: string;
  base: string;
  height: string;
  selector: string;
  width?: number;
  touch?: boolean;
  view?: string;
};

export type UnityPageOptions = {
  keyAttribute: string;
  touch: boolean;
  phone: boolean;
  ignoreSelectors?: string[];
  components: Record<string, UnityComponentConfig>;
};

export type UnityException = {
  rule: string;
  selector: string;
  reason: string;
  views?: string[];
};

export type UnityFinding = {
  rule: 'component-unity' | 'component-size-consistency';
  title: string;
  width: number;
  touch: boolean;
  element: string;
  label: string;
  value: string;
  expected: string;
  detail?: string;
  severity: Severity;
};

/**
 * Mesure les dessins des composants partagés de la page pour la règle d'unité visuelle.
 * Passée à l'évaluation dans la page : aucune référence hors de son corps.
 */
export function readComponentUnityPage(options: UnityPageOptions): UnityMeasure[] {
  const { components, phone, touch, keyAttribute } = options;
  const ignoreSelectors = options.ignoreSelectors ?? [];
  const round = (value: string) => Math.round(Number.parseFloat(value) * 2) / 2 || 0;
  const shown = (element: Element) => {
    const style = getComputedStyle(element);
    if (style.visibility === 'hidden' || style.display === 'none' || element.closest('[aria-hidden=true], [hidden]')) return false;
    const rect = element.getBoundingClientRect();
    return rect.width > 1 && rect.height > 1;
  };
  const ignored = (element: Element) =>
    ignoreSelectors.some((selector) => {
      try {
        return Boolean(element.closest(selector));
      } catch {
        return false;
      }
    });
  const keyOf = (element: Element) => {
    const owner = keyAttribute ? element.closest(`[${keyAttribute}]`) : null;
    const key = owner && keyAttribute ? owner.getAttribute(keyAttribute) : null;
    return key ? `[${key.replace(/[0-9a-f]{8}-[0-9a-f-]{27,}|\d{6,}/gi, '*')}]` : element.tagName.toLowerCase();
  };
  const linesOf = (box: Element) => {
    const placed = (node: Node) => {
      for (let parent = node.parentElement; parent && parent !== box; parent = parent.parentElement) {
        if (['absolute', 'fixed'].includes(getComputedStyle(parent).position)) return false;
      }
      return true;
    };
    const rects: DOMRect[] = [];
    const walker = document.createTreeWalker(box, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (node.nodeType === Node.TEXT_NODE) {
        const parent = node.parentElement;
        if (!(node.textContent ?? '').trim() || !parent || getComputedStyle(parent).visibility === 'hidden' || !placed(node)) continue;
        const range = document.createRange();
        range.selectNodeContents(node);
        for (const r of range.getClientRects()) rects.push(r);
      } else if (node instanceof Element && node.matches('input, select, textarea, img, svg') && getComputedStyle(node).visibility !== 'hidden' && placed(node)) {
        rects.push(node.getBoundingClientRect());
      }
    }
    const lines: { center: number; height: number }[] = [];
    for (const rect of rects) {
      if (rect.width < 1 || rect.height < 1) continue;
      const center = rect.top + rect.height / 2;
      if (!lines.some((entry) => Math.abs(entry.center - center) < Math.min(entry.height, rect.height) / 2)) {
        lines.push({ center, height: rect.height });
      }
    }
    return lines.length;
  };
  const result: UnityMeasure[] = [];
  for (const [component, definition] of Object.entries(components)) {
    const seen = new Set<string>();
    let elements: Element[] = [];
    try {
      elements = [...document.querySelectorAll(definition.selector)];
    } catch {
      continue;
    }
    for (const element of elements) {
      if (ignored(element) || !shown(element)) continue;
      const line = definition.part ? (element.querySelector(definition.part) ?? element) : element;
      if (definition.multilineTitleSelector) {
        const title = line.querySelector(definition.multilineTitleSelector);
        if (title) {
          const titleStyle = getComputedStyle(title);
          const lineHeight = Number.parseFloat(titleStyle.lineHeight) || Number.parseFloat(titleStyle.fontSize) * 1.3;
          if (title.getBoundingClientRect().height > lineHeight * 1.6) continue;
        }
      }
      const style = getComputedStyle(line);
      const text =
        (definition.text === ':scope' ? line : definition.text ? line.querySelector(definition.text) : null) ||
        [...line.querySelectorAll('*'), line].find((node) =>
          [...node.childNodes].some((child) => child.nodeType === Node.TEXT_NODE && (child.textContent ?? '').trim()),
        );
      const textStyle = text ? getComputedStyle(text) : style;
      const icon = definition.icon === 'none' ? null : line.querySelector(definition.icon ?? 'svg');
      let skipHeight = false;
      if (definition.contentHeight) {
        try {
          skipHeight = element.matches(definition.contentHeight);
        } catch {
          skipHeight = false;
        }
      }
      const ownHeight = !skipHeight && linesOf(line) < 2;
      const height = ownHeight ? `hauteur ${round(String(line.getBoundingClientRect().height))} px` : '';
      const parts = [
        `texte ${round(textStyle.fontSize)} px ${textStyle.fontWeight}`,
        ...(icon ? [`icône ${round(String(icon.getBoundingClientRect().width))} px`] : []),
        ...(height ? [height] : []),
        `marges ${round(style.paddingTop)} ${round(style.paddingRight)} ${round(style.paddingBottom)} ${round(style.paddingLeft)} px`,
        `écart ${style.display.includes('flex') || style.display.includes('grid') ? round(style.columnGap) : 0} px`,
      ];
      if (definition.commands) {
        try {
          const own = [...line.querySelectorAll(definition.commands)].filter((command) => command.getClientRects().length > 0);
          if (own.length) {
            const boxRight = line.getBoundingClientRect().right - Number.parseFloat(style.paddingRight);
            const last = Math.max(...own.map((command) => command.getBoundingClientRect().right));
            parts.push(`commandes ${boxRight - last <= 2 ? "à l'extrémité droite" : "ailleurs que l'extrémité droite"}`);
          }
        } catch {}
      }
      const kinds = (definition.kinds ?? [])
        .filter(([selector]) => {
          try {
            return element.matches(selector) || Boolean(element.querySelector(selector));
          } catch {
            return false;
          }
        })
        .map(([, label]) => label);
      const declared = (definition.variants ?? [])
        .map((attribute) => {
          const owner = element.closest(`[${attribute}]`);
          return owner ? `${attribute}=${owner.getAttribute(attribute)}` : '';
        })
        .filter(Boolean)
        .join(' ');
      const variant = [phone ? 'téléphone' : 'ordinateur', touch ? 'doigt' : 'souris', declared, ...kinds, icon ? 'avec icône' : '']
        .filter(Boolean)
        .join(', ');
      const signature = parts.join(' · ');
      if (seen.has(`${variant}|${signature}`)) continue;
      seen.add(`${variant}|${signature}`);
      const base = parts.filter((part) => part !== height).join(' · ');
      result.push({ component, variant, signature, base, height, selector: keyOf(element) });
    }
  }
  return result;
}

/** Compare les mesures d'unité visuelle entre largeurs et vues, avec exceptions multi-vues éventuelles. */
export function evaluateComponentUnity(
  entries: UnityMeasure[],
  exceptions: UnityException[] = [],
  severity: Severity = 'error',
): UnityFinding[] {
  const activeExceptions = exceptions.filter((x) => x.rule === 'component-unity');
  const filtered = entries.filter((entry) => {
    const view = entry.view ?? '';
    return !activeExceptions.some((x) => {
      const targetMatch = entry.component === x.selector || entry.selector === x.selector || `${entry.component} | ${entry.variant}`.includes(x.selector);
      const viewMatch = !x.views?.length || (view !== '' && x.views.includes(view));
      return targetMatch && viewMatch;
    });
  });

  const byVariant = new Map<string, { component: string; variant: string; entries: UnityMeasure[] }>();
  for (const entry of filtered) {
    const key = `${entry.component} | ${entry.variant}`;
    const group = byVariant.get(key) ?? { component: entry.component, variant: entry.variant, entries: [] };
    group.entries.push(entry);
    byVariant.set(key, group);
  }

  const findings: UnityFinding[] = [];
  for (const [key, group] of byVariant) {
    const heights = new Map<string, Set<string>>();
    const signatures = new Map<string, { count: number; examples: Set<string>; width: number; touch: boolean }>();
    for (const entry of group.entries) {
      const base = entry.base || entry.signature;
      const set = heights.get(base) ?? new Set<string>();
      if (entry.height) set.add(entry.height);
      heights.set(base, set);
      const current = signatures.get(entry.signature) ?? { count: 0, examples: new Set<string>(), width: entry.width ?? 0, touch: Boolean(entry.touch) };
      current.count += 1;
      if (current.examples.size < 4) {
        const label = [entry.view, entry.width ? `${entry.width} px` : '', entry.selector].filter(Boolean).join(' ');
        current.examples.add(label || entry.selector);
      }
      signatures.set(entry.signature, current);
    }
    const heightSets = [...heights.values()];
    if (heightSets.length < 2 && heightSets.every((s) => s.size < 2)) continue;
    const ordered = [...signatures.entries()].sort((a, b) => b[1].count - a[1].count);
    const first = ordered[0][1];
    findings.push({
      rule: 'component-unity',
      title: 'Unité visuelle des composants',
      width: first.width,
      touch: first.touch,
      element: key,
      label: group.component,
      value: `${signatures.size} dessins`,
      expected: '1 dessin par variante',
      detail: ordered.map(([sig, info]) => `${sig} (${info.count} : ${[...info.examples].join(', ')})`).join(' ; '),
      severity,
    });
  }
  return findings;
}

export type SnapshotView = { view: string; width: number; touch: boolean; snapshot: Snapshot };

/** Compare la hauteur (ou dimension maximale d'une icône seule) des commandes de même nature entre plusieurs pas/vues. */
export function evaluateComponentSizeConsistency(
  views: SnapshotView[],
  params: { tolerance?: number; minimumViews?: number; maximumControlHeight?: number } = {},
  severity: Severity = 'error',
): UnityFinding[] {
  const tolerance = params.tolerance ?? 4;
  const minimumViews = params.minimumViews ?? 2;
  const maximumControlHeight = params.maximumControlHeight ?? 64;
  const groups = new Map<string, { view: string; width: number; touch: boolean; key: string; label: string; measure: number }[]>();
  for (const v of views) {
    for (const entry of v.snapshot.elements) {
      if (!entry.interactive || entry.insideInteractive || entry.rect.h < 1) continue;
      if (entry.tag === 'textarea' || entry.rect.h > maximumControlHeight) continue;
      const signature = entry.iconOnly
        ? `icône seule ${entry.iconHash ?? ''} ${entry.slot || entry.tag}`.trim()
        : entry.fieldKind
          ? `${entry.fieldKind} ${entry.tag}`
          : entry.slot
            ? `${entry.slot} ${entry.variant ?? ''} ${entry.size ?? ''}`.trim()
            : null;
      if (!signature) continue;
      const groupKey = `${v.width}|${signature}`;
      const measure = entry.iconOnly ? Math.round(Math.max(entry.rect.w, entry.rect.h)) : Math.round(entry.rect.h);
      const list = groups.get(groupKey) ?? [];
      list.push({ view: v.view, width: v.width, touch: v.touch, key: entry.key, label: entry.label, measure });
      groups.set(groupKey, list);
    }
  }
  const findings: UnityFinding[] = [];
  for (const [groupKey, members] of groups) {
    const signature = groupKey.slice(groupKey.indexOf('|') + 1);
    const byView = new Map<string, Map<number, (typeof members)[number]>>();
    for (const m of members) {
      const sizes = byView.get(m.view) ?? new Map<number, (typeof members)[number]>();
      if (!sizes.has(m.measure)) sizes.set(m.measure, m);
      byView.set(m.view, sizes);
    }
    if (byView.size < minimumViews) continue;
    const frequency = new Map<number, number>();
    for (const sizes of byView.values()) {
      for (const size of sizes.keys()) frequency.set(size, (frequency.get(size) ?? 0) + 1);
    }
    const [usual, usualCount] = [...frequency.entries()].sort((a, b) => b[1] - a[1] || b[0] - a[0])[0];
    for (const sizes of byView.values()) {
      for (const [size, m] of sizes) {
        if (Math.abs(size - usual) <= tolerance) continue;
        findings.push({
          rule: 'component-size-consistency',
          title: 'Taille de composant incohérente',
          width: m.width,
          touch: m.touch,
          element: m.key,
          label: m.label,
          value: `${size} px`,
          expected: `${usual} px (± ${tolerance} px)`,
          detail: `${signature}, ${usualCount} vue(s) à ${usual} px (${m.view})`,
          severity,
        });
      }
    }
  }
  return findings;
}

export const componentUnityRule: DisplayRule = {
  id: 'component-unity',
  title: 'Unité visuelle des composants',
  statement: 'Un composant partagé garde le même texte, la même icône, la même hauteur, les mêmes marges et écarts sur chaque vue et largeur, hors variantes déclarées.',
  input: 'all',
  family: 'unity',
  mode: 'cross-view',
  params: {},
  evaluate: () => [],
};

export const componentSizeConsistencyRule: DisplayRule = {
  id: 'component-size-consistency',
  title: 'Taille de composant incohérente',
  statement: "Les commandes de même nature gardent la même hauteur d'une vue à l'autre à largeur égale.",
  input: 'all',
  defaultEnabled: false,
  family: 'unity',
  mode: 'cross-view',
  params: { tolerance: 4, minimumViews: 2, maximumControlHeight: 64 },
  evaluate: () => [],
};

export const unityRules: DisplayRule[] = [componentUnityRule, componentSizeConsistencyRule];
