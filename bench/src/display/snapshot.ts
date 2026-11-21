/** Relevé d'une page à une largeur : données simples lues dans le navigateur, sur lesquelles les règles s'évaluent. */

export type Box = { x: number; y: number; w: number; h: number };

export type SnapshotElement = {
  parent: number;
  key: string;
  label: string;
  tag: string;
  role: string;
  rect: Box;
  visibleRect: Box;
  touchRect: Box;
  interactive: boolean;
  inSentence: boolean;
  insideInteractive: boolean;
  text: string;
  textRect: (Box & { lines: number }) | null;
  visibleTextRect: Box | null;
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
};

/** Élément mesuré pour une valeur de référence : valeur calculée, déjà normalisée (couleur en #RRGGBB, longueur en px). */
export type DesignMeasure = { entry: number; key: string; label: string; box: Box; actual: string; except: number[] };

export type Snapshot = {
  viewport: { width: number; height: number };
  document: { scrollWidth: number; scrollHeight: number; scrollsX: boolean; scrollsY: boolean; scrollX: number; scrollY: number };
  elements: SnapshotElement[];
  design: DesignMeasure[];
};

export type CollectOptions = {
  keyAttribute: string;
  exceptions: string[];
  contentSelector: string;
  headerSelector: string;
  design: { selector: string; property: string }[];
};

export type Threshold = { width: number; query: string; source: string };

/**
 * Relevé de la page. Passée à l'évaluation dans la page : elle n'emploie rien hors de son corps. Un débordement masqué
 * coupe son contenu, un axe qui défile le garde atteignable ; une fenêtre modale ouverte rend le reste inerte, seule
 * elle est relevée.
 */
export function collectSnapshot(options: CollectOptions): Snapshot {
  const viewportWidth = document.documentElement.clientWidth;
  const viewportHeight = window.innerHeight;
  const interactiveSelector =
    'a[href], button, input:not([type=hidden]), select, textarea, summary, [role=button], [role=link], [role=tab], [role=checkbox], [role=radio], [role=switch], [role=menuitem], [role=menuitemcheckbox], [role=menuitemradio], [role=option], [role=combobox], [role=treeitem]';
  const clean = (value: string) => value.replace(/\s+/g, ' ').trim();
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
    options.exceptions.flatMap((selector, index) => {
      try {
        return element.closest(selector) ? [index] : [];
      } catch {
        return [];
      }
    });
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
  const lineCount = (element: Element) => {
    const tops = new Set<number>();
    const range = document.createRange();
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (!(node.textContent ?? '').trim() || node.parentElement?.closest('svg, kbd')) continue;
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
  const matches = (element: Element, selector: string) => {
    if (!selector) return false;
    try {
      return element.matches(selector);
    } catch {
      return false;
    }
  };

  /** Élément le plus haut au centre et aux coins (retrait de 2 px) de la partie visible à l'écran, quand ce n'est ni elle, ni un de ses descendants ou ancêtres, ni son libellé. */
  const coverOf = (element: Element, visible: Box): string => {
    const shown = intersect(visible, { x: 0, y: 0, w: viewportWidth, h: viewportHeight });
    if (shown.w < 6 || shown.h < 6) return '';
    const points = [
      [shown.x + shown.w / 2, shown.y + shown.h / 2],
      [shown.x + 2, shown.y + 2],
      [shown.x + shown.w - 2, shown.y + 2],
      [shown.x + 2, shown.y + shown.h - 2],
      [shown.x + shown.w - 2, shown.y + shown.h - 2],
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

  const visit = (element: Element, parentIndex: number, clip: Box, clipOwner: number, interactiveAncestor: boolean) => {
    const style = getComputedStyle(element);
    if (style.display === 'none') return;
    const domRect = element.getBoundingClientRect();
    const hidden = style.visibility === 'hidden' || Number.parseFloat(style.opacity) === 0;
    const screenReaderOnly =
      (domRect.width <= 1 && domRect.height <= 1) || (style.position === 'absolute' && style.clip.startsWith('rect(0')) || /^inset\(50%/.test(style.clipPath);
    const geometry = box(domRect);
    const visibleBox = intersect(geometry, clip);
    const tag = element.tagName.toLowerCase();
    const isSvg = tag === 'svg';
    let index = parentIndex;
    const visible = !hidden && !screenReaderOnly && geometry.w > 0 && geometry.h > 0 && visibleBox.w > 0 && visibleBox.h > 0;
    const parentPointer = element.parentElement ? getComputedStyle(element.parentElement).cursor === 'pointer' : false;
    const interactive = element.matches(interactiveSelector) || (style.cursor === 'pointer' && !parentPointer && !interactiveAncestor);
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
      index = elements.length;
      elements.push({
        parent: parentIndex,
        key: keyOf(element),
        label: interactive || /^h[1-6]$/.test(tag) || text ? labelOf(element) : '',
        tag,
        role: element.getAttribute('role') ?? '',
        rect: geometry,
        visibleRect: box(visibleBox),
        touchRect: label ? box(label.getBoundingClientRect()) : geometry,
        interactive,
        inSentence: interactive && inSentence(element),
        insideInteractive: interactiveAncestor,
        text: text.slice(0, 300),
        textRect: own,
        visibleTextRect: own ? box(intersect(own, clip)) : null,
        lines: interactive ? lineCount(element) : 0,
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
        scrollableX: ['auto', 'scroll'].includes(style.overflowX) && element.scrollWidth > element.clientWidth + 1,
        scrollableY: ['auto', 'scroll'].includes(style.overflowY) && element.scrollHeight > element.clientHeight + 1,
        clippedBy,
        isSvg,
        commandLabelled: Boolean(owner && commandLabel(owner)),
        hasBlockChildren: [...element.children].some((child) => !getComputedStyle(child).display.startsWith('inline')),
        inlineChildren: element.children.length,
        inHeader: Boolean(element.closest('header, nav, [role=toolbar], [role=tablist], [role=menubar], thead')),
        content: matches(element, options.contentSelector),
        header: matches(element, options.headerSelector),
        labelControl: tag === 'label' && (element as HTMLLabelElement).control ? keyOf((element as HTMLLabelElement).control!) : '',
        covered: interactive && !interactiveAncestor ? coverOf(element, visibleBox) : '',
        except: exceptOf(element),
      });
    }
    if (isSvg) return;
    let nextClip = clip;
    let nextOwner = clipOwner;
    const cutsX = ['hidden', 'clip'].includes(style.overflowX);
    const cutsY = ['hidden', 'clip'].includes(style.overflowY);
    const scrolls = ['auto', 'scroll'].includes(style.overflowX) || ['auto', 'scroll'].includes(style.overflowY);
    if (cutsX || cutsY) {
      nextClip = intersect(clip, { x: cutsX ? geometry.x : page.x, y: cutsY ? geometry.y : page.y, w: cutsX ? geometry.w : page.w, h: cutsY ? geometry.h : page.h });
      nextOwner = visible && index >= 0 && !scrolls ? index : clipOwner;
    } else if (scrolls) {
      nextClip = page;
      nextOwner = -1;
    }
    const children = tag === 'details' && !(element as HTMLDetailsElement).open ? [...element.children].filter((child) => child.tagName === 'SUMMARY') : [...element.children];
    for (const child of children) visit(child, index, nextClip, nextOwner, interactiveAncestor || (visible && interactive));
  };
  const modals = [...document.querySelectorAll('[aria-modal="true"], dialog[open], [role="dialog"], [role="alertdialog"]')].filter((element) => element.getClientRects().length > 0);
  for (const root of modals.length ? modals : [...document.body.children]) visit(root, -1, page, -1, false);

  const hex = (value: string) => {
    const numbers = (value.match(/[\d.]+/g) ?? []).map(Number);
    if (value === 'transparent' || numbers.length < 3) return 'transparent';
    let [r, g, b, a = 1] = numbers;
    if (value.startsWith('color(')) [r, g, b] = [r * 255, g * 255, b * 255];
    if (a < 0.05) return 'transparent';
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
      const style = getComputedStyle(element);
      const rect = element.getBoundingClientRect();
      if (style.display === 'none' || style.visibility === 'hidden' || rect.width <= 0.5 || rect.height <= 0.5) continue;
      checked++;
      const raw = entry.property === 'width' || entry.property === 'height' ? `${rect[entry.property]}px` : style.getPropertyValue(entry.property);
      const actual = /color$/.test(entry.property)
        ? hex(raw)
        : entry.property === 'font-family'
          ? raw.split(',')[0].replace(/["']/g, '').trim()
          : /^-?[\d.]+px$/.test(raw.trim())
            ? `${Math.round(Number.parseFloat(raw) * 10) / 10}px`
            : raw.trim();
      design.push({ entry: index, key: keyOf(element), label: labelOf(element), box: box(rect), actual, except: exceptOf(element) });
    }
  });

  return {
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
  };
}

/**
 * Seuils de largeur des feuilles de style chargées (requêtes @media sur la largeur). Chaque seuil est ramené à la
 * première largeur de la plage qu'il ouvre : min-width: 761px et max-width: 760px ouvrent tous deux une plage à 761 px.
 * Passée à l'évaluation dans la page.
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
  const visit = (rules: CSSRuleList, source: string) => {
    for (const rule of rules) {
      if (rule instanceof CSSMediaRule) {
        const text = rule.conditionText ?? rule.media.mediaText;
        for (const [pattern, normalise] of patterns)
          for (const match of text.matchAll(pattern)) {
            const width = normalise(toPx(Number.parseFloat(match[1]), match[2]));
            found.set(`${width}|${source}|${text}`, { width, query: text.trim(), source });
          }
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
 * Laisse la mise en page se poser après un changement de largeur : une image, où passent les gestionnaires de
 * redimensionnement et de requêtes média ; si des éléments sont apparus ou ont
 * disparu, jusqu'à un nombre stable ; puis les animations finies, les images en chargement (une seconde au plus) et
 * les polices. Passée à l'évaluation dans la page.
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
  const finite = document.getAnimations().filter((animation) => animation.playState === 'running' && Number.isFinite(Number(animation.effect?.getComputedTiming?.().endTime ?? Infinity)));
  if (finite.length) await Promise.race([Promise.all(finite.map((animation) => animation.finished.catch(() => undefined))), new Promise((done) => setTimeout(done, 1000))]);
  const pending = [...document.images].filter((image) => !image.complete);
  if (pending.length)
    await Promise.race([Promise.all(pending.map((image) => image.decode().catch(() => undefined))), new Promise((done) => setTimeout(done, 1000))]);
  if (document.fonts.status !== 'loaded') await document.fonts.ready;
}

/** Ce que le moteur lit avant de mesurer : chemins des feuilles de style et scripts chargés. */
export type PageFacts = { resources: string[] };

/** Passée à l'évaluation dans la page. */
export function pageFacts(): PageFacts {
  const paths = [...document.querySelectorAll('link[rel~=stylesheet][href], script[src]')].map((element) =>
    new URL(element.getAttribute('href') ?? element.getAttribute('src') ?? '', location.href).pathname,
  );
  return { resources: [...new Set(paths)] };
}
