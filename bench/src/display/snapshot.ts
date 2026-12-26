import { carrying } from './carried.ts';
import { parseColor, type ColorReader } from './color.ts';
import { answersAt, touchZone, type AnswersAt, type TouchBox } from './touch-zone.ts';

/** Relevé d'une page à une largeur : données simples lues dans le navigateur, sur lesquelles les règles s'évaluent. */

export type Box = { x: number; y: number; w: number; h: number };

export type SnapshotElement = {
  parent: number;
  key: string;
  label: string;
  tag: string;
  role: string;
  rect: Box;
  /** Partie que laissent voir les ancêtres qui coupent ou font défiler leur contenu. */
  visibleRect: Box;
  touchRect: Box;
  interactive: boolean;
  inSentence: boolean;
  insideInteractive: boolean;
  text: string;
  textRect: (Box & { lines: number }) | null;
  visibleTextRect: Box | null;
  /** Parties gardées par les seuls ancêtres qui coupent, défilement non compté ; absentes, celles qui se voient. */
  uncutRect?: Box;
  uncutTextRect?: Box | null;
  /** Lignes de texte distinctes d'une commande, descendants compris. */
  lines: number;
  fontSize: number;
  lineHeight: number;
  whiteSpace: string;
  display: string;
  position: string;
  flexDirection: string;
  flexWrap: string;
  overflowX: string;
  overflowY: string;
  textOverflow: string;
  lineClamp: string;
  scrollWidth: number;
  clientWidth: number;
  scrollHeight: number;
  clientHeight: number;
  scrollableX: boolean;
  scrollableY: boolean;
  clippedBy: number;
  isSvg: boolean;
  commandLabelled: boolean;
  hasBlockChildren: boolean;
  inlineChildren: number;
  inHeader: boolean;
  content: boolean;
  header: boolean;
  /** Libellé : clé du champ qu'il désigne. */
  labelControl: string;
  /** Commande : clé de l'élément qui la recouvre en un point où on la touche, vide sinon. */
  covered: string;
  /** Rangs des exceptions du projet dont le sélecteur contient l'élément. */
  except: number[];
  /** Indicateurs optionnels pour les règles étendues (listes, équilibre, conformité). */
  stateLabel?: boolean;
  iconOnly?: boolean;
  iconHash?: string;
  slot?: string;
  variant?: string;
  size?: string;
  fieldKind?: string;
  active?: boolean;
  background?: string;
  color?: string;
  fontWeight?: number;
  painted?: boolean;
  chrome?: boolean;
  fieldGroup?: string;
  horizontalScroller?: boolean;
  inLayoutFlow?: boolean;
  trailingPill?: boolean;
  secondaryLines?: number;
  titleAttr?: string;
  nameCandidate?: boolean;
  hiddenNameExcluded?: boolean;
  /** Vrai si l'élément correspond au sélecteur rowSelector résolu dans le DOM. */
  rowComponent?: boolean;
};

/** Élément mesuré pour une valeur de référence : valeur calculée, déjà normalisée (couleur en #RRGGBB, longueur en px). */
export type DesignMeasure = {
  entry: number;
  key: string;
  label: string;
  box: Box;
  actual: string;
  except: number[];
  expected?: string;
  variantName?: string;
  variantSource?: string;
  /** Présent pour border-top/bottom-color quand ni l'élément ni son voisin ni un inset n'en portent. */
  skipped?: boolean;
};

export type Snapshot = {
  viewport: { width: number; height: number };
  document: { scrollWidth: number; scrollHeight: number; scrollsX: boolean; scrollsY: boolean; scrollX: number; scrollY: number };
  elements: SnapshotElement[];
  design: DesignMeasure[];
  mainScroller?: number;
  rowSelector?: string;
  /** Éléments marqués aria-modal="true" alors qu'ils sont fermés, encore dans la mise en page : cachés, transparents ou hors de l'écran, sans aria-hidden ni inert. */
  closedModals?: string[];
  /** Fenêtre modale ouverte : seule relevée. */
  modal?: boolean;
};

export type DesignCollectEntry = {
  selector: string;
  property: string;
  pseudo?: string;
  variants?: { name: string; label: string; expected: string; source?: string }[];
  expected?: string;
};

export type CollectOptions = {
  keyAttribute: string;
  exceptions: string[];
  contentSelector: string;
  headerSelector: string;
  design: DesignCollectEntry[];
  ignoreSelectors?: string[];
  stateLabelSelector?: string;
  fieldSelector?: string;
  horizontalScrollSelector?: string;
  flowSelector?: string;
  trailingPillSelector?: string;
  secondarySelector?: string;
  chromeSelector?: string;
  hiddenNameSelector?: string;
  hiddenNameExcludeSelector?: string;
  rowSelector?: string;
  /** Taille minimale d'une cible au doigt : une commande dessinée plus petite se mesure par essai de pointage. */
  touchMinimum?: number;
};

export type Threshold = {
  width: number;
  query: string;
  source: string;
  kind?: 'media' | 'container';
  container?: string | null;
};

export type ContainerWidth = {
  names: string[];
  selector: string;
  width: number;
  viewport: number;
};

export type StressTextOptions = {
  selector: string;
  samples: string[];
  excludeSelector?: string;
  minLength?: number;
  maxLength?: number;
  numericPattern?: string;
};

/**
 * Relevé de la page. Passée à l'évaluation dans la page avec le lecteur de couleur et l'essai de pointage : elle n'emploie rien d'autre hors de son corps. Un débordement masqué
 * coupe son contenu ; une zone défilante n'en laisse voir qu'une partie, seule relevée ; une fenêtre modale ouverte rend le reste inerte, seule
 * elle est relevée.
 */
export const collectSnapshot = carrying(function collectSnapshot(
  options: CollectOptions,
  parseColor: ColorReader,
  touchZone: (element: Element, reach: number, answers: AnswersAt) => TouchBox | null,
  answersAt: AnswersAt,
): Snapshot {
  const viewportWidth = document.documentElement.clientWidth;
  const viewportHeight = window.innerHeight;
  const interactiveSelector =
    'a[href], button, input:not([type=hidden]), select, textarea, summary, [role=button], [role=link], [role=tab], [role=checkbox], [role=radio], [role=switch], [role=menuitem], [role=menuitemcheckbox], [role=menuitemradio], [role=option], [role=combobox], [role=treeitem]';
  const ignoreSelectors = options.ignoreSelectors ?? [];
  const clean = (value: string) => value.replace(/\s+/g, ' ').trim();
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
  const isIgnored = (element: Element) => ignoreSelectors.some((sel) => Boolean(safeClosest(element, sel)));
  const keyCache = new Map<Element, string>();
  const keyOf = (element: Element): string => {
    const cached = keyCache.get(element);
    if (cached) return cached;
    const parts: string[] = [];
    let current: Element | null = element;
    while (current && current !== document.body && parts.length < 4) {
      const attribute = options.keyAttribute ? current.getAttribute(options.keyAttribute) : null;
      if (attribute) {
        parts.unshift(`[${options.keyAttribute}=${attribute}]`);
        break;
      }
      if (current.id && !/\d{4,}/.test(current.id)) {
        parts.unshift(`#${current.id}`);
        break;
      }
      const tag = current.tagName.toLowerCase();
      const classes = [...current.classList].slice(0, 2);
      const parent: Element | null = current.parentElement;
      const same = parent ? [...parent.children].filter((child) => child.tagName === current!.tagName) : [];
      parts.unshift(classes.length ? `${tag}.${classes.join('.')}` : same.length > 1 ? `${tag}:${same.indexOf(current) + 1}` : tag);
      current = parent;
    }
    const key = parts.join(' › ') || element.tagName.toLowerCase();
    keyCache.set(element, key);
    return key;
  };
  const labelOf = (element: Element) => clean(element.getAttribute('aria-label') || element.textContent || element.getAttribute('placeholder') || '').slice(0, 60);
  const exceptOf = (element: Element) =>
    options.exceptions.flatMap((selector, index) => (safeClosest(element, selector) ? [index] : []));
  const ownText = (element: Element) =>
    clean(
      [...element.childNodes]
        .filter((node) => node.nodeType === Node.TEXT_NODE)
        .map((node) => node.textContent ?? '')
        .join(' '),
    );
  const round = (value: number) => Math.round(value * 10) / 10;
  const box = (rect: { x: number; y: number; width?: number; height?: number; w?: number; h?: number }): Box => ({
    x: round(rect.x),
    y: round(rect.y),
    w: round(rect.width ?? rect.w ?? 0),
    h: round(rect.height ?? rect.h ?? 0),
  });
  const intersect = (a: Box, b: Box): Box => {
    const x = Math.max(a.x, b.x);
    const y = Math.max(a.y, b.y);
    const right = Math.min(a.x + a.w, b.x + b.w);
    const bottom = Math.min(a.y + a.h, b.y + b.h);
    return { x, y, w: Math.max(0, right - x), h: Math.max(0, bottom - y) };
  };
  const textRect = (element: Element) => {
    const range = document.createRange();
    let left = Infinity;
    let top = Infinity;
    let right = -Infinity;
    let bottom = -Infinity;
    let lines = 0;
    for (const node of element.childNodes) {
      if (node.nodeType !== Node.TEXT_NODE || !(node.textContent ?? '').trim()) continue;
      range.selectNodeContents(node);
      for (const rect of range.getClientRects()) {
        if (rect.width <= 0 || rect.height <= 0) continue;
        lines++;
        left = Math.min(left, rect.left);
        top = Math.min(top, rect.top);
        right = Math.max(right, rect.right);
        bottom = Math.max(bottom, rect.bottom);
      }
    }
    return lines ? { x: round(left), y: round(top), w: round(right - left), h: round(bottom - top), lines } : null;
  };
  const lineCount = (element: Element, excludeSelector?: string) => {
    const tops = new Set<number>();
    const range = document.createRange();
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const parent = node.parentElement;
      if (!(node.textContent ?? '').trim() || parent?.closest('svg, kbd')) continue;
      if (excludeSelector && parent && safeClosest(parent, excludeSelector)) continue;
      range.selectNodeContents(node);
      for (const rect of range.getClientRects()) if (rect.width > 0) tops.add(Math.round(rect.top));
    }
    return tops.size;
  };
  const secondaryLineCount = (element: Element, selector: string) => {
    if (!selector) return 0;
    const tops = new Set<number>();
    const range = document.createRange();
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const parent = node.parentElement;
      if (!(node.textContent ?? '').trim() || parent?.closest('svg, kbd')) continue;
      if (!parent || !safeClosest(parent, selector)) continue;
      range.selectNodeContents(node);
      for (const rect of range.getClientRects()) if (rect.width > 0) tops.add(Math.round(rect.top));
    }
    return tops.size;
  };
  const hiddenText = (style: CSSStyleDeclaration) =>
    style.visibility === 'hidden' || style.display === 'none' || /^inset\(50%/.test(style.clipPath) || (style.position === 'absolute' && style.clip.startsWith('rect(0'));
  const commandLabel = (element: Element) => {
    let text = '';
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const parent = node.parentElement;
      if (!parent || parent.closest('svg') || hiddenText(getComputedStyle(parent))) continue;
      text += node.textContent ?? '';
    }
    return clean(text);
  };
  const inSentence = (element: Element) => {
    if (element.tagName !== 'A' || !getComputedStyle(element).display.startsWith('inline')) return false;
    const block = element.parentElement?.closest('p, li, td, dd, blockquote');
    return Boolean(block && clean(block.textContent ?? '').length > clean(element.textContent ?? '').length + 1);
  };
  const visibleColor = (color: string) => (parseColor(color)?.a ?? 0) > 0.02;
  const isPainted = (style: CSSStyleDeclaration) => {
    if (visibleColor(style.backgroundColor)) return true;
    const hasBorder = (['Top', 'Right', 'Bottom', 'Left'] as const).some((side) => {
      const w = Number.parseFloat(style[`border${side}Width`]);
      const st = style[`border${side}Style`];
      return w > 0 && st !== 'none' && visibleColor(style[`border${side}Color`]);
    });
    if (hasBorder) return true;
    return style.boxShadow !== 'none' && Boolean(style.boxShadow);
  };
  const hashOfString = (input: string) => {
    let h = 2166136261;
    for (let i = 0; i < input.length; i++) {
      h ^= input.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return (h >>> 0).toString(16);
  };
  const effectiveBackground = (element: Element): string => {
    let cur: Element | null = element;
    while (cur) {
      const bg = getComputedStyle(cur).backgroundColor;
      if ((parseColor(bg)?.a ?? 0) > 0.01) return bg;
      cur = cur.parentElement;
    }
    return 'rgb(255, 255, 255)';
  };
  const fieldKindOf = (element: Element): string => {
    const tag = element.tagName.toLowerCase();
    const role = element.getAttribute('role') ?? '';
    const type = tag === 'input' ? ((element as HTMLInputElement).type || 'text').toLowerCase() : '';
    if (type === 'search' || role === 'searchbox' || element.closest('[role=search]')) return 'search';
    if (tag === 'input' && !['hidden', 'checkbox', 'radio', 'file', 'range', 'color', 'button', 'submit', 'reset'].includes(type)) return 'input';
    if (tag === 'textarea') return 'textarea';
    if (tag === 'select' || role === 'combobox') return 'select';
    return '';
  };
  const isActive = (element: Element) => {
    const current = element.getAttribute('aria-current');
    if (current && current !== 'false') return true;
    if (element.getAttribute('aria-selected') === 'true' || element.getAttribute('aria-pressed') === 'true') return true;
    return element.getAttribute('data-active') === 'true' || element.getAttribute('data-state') === 'active';
  };
  /** Zone qui répond au doigt ; la boîte dessinée quand elle suffit déjà, ou quand le centre ne répond pas. */
  const touchRectOf = (element: Element, drawn: Box): Box => {
    const reach = options.touchMinimum ?? 0;
    if (Math.min(drawn.w, drawn.h) >= reach) return drawn;
    const zone = touchZone(element, reach, answersAt);
    return zone ? box(zone) : drawn;
  };
  const coverOf = (element: Element, visible: Box): string => {
    const shown = intersect(visible, { x: 0, y: 0, w: viewportWidth, h: viewportHeight });
    if (shown.w < 6 || shown.h < 6) return '';
    // Le point d'un coin arrondi se prend dans l'arrondi : hors de lui, le doigt ne touche pas la commande.
    const radius = parseFloat(getComputedStyle(element).borderTopLeftRadius) || 0;
    const inset = Math.min(2 + radius * 0.3, shown.w / 2, shown.h / 2);
    const points = [
      [shown.x + shown.w / 2, shown.y + shown.h / 2],
      [shown.x + inset, shown.y + inset],
      [shown.x + shown.w - inset, shown.y + inset],
      [shown.x + inset, shown.y + shown.h - inset],
      [shown.x + shown.w - inset, shown.y + shown.h - inset],
    ];
    for (const [x, y] of points) {
      const hit = document.elementFromPoint(x, y);
      if (!hit || hit === element || element.contains(hit) || hit.contains(element)) continue;
      if (hit instanceof HTMLLabelElement && hit.control === element) continue;
      return keyOf(hit);
    }
    return '';
  };
  const scrolling = document.scrollingElement ?? document.documentElement;
  const elements: SnapshotElement[] = [];
  const page: Box = { x: -1e6, y: -1e6, w: 2e6, h: 2e6 };
  const fieldSelector = options.fieldSelector ?? '';
  const horizontalScrollSelector = options.horizontalScrollSelector ?? '';
  const stateLabelSelector = options.stateLabelSelector ?? '';
  const flowSelector = options.flowSelector ?? '';
  const trailingPillSelector = options.trailingPillSelector ?? '';
  const secondarySelector = options.secondarySelector ?? '';
  const chromeSelector = options.chromeSelector ?? 'header, nav, [role=toolbar], [role=tablist], [role=menubar], thead';
  const hiddenNameSelector = options.hiddenNameSelector || 'h1, h2, h3, h4, h5, h6, [class*=title], [class*=name], [class*=label], a, button, th, td, li, dt, dd';
  const hiddenNameExcludeSelector = options.hiddenNameExcludeSelector ?? '';
  const rowSelector = options.rowSelector?.trim() ?? '';
  const safeHasDirectChild = (element: Element, selector: string): boolean => {
    if (!selector) return false;
    try {
      return Boolean(element.querySelector(`:scope > :is(${selector})`));
    } catch {
      return false;
    }
  };
  let mainScroller = -1;
  let mainScrollerArea = 0;

  /** Zones visibles d'un descendant selon sa position : dans le flux, absolue (depuis l'ancêtre positionné), fixe. */
  type Views = { flow: Box; absolute: Box; fixed: Box };
  const visit = (element: Element, parentIndex: number, clip: Box, clipOwner: number, interactiveAncestor: boolean, views: Views) => {
    if (isIgnored(element)) return;
    const style = getComputedStyle(element);
    if (style.display === 'none') return;
    const domRect = element.getBoundingClientRect();
    const hidden = style.visibility === 'hidden' || Number.parseFloat(style.opacity) === 0;
    const screenReaderOnly =
      (domRect.width <= 1 && domRect.height <= 1) || (style.position === 'absolute' && style.clip.startsWith('rect(0')) || /^inset\(50%/.test(style.clipPath);
    const geometry = box(domRect);
    const view = style.position === 'fixed' ? views.fixed : style.position === 'absolute' ? views.absolute : views.flow;
    const uncutBox = intersect(geometry, clip);
    const visibleBox = intersect(uncutBox, view);
    const tag = element.tagName.toLowerCase();
    const isSvg = tag === 'svg';
    let index = parentIndex;
    const visible = !hidden && !screenReaderOnly && geometry.w > 0 && geometry.h > 0 && visibleBox.w > 0 && visibleBox.h > 0;
    const parentPointer = element.parentElement ? getComputedStyle(element.parentElement).cursor === 'pointer' : false;
    const interactive = safeMatches(element, interactiveSelector) || (style.cursor === 'pointer' && !parentPointer && !interactiveAncestor);
    const cutsX = ['hidden', 'clip'].includes(style.overflowX);
    const cutsY = ['hidden', 'clip'].includes(style.overflowY);
    const ownClip =
      cutsX || cutsY
        ? intersect(clip, { x: cutsX ? geometry.x : page.x, y: cutsY ? geometry.y : page.y, w: cutsX ? geometry.w : page.w, h: cutsY ? geometry.h : page.h })
        : clip;
    const bounded = ['auto', 'scroll', 'hidden', 'clip'];
    const [boundsX, boundsY] = [bounded.includes(style.overflowX), bounded.includes(style.overflowY)];
    const ownView = boundsX || boundsY ? intersect(view, { x: boundsX ? geometry.x : page.x, y: boundsY ? geometry.y : page.y, w: boundsX ? geometry.w : page.w, h: boundsY ? geometry.h : page.h }) : view;
    if (visible) {
      const text = isSvg ? '' : ownText(element);
      const checkable = tag === 'input' && ['checkbox', 'radio'].includes((element as HTMLInputElement).type);
      const label = checkable ? element.closest('label') : null;
      const own = text ? textRect(element) : null;
      const clippedBy =
        clipOwner >= 0 &&
        (geometry.x < clip.x - 2 || geometry.y < clip.y - 2 || geometry.x + geometry.w > clip.x + clip.w + 2 || geometry.y + geometry.h > clip.y + clip.h + 2)
          ? clipOwner
          : -1;
      const owner = isSvg && interactiveAncestor ? element.parentElement?.closest(interactiveSelector) : null;
      const svgPaths = isSvg ? [...element.querySelectorAll('path')].map((p) => p.getAttribute('d') ?? '').join('|') : '';
      const hasSvg = interactive ? Boolean(element.querySelector('svg')) : false;
      const cmdLabel = interactive ? commandLabel(element) : '';
      const scrollableX = ['auto', 'scroll'].includes(style.overflowX) && element.scrollWidth > element.clientWidth + 1;
      const scrollableY = ['auto', 'scroll'].includes(style.overflowY) && element.scrollHeight > element.clientHeight + 1;
      const fieldOwner = fieldSelector ? safeClosest(element, fieldSelector) : null;
      const pill =
        trailingPillSelector &&
        (safeMatches(element, trailingPillSelector) || safeHasDirectChild(element, trailingPillSelector));
      const inHeader = Boolean(safeClosest(element, 'header, nav, [role=toolbar], [role=tablist], [role=menubar], thead'));
      const chrome = Boolean(safeClosest(element, chromeSelector));
      const titleOwner = element.closest('[title]');
      index = elements.length;
      if (scrollableY) {
        const area = visibleBox.w * visibleBox.h;
        if (area > mainScrollerArea) {
          mainScrollerArea = area;
          mainScroller = index;
        }
      }
      elements.push({
        parent: parentIndex,
        key: keyOf(element),
        label: interactive || /^h[1-6]$/.test(tag) || text ? labelOf(element) : '',
        tag,
        role: element.getAttribute('role') ?? '',
        rect: geometry,
        visibleRect: box(visibleBox),
        touchRect: interactive && !interactiveAncestor ? touchRectOf(element, label ? box(label.getBoundingClientRect()) : geometry) : geometry,
        interactive,
        inSentence: interactive && inSentence(element),
        insideInteractive: interactiveAncestor,
        text: text.slice(0, 300),
        textRect: own,
        visibleTextRect: own ? box(intersect(intersect(own, ownClip), ownView)) : null,
        uncutRect: box(uncutBox),
        uncutTextRect: own ? box(intersect(own, ownClip)) : null,
        lines: interactive ? lineCount(element, secondarySelector || undefined) : 0,
        fontSize: Number.parseFloat(style.fontSize),
        lineHeight: Number.parseFloat(style.lineHeight) || Number.parseFloat(style.fontSize) * 1.2,
        whiteSpace: style.whiteSpace,
        display: style.display,
        position: style.position,
        flexDirection: style.flexDirection,
        flexWrap: style.flexWrap,
        overflowX: style.overflowX,
        overflowY: style.overflowY,
        textOverflow: style.textOverflow,
        lineClamp: style.webkitLineClamp && style.webkitLineClamp !== 'none' ? style.webkitLineClamp : '',
        scrollWidth: element.scrollWidth,
        clientWidth: element.clientWidth,
        scrollHeight: element.scrollHeight,
        clientHeight: element.clientHeight,
        scrollableX,
        scrollableY,
        clippedBy,
        isSvg,
        commandLabelled: Boolean(owner && commandLabel(owner)),
        hasBlockChildren: [...element.children].some((child) => !getComputedStyle(child).display.startsWith('inline')),
        inlineChildren: element.children.length,
        inHeader,
        content: safeMatches(element, options.contentSelector),
        header: safeMatches(element, options.headerSelector),
        labelControl: tag === 'label' && (element as HTMLLabelElement).control ? keyOf((element as HTMLLabelElement).control!) : '',
        covered: interactive && !interactiveAncestor ? coverOf(element, visibleBox) : '',
        except: exceptOf(element),
        stateLabel: Boolean(stateLabelSelector && safeClosest(element, stateLabelSelector)),
        iconOnly: interactive && !interactiveAncestor && hasSvg && !cmdLabel,
        iconHash: isSvg && svgPaths ? hashOfString(svgPaths) : interactive && hasSvg ? hashOfString([...element.querySelectorAll('svg path')].map((p) => p.getAttribute('d') ?? '').join('|')) : '',
        slot: element.getAttribute('data-slot') ?? '',
        variant: element.getAttribute('data-variant') ?? '',
        size: element.getAttribute('data-size') ?? '',
        fieldKind: interactive ? fieldKindOf(element) : '',
        active: interactive ? isActive(element) : false,
        background: effectiveBackground(element),
        color: style.color,
        fontWeight: Number.parseInt(style.fontWeight, 10) || 400,
        painted: isPainted(style),
        chrome,
        fieldGroup: fieldOwner ? keyOf(fieldOwner) : '',
        horizontalScroller: Boolean(horizontalScrollSelector && safeClosest(element, horizontalScrollSelector)),
        inLayoutFlow: Boolean(flowSelector && safeClosest(element, flowSelector)),
        trailingPill: Boolean(pill),
        secondaryLines: interactive && secondarySelector ? secondaryLineCount(element, secondarySelector) : 0,
        titleAttr: titleOwner?.getAttribute('title') ?? '',
        nameCandidate: Boolean(safeClosest(element, hiddenNameSelector)),
        hiddenNameExcluded: Boolean(hiddenNameExcludeSelector && safeClosest(element, hiddenNameExcludeSelector)),
        ...(rowSelector ? { rowComponent: safeMatches(element, rowSelector) } : {}),
      });
    }
    if (isSvg) return;
    let nextClip = clip;
    let nextOwner = clipOwner;
    const [scrollsX, scrollsY] = [['auto', 'scroll'].includes(style.overflowX), ['auto', 'scroll'].includes(style.overflowY)];
    const scrolls = scrollsX || scrollsY;
    if (cutsX || cutsY) {
      // Le sens qui défile découvre son contenu : aucune coupe, la sienne ou celle d'un ancêtre, n'y vaut plus.
      nextClip = { x: scrollsX ? page.x : ownClip.x, y: scrollsY ? page.y : ownClip.y, w: scrollsX ? page.w : ownClip.w, h: scrollsY ? page.h : ownClip.h };
      nextOwner = visible && index >= 0 && !scrolls ? index : clipOwner;
    } else if (scrolls) {
      nextClip = page;
      nextOwner = -1;
    }
    const holdsFixed = style.transform !== 'none' || style.filter !== 'none' || style.perspective !== 'none';
    const nextViews: Views = { flow: ownView, absolute: holdsFixed || style.position !== 'static' ? ownView : views.absolute, fixed: holdsFixed ? ownView : views.fixed };
    const children = tag === 'details' && !(element as HTMLDetailsElement).open ? [...element.children].filter((child) => child.tagName === 'SUMMARY') : [...element.children];
    for (const child of children) visit(child, index, nextClip, nextOwner, interactiveAncestor || (visible && interactive), nextViews);
  };
  /** Fenêtre ouverte : peinte, offerte aux aides techniques, et dans l'écran quand elle y est fixée. */
  const opened = (element: Element): boolean => {
    if (!element.checkVisibility({ opacityProperty: true, visibilityProperty: true }) || element.closest('[inert], [aria-hidden="true"]')) return false;
    const box = element.getBoundingClientRect();
    const away = box.right <= 0 || box.bottom <= 0 || box.left >= viewportWidth || box.top >= viewportHeight;
    return !(away && box.width > 0 && box.height > 0 && getComputedStyle(element).position === 'fixed');
  };
  const modals = [...document.querySelectorAll('[aria-modal="true"], dialog[open], [role="dialog"], [role="alertdialog"]')].filter((element) => element.getClientRects().length > 0 && opened(element));
  // Attribut resté sur un panneau fermé, que ni aria-hidden ni inert n'annule : la page derrière lui est mesurée.
  const closedModals = [...document.querySelectorAll('[aria-modal="true"]')].filter((element) => element.getClientRects().length > 0 && !isIgnored(element) && !modals.includes(element) && !element.closest('[inert], [aria-hidden="true"]')).map(keyOf);
  for (const root of modals.length ? modals : [...document.body.children]) visit(root, -1, page, -1, false, { flow: page, absolute: page, fixed: page });

  const hex = (value: string) => {
    const color = parseColor(value);
    if (!color || color.a < 0.05) return 'transparent';
    const { r, g, b, a } = color;
    const part = (n: number) => Math.round(n).toString(16).padStart(2, '0').toUpperCase();
    return `#${part(r)}${part(g)}${part(b)}${a < 0.99 ? ` ${Math.round(a * 100)} %` : ''}`;
  };
  const design: DesignMeasure[] = [];
  options.design.forEach((entry, index) => {
    let found: Element[] = [];
    try {
      found = [...document.querySelectorAll(entry.selector)];
    } catch {
      found = [];
    }
    let checked = 0;
    for (const element of found) {
      if (checked >= 12) break;
      if (isIgnored(element) || element.matches(':hover')) continue;
      const style = getComputedStyle(element, entry.pseudo ?? null);
      const rect = element.getBoundingClientRect();
      const baseStyle = entry.pseudo ? getComputedStyle(element) : style;
      if (baseStyle.display === 'none' || baseStyle.visibility === 'hidden' || rect.width <= 0.5 || rect.height <= 0.5) continue;
      checked++;
      const textContent = clean(element.textContent ?? '');
      const variant = (entry.variants ?? []).find((candidate) => {
        try {
          return new RegExp(candidate.label, 'u').test(textContent);
        } catch {
          return false;
        }
      });
      let actual = '';
      let skipped = false;
      if (/^border-(top|bottom)-color$/.test(entry.property)) {
        const side = entry.property.split('-')[1];
        const other = side === 'bottom' ? 'top' : 'bottom';
        const next = side === 'bottom' ? element.nextElementSibling : element.previousElementSibling;
        const own = Number.parseFloat(style.getPropertyValue(`border-${side}-width`)) > 0 && style.getPropertyValue(`border-${side}-style`) !== 'none';
        const nextStyle = next ? getComputedStyle(next) : null;
        const shared =
          Boolean(nextStyle) &&
          Number.parseFloat(nextStyle!.getPropertyValue(`border-${other}-width`)) > 0 &&
          nextStyle!.getPropertyValue(`border-${other}-style`) !== 'none';
        const inset = style.boxShadow.includes('inset') ? style.boxShadow.match(/(?:rgba?|color|(?:ok)?(?:lab|lch))\([^)]*\)/)?.[0] : null;
        if (own) actual = hex(style.getPropertyValue(entry.property));
        else if (shared) actual = hex(nextStyle!.getPropertyValue(`border-${other}-color`));
        else if (inset) actual = hex(inset);
        else if (next || side === 'top') actual = 'aucun filet';
        else skipped = true;
      } else if (entry.property === 'width' || entry.property === 'height') {
        const value = entry.pseudo ? Number.parseFloat(style.getPropertyValue(entry.property)) : rect[entry.property];
        actual = `${Math.round(value * 10) / 10}px`;
      } else if (/color$/.test(entry.property)) {
        actual = hex(style.getPropertyValue(entry.property));
      } else if (entry.property === 'font-family') {
        actual = style.fontFamily.split(',')[0].replace(/["']/g, '').trim();
      } else if (entry.property === 'font-weight') {
        actual = style.fontWeight.trim();
      } else {
        const raw = style.getPropertyValue(entry.property).trim();
        actual = /^-?[\d.]+px$/.test(raw) ? `${Math.round(Number.parseFloat(raw) * 10) / 10}px` : raw;
      }
      if (skipped) continue;
      design.push({
        entry: index,
        key: keyOf(element),
        label: labelOf(element),
        box: box(rect),
        actual,
        except: exceptOf(element),
        ...(variant ? { expected: variant.expected, variantName: variant.name, ...(variant.source ? { variantSource: variant.source } : {}) } : {}),
      });
    }
  });

  return {
    ...(closedModals.length ? { closedModals } : {}),
    ...(modals.length ? { modal: true } : {}),
    viewport: { width: viewportWidth, height: viewportHeight },
    document: {
      scrollWidth: scrolling.scrollWidth,
      scrollHeight: scrolling.scrollHeight,
      scrollsX: scrolling.scrollWidth > viewportWidth + 1,
      scrollsY: scrolling.scrollHeight > scrolling.clientHeight + 1,
      scrollX: window.scrollX,
      scrollY: window.scrollY,
    },
    elements,
    design,
    mainScroller,
    ...(rowSelector ? { rowSelector } : {}),
  };
}, parseColor, touchZone, answersAt);

/**
 * Seuils de largeur des feuilles de style chargées (requêtes `@media` et `@container` sur la largeur).
 * Chaque seuil est ramené à la première largeur de la plage qu'il ouvre. Passée à l'évaluation dans la page.
 */
export function readThresholds(): Threshold[] {
  const root = Number.parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
  const toPx = (value: number, unit: string) => (unit === 'rem' || unit === 'em' ? value * root : value);
  const found = new Map<string, Threshold>();
  const patterns: [RegExp, (v: number) => number][] = [
    [/\(\s*min-width\s*:\s*([\d.]+)(px|rem|em)\s*\)/g, (v) => Math.ceil(v)],
    [/\(\s*max-width\s*:\s*([\d.]+)(px|rem|em)\s*\)/g, (v) => Math.floor(v) + 1],
    [/\(\s*width\s*>=\s*([\d.]+)(px|rem|em)\s*\)/g, (v) => Math.ceil(v)],
    [/\(\s*width\s*>\s*([\d.]+)(px|rem|em)\s*\)/g, (v) => Math.floor(v) + 1],
    [/\(\s*width\s*<=\s*([\d.]+)(px|rem|em)\s*\)/g, (v) => Math.floor(v) + 1],
    [/\(\s*width\s*<\s*([\d.]+)(px|rem|em)\s*\)/g, (v) => Math.ceil(v)],
  ];
  const add = (text: string, kind: 'media' | 'container', source: string, container: string | null) => {
    for (const [pattern, normalise] of patterns) {
      for (const match of text.matchAll(pattern)) {
        const width = normalise(toPx(Number.parseFloat(match[1]), match[2]));
        found.set(`${kind}|${width}|${container ?? ''}|${source}|${text}`, { width, query: text.trim(), source, kind, container });
      }
    }
  };
  const visit = (rules: CSSRuleList, source: string) => {
    for (const rule of rules) {
      if (rule instanceof CSSMediaRule) {
        add(rule.conditionText ?? rule.media.mediaText, 'media', source, null);
      } else if (typeof CSSContainerRule !== 'undefined' && rule instanceof CSSContainerRule) {
        const cq = rule as CSSContainerRule & { containerQuery?: string };
        add(cq.containerQuery ?? cq.conditionText ?? '', 'container', source, cq.containerName || null);
      }
      if ('cssRules' in rule && rule.cssRules) visit(rule.cssRules as CSSRuleList, source);
    }
  };
  for (const sheet of document.styleSheets) {
    let rules: CSSRuleList | null = null;
    try {
      rules = sheet.cssRules;
    } catch {
      rules = null;
    }
    if (rules) visit(rules, sheet.href ? new URL(sheet.href).pathname : 'style');
  }
  return [...found.values()];
}

/**
 * Largeurs des conteneurs CSS (`container-type` != `normal`) présents dans la page, avec la largeur de fenêtre.
 * Passée à l'évaluation dans la page.
 */
export function readContainers(): ContainerWidth[] {
  const result: ContainerWidth[] = [];
  for (const element of document.querySelectorAll('body *')) {
    const style = getComputedStyle(element);
    if (!style.containerType || style.containerType === 'normal') continue;
    const rect = element.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) continue;
    const tag = element.tagName.toLowerCase();
    const classes = [...element.classList].slice(0, 2).map((name) => `.${name}`).join('');
    result.push({
      names: style.containerName && style.containerName !== 'none' ? style.containerName.split(/\s+/) : [],
      selector: `${tag}${classes}`,
      width: Math.round(rect.width * 100) / 100,
      viewport: window.innerWidth,
    });
  }
  return result;
}

/**
 * Allonge temporairement les textes sélectionnés avec des échantillons configurés par le projet.
 * Mémorise les contenus d'origine dans `window.__ctbDisplayStressed` pour restauration par `restoreTextsPage`.
 */
export function stressTextsPage(options: StressTextOptions): number {
  const samples = options.samples ?? [];
  if (!options.selector || !samples.length) return 0;
  const minLength = options.minLength ?? 4;
  const maxLength = options.maxLength ?? 60;
  const numeric = options.numericPattern ? new RegExp(options.numericPattern) : /^[\d\s.,:/h–-]+$/;
  const excludeSelector = options.excludeSelector ?? '';
  const win = window as unknown as { __ctbDisplayStressed?: { node: Node; text: string | null }[] };
  const saved = win.__ctbDisplayStressed ?? (win.__ctbDisplayStressed = []);
  let count = 0;
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  const nodes: Node[] = [];
  for (let node = walker.nextNode(); node; node = walker.nextNode()) nodes.push(node);
  for (const node of nodes) {
    const text = (node.textContent ?? '').trim();
    const parent = node.parentElement;
    if (!parent || text.length < minLength || text.length >= maxLength || numeric.test(text)) continue;
    if (parent.closest('svg, script, style, [contenteditable=true]')) continue;
    try {
      if (!parent.closest(options.selector)) continue;
      if (excludeSelector && parent.closest(excludeSelector)) continue;
    } catch {
      continue;
    }
    if (!saved.some((entry) => entry.node === node)) saved.push({ node, text: node.textContent });
    node.textContent = samples[count % samples.length];
    count += 1;
  }
  return count;
}

/** Restaure les textes modifiés par `stressTextsPage`. Passée à l'évaluation dans la page. */
export function restoreTextsPage(): number {
  const win = window as unknown as { __ctbDisplayStressed?: { node: Node; text: string | null }[] };
  const saved = win.__ctbDisplayStressed ?? [];
  for (const entry of saved) {
    try {
      entry.node.textContent = entry.text;
    } catch {}
  }
  const restored = saved.length;
  win.__ctbDisplayStressed = [];
  return restored;
}

/**
 * Laisse la mise en page se poser après un changement de largeur : une image, où passent les gestionnaires de
 * redimensionnement et de requêtes média ; si des éléments sont apparus ou ont disparu, jusqu'à un nombre stable ;
 * puis les images en chargement (une seconde au plus) et les polices. Les animations sont attendues par la surface.
 * Passée à l'évaluation dans la page.
 */
export async function settleLayout(): Promise<void> {
  const frame = () => new Promise((done) => requestAnimationFrame(() => done(undefined)));
  const count = () => document.getElementsByTagName('*').length;
  const before = count();
  await frame();
  let previous = count();
  for (let attempt = 0; previous !== before && attempt < 8; attempt++) {
    await new Promise((done) => setTimeout(done, 40));
    const current = count();
    if (current === previous) break;
    previous = current;
  }
  const pending = [...document.images].filter((image) => !image.complete);
  if (pending.length)
    await Promise.race([Promise.all(pending.map((image) => image.decode().catch(() => undefined))), new Promise((done) => setTimeout(done, 1000))]);
  if (document.fonts.status !== 'loaded') await document.fonts.ready;
}
