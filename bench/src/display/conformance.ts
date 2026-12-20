import type { ConformancePageOptions, DisplayRule, ExplanationEntry, FormFieldPageOptions, Input, PageFinding, Params } from './rules.ts';

/**
 * Règles de conformité IHM et design-system entièrement paramétrées par le projet hôte.
 * Chaque fonction passée à `surface.evaluate` est autonome dans son corps (aucune référence externe).
 */

type HueRange = { min: number; max: number; minSaturation?: number };

export type ExplanationCatalogOptions = {
  explanationKeyPattern?: string;
  exemptKeyPattern?: string;
  exemptTextPattern?: string;
  exemptKeys?: string[];
  minWords?: number;
  minSentences?: number;
  minMultiSentenceWords?: number;
};

export type ScannedExplanation = ExplanationEntry & { text: string; why: string };

/** Extrait d'un catalogue clé/texte les phrases d'explication à vérifier derrière une aide contextuelle. */
export function scanExplanationCatalog(
  entries: Record<string, string> | Map<string, string>,
  options: ExplanationCatalogOptions = {},
): ScannedExplanation[] {
  const keyPattern = new RegExp(options.explanationKeyPattern ?? '(Hint|Help|Description|Desc|Intro|Explanation|Explain|Instructions?|Guide|Guidance)$', 'i');
  const exemptKey = new RegExp(
    options.exemptKeyPattern ??
      '(^|\\.)(error|errors|issue|empty|noMatch|none|blocked|blocker|blockers|warning|confirm\\w*|docs|authorization)(\\.|$)|(Error|Failed|Empty|Blocked|Blocker|Confirm|Warning|Unavailable)\\w*$',
    'i',
  );
  const exemptText = options.exemptTextPattern ? new RegExp(options.exemptTextPattern) : null;
  const exemptKeys = new Set(options.exemptKeys ?? []);
  const minWords = options.minWords ?? 4;
  const minSentences = options.minSentences ?? 2;
  const minMultiSentenceWords = options.minMultiSentenceWords ?? 10;
  const countWords = (text: string) => text.split(/\s+/).filter((word) => /\p{L}/u.test(word)).length;
  const countSentences = (text: string) => text.split(/(?<=[.!?…])\s+(?=[A-ZÀ-Ý«])/u).filter((part) => countWords(part) >= 2).length;
  const iterable = entries instanceof Map ? entries.entries() : Object.entries(entries);
  const found: ScannedExplanation[] = [];
  for (const [key, raw] of iterable) {
    if (exemptKeys.has(key) || exemptKey.test(key)) continue;
    const text = raw.replace(/\s+/g, ' ').trim();
    if (!text || (exemptText && exemptText.test(text))) continue;
    const wc = countWords(text);
    if (wc < minWords) continue;
    let why = '';
    if (keyPattern.test(key)) why = "clé d'explication";
    else if (countSentences(text) >= minSentences && wc >= minMultiSentenceWords) why = 'deux phrases ou plus';
    if (!why) continue;
    const pattern = text
      .split(/\{[^{}]*\}/)
      .map((part) => part.replace(/[.*+?^$(){}|[\]\\]/g, '\\$&'))
      .join('.+?');
    found.push({ key, text, pattern, why });
  }
  return found;
}

function pageRule(definition: {
  id: string;
  title: string;
  statement: string;
  input?: Input;
  defaultEnabled?: boolean;
  params: Params;
}): DisplayRule {
  return {
    id: definition.id,
    title: definition.title,
    statement: definition.statement,
    input: definition.input ?? 'all',
    defaultEnabled: definition.defaultEnabled ?? false,
    defaultSeverity: 'error',
    family: 'conformance',
    mode: 'page',
    params: definition.params,
    evaluate: () => [],
  };
}

export const conformanceDisplayRules: DisplayRule[] = [
  pageRule({
    id: 'disclosure-chevron',
    title: 'Chevron de dépliage interdit',
    statement: "Un contenu dépliable n'affiche pas un chevron ni un triangle lorsque le projet l'interdit.",
    params: {},
  }),
  pageRule({
    id: 'disclosure-mark',
    title: 'Marque de dépliage absente',
    statement: "Un élément dépliable dans le flux porte le marqueur attendu devant son libellé, dans l'état ouvert ou fermé cohérent.",
    params: {
      badgeSelector: '',
      plusSelector: '',
      minusSelector: '',
      toggleSelector: '[aria-expanded], summary',
      exemptSelector: '',
      buttonSelector: '',
    },
  }),
  pageRule({
    id: 'explanation-text',
    title: "Phrase d'explication en clair",
    statement: "Une phrase d'explication déclarée reste derrière une aide contextuelle, hors chemins et conteneurs exclus.",
    params: {
      excludePaths: [] as string[],
      excludeSelector: '[role=tooltip], [role=alert]',
    },
  }),
  pageRule({
    id: 'unlabelled-create',
    title: "Icône d'ajout sans libellé",
    statement: "Une commande de création ou d'ajout portant l'icône d'ajout montre un libellé visible.",
    params: {},
  }),
  pageRule({
    id: 'filled-icon',
    title: 'Icône pleine ou bicolore',
    statement: "Les icônes reconnues par leurs empreintes n'utilisent pas une graisse pleine ou bicolore interdite.",
    params: {},
  }),
  pageRule({
    id: 'icon-weight',
    title: "Graisse d'icône hors norme",
    statement: 'Les icônes reconnues respectent la graisse autorisée, hors sélecteur exempté.',
    params: {},
  }),
  pageRule({
    id: 'warm-tint',
    title: 'Teinte chaude sur la surface',
    statement: "Les teintes comprises dans la plage de teinte chaude déclarée ne sont pas peintes sur l'habillage.",
    defaultEnabled: false,
    params: {
      hueMin: 15,
      hueMax: 65,
      saturationMin: 0.25,
      lightnessMin: 0.08,
      lightnessMax: 0.985,
      exemptSelector: '',
    },
  }),
  pageRule({
    id: 'forbidden-text',
    title: 'Texte interdit',
    statement: "Aucun texte visible ne correspond aux motifs interdits déclarés par le projet.",
    params: { patterns: [] as (string | { pattern: string; label?: string; flags?: string })[] },
  }),
  pageRule({
    id: 'local-table',
    title: 'Tableau hors contenu',
    statement: 'Un tableau HTML hors zone de contenu éditorial ou de défilement déclaré est signalé.',
    defaultEnabled: false,
    params: { contentSelector: '[contenteditable], pre, code' },
  }),
  pageRule({
    id: 'local-list',
    title: 'Liste locale non partagée',
    statement: "Une liste d'éléments cliquables hors zone éditoriale utilise le composant de ligne déclaré.",
    params: {
      rowSelector: '',
      rowSlot: '',
      contentSelector: '[contenteditable], pre, code',
      exemptSelector: 'nav, [role=menu], [role=listbox], [role=tablist], [role=tree]',
      minItems: 3,
    },
  }),
  pageRule({
    id: 'field-form',
    title: 'Champ hors composant',
    statement: 'Chaque champ de saisie hors zone éditoriale appartient au composant de champ déclaré.',
    params: {
      fieldSelector: '',
      exemptSelector: '[role=search]',
      contentSelector: '[contenteditable], pre, code',
      searchPattern: 'search|recherche|filtr',
    },
  }),
  pageRule({
    id: 'button-form',
    title: 'Forme de bouton non conforme',
    statement: 'Les boutons respectent les surfaces autorisées (sans contour, ni fond gris ou couleur hors charte).',
    defaultEnabled: false,
    params: {
      buttonSelector: 'button, [role=button]',
      exemptSelector: '[role=tablist], [role=menu], [role=listbox], [role=tree], nav',
      allowBorder: false,
      allowNeutral: false,
      allowedHueRanges: [
        { min: 195, max: 255, minSaturation: 0.2 },
        { min: 345, max: 360, minSaturation: 0.35 },
        { min: 0, max: 12, minSaturation: 0.35 },
      ] as HueRange[],
    },
  }),
  pageRule({
    id: 'single-primary',
    title: 'Plusieurs boutons principaux',
    statement: "Un écran ou une fenêtre contient au plus un bouton principal plein.",
    defaultEnabled: false,
    params: {
      buttonSelector: 'button, [role=button]',
      scopeSelector: '[role=dialog]',
      exemptSelector: '[role=tablist], [role=menu], [role=listbox], [role=tree], nav',
      hueMin: 195,
      hueMax: 255,
      saturationMin: 0.2,
      lightnessMax: 0.6,
      alphaMin: 0.9,
      maximum: 1,
    },
  }),
  pageRule({
    id: 'font-family',
    title: 'Police hors charte',
    statement: 'Tout texte visible hors blocs de code ou zones exemptées emploie la police attendue.',
    params: {
      expected: '',
      exemptSelector: 'pre, code, kbd, samp, [contenteditable=true]',
    },
  }),
  pageRule({
    id: 'state-pill',
    title: "Pastille d'état non conforme",
    statement: "Un libellé d'état s'affiche dans une pastille remplie, sans pastille ponctuelle ni teinte interdite.",
    params: {
      selector: '',
      maxTextLength: 40,
      forbidDot: true,
      requireFill: true,
      forbiddenHueRanges: [] as HueRange[],
    },
  }),
  pageRule({
    id: 'header-first-line',
    title: 'Commande hors place dans le bandeau',
    statement: "La première ligne du bandeau ne contient que les commandes autorisées par le projet.",
    params: {
      firstLineSelector: '',
      allowedSelector: '',
      createExempt: true,
      itemCreateAllowed: false,
    },
  }),
  pageRule({
    id: 'title-after-commands',
    title: 'Commandes au-dessus du titre',
    statement: "Aucune rangée de commandes ne s'interpose entre la première ligne du bandeau et le titre principal.",
    params: {
      firstLineSelector: '',
      titleSelector: 'h1',
      exemptSelector: '',
    },
  }),
  pageRule({
    id: 'search-on-item',
    title: 'Recherche sur un élément ouvert',
    statement: "Un écran d'élément ouvert n'affiche pas de champ de recherche de sa liste parente.",
    params: {
      itemSelector: '',
      searchSelector: 'input[type=search], [role=search] input',
      exemptSelector: '[role=dialog], [role=combobox]',
    },
  }),
  pageRule({
    id: 'duplicate-command',
    title: 'Commande, titre ou statut en double',
    statement: "Dans une même zone (bandeau ou fenêtre), chaque commande, titre ou statut d'enregistrement est unique.",
    defaultEnabled: false,
    params: {
      scopeSelector: '[role=dialog]',
      headerSelector: '',
      headingSelector: 'h1, h2',
      saveSelector: '[role=status]',
      exemptSelector: '[role=tree], [role=menu], [role=listbox], nav',
      minNameLength: 2,
    },
  }),
  pageRule({
    id: 'bottom-bar',
    title: 'Barre de navigation du bas',
    statement: 'Au téléphone, la barre du bas présente le nombre exact de destinations avec icône et libellé.',
    input: 'touch',
    params: {
      selector: '',
      expectedCount: 5,
      requireIcon: true,
      requireLabel: true,
    },
  }),
  pageRule({
    id: 'writing-modes',
    title: "Modes d'écriture incohérents",
    statement: "Les commandes d'édition et de fin d'édition respectent les modes permis sur téléphone et grand écran.",
    params: {
      editSelector: '',
      finishSelector: '',
    },
  }),
  pageRule({
    id: 'pointer-scale',
    title: 'Échelle des titres de liste',
    statement: "À la souris, le titre d'une ligne de liste ne dépasse pas la taille de texte du menu latéral.",
    input: 'pointer',
    params: {
      menuLabelSelector: '',
      rowTitleSelector: '',
      exemptSelector: '[data-prominent=true], [data-size=large]',
    },
  }),
  pageRule({
    id: 'button-icon-unity',
    title: 'Icônes de boutons incohérentes',
    statement: "Dans une même zone et variante, les boutons à libellé ont tous une icône ou aucun n'en a.",
    defaultEnabled: false,
    params: {
      buttonSelector: 'button, [role=button]',
      variantAttribute: 'data-variant',
      sizeAttribute: 'data-size',
      exemptSelector: '[role=menu], [role=listbox], [role=tablist], [role=radiogroup], [role=group], [role=search], nav',
      scopeSelector: '[role=dialog]',
    },
  }),
  pageRule({
    id: 'plus-not-add',
    title: "Icône d'ajout sur autre action",
    statement: "L'icône d'ajout ne s'emploie que sur des commandes correspondant au motif de création ou d'ajout.",
    params: {
      buttonSelector: 'button, [role=button]',
      additionPattern: '',
      exemptSelector: '[role=menu], [role=listbox], [role=tablist], [role=radiogroup], [role=group], [role=search], nav',
    },
  }),
  pageRule({
    id: 'form-field',
    title: 'Champ de formulaire non conforme',
    statement: 'Chaque champ respecte le fond, le filet par état (repos, saisie, erreur, lecture seule), le libellé et le texte vide déclarés.',
    params: {},
  }),
  pageRule({
    id: 'section-header',
    title: 'En-tête de section incohérent',
    statement: "Les commandes d'un en-tête de section sont calées à droite et tous les titres de section partagent taille et graisse.",
    defaultEnabled: false,
    params: {
      selector: 'section > header',
      titleSelector: 'h2, h3',
      exemptSelector: '[role=dialog], nav',
      commandExemptSelector: '',
      tolerance: 2,
    },
  }),
  pageRule({
    id: 'menu-icons',
    title: 'Icônes du menu en double',
    statement: "Chaque entrée du menu de navigation porte un dessin d'icône distinct.",
    defaultEnabled: false,
    params: { selector: 'aside a, nav a' },
  }),
  pageRule({
    id: 'date-format',
    title: 'Format de date interdit',
    statement: 'Les dates affichées hors saisie et code respectent les motifs attendus sans format numérique ni année courante interdits.',
    defaultEnabled: false,
    params: {
      numericPattern: '\\b\\d{1,2}\\/\\d{1,2}\\/\\d{2,4}\\b',
      currentYearPattern: '',
      months: '',
      exemptSelector: 'input, textarea, [contenteditable], pre, code',
    },
  }),
  pageRule({
    id: 'header-line-height',
    title: 'Hauteur du bandeau',
    statement: 'Sur grand écran, la première ligne du bandeau respecte la hauteur attendue.',
    params: { selector: '', expected: 44, tolerance: 1 },
  }),
  pageRule({
    id: 'item-more-menu',
    title: 'Menu supplémentaire hors téléphone',
    statement: "Sur grand écran, un élément ouvert expose ses commandes directement sans menu replié.",
    params: { selector: '' },
  }),
  pageRule({
    id: 'create-position',
    title: 'Position du bouton de création',
    statement: 'Au téléphone, le bouton de création flottant reste dans le coin inférieur droit au-dessus de la barre du bas.',
    input: 'touch',
    params: { selector: '', bottomBarSelector: '', maxRight: 24, maxAbove: 32 },
  }),
  pageRule({
    id: 'type-icon-pad',
    title: "Fond sous l'icône de type",
    statement: "L'icône de type désignée reste posée sans fond peint derrière elle.",
    params: { selector: '' },
  }),
  pageRule({
    id: 'large-row',
    title: 'Grande ligne attendue',
    statement: 'Les lignes désignées par le sélecteur emploient la variante grande déclarée.',
    params: { selector: '', largeSelector: '' },
  }),
  pageRule({
    id: 'editor-tools',
    title: "Outils d'édition au téléphone",
    statement: "Au téléphone, la barre d'outils n'apparaît qu'en édition, fixée sous le bandeau et avec les commandes photo.",
    input: 'touch',
    params: {
      editSelector: '',
      finishSelector: '',
      toolbarSelector: '[role=toolbar]',
      photoSelector: '',
      headerSelector: '',
      tolerance: 2,
    },
  }),
  pageRule({
    id: 'row-height',
    title: 'Hauteur de ligne de liste',
    statement: 'Une ligne de liste sur une ligne respecte la hauteur minimale tactile ou les hauteurs souris déclarées.',
    params: {
      rowSelector: '',
      lineSelector: '',
      titleSelector: '',
      exemptSelector: '[data-prominent=true], [data-size=large]',
      touchMinimum: 64,
      pointerHeights: [40, 52],
      tolerance: 1,
      multilineRatio: 1.6,
    },
  }),
];

/**
 * Évalue dans le navigateur les règles de conformité actives (`options.rules` ne contient que les règles actives).
 * Passée à `surface.evaluate` : strictement autonome dans son corps, aucune référence externe.
 */
export function evaluateConformancePage(options: ConformancePageOptions): PageFinding[] {
  const findings: PageFinding[] = [];
  const rules = options.rules ?? {};
  const ignoreSelectors = options.ignoreSelectors ?? [];
  const keyAttribute = options.keyAttribute ?? '';
  const exceptions = options.exceptions ?? [];
  const iconRules = options.iconRules ?? {};
  const fingerprints = iconRules.fingerprints ?? {};
  const filledWeights = new Set(iconRules.filledWeights ?? ['fill', 'duotone']);
  const disallowedWeights = new Set(iconRules.disallowedWeights ?? ['bold', 'light', 'thin']);
  const chevronRegex = new RegExp(iconRules.chevronPattern ?? '^(Caret(Down|Right|Up|Left|Circle\\w*)|Triangle)$');
  const plusRegex = new RegExp(iconRules.plusPattern ?? '(?:^Plus$|Plus$)');
  const menuToggleSelector = iconRules.menuToggleSelector ?? '[aria-haspopup], [role=combobox]';
  const iconCommandSelector = iconRules.commandSelector ?? 'button, a[href], [role=button], [role=menuitem]';

  const clean = (value: string) => value.replace(/\s+/g, ' ').trim();
  const round = (value: number) => Math.round(value * 10) / 10;
  const safeMatches = (element: Element, selector: string) => {
    if (!selector) return false;
    try {
      return element.matches(selector);
    } catch {
      return false;
    }
  };
  const safeClosest = (element: Element, selector: string): Element | null => {
    if (!selector) return null;
    try {
      return element.closest(selector);
    } catch {
      return null;
    }
  };
  const queryAll = (selector: string): Element[] => {
    if (!selector) return [];
    try {
      return [...document.querySelectorAll(selector)];
    } catch {
      return [];
    }
  };
  const queryOne = (selector: string): Element | null => {
    if (!selector) return null;
    try {
      return document.querySelector(selector);
    } catch {
      return null;
    }
  };
  const isIgnored = (element: Element) => ignoreSelectors.some((selector) => Boolean(safeClosest(element, selector)));
  const shown = (element: Element) => {
    const style = getComputedStyle(element);
    if (style.display === 'none' || style.visibility === 'hidden' || Number.parseFloat(style.opacity) === 0) return false;
    if (element.closest('[aria-hidden=true], [inert], [hidden]')) return false;
    const rect = element.getBoundingClientRect();
    if (rect.width <= 1 || rect.height <= 1) return false;
    if (/^inset\(50%/.test(style.clipPath) || (style.position === 'absolute' && style.clip.startsWith('rect(0'))) return false;
    const closed = element.parentElement?.closest('details:not([open])');
    if (closed && !element.closest('summary')) return false;
    return element.getClientRects().length > 0;
  };
  const drawn = (element: Element) => {
    const rect = element.getBoundingClientRect();
    return rect.width > 1 && rect.height > 1 && getComputedStyle(element).display !== 'none';
  };
  const selectorOf = (target: Element | string) => {
    if (typeof target === 'string') return target;
    const parts: string[] = [];
    let current: Element | null = target;
    while (current && current !== document.body && parts.length < 4) {
      const key = keyAttribute ? current.getAttribute(keyAttribute) : null;
      if (key) {
        parts.unshift(`[${key.replace(/[0-9a-f]{8}-[0-9a-f-]{27,}|\d{6,}/gi, '*')}]`);
        break;
      }
      const classes = [...current.classList].filter((name) => !/^(?:hover|focus|data-)/.test(name)).slice(0, 2);
      parts.unshift(current.tagName.toLowerCase() + classes.map((name) => `.${name}`).join(''));
      current = current.parentElement;
    }
    return parts.join(' › ') || target.tagName.toLowerCase();
  };
  const visibleText = (element: Element) => {
    let text = '';
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const parent = node.parentElement;
      if (!parent || parent.closest('svg') || !shown(parent)) continue;
      text += node.textContent ?? '';
    }
    return clean(text);
  };
  const nameOf = (element: Element) => (element.getAttribute('aria-label') || visibleText(element) || element.getAttribute('title') || '').trim();
  const rectBox = (element: Element | string) => {
    if (typeof element === 'string') return undefined;
    const r = element.getBoundingClientRect();
    return { x: round(r.x), y: round(r.y), w: round(r.width), h: round(r.height) };
  };
  const add = (rule: string, target: Element | string, value: string, expected: string, detail?: string) => {
    if (typeof target !== 'string' && exceptions.some((entry) => entry.rule === rule && Boolean(safeClosest(target, entry.selector)))) {
      return;
    }
    const label = typeof target === 'string' ? target : nameOf(target).slice(0, 60);
    findings.push({
      rule,
      element: selectorOf(target),
      ...(label ? { label } : {}),
      value,
      expected,
      ...(detail ? { detail } : {}),
      ...(rectBox(target) ? { box: rectBox(target) } : {}),
    });
  };
  const parseColor = (raw: string) => {
    const trimmed = raw.trim().toLowerCase();
    if (!trimmed || trimmed === 'transparent') return null;
    const numbers = (trimmed.match(/[\d.]+/g) ?? []).map(Number);
    if (numbers.length < 3) return null;
    let [r, g, b, a = 1] = numbers;
    if (trimmed.startsWith('color(')) {
      r *= 255;
      g *= 255;
      b *= 255;
    }
    return a > 0.1 ? { r, g, b, a } : null;
  };
  const hslOf = ({ r, g, b }: { r: number; g: number; b: number }) => {
    const rr = r / 255;
    const gg = g / 255;
    const bb = b / 255;
    const max = Math.max(rr, gg, bb);
    const min = Math.min(rr, gg, bb);
    const l = (max + min) / 2;
    if (max === min) return { h: 0, s: 0, l };
    const d = max - min;
    const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
    const h = (max === rr ? (gg - bb) / d + (gg < bb ? 6 : 0) : max === gg ? (bb - rr) / d + 2 : (rr - gg) / d + 4) * 60;
    return { h, s, l };
  };
  const inHueRange = (color: { r: number; g: number; b: number }, range: { min: number; max: number; minSaturation?: number }) => {
    const { h, s } = hslOf(color);
    const sat = range.minSaturation ?? 0;
    const hueMatch = range.min <= range.max ? h >= range.min && h <= range.max : h >= range.min || h <= range.max;
    return hueMatch && s >= sat;
  };
  const iconOf = (svg: Element) => fingerprints[svg.querySelector('path')?.getAttribute('d') ?? ''] ?? null;

  const interactiveSelector =
    'a[href], button, input:not([type=hidden]), select, textarea, summary, [role=button], [role=link], [role=tab], [role=checkbox], [role=radio], [role=switch], [role=menuitem], [role=option], [role=combobox], [role=treeitem]';
  const commands = queryAll(interactiveSelector).filter((element) => !isIgnored(element) && shown(element));
  const textParents = new Set<Element>();
  const textEntries: { parent: Element; text: string }[] = [];
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const text = clean(node.textContent ?? '');
    const parent = node.parentElement;
    if (!text || !parent || isIgnored(parent) || parent.closest('script, style, noscript, title, svg') || !shown(parent)) continue;
    textParents.add(parent);
    textEntries.push({ parent, text });
  }

  if (rules['filled-icon'] || rules['icon-weight'] || rules['disclosure-chevron'] || rules['unlabelled-create']) {
    for (const svg of queryAll('svg').filter((el) => !isIgnored(el) && shown(el))) {
      const icon = iconOf(svg);
      if (!icon) continue;
      const [name, weight] = icon.split(':');
      if (rules['filled-icon'] && weight && filledWeights.has(weight)) {
        add('filled-icon', svg, `${name} (${weight})`, 'icône en trait');
      }
      if (
        rules['icon-weight'] &&
        weight &&
        disallowedWeights.has(weight) &&
        !(iconRules.weightExemptSelector && safeClosest(svg, iconRules.weightExemptSelector))
      ) {
        add('icon-weight', svg, `${name} (${weight})`, 'graisse autorisée');
      }
      if (rules['disclosure-chevron'] && chevronRegex.test(name)) {
        const owner = svg.closest('[aria-expanded], summary, [role=treeitem]');
        if (owner && !safeMatches(owner, menuToggleSelector)) {
          add('disclosure-chevron', owner, name, 'marque de dépliage sans chevron');
        }
      }
      if (rules['unlabelled-create'] && plusRegex.test(name)) {
        const command = safeClosest(svg, iconCommandSelector);
        if (command && !visibleText(command)) {
          add('unlabelled-create', command, `${name} sans libellé`, 'icône accompagnée de son libellé');
        }
      }
    }
  }

  if (rules['forbidden-text']) {
    const rawPatterns = Array.isArray(rules['forbidden-text'].patterns) ? rules['forbidden-text'].patterns : [];
    const compiled = rawPatterns
      .map((entry) => {
        if (typeof entry === 'string') return { match: new RegExp(entry, 'i'), label: entry };
        if (entry && typeof entry === 'object' && typeof (entry as { pattern?: unknown }).pattern === 'string') {
          const item = entry as { pattern: string; label?: string; flags?: string };
          return { match: new RegExp(item.pattern, item.flags ?? 'i'), label: item.label ?? item.pattern };
        }
        return null;
      })
      .filter((entry): entry is { match: RegExp; label: string } => Boolean(entry));
    for (const { parent, text } of textEntries) {
      for (const { match, label } of compiled) {
        if (match.test(text)) add('forbidden-text', parent, `« ${text.slice(0, 50)} »`, 'aucun terme interdit', label);
      }
    }
  }

  if (rules['font-family']) {
    const expected = String(rules['font-family'].expected ?? '').trim();
    const exempt = String(rules['font-family'].exemptSelector ?? 'pre, code, kbd, samp, [contenteditable=true]');
    if (expected) {
      const matcher = new RegExp(`^${expected.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`, 'i');
      for (const parent of textParents) {
        if (exempt && safeClosest(parent, exempt)) continue;
        const family = getComputedStyle(parent).fontFamily.split(',')[0].replace(/["']/g, '').trim();
        if (!matcher.test(family)) add('font-family', parent, family, expected);
      }
    }
  }

  if (rules['warm-tint']) {
    const p = rules['warm-tint'];
    const hueMin = Number(p.hueMin ?? 15);
    const hueMax = Number(p.hueMax ?? 65);
    const saturationMin = Number(p.saturationMin ?? 0.25);
    const lightnessMin = Number(p.lightnessMin ?? 0.08);
    const lightnessMax = Number(p.lightnessMax ?? 0.985);
    const exempt = String(p.exemptSelector ?? '');
    for (const element of queryAll('body *')) {
      if (isIgnored(element) || element.closest('img, picture, video, canvas, iframe')) continue;
      if (/color|background|fill|stroke/.test(element.getAttribute('style') ?? '')) continue;
      if (options.stateLabelSelector && safeClosest(element, options.stateLabelSelector)) continue;
      if (exempt && safeClosest(element, exempt)) continue;
      if (!shown(element)) continue;
      const style = getComputedStyle(element);
      const candidates: [string, string][] = [['fond', style.backgroundColor]];
      if (textParents.has(element)) candidates.push(['texte', style.color]);
      if (element instanceof SVGElement) candidates.push(['trait', style.stroke], ['remplissage', style.fill]);
      for (const side of ['Top', 'Right', 'Bottom', 'Left'] as const) {
        if (Number.parseFloat(style[`border${side}Width`]) >= 1 && style[`border${side}Style`] !== 'none') {
          candidates.push(['bordure', style[`border${side}Color`]]);
        }
      }
      for (const [where, value] of candidates) {
        const color = parseColor(value);
        if (!color) continue;
        const { h, s, l } = hslOf(color);
        if (h >= hueMin && h <= hueMax && s >= saturationMin && l > lightnessMin && l < lightnessMax) {
          add('warm-tint', element, `${where} ${value}`, 'teinte neutre ou froide');
          break;
        }
      }
    }
  }

  if (rules['local-table']) {
    const contentSel = String(rules['local-table'].contentSelector ?? '[contenteditable], pre, code');
    for (const table of queryAll('table')) {
      if (isIgnored(table) || (contentSel && safeClosest(table, contentSel)) || (options.horizontalScrollSelector && safeClosest(table, options.horizontalScrollSelector)) || !shown(table)) {
        continue;
      }
      add('local-table', table, `${table.querySelectorAll('tr').length} rangées`, 'composant de liste déclaré');
    }
  }

  if (rules['local-list']) {
    const p = rules['local-list'];
    const rowSel = String(p.rowSelector || (p.rowSlot ? `[data-slot=${String(p.rowSlot)}]` : '')).trim();
    const rowListSel = p.rowSlot ? `[data-slot=${String(p.rowSlot)}-list]` : '';
    const contentSel = String(p.contentSelector ?? '[contenteditable], pre, code');
    const exemptSel = String(p.exemptSelector ?? 'nav, [role=menu], [role=listbox], [role=tablist], [role=tree]');
    const minItems = Number(p.minItems ?? 3);
    if (rowSel) {
      for (const list of queryAll('ul, ol')) {
        if (isIgnored(list) || !shown(list)) continue;
        if (contentSel && safeClosest(list, contentSel)) continue;
        if (exemptSel && safeClosest(list, exemptSel)) continue;
        if (safeClosest(list, rowSel) || (rowListSel && safeClosest(list, rowListSel))) continue;
        const items = [...list.children].filter((child) => child.tagName === 'LI' && shown(child));
        const actionable = items.filter((entry) => entry.querySelector('a[href], button, [role=button]') && !entry.querySelector(rowSel));
        if (items.length >= minItems && actionable.length >= minItems) {
          add('local-list', list, `${actionable.length} éléments`, rowSel);
        }
      }
    }
  }

  if (rules['field-form']) {
    const p = rules['field-form'];
    const fieldSel = String(p.fieldSelector || options.fieldSelector || '').trim();
    const exemptSel = String(p.exemptSelector ?? '[role=search]');
    const contentSel = String(p.contentSelector ?? '[contenteditable], pre, code');
    const searchRe = p.searchPattern ? new RegExp(String(p.searchPattern), 'i') : null;
    if (fieldSel) {
      const controlSelector =
        'input:not([type=hidden]):not([type=checkbox]):not([type=radio]):not([type=file]):not([type=range]):not([type=color]):not([type=search]), textarea, select, [role=combobox]';
      for (const control of queryAll(controlSelector)) {
        if (isIgnored(control) || !shown(control) || (contentSel && safeClosest(control, contentSel))) continue;
        if (safeClosest(control, fieldSel) || (exemptSel && safeClosest(control, exemptSel))) continue;
        const label = `${keyAttribute ? control.getAttribute(keyAttribute) ?? '' : ''} ${control.getAttribute('aria-label') ?? ''}`;
        if (searchRe && searchRe.test(label)) continue;
        add('field-form', control, control.tagName.toLowerCase(), fieldSel);
      }
    }
  }

  if (rules['button-form'] || rules['single-primary']) {
    const bParams = rules['button-form'] ?? {};
    const sParams = rules['single-primary'] ?? {};
    const buttonSel = String(bParams.buttonSelector ?? sParams.buttonSelector ?? 'button, [role=button]');
    const exemptSel = String(bParams.exemptSelector ?? sParams.exemptSelector ?? '[role=tablist], [role=menu], [role=listbox], [role=tree], nav');
    const allowBorder = Boolean(bParams.allowBorder ?? false);
    const allowNeutral = Boolean(bParams.allowNeutral ?? false);
    const allowedHues = Array.isArray(bParams.allowedHueRanges)
      ? (bParams.allowedHueRanges as { min: number; max: number; minSaturation?: number }[])
      : [
          { min: 195, max: 255, minSaturation: 0.2 },
          { min: 345, max: 360, minSaturation: 0.35 },
          { min: 0, max: 12, minSaturation: 0.35 },
        ];
    const scopeSel = String(sParams.scopeSelector ?? '[role=dialog]');
    const pHueMin = Number(sParams.hueMin ?? 195);
    const pHueMax = Number(sParams.hueMax ?? 255);
    const pSatMin = Number(sParams.saturationMin ?? 0.2);
    const pLightMax = Number(sParams.lightnessMax ?? 0.6);
    const pAlphaMin = Number(sParams.alphaMin ?? 0.9);
    const maxPrimary = Number(sParams.maximum ?? 1);
    const primaries = new Map<Element, Element[]>();
    for (const button of commands) {
      if (!safeMatches(button, buttonSel) || (exemptSel && safeClosest(button, exemptSel))) continue;
      const style = getComputedStyle(button);
      const fill = parseColor(style.backgroundColor);
      if (rules['button-form']) {
        const hasBorder = (['Top', 'Right', 'Bottom', 'Left'] as const).some(
          (side) =>
            Number.parseFloat(style[`border${side}Width`]) >= 1 &&
            style[`border${side}Style`] !== 'none' &&
            Boolean(parseColor(style[`border${side}Color`])) &&
            style[`border${side}Color`] !== style.backgroundColor,
        );
        if (!allowBorder && hasBorder) add('button-form', button, 'bouton à contour', 'sans contour');
        else if (fill) {
          const { s, l } = hslOf(fill);
          const neutral = s < 0.12 && l < 0.97;
          const allowed = allowedHues.some((range) => inHueRange(fill, range));
          if (!allowNeutral && neutral) add('button-form', button, style.backgroundColor, 'surface autorisée', 'fond gris');
          else if (!neutral && !allowed && l < 0.97) add('button-form', button, style.backgroundColor, 'surface autorisée', 'couleur hors charte');
        }
      }
      if (rules['single-primary'] && fill) {
        const { h, s, l } = hslOf(fill);
        if (h >= pHueMin && h <= pHueMax && s >= pSatMin && l < pLightMax && fill.a >= pAlphaMin) {
          const scope = (scopeSel ? safeClosest(button, scopeSel) : null) ?? document.body;
          const list = primaries.get(scope);
          if (list) list.push(button);
          else primaries.set(scope, [button]);
        }
      }
    }
    if (rules['single-primary']) {
      for (const [scope, buttons] of primaries) {
        if (buttons.length > maxPrimary) {
          add(
            'single-primary',
            scope === document.body ? 'écran' : scope,
            `${buttons.length} boutons principaux`,
            `au plus ${maxPrimary}`,
            buttons.map((button) => `« ${nameOf(button).slice(0, 24)} »`).join(', '),
          );
        }
      }
    }
  }

  if (rules['state-pill']) {
    const p = rules['state-pill'];
    const selector = String(p.selector || options.stateLabelSelector || '').trim();
    const maxLen = Number(p.maxTextLength ?? 40);
    const forbidDot = p.forbidDot !== false;
    const requireFill = p.requireFill !== false;
    const forbiddenHues = Array.isArray(p.forbiddenHueRanges)
      ? (p.forbiddenHueRanges as { min: number; max: number; minSaturation?: number }[])
      : [];
    if (selector) {
      for (const state of queryAll(selector)) {
        if (isIgnored(state) || !shown(state) || safeClosest(state, interactiveSelector)) continue;
        const text = visibleText(state);
        if (!text || text.length > maxLen) continue;
        if (forbidDot) {
          const before = getComputedStyle(state, '::before');
          const hasDot =
            before.content !== 'none' &&
            before.content !== 'normal' &&
            before.display !== 'none' &&
            Number.parseFloat(before.width) > 0 &&
            Boolean(parseColor(before.backgroundColor));
          if (hasDot) add('state-pill', state, 'point avant le libellé', 'pastille sans rond');
        }
        const style = getComputedStyle(state);
        const fill = parseColor(style.backgroundColor);
        if (requireFill && !fill) add('state-pill', state, 'sans fond', 'pastille remplie');
        else if (fill && forbiddenHues.length) {
          const fg = parseColor(style.color);
          const bad = forbiddenHues.some((range) => inHueRange(fill, range) || (fg ? inHueRange(fg, range) : false));
          if (bad) add('state-pill', state, style.backgroundColor, 'teinte autorisée');
        }
      }
    }
  }

  if (rules['header-first-line'] || rules['title-after-commands']) {
    const fParams = rules['header-first-line'] ?? {};
    const tParams = rules['title-after-commands'] ?? {};
    const firstLineSel = String(fParams.firstLineSelector || tParams.firstLineSelector || '').trim();
    const firstLine = firstLineSel ? queryOne(firstLineSel) : null;
    if (firstLine && shown(firstLine) && !options.phone) {
      if (rules['header-first-line']) {
        const allowedSel = String(fParams.allowedSelector ?? '');
        const createExempt = fParams.createExempt !== false;
        const itemCreateAllowed = Boolean(fParams.itemCreateAllowed ?? false);
        const isCreate = (cmd: Element) => [...cmd.querySelectorAll('svg')].some((svg) => plusRegex.test((iconOf(svg) ?? '').split(':')[0])) && Boolean(visibleText(cmd));
        for (const cmd of commands) {
          if (!firstLine.contains(cmd)) continue;
          if (allowedSel && safeClosest(cmd, allowedSel)) continue;
          if (createExempt && (!options.item || itemCreateAllowed) && isCreate(cmd)) continue;
          add('header-first-line', cmd, nameOf(cmd).slice(0, 30) || cmd.tagName.toLowerCase(), 'hors première ligne');
        }
      }
      if (rules['title-after-commands']) {
        const titleSel = String(tParams.titleSelector ?? 'h1');
        const exemptSel = String(tParams.exemptSelector ?? '');
        const title = queryAll(titleSel).find((heading) => shown(heading) && !firstLine.contains(heading));
        if (title) {
          const lineRect = firstLine.getBoundingClientRect();
          const titleTop = title.getBoundingClientRect().top;
          const between = commands.filter((cmd) => {
            if (exemptSel && safeClosest(cmd, exemptSel)) return false;
            const rect = cmd.getBoundingClientRect();
            const middle = (rect.top + rect.bottom) / 2;
            return middle > lineRect.bottom && middle < titleTop && rect.left >= lineRect.left - 1;
          });
          if (between.length) {
            add(
              'title-after-commands',
              title,
              `${between.length} commande(s)`,
              'titre directement sous la première ligne',
              between.slice(0, 4).map((cmd) => `« ${nameOf(cmd).slice(0, 20)} »`).join(', '),
            );
          }
        }
      }
    }
  }

  if (rules['search-on-item'] && options.item) {
    const p = rules['search-on-item'];
    const searchSel = String(p.searchSelector ?? 'input[type=search], [role=search] input');
    const exemptSel = String(p.exemptSelector ?? '[role=dialog], [role=combobox]');
    for (const control of queryAll(searchSel)) {
      if (isIgnored(control) || !shown(control) || (exemptSel && (safeClosest(control, exemptSel) || safeMatches(control, exemptSel)))) continue;
      add('search-on-item', control, control.getAttribute('placeholder') || control.getAttribute('aria-label') || 'recherche', 'aucune recherche sur un élément ouvert');
    }
  }

  if (rules['duplicate-command']) {
    const p = rules['duplicate-command'];
    const scopeSel = String(p.scopeSelector ?? '[role=dialog]');
    const headerSel = String(p.headerSelector || options.headerSelector || '');
    const headingSel = String(p.headingSelector ?? 'h1, h2');
    const saveSel = String(p.saveSelector ?? '[role=status]');
    const exemptSel = String(p.exemptSelector ?? '[role=tree], [role=menu], [role=listbox], nav');
    const minLen = Number(p.minNameLength ?? 2);
    const scopes: { name: string; contains(el: Element): boolean }[] = [];
    if (headerSel) {
      const parts = queryAll(headerSel).filter(shown);
      if (parts.length) scopes.push({ name: 'bandeau', contains: (el) => parts.some((part) => part.contains(el)) });
    }
    for (const dialog of queryAll(scopeSel).filter(shown)) {
      scopes.push({ name: selectorOf(dialog), contains: (el) => dialog.contains(el) });
    }
    for (const scope of scopes) {
      const inScope = (el: Element) => scope.contains(el) && !(exemptSel && safeClosest(el, exemptSel));
      const names = new Map<string, Element[]>();
      for (const cmd of commands.filter(inScope)) {
        const name = nameOf(cmd).toLowerCase();
        if (name.length < minLen) continue;
        const list = names.get(name);
        if (list) list.push(cmd);
        else names.set(name, [cmd]);
      }
      for (const [name, list] of names) {
        if (list.length > 1) add('duplicate-command', list[1], `${list.length} fois`, '1 fois', `commande « ${name.slice(0, 30)} » (${scope.name})`);
      }
      const headings = new Map<string, Element[]>();
      for (const heading of queryAll(headingSel)) {
        if (!inScope(heading) || !shown(heading)) continue;
        const text = visibleText(heading).toLowerCase();
        if (!text) continue;
        const list = headings.get(text);
        if (list) list.push(heading);
        else headings.set(text, [heading]);
      }
      for (const [text, list] of headings) {
        if (list.length > 1) add('duplicate-command', list[1], `${list.length} fois`, '1 fois', `titre « ${text.slice(0, 30)} » (${scope.name})`);
      }
      if (saveSel) {
        const saves = queryAll(saveSel).filter((el) => inScope(el) && shown(el));
        if (saves.length > 1) add('duplicate-command', saves[1], `${saves.length} fois`, '1 fois', `statut (${scope.name})`);
      }
    }
  }

  if (rules['bottom-bar'] && options.phone) {
    const p = rules['bottom-bar'];
    const selector = String(p.selector ?? '').trim();
    const expectedCount = Number(p.expectedCount ?? 5);
    const requireIcon = p.requireIcon !== false;
    const requireLabel = p.requireLabel !== false;
    const bar = selector ? queryOne(selector) : null;
    if (bar && shown(bar)) {
      const destinations = [...bar.querySelectorAll('a[href], button')].filter(shown);
      const valid = destinations.filter((entry) => (!requireLabel || Boolean(visibleText(entry))) && (!requireIcon || Boolean(entry.querySelector('svg'))));
      if (destinations.length !== expectedCount || valid.length !== destinations.length) {
        add('bottom-bar', bar, `${destinations.length} destinations (${valid.length} complètes)`, `${expectedCount} destinations complètes`);
      }
    }
  }

  if (rules['button-icon-unity'] || rules['plus-not-add']) {
    const uParams = rules['button-icon-unity'] ?? {};
    const aParams = rules['plus-not-add'] ?? {};
    const buttonSel = String(uParams.buttonSelector ?? aParams.buttonSelector ?? 'button, [role=button]');
    const exemptSel = String(uParams.exemptSelector ?? aParams.exemptSelector ?? '[role=menu], [role=listbox], [role=tablist], [role=radiogroup], [role=group], [role=search], nav');
    const variantAttr = String(uParams.variantAttribute ?? 'data-variant');
    const sizeAttr = String(uParams.sizeAttribute ?? 'data-size');
    const scopeSel = String(uParams.scopeSelector ?? '[role=dialog]');
    const additionRe = aParams.additionPattern ? new RegExp(String(aParams.additionPattern), 'i') : null;
    const forms = new Map<Element, Map<string, { with: Element[]; without: Element[] }>>();
    for (const button of commands) {
      if (!safeMatches(button, buttonSel) || !visibleText(button)) continue;
      if (exemptSel && safeClosest(button, exemptSel)) continue;
      if (button.matches('[aria-pressed], [role=radio], [data-state=on], [data-state=off]')) continue;
      const icons = [...button.querySelectorAll('svg')].map((svg) => iconOf(svg) ?? 'svg');
      const hasPlus = icons.some((icon) => plusRegex.test(icon.split(':')[0]));
      if (rules['plus-not-add'] && hasPlus && additionRe && !additionRe.test(visibleText(button))) {
        add('plus-not-add', button, `« ${visibleText(button).slice(0, 30)} »`, 'action de création ou ajout');
      }
      if (!rules['button-icon-unity'] || hasPlus) continue;
      const scope = (scopeSel ? safeClosest(button, scopeSel) : null) ?? document.body;
      const key = `${button.getAttribute(variantAttr) ?? ''}|${button.getAttribute(sizeAttr) ?? ''}`;
      const form = forms.get(scope) ?? new Map<string, { with: Element[]; without: Element[] }>();
      const sides = form.get(key) ?? { with: [], without: [] };
      sides[icons.length ? 'with' : 'without'].push(button);
      form.set(key, sides);
      forms.set(scope, form);
    }
    if (rules['button-icon-unity']) {
      for (const form of forms.values()) {
        for (const [key, sides] of form) {
          if (sides.with.length && sides.without.length) {
            for (const button of sides.with) {
              add(
                'button-icon-unity',
                button,
                'avec icône',
                'cohérent dans la variante',
                `sans icône sur « ${visibleText(sides.without[0]).slice(0, 30)} » (${key.split('|')[0] || 'défaut'})`,
              );
            }
          }
        }
      }
    }
  }

  if (rules['writing-modes']) {
    const editSel = String(rules['writing-modes'].editSelector ?? '').trim();
    const finishSel = String(rules['writing-modes'].finishSelector ?? '').trim();
    const editing = editSel ? commands.filter((cmd) => safeMatches(cmd, editSel)) : [];
    const finishing = finishSel ? commands.filter((cmd) => safeMatches(cmd, finishSel)) : [];
    if (options.phone && editing.length && finishing.length) {
      add('writing-modes', finishing[0], 'édition et lecture simultanées', 'un seul mode à la fois');
    }
    if (!options.phone) {
      for (const cmd of [...editing, ...finishing]) {
        add('writing-modes', cmd, nameOf(cmd).slice(0, 24) || cmd.tagName.toLowerCase(), 'absent hors téléphone');
      }
    }
  }

  if (rules['pointer-scale'] && !options.touch && !options.phone) {
    const p = rules['pointer-scale'];
    const menuLabelSel = String(p.menuLabelSelector ?? '').trim();
    const rowTitleSel = String(p.rowTitleSelector ?? '').trim();
    const exemptSel = String(p.exemptSelector ?? '[data-prominent=true], [data-size=large]');
    const menuLabel = menuLabelSel ? queryAll(menuLabelSel).find(shown) : null;
    if (menuLabel && rowTitleSel) {
      const menuSize = Number.parseFloat(getComputedStyle(menuLabel).fontSize);
      for (const title of queryAll(rowTitleSel)) {
        if (isIgnored(title) || !shown(title) || (exemptSel && safeClosest(title, exemptSel))) continue;
        const size = Number.parseFloat(getComputedStyle(title).fontSize);
        if (size > menuSize + 0.01) {
          add('pointer-scale', title, `${round(size)} px`, `au plus ${round(menuSize)} px`);
          break;
        }
      }
    }
  }

  if (rules['section-header']) {
    const p = rules['section-header'];
    const selector = String(p.selector ?? 'section > header');
    const titleSel = String(p.titleSelector ?? 'h2, h3');
    const exemptSel = String(p.exemptSelector ?? '[role=dialog], nav');
    const commandExemptSel = String(p.commandExemptSelector ?? '');
    const tolerance = Number(p.tolerance ?? 2);
    const titleLooks = new Map<string, Element[]>();
    for (const head of queryAll(selector)) {
      if (isIgnored(head) || !shown(head) || (exemptSel && safeClosest(head, exemptSel))) continue;
      const title = head.querySelector(titleSel);
      if (!title) continue;
      const titleStyle = getComputedStyle(title);
      const look = `${titleStyle.fontSize} ${titleStyle.fontWeight}`;
      const list = titleLooks.get(look);
      if (list) list.push(title);
      else titleLooks.set(look, [title]);
      const titleRect = title.getBoundingClientRect();
      const box = head.getBoundingClientRect();
      const right = box.right - Number.parseFloat(getComputedStyle(head).paddingRight);
      const sameLine = commands.filter((cmd) => {
        if (!head.contains(cmd) || title.contains(cmd) || (commandExemptSel && safeClosest(cmd, commandExemptSel))) return false;
        const rect = cmd.getBoundingClientRect();
        return rect.top < titleRect.bottom && rect.bottom > titleRect.top;
      });
      if (!sameLine.length) continue;
      const last = Math.max(...sameLine.map((cmd) => cmd.getBoundingClientRect().right));
      if (right - last > tolerance) {
        add('section-header', head, `fin à ${Math.round(last - box.left)} px`, `extrémité droite (${Math.round(right - box.left)} px)`);
      }
    }
    if (titleLooks.size > 1) {
      const looks = [...titleLooks.entries()];
      add(
        'section-header',
        looks[1][1][0],
        looks.map(([look, els]) => `${look} (${els.length})`).join(', '),
        'taille et graisse uniques',
      );
    }
  }

  if (rules['menu-icons']) {
    const selector = String(rules['menu-icons'].selector ?? 'aside a, nav a');
    const drawings = new Map<string, Element[]>();
    for (const row of queryAll(selector)) {
      if (isIgnored(row) || !shown(row)) continue;
      const path = row.querySelector('svg path')?.getAttribute('d');
      if (!path) continue;
      const list = drawings.get(path);
      if (list) list.push(row);
      else drawings.set(path, [row]);
    }
    for (const rows of drawings.values()) {
      if (rows.length > 1) add('menu-icons', rows[1], 'icône dupliquée', 'icône unique', `identique à « ${nameOf(rows[0]).slice(0, 30)} »`);
    }
  }

  if (rules['date-format']) {
    const p = rules['date-format'];
    const exemptSel = String(p.exemptSelector ?? 'input, textarea, [contenteditable], pre, code');
    const numericRe = p.numericPattern ? new RegExp(String(p.numericPattern)) : null;
    const year = new Date().getFullYear();
    const months = String(p.months ?? '').trim();
    const currentYearRe = p.currentYearPattern
      ? new RegExp(String(p.currentYearPattern).replace(/\{year\}/g, String(year)))
      : months
        ? new RegExp(`\\b\\d{1,2}(?:er)? (?:${months}) ${year}\\b`)
        : null;
    for (const parent of textParents) {
      if (exemptSel && safeClosest(parent, exemptSel)) continue;
      const text = clean(parent.textContent ?? '');
      if (numericRe && numericRe.test(text)) add('date-format', parent, text.slice(0, 40), 'date en toutes lettres');
      else if (currentYearRe && currentYearRe.test(text)) add('date-format', parent, text.slice(0, 40), "sans l'année en cours");
    }
  }

  if (rules['header-line-height'] && !options.phone) {
    const p = rules['header-line-height'];
    const selector = String(p.selector ?? '').trim();
    const expected = Number(p.expected ?? 44);
    const tolerance = Number(p.tolerance ?? 1);
    const line = selector ? queryOne(selector) : null;
    if (line && shown(line)) {
      const height = line.getBoundingClientRect().height;
      if (Math.abs(height - expected) > tolerance) add('header-line-height', line, `${round(height)} px`, `${expected} px`);
    }
  }

  if (rules['disclosure-mark']) {
    const p = rules['disclosure-mark'];
    const badgeSel = String(p.badgeSelector ?? '').trim();
    const plusSel = String(p.plusSelector ?? '').trim();
    const minusSel = String(p.minusSelector ?? '').trim();
    const toggleSel = String(p.toggleSelector ?? '[aria-expanded], summary');
    const exemptSel = String(p.exemptSelector ?? '');
    const buttonSel = String(p.buttonSelector ?? '');
    if (badgeSel) {
      for (const toggle of queryAll(toggleSel)) {
        if (isIgnored(toggle) || (exemptSel && safeClosest(toggle, exemptSel)) || !drawn(toggle) || !shown(toggle)) continue;
        let badge: Element | null = null;
        try {
          badge = toggle.querySelector(badgeSel);
        } catch {
          badge = null;
        }
        if (!badge && buttonSel && safeMatches(toggle, buttonSel)) continue;
        if (!badge || !drawn(badge)) {
          add('disclosure-mark', toggle, 'marqueur absent', badgeSel);
          continue;
        }
        const open = toggle.matches('summary') ? Boolean((toggle.parentElement as HTMLDetailsElement | null)?.open) : toggle.getAttribute('aria-expanded') === 'true';
        if (plusSel && minusSel) {
          const plus = badge.querySelector(plusSel);
          const minus = badge.querySelector(minusSel);
          const sign = minus && drawn(minus) ? '−' : plus && drawn(plus) ? '+' : 'rien';
          if (sign !== (open ? '−' : '+')) add('disclosure-mark', toggle, sign, open ? '−' : '+');
        }
        const first = [...toggle.querySelectorAll('*')].find((child) => drawn(child) && child.childElementCount === 0);
        if (first && !badge.contains(first) && first.getBoundingClientRect().left < badge.getBoundingClientRect().left - 1) {
          add('disclosure-mark', toggle, 'marqueur après le libellé', 'marqueur devant la ligne');
        }
      }
    }
  }

  if (rules['explanation-text'] && options.explanations?.entries?.length) {
    const p = rules['explanation-text'];
    const excludePaths = [
      ...(options.explanations.excludePaths ?? []),
      ...(Array.isArray(p.excludePaths) ? (p.excludePaths as string[]) : []),
    ];
    const skipPath = excludePaths.some((prefix) => Boolean(prefix) && options.pathname.startsWith(prefix));
    if (!skipPath) {
      const excludeSel = [options.explanations.excludeSelector, p.excludeSelector].filter(Boolean).join(', ');
      const minLength = options.explanations.minLength ?? 20;
      const compiled = options.explanations.entries.map(({ key, pattern }) => ({ key, match: new RegExp(`^${pattern}$`, 'u') }));
      const told = new Set<Element>();
      for (const element of queryAll('body *')) {
        if (isIgnored(element) || told.has(element) || (excludeSel && safeClosest(element, excludeSel))) continue;
        const text = clean(element.textContent ?? '');
        if (text.length < minLength || !shown(element)) continue;
        const found = compiled.find((entry) => entry.match.test(text));
        if (!found) continue;
        if ([...element.children].some((child) => found.match.test(clean(child.textContent ?? '')))) continue;
        told.add(element);
        add('explanation-text', element, `« ${text.slice(0, 60)}${text.length > 60 ? '…' : ''} »`, "derrière une aide contextuelle", found.key);
      }
    }
  }

  if (rules['item-more-menu'] && !options.phone && options.item) {
    const selector = String(rules['item-more-menu'].selector ?? '').trim();
    if (selector) {
      for (const more of commands.filter((cmd) => safeMatches(cmd, selector))) {
        add('item-more-menu', more, 'menu replié visible', 'commandes visibles directement');
      }
    }
  }

  if (rules['create-position'] && options.phone) {
    const p = rules['create-position'];
    const selector = String(p.selector ?? '').trim();
    const bottomBarSel = String(p.bottomBarSelector ?? '').trim();
    const maxRight = Number(p.maxRight ?? 24);
    const maxAbove = Number(p.maxAbove ?? 32);
    const fab = selector ? queryAll(selector).find(shown) : null;
    if (fab) {
      const bar = bottomBarSel ? queryOne(bottomBarSel) : null;
      const rect = fab.getBoundingClientRect();
      const floor = bar && shown(bar) ? bar.getBoundingClientRect().top : window.innerHeight;
      const rightGap = window.innerWidth - rect.right;
      const bottomGap = floor - rect.bottom;
      if (rightGap > maxRight || bottomGap > maxAbove || rect.bottom > floor + 1) {
        add(
          'create-position',
          fab,
          `${Math.round(rightGap)} px droite, ${Math.round(bottomGap)} px au-dessus`,
          `au plus ${maxRight} px droite et ${maxAbove} px au-dessus`,
        );
      }
    }
  }

  if (rules['type-icon-pad']) {
    const selector = String(rules['type-icon-pad'].selector ?? '').trim();
    if (selector) {
      for (const glyph of queryAll(selector)) {
        if (isIgnored(glyph) || !shown(glyph)) continue;
        const fill = parseColor(getComputedStyle(glyph).backgroundColor);
        if (fill) add('type-icon-pad', glyph, getComputedStyle(glyph).backgroundColor, 'sans fond');
      }
    }
  }

  if (rules['large-row']) {
    const selector = String(rules['large-row'].selector ?? '').trim();
    const largeSelector = String(rules['large-row'].largeSelector ?? '').trim();
    if (selector && largeSelector) {
      for (const row of queryAll(selector)) {
        if (isIgnored(row) || !shown(row)) continue;
        if (!safeMatches(row, largeSelector)) add('large-row', row, 'variante courante', largeSelector);
      }
    }
  }

  if (rules['editor-tools'] && options.phone) {
    const p = rules['editor-tools'];
    const editSel = String(p.editSelector ?? '').trim();
    const finishSel = String(p.finishSelector ?? '').trim();
    const toolbarSel = String(p.toolbarSelector ?? '[role=toolbar]');
    const photoSel = String(p.photoSelector ?? '').trim();
    const headerSel = String(p.headerSelector || options.headerSelector || '');
    const tolerance = Number(p.tolerance ?? 2);
    const writing = finishSel ? commands.some((cmd) => safeMatches(cmd, finishSel)) : false;
    const reading = editSel ? commands.some((cmd) => safeMatches(cmd, editSel)) : false;
    const headerEl = headerSel ? queryOne(headerSel) : null;
    const band = headerEl && shown(headerEl) ? headerEl.getBoundingClientRect() : null;
    const toolbars = queryAll(toolbarSel).filter((bar) => !isIgnored(bar) && shown(bar) && !(headerSel && safeClosest(bar, headerSel)) && !bar.closest('nav'));
    const photos = photoSel ? queryAll(photoSel).filter((control) => !isIgnored(control) && shown(control)) : [];
    if (writing) {
      if (toolbars.length !== 1) add('editor-tools', toolbars[1] ?? 'écran', `${toolbars.length} barres d'outils`, "1 barre d'outils");
      const bar = toolbars[0];
      for (const photo of photos) {
        if (!bar?.contains(photo)) add('editor-tools', photo, 'hors barre d\'outils', "dans la barre d'outils");
      }
      if (bar && band) {
        const position = getComputedStyle(bar).position;
        const top = bar.getBoundingClientRect().top;
        if (!['sticky', 'fixed'].includes(position) || Math.abs(top - band.bottom) > tolerance) {
          add('editor-tools', bar, `${position} à ${Math.round(top)} px`, `sticky/fixed à ${Math.round(band.bottom)} px`);
        }
      }
    } else if (reading) {
      for (const bar of toolbars) add('editor-tools', bar, "barre d'outils en lecture", 'aucune en lecture');
      for (const photo of photos) add('editor-tools', photo, 'bouton photo en lecture', 'aucun en lecture');
    }
  }

  if (rules['row-height']) {
    const p = rules['row-height'];
    const rowSel = String(p.rowSelector ?? '').trim();
    const lineSel = String(p.lineSelector ?? '').trim();
    const titleSel = String(p.titleSelector ?? '').trim();
    const exemptSel = String(p.exemptSelector ?? '[data-prominent=true], [data-size=large]');
    const touchMinimum = Number(p.touchMinimum ?? 64);
    const pointerHeights = Array.isArray(p.pointerHeights) ? (p.pointerHeights as number[]) : [40, 52];
    const tolerance = Number(p.tolerance ?? 1);
    const multilineRatio = Number(p.multilineRatio ?? 1.6);
    if (rowSel) {
      for (const row of queryAll(rowSel)) {
        if (isIgnored(row) || !shown(row) || (exemptSel && safeMatches(row, exemptSel))) continue;
        const line = (lineSel ? row.querySelector(lineSel) : null) ?? row;
        if (titleSel) {
          const title = line.querySelector(titleSel);
          if (title) {
            const ts = getComputedStyle(title);
            const lh = Number.parseFloat(ts.lineHeight) || Number.parseFloat(ts.fontSize) * 1.3;
            if (title.getBoundingClientRect().height > lh * multilineRatio) continue;
          }
        }
        const height = line.getBoundingClientRect().height;
        const matchesPointer = pointerHeights.some((target) => Math.abs(height - target) <= tolerance);
        const ok = options.touch || options.phone ? height >= touchMinimum - 0.5 || (!options.touch && matchesPointer) : matchesPointer;
        if (!ok) {
          add(
            'row-height',
            row,
            `${round(height)} px`,
            options.touch ? `au moins ${touchMinimum} px` : pointerHeights.map((h) => `${h} px`).join(' ou '),
          );
        }
      }
    }
  }

  const unique = new Map<string, PageFinding>();
  for (const finding of findings) unique.set(`${finding.rule}|${finding.element}|${finding.value}`, finding);
  return [...unique.values()];
}

/**
 * Vérifie les champs de formulaire selon `options.field` (fond, filet par état, alignement libellé/valeur, vide)
 * et teste le filet en saisie sur un champ éditable puis restaure le focus dans un bloc `try/finally`.
 * Passée à `surface.evaluate` : strictement autonome dans son corps, aucune référence externe.
 */
export async function evaluateFormFieldsPage(options: FormFieldPageOptions): Promise<PageFinding[]> {
  const { field, keyAttribute, ignoreSelectors = [], exceptions = [] } = options;
  const findings: PageFinding[] = [];
  const round = (value: number) => Math.round(value * 10) / 10;
  const safeClosest = (element: Element, selector: string): Element | null => {
    if (!selector) return null;
    try {
      return element.closest(selector);
    } catch {
      return null;
    }
  };
  const safeMatches = (element: Element, selector: string) => {
    if (!selector) return false;
    try {
      return element.matches(selector);
    } catch {
      return false;
    }
  };
  const hex = (raw: string) => {
    const trimmed = raw.trim().toLowerCase();
    if (!trimmed || trimmed === 'transparent') return 'transparent';
    if (/^#[0-9a-f]{6}$/i.test(trimmed)) return trimmed.toUpperCase();
    const numbers = (trimmed.match(/[\d.]+/g) ?? []).map(Number);
    if (numbers.length < 3) return 'transparent';
    let [r, g, b, a = 1] = numbers;
    if (trimmed.startsWith('color(')) {
      r *= 255;
      g *= 255;
      b *= 255;
    }
    if (a < 0.05) return 'transparent';
    const part = (n: number) => Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, '0').toUpperCase();
    return `#${part(r)}${part(g)}${part(b)}`;
  };
  const keyOf = (element: Element) => {
    const owner = keyAttribute ? element.closest(`[${keyAttribute}]`) : null;
    const key = owner ? owner.getAttribute(keyAttribute) : null;
    return key ? `[${key.replace(/[0-9a-f]{8}-[0-9a-f-]{27,}|\d{6,}/gi, '*')}]` : element.tagName.toLowerCase();
  };
  const rectBox = (element: Element) => {
    const r = element.getBoundingClientRect();
    return { x: round(r.x), y: round(r.y), w: round(r.width), h: round(r.height) };
  };
  const add = (element: Element, what: string, expected: string, measured: string) => {
    if (exceptions.some((sel) => Boolean(safeClosest(element, sel)))) return;
    findings.push({
      rule: 'form-field',
      element: `${what} · ${keyOf(element)}`,
      value: measured,
      expected,
      box: rectBox(element),
    });
  };
  const shown = (element: Element) => {
    const style = getComputedStyle(element);
    if (style.visibility === 'hidden' || style.display === 'none' || element.closest('[aria-hidden=true], [hidden]')) return false;
    const rect = element.getBoundingClientRect();
    return rect.width > 1 && rect.height > 1;
  };
  const ruleOf = (element: Element): { color: string; width: number } | null => {
    const style = getComputedStyle(element);
    const border = Number.parseFloat(style.borderBottomWidth);
    if (border > 0 && style.borderBottomStyle !== 'none' && hex(style.borderBottomColor) !== 'transparent') {
      return { color: hex(style.borderBottomColor), width: round(border) };
    }
    for (const shadow of style.boxShadow.split(/,(?![^(]*\))/)) {
      if (!shadow.includes('inset')) continue;
      const color = shadow.match(/(?:rgba?|color)\([^)]*\)/)?.[0];
      const lengths = shadow.replace(/(?:rgba?|color)\([^)]*\)/, '').match(/-?[\d.]+px/g)?.map(Number.parseFloat);
      if (!color || !lengths || lengths.length < 2 || lengths[1] >= 0 || hex(color) === 'transparent') continue;
      return { color: hex(color), width: round(-lengths[1]) };
    }
    return null;
  };
  const describeRule = (rule: { color: string; width: number } | null) => (rule ? `${rule.color} sur ${rule.width} px` : 'aucun filet');
  const sameRule = (rule: { color: string; width: number } | null, expected: { color: string; width: number } | null) =>
    expected === null
      ? rule === null
      : Boolean(rule) && rule!.color === expected.color.toUpperCase() && Math.abs(rule!.width - expected.width) <= 0.5;

  let controls: Element[] = [];
  try {
    controls = [...document.querySelectorAll(field.controlSelector)];
  } catch {
    return [];
  }
  const inputSelector = field.inputSelector ?? 'input, textarea';
  const readOnlySelector = field.readOnlySelector ?? '';
  const invalidSelector = field.invalidSelector ?? '[aria-invalid=true]';
  const labelSelector = field.labelSelector ?? '';
  const emptySelector = field.emptySelector ?? '';
  const compositeSelector = field.compositeSelector ?? '';
  const allowBackground = Boolean(field.allowBackground);
  const maxTransitionMs = field.maxTransitionMs ?? 600;

  let focused = false;
  for (const control of controls) {
    if (ignoreSelectors.some((sel) => Boolean(safeClosest(control, sel))) || !shown(control)) continue;
    const box = safeClosest(control, field.boxSelector);
    if (!box) continue;
    const style = getComputedStyle(control);
    const input = safeMatches(control, inputSelector) ? control : control.querySelector(inputSelector);
    const htmlInput = input as HTMLInputElement | HTMLTextAreaElement | null;
    const readOnly =
      (readOnlySelector ? safeMatches(control, readOnlySelector) : false) ||
      Boolean(htmlInput && ('readOnly' in htmlInput ? htmlInput.readOnly : false)) ||
      Boolean(htmlInput && ('disabled' in htmlInput ? htmlInput.disabled : false)) ||
      control.matches(':disabled');
    const invalid = safeMatches(control, invalidSelector) || Boolean(input && safeMatches(input, invalidSelector));
    if (!allowBackground && hex(style.backgroundColor) !== 'transparent') {
      add(control, 'fond', 'aucun', hex(style.backgroundColor));
    }
    const currentRule = ruleOf(control);
    const expectedRule = readOnly ? null : invalid ? field.error : field.rest;
    if (!sameRule(currentRule, expectedRule)) {
      add(
        control,
        readOnly ? 'filet en lecture seule' : invalid ? 'filet en erreur' : 'filet au repos',
        describeRule(expectedRule),
        describeRule(currentRule),
      );
    }
    const label = labelSelector ? box.querySelector(labelSelector) : null;
    if (label && shown(label)) {
      const labelRect = label.getBoundingClientRect();
      const leading = input
        ? [...control.querySelectorAll('*')].find(
            (child) =>
              !child.contains(input) &&
              Boolean(child.compareDocumentPosition(input) & Node.DOCUMENT_POSITION_FOLLOWING) &&
              Boolean((child.textContent ?? '').trim()) &&
              child.getClientRects().length > 0,
          )
        : null;
      const textTarget = leading ?? input ?? control;
      const textLeft = textTarget.getBoundingClientRect().left + (leading ? 0 : Number.parseFloat(getComputedStyle(textTarget).paddingLeft));
      const ruleLeft = control.getBoundingClientRect().left;
      if (Math.abs(textLeft - ruleLeft) > 1) add(control, 'texte aligné sur le filet', `${Math.round(ruleLeft)} px`, `${Math.round(textLeft)} px`);
      if (Math.abs(labelRect.left - ruleLeft) > 1) add(label, 'libellé aligné sur le filet', `${Math.round(ruleLeft)} px`, `${Math.round(labelRect.left)} px`);
      const valueTop = (input ?? control).getBoundingClientRect().top + Number.parseFloat(getComputedStyle(input ?? control).paddingTop);
      if (labelRect.bottom > valueTop + 1 && labelRect.top >= valueTop - 1) add(label, 'libellé au-dessus de la valeur', 'au-dessus', 'sous la valeur');
      if (field.labelColor && !invalid && document.activeElement !== input) {
        const labelColor = hex(getComputedStyle(label).color);
        if (labelColor !== field.labelColor.toUpperCase()) add(label, 'couleur du libellé', field.labelColor.toUpperCase(), labelColor);
      }
    }
    if (field.empty) {
      const expectedEmpty = field.empty;
      const isEmpty = htmlInput
        ? htmlInput.value === '' && !(control.textContent ?? '').trim()
        : !(control.textContent ?? '').trim() || (emptySelector ? Boolean(control.querySelector(emptySelector)) : false);
      if (isEmpty) {
        if (htmlInput) {
          const placeholder = htmlInput.getAttribute('placeholder') ?? '';
          const look = getComputedStyle(htmlInput, '::placeholder');
          if (placeholder !== expectedEmpty.text) {
            add(control, 'champ vide', `« ${expectedEmpty.text} »`, placeholder ? `« ${placeholder} »` : 'rien');
          } else if (
            hex(look.color) !== expectedEmpty.color.toUpperCase() ||
            (expectedEmpty.fontStyle && look.fontStyle !== expectedEmpty.fontStyle)
          ) {
            add(
              control,
              'champ vide',
              `${expectedEmpty.color.toUpperCase()}${expectedEmpty.fontStyle ? ` ${expectedEmpty.fontStyle}` : ''}`,
              `${hex(look.color)} ${look.fontStyle}`,
            );
          }
        } else {
          const mark = (emptySelector ? control.querySelector(emptySelector) : null) ?? control;
          const text = (mark.textContent ?? '').trim();
          const look = getComputedStyle(mark);
          if (text !== expectedEmpty.text) {
            add(control, 'champ vide', `« ${expectedEmpty.text} »`, text ? `« ${text} »` : 'rien');
          } else if (
            hex(look.color) !== expectedEmpty.color.toUpperCase() ||
            (expectedEmpty.fontStyle && look.fontStyle !== expectedEmpty.fontStyle)
          ) {
            add(
              control,
              'champ vide',
              `${expectedEmpty.color.toUpperCase()}${expectedEmpty.fontStyle ? ` ${expectedEmpty.fontStyle}` : ''}`,
              `${hex(look.color)} ${look.fontStyle}`,
            );
          }
        }
      }
    }
    if (!focused && htmlInput && !readOnly && !invalid && field.focus !== undefined) {
      focused = true;
      const previous = document.activeElement;
      try {
        htmlInput.focus({ preventScroll: true });
        const target = compositeSelector && safeMatches(control, compositeSelector) ? control : htmlInput;
        const duration = Math.max(
          0,
          ...getComputedStyle(target)
            .transitionDuration.split(',')
            .map((value) => Number.parseFloat(value) * (value.trim().endsWith('ms') ? 1 : 1000)),
        );
        await new Promise((done) => setTimeout(done, Math.min(Number.isFinite(duration) ? duration : 0, maxTransitionMs) + 50));
        const writingRule = ruleOf(target);
        if (!sameRule(writingRule, field.focus)) add(control, 'filet en saisie', describeRule(field.focus), describeRule(writingRule));
      } finally {
        htmlInput.blur();
        if (previous instanceof HTMLElement && previous !== htmlInput) previous.focus({ preventScroll: true });
      }
    }
  }
  return findings;
}
