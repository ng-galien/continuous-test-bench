import type { Box, Snapshot, SnapshotElement } from './snapshot.ts';
import { unityRules } from './unity.ts';
import { listRules } from './lists.ts';
import { balanceRules } from './balance.ts';
import { conformanceDisplayRules } from './conformance.ts';

/** Règles d'affichage : chacune s'évalue sur le relevé d'une page à une largeur, avec ses paramètres résolus pour cette largeur. */

export type Input = 'all' | 'touch' | 'pointer';
export type DesignWhen = 'all' | 'touch' | 'pointer' | 'finger' | 'mouse' | 'pointer-wide';
export type Severity = 'error' | 'indicator';
export type RuleFamily = 'sizing' | 'lists' | 'balance' | 'conformance' | 'unity';
export type RuleMode = 'snapshot' | 'page' | 'cross-view';
export type ParamScalar = number | string | boolean;
export type Params = Record<string, unknown>;

/** Résultat d'une règle : élément en défaut (-1 : la page), valeur mesurée, valeur attendue. */
export type Hit = {
  index: number;
  value: string;
  expected: string;
  detail?: string;
  other?: number;
  box?: Box;
  severity?: Severity;
  /** Élément relevé hors de la liste des éléments (valeur de référence, conformité, unité). */
  element?: { key: string; label: string; except: number[] };
};

export type DesignVariant = { name: string; label: string; expected: string; source?: string };
export type DesignSource = { doc: string; page?: string | number; element?: string };
export type DesignDecision = { date: string; words: string };

/** Valeur de référence du design déclarée par le projet. */
export type DesignEntry = {
  name: string;
  component?: string;
  selector: string;
  pseudo?: string;
  property: string;
  expected: string;
  input?: Input;
  when?: DesignWhen;
  status?: 'retenu' | 'contradiction';
  variants?: DesignVariant[];
  source?: DesignSource;
  decision?: DesignDecision;
};

export type BorderRule = { color: string; width: number };

export type FormFieldConfig = {
  boxSelector: string;
  controlSelector: string;
  readOnlySelector?: string;
  invalidSelector?: string;
  labelSelector?: string;
  emptySelector?: string;
  compositeSelector?: string;
  inputSelector?: string;
  rest: BorderRule | null;
  focus: BorderRule | null;
  error: BorderRule | null;
  labelColor?: string;
  empty?: { text: string; color: string; fontStyle?: string };
  allowBackground?: boolean;
  maxTransitionMs?: number;
};

export type IconRulesConfig = {
  fingerprints?: Record<string, string>;
  filledWeights?: string[];
  disallowedWeights?: string[];
  weightExemptSelector?: string;
  chevronPattern?: string;
  menuToggleSelector?: string;
  plusPattern?: string;
  commandSelector?: string;
};

export type UnityComponentConfig = {
  selector: string;
  part?: string;
  text?: string;
  icon?: string;
  contentHeight?: string;
  multilineTitleSelector?: string;
  commands?: string;
  variants?: string[];
  kinds?: [string, string][];
};

export type ExplanationEntry = { key: string; pattern: string };
export type ExplanationsConfig = {
  entries: ExplanationEntry[];
  excludeSelector?: string;
  excludePaths?: string[];
  minLength?: number;
};

export type PageFinding = {
  rule: string;
  element: string;
  label?: string;
  value: string;
  expected: string;
  detail?: string;
  box?: Box;
  except?: number[];
};

export type ConformancePageOptions = {
  keyAttribute: string;
  touch: boolean;
  phone: boolean;
  item: boolean;
  pathname: string;
  ignoreSelectors: string[];
  stateLabelSelector: string;
  fieldSelector: string;
  horizontalScrollSelector: string;
  headerSelector: string;
  contentSelector: string;
  itemSelector: string;
  exceptions: { rule: string; selector: string }[];
  iconRules?: IconRulesConfig;
  explanations?: ExplanationsConfig;
  rules: Record<string, Params>;
};

export type FormFieldPageOptions = {
  keyAttribute: string;
  ignoreSelectors: string[];
  exceptions: string[];
  field: FormFieldConfig;
};

export type RuleContext = {
  design: DesignEntry[];
  touch: boolean;
  phone?: boolean;
};

export type DisplayRule = {
  id: string;
  title: string;
  /** Ce que la règle exige, en une phrase. */
  statement: string;
  input: Input;
  defaultEnabled?: boolean;
  defaultSeverity?: Severity;
  family?: RuleFamily;
  mode?: RuleMode;
  params: Params;
  evaluate(snapshot: Snapshot, params: Params, context: RuleContext): Hit[];
};

const px = (n: number) => `${Math.round(n * 10) / 10} px`;
const cutting = new Set(['hidden', 'clip']);
const num = (v: unknown) => Number(v);

export function ancestors(s: Snapshot, index: number): number[] {
  const chain: number[] = [];
  for (let current = s.elements[index]?.parent ?? -1; current >= 0; current = s.elements[current].parent) chain.push(current);
  return chain;
}

const insideHorizontalScroller = (s: Snapshot, index: number) =>
  Boolean(s.elements[index]?.horizontalScroller) || ancestors(s, index).some((a) => s.elements[a].scrollableX || Boolean(s.elements[a].horizontalScroller));
const floating = (s: Snapshot, index: number) => [index, ...ancestors(s, index)].some((i) => ['fixed', 'sticky'].includes(s.elements[i].position));

function extent(e: SnapshotElement, visible = true): { left: number; right: number } {
  const box = visible ? e.visibleRect : e.rect;
  const text = visible ? e.visibleTextRect : e.textRect;
  return { left: Math.min(box.x, text?.x ?? box.x), right: Math.max(box.x + box.w, text ? text.x + text.w : -Infinity) };
}

const intersect = (a: Box, b: Box): Box => {
  const x = Math.max(a.x, b.x);
  const y = Math.max(a.y, b.y);
  return { x, y, w: Math.max(0, Math.min(a.x + a.w, b.x + b.w) - x), h: Math.max(0, Math.min(a.y + a.h, b.y + b.h) - y) };
};

const overlap: DisplayRule = {
  id: 'overlap',
  title: 'Chevauchement',
  statement: 'Deux textes ou commandes, champs compris, ne se recouvrent pas, sauf un champ et son libellé, et entre couches fixes et contenu.',
  input: 'all',
  family: 'sizing',
  params: { minimum: 3 },
  evaluate(s, p) {
    const boxes: { index: number; rect: Box }[] = [];
    s.elements.forEach((e, index) => {
      if (e.visibleTextRect && e.visibleTextRect.w > 0 && e.visibleTextRect.h > 0) boxes.push({ index, rect: e.visibleTextRect });
      if (e.interactive && !e.insideInteractive) boxes.push({ index, rect: e.visibleRect });
    });
    boxes.sort((a, b) => a.rect.y - b.rect.y);
    const chains = new Map<number, Set<number>>();
    const chain = (i: number) => chains.get(i) ?? (chains.set(i, new Set(ancestors(s, i))), chains.get(i)!);
    const hits: Hit[] = [];
    const seen = new Set<string>();
    for (let i = 0; i < boxes.length; i++) {
      for (let j = i + 1; j < boxes.length && boxes[j].rect.y < boxes[i].rect.y + boxes[i].rect.h; j++) {
        const a = boxes[i];
        const b = boxes[j];
        if (a.index === b.index || chain(a.index).has(b.index) || chain(b.index).has(a.index)) continue;
        if (floating(s, a.index) !== floating(s, b.index)) continue;
        const [ea, eb] = [s.elements[a.index], s.elements[b.index]];
        if ((ea.labelControl && ea.labelControl === eb.key) || (eb.labelControl && eb.labelControl === ea.key)) continue;
        if (ea.fieldGroup && ea.fieldGroup === eb.fieldGroup) continue;
        const crossing = intersect(a.rect, b.rect);
        if (crossing.w < num(p.minimum) || crossing.h < num(p.minimum)) continue;
        const pair = [a.index, b.index].sort((x, y) => x - y).join('|');
        if (seen.has(pair)) continue;
        seen.add(pair);
        hits.push({ index: a.index, other: b.index, value: `${Math.round(crossing.w)} × ${Math.round(crossing.h)} px`, expected: 'aucun recouvrement', detail: `avec ${describe(s.elements[b.index])}`, box: crossing });
      }
    }
    return hits;
  },
};

const offScreen: DisplayRule = {
  id: 'off-screen',
  title: 'Hors écran',
  statement: "Un élément visible reste dans la largeur de l'écran, sauf dans une zone qui défile horizontalement.",
  input: 'all',
  family: 'sizing',
  params: { tolerance: 1 },
  evaluate(s, p) {
    const width = s.viewport.width;
    const out = (e: SnapshotElement) => {
      const { left, right } = extent(e);
      return left < -num(p.tolerance) || right > width + num(p.tolerance);
    };
    return s.elements.flatMap((e, index) => {
      if (!out(e) || e.position === 'fixed' || insideHorizontalScroller(s, index)) return [];
      if (e.parent >= 0 && out(s.elements[e.parent])) return [];
      const { left, right } = extent(e);
      return [{ index, value: right > width ? `jusqu'à ${px(right)}` : `depuis ${px(left)}`, expected: `de 0 à ${width} px` }];
    });
  },
};

const horizontalScroll: DisplayRule = {
  id: 'horizontal-scroll',
  title: 'Défilement horizontal',
  statement: 'Ni la page ni une zone ne défile horizontalement, sauf zone déclarée par le projet.',
  input: 'all',
  family: 'sizing',
  params: { tolerance: 1 },
  evaluate(s, p) {
    const hits: Hit[] = [];
    const width = s.viewport.width;
    if (s.document.scrollWidth - width > num(p.tolerance)) {
      let culprit = -1;
      s.elements.forEach((e, index) => {
        const right = extent(e, false).right;
        if (right <= width + num(p.tolerance) || insideHorizontalScroller(s, index)) return;
        if (e.parent >= 0 && extent(s.elements[e.parent], false).right > width + num(p.tolerance)) return;
        if (culprit < 0 || right > extent(s.elements[culprit], false).right) culprit = index;
      });
      hits.push({ index: culprit, value: `page de ${s.document.scrollWidth} px`, expected: `${width} px` });
    }
    s.elements.forEach((e, index) => {
      if (e.scrollableX && !e.horizontalScroller && !ancestors(s, index).some((a) => s.elements[a].horizontalScroller)) {
        hits.push({ index, value: `contenu de ${e.scrollWidth} px`, expected: `${e.clientWidth} px` });
      }
    });
    return hits;
  },
};

const truncatedText: DisplayRule = {
  id: 'truncated-text',
  title: 'Texte coupé',
  statement: 'Un texte plus long que sa place finit par des points de suspension.',
  input: 'all',
  family: 'sizing',
  params: { tolerance: 1 },
  evaluate(s, p) {
    const t = num(p.tolerance);
    return s.elements.flatMap((e, index) => {
      if (!(e.text || (!e.hasBlockChildren && e.inlineChildren > 0))) return [];
      const horizontal = cutting.has(e.overflowX) && e.scrollWidth > e.clientWidth + t && e.textOverflow !== 'ellipsis';
      const vertical = cutting.has(e.overflowY) && e.scrollHeight > e.clientHeight + t + 1 && !e.lineClamp && Boolean(e.text);
      if (!horizontal && !vertical) return [];
      const hidden = horizontal ? e.scrollWidth - e.clientWidth : e.scrollHeight - e.clientHeight;
      return [{ index, value: `${px(hidden)} masqués`, expected: 'texte entier ou points de suspension', detail: horizontal ? 'en largeur' : 'en hauteur' }];
    });
  },
};

const clippedContent: DisplayRule = {
  id: 'clipped-content',
  title: 'Contenu masqué',
  statement: 'Un texte ou une commande ne dépasse pas un conteneur qui masque son débordement.',
  input: 'all',
  family: 'sizing',
  params: { tolerance: 2 },
  evaluate(s, p) {
    return s.elements.flatMap((e, index) => {
      if (e.clippedBy < 0 || !(e.text || e.interactive)) return [];
      const owner = s.elements[e.clippedBy];
      if (owner.textOverflow === 'ellipsis' || owner.lineClamp) return [];
      const kept = e.uncutRect ?? e.visibleRect;
      const hidden = Math.max(e.rect.w - kept.w, e.rect.h - kept.h);
      if (hidden <= num(p.tolerance)) return [];
      const parent = e.parent >= 0 ? s.elements[e.parent] : null;
      if (parent && parent.clippedBy === e.clippedBy && (parent.text || parent.interactive)) return [];
      return [{ index, value: `${px(hidden)} masqués`, expected: `au plus ${px(num(p.tolerance))}`, detail: `par ${owner.key}` }];
    });
  },
};

const touchTarget: DisplayRule = {
  id: 'touch-target',
  title: 'Cible au doigt',
  statement: "Au doigt, la zone qui répond à l'appui sur une commande, même plus grande que son dessin, atteint la taille minimale ; un lien dans une phrase en est exempté.",
  input: 'touch',
  family: 'sizing',
  params: { minimum: 44 },
  evaluate(s, p) {
    return s.elements.flatMap((e, index) => {
      if (!e.interactive || e.inSentence || e.insideInteractive) return [];
      const size = Math.min(e.touchRect.w, e.touchRect.h);
      return size < num(p.minimum) - 0.5 ? [{ index, value: `${Math.round(e.touchRect.w)} × ${Math.round(e.touchRect.h)} px`, expected: `au moins ${p.minimum} px` }] : [];
    });
  },
};

const paintedTargetSize: DisplayRule = {
  id: 'painted-target-size',
  title: 'Bouton dessiné trop petit',
  statement: "La forme visible d'une commande (fond, bordure ou ombre) atteint la taille minimale au doigt.",
  input: 'touch',
  defaultEnabled: false,
  defaultSeverity: 'indicator',
  family: 'sizing',
  params: { minimum: 32, maximumRowShare: 0.5 },
  evaluate(s, p) {
    const childMap = new Map<number, number[]>();
    s.elements.forEach((entry, index) => {
      const list = childMap.get(entry.parent);
      if (list) list.push(index);
      else childMap.set(entry.parent, [index]);
    });
    return s.elements.flatMap((entry, index) => {
      if (!entry.interactive || entry.inSentence || entry.isSvg || entry.insideInteractive) return [];
      if (entry.touchRect.w >= s.viewport.width * num(p.maximumRowShare)) return [];
      let box: Box | null = entry.painted ? entry.rect : null;
      if (!box) {
        const stack = [...(childMap.get(index) ?? [])];
        while (stack.length) {
          const childIndex = stack.pop()!;
          const child = s.elements[childIndex];
          if (child.interactive || child.isSvg) continue;
          if (child.painted && child.rect.w > 4 && child.rect.h > 4) {
            box = box
              ? {
                  x: Math.min(box.x, child.rect.x),
                  y: Math.min(box.y, child.rect.y),
                  w: Math.max(box.x + box.w, child.rect.x + child.rect.w) - Math.min(box.x, child.rect.x),
                  h: Math.max(box.y + box.h, child.rect.y + child.rect.h) - Math.min(box.y, child.rect.y),
                }
              : child.rect;
          } else stack.push(...(childMap.get(childIndex) ?? []));
        }
      }
      if (!box) return [];
      const size = Math.min(box.w, box.h);
      return size < num(p.minimum) - 0.5
        ? [{ index, value: `${Math.round(box.w)} × ${Math.round(box.h)} px`, expected: `au moins ${p.minimum} px`, detail: `zone ${Math.round(entry.touchRect.w)} × ${Math.round(entry.touchRect.h)} px` }]
        : [];
    });
  },
};

const coveredTarget: DisplayRule = {
  id: 'covered-target',
  title: 'Commande recouverte',
  statement: "Aucun autre élément ne recouvre une commande au centre ni aux coins de sa partie visible à l'écran.",
  input: 'all',
  family: 'sizing',
  params: {},
  evaluate(s) {
    return s.elements.flatMap((e, index) => (e.covered ? [{ index, value: `par ${e.covered}`, expected: 'à découvert' }] : []));
  },
};

const textSize: DisplayRule = {
  id: 'text-size',
  title: 'Taille du texte',
  statement: "Un texte visible est écrit au moins à la taille minimale ; une étiquette d'état désignée par le projet en est exemptée.",
  input: 'all',
  family: 'sizing',
  params: { minimum: 14 },
  evaluate(s, p) {
    return s.elements.flatMap((e, index) =>
      e.text && !e.stateLabel && e.fontSize < num(p.minimum) - 0.05 ? [{ index, value: px(e.fontSize), expected: `au moins ${p.minimum} px` }] : [],
    );
  },
};

const iconSize: DisplayRule = {
  id: 'icon-size',
  title: "Taille d'icône",
  statement: "L'icône d'une commande sans libellé mesure au moins la taille minimale.",
  input: 'all',
  family: 'sizing',
  params: { minimum: 16 },
  evaluate(s, p) {
    return s.elements.flatMap((e, index) => {
      if (!e.isSvg || !e.insideInteractive || e.commandLabelled) return [];
      const size = Math.max(e.rect.w, e.rect.h);
      return size > 0 && size < num(p.minimum) - 0.5 ? [{ index, value: px(size), expected: `au moins ${p.minimum} px` }] : [];
    });
  },
};

const hiddenName: DisplayRule = {
  id: 'hidden-name',
  title: 'Nom masqué ou réduit',
  statement: 'Chaque titre ou nom montre au moins quelques caractères ; un nom tronqué par points de suspension expose son libellé entier via title.',
  input: 'all',
  family: 'sizing',
  params: {
    selector: '',
    excludeSelector: '',
    minLength: 3,
    minWidthFactor: 1.6,
  },
  evaluate(s, p) {
    const minLen = num(p.minLength);
    const factor = num(p.minWidthFactor);
    const excluded = String(p.excludeSelector ?? '').split(',').map((v) => v.trim()).filter(Boolean);
    const isNameTag = (e: SnapshotElement) =>
      /^h[1-6]$/.test(e.tag) || ['a', 'button', 'th', 'td', 'li', 'dt', 'dd'].includes(e.tag) || /title|name|label/i.test(e.key);
    return s.elements.flatMap((e, index) => {
      if (!e.text || e.text.length < minLen || !e.textRect || !e.visibleTextRect) return [];
      if (e.hiddenNameExcluded !== undefined) {
        if (e.hiddenNameExcluded) return [];
      } else if (excluded.some((sel) => e.key.includes(sel))) {
        return [];
      }
      if (e.nameCandidate !== undefined) {
        if (!e.nameCandidate) return [];
      } else if (!isNameTag(e) && !ancestors(s, index).some((a) => isNameTag(s.elements[a]))) {
        return [];
      }
      const title = e.titleAttr ?? '';
      if (e.textOverflow === 'ellipsis' && title.includes(e.text.trim())) return [];
      const shownWidth = (e.uncutTextRect ?? e.visibleTextRect).w;
      const clipped = shownWidth + 1 < e.textRect.w;
      if (e.rect.w < 1 || (clipped && shownWidth < e.fontSize * factor)) {
        return [{ index, value: `${px(shownWidth)} visibles`, expected: `au moins ${px(e.fontSize * factor)} ou points de suspension avec title`, detail: `« ${e.text.slice(0, 40)} »` }];
      }
      return [];
    });
  },
};

const truncatedHeading: DisplayRule = {
  id: 'truncated-heading',
  title: 'Titre tronqué',
  statement: "Un titre (h1–h6 ou rôle heading) s'affiche en entier, même avec points de suspension.",
  input: 'all',
  defaultEnabled: false,
  defaultSeverity: 'indicator',
  family: 'sizing',
  params: { tolerance: 1 },
  evaluate(s, p) {
    const t = num(p.tolerance);
    return s.elements.flatMap((e, index) => {
      if (!/^h[1-6]$/.test(e.tag) && e.role !== 'heading') return [];
      const horizontal = cutting.has(e.overflowX) && e.scrollWidth > e.clientWidth + t;
      const vertical = cutting.has(e.overflowY) && e.scrollHeight > e.clientHeight + t + 1;
      if (!horizontal && !vertical) return [];
      const hidden = horizontal ? e.scrollWidth - e.clientWidth : e.scrollHeight - e.clientHeight;
      return [{ index, value: `${px(hidden)} masqués`, expected: 'titre entier', detail: e.textOverflow === 'ellipsis' || e.lineClamp ? 'avec points de suspension' : 'sans signe' }];
    });
  },
};

const edgeMargin: DisplayRule = {
  id: 'edge-margin',
  title: 'Marge au bord',
  statement: "Un texte commence et finit à la marge minimale des bords de l'écran.",
  input: 'all',
  family: 'sizing',
  params: { minimum: 8 },
  evaluate(s, p) {
    const width = s.viewport.width;
    return s.elements.flatMap((e, index) => {
      const shown = e.visibleTextRect ?? e.textRect;
      if (!shown || shown.w < 1 || e.visibleRect.w < 1 || insideHorizontalScroller(s, index)) return [];
      const left = shown.x;
      const right = width - (shown.x + shown.w);
      const margin = Math.min(left, right);
      if (margin >= num(p.minimum) || margin < -1) return [];
      return [{ index, value: px(margin), expected: `au moins ${p.minimum} px`, detail: left < right ? 'à gauche' : 'à droite' }];
    });
  },
};

const lineLength: DisplayRule = {
  id: 'line-length',
  title: 'Colonne étroite',
  statement: 'Un paragraphe de plusieurs lignes compte au moins le minimum de caractères par ligne.',
  input: 'all',
  family: 'sizing',
  params: { minimum: 25, lines: 3 },
  evaluate(s, p) {
    return s.elements.flatMap((e, index) => {
      if (!e.textRect || e.textRect.lines < num(p.lines) || e.interactive || e.tag === 'pre' || e.whiteSpace.startsWith('pre')) return [];
      const lines = Math.max(1, Math.round(e.textRect.h / e.lineHeight));
      if (lines < num(p.lines)) return [];
      const perLine = Math.round(e.text.length / lines);
      return perLine < num(p.minimum) ? [{ index, value: `${perLine} car./ligne`, expected: `au moins ${p.minimum}` }] : [];
    });
  },
};

const nestedScroll: DisplayRule = {
  id: 'nested-scroll',
  title: 'Défilement imbriqué',
  statement: 'Une zone qui défile ne se trouve pas dans une autre zone, ou la page, qui défile dans le même sens.',
  input: 'all',
  family: 'sizing',
  params: {},
  evaluate(s) {
    return s.elements.flatMap((e, index) => {
      const chain = ancestors(s, index).map((a) => s.elements[a]);
      const axes = [
        ...(e.scrollableY && (s.document.scrollsY || chain.some((a) => a.scrollableY)) ? ['vertical'] : []),
        ...(e.scrollableX && (s.document.scrollsX || chain.some((a) => a.scrollableX)) ? ['horizontal'] : []),
      ];
      return axes.length ? [{ index, value: axes.join(' et '), expected: 'une zone par sens' }] : [];
    });
  },
};

const loneWrap: DisplayRule = {
  id: 'lone-wrap',
  title: 'Élément seul à la ligne',
  statement: "Les éléments d'une rangée tiennent sur une ligne ou passent à la ligne par groupes entiers, hors flot libre déclaré et pastille finale permise au téléphone.",
  input: 'all',
  family: 'sizing',
  params: { share: 0.6, trailingPillMaxWidth: 760 },
  evaluate(s, p) {
    const children = new Map<number, number[]>();
    s.elements.forEach((e, index) => children.set(e.parent, [...(children.get(e.parent) ?? []), index]));
    const hits: Hit[] = [];
    s.elements.forEach((container, index) => {
      if (container.inLayoutFlow) return;
      const row = (container.display.endsWith('flex') && container.flexDirection === 'row' && container.flexWrap !== 'nowrap') || container.tag === 'tr';
      if (!row) return;
      const items = (children.get(index) ?? []).filter((i) => !['absolute', 'fixed'].includes(s.elements[i].position) && s.elements[i].rect.w > 0 && s.elements[i].rect.h > 0);
      if (items.length < 2) return;
      const lines: { top: number; bottom: number; items: number[] }[] = [];
      for (const i of items) {
        const r = s.elements[i].rect;
        const line = lines.find((l) => r.y < l.bottom - 2 && r.y + r.h > l.top + 2);
        if (line) {
          line.items.push(i);
          line.top = Math.min(line.top, r.y);
          line.bottom = Math.max(line.bottom, r.y + r.h);
        } else lines.push({ top: r.y, bottom: r.y + r.h, items: [i] });
      }
      if (lines.length < 2) return;
      for (const line of lines) {
        if (line.items.length !== 1) continue;
        const item = s.elements[line.items[0]];
        if (item.rect.w >= container.rect.w * num(p.share)) continue;
        if (s.viewport.width <= num(p.trailingPillMaxWidth) && item.trailingPill && line === lines.at(-1)) continue;
        hits.push({ index: line.items[0], value: `seul sur 1 ligne de ${lines.length}`, expected: 'rangée entière', detail: `dans ${container.key}` });
        break;
      }
    });
    return hits;
  },
};

const underHeader: DisplayRule = {
  id: 'under-header',
  title: 'Sous le bandeau',
  statement: 'Aucun texte ni commande du contenu ne passe sous le bandeau désigné par le projet.',
  input: 'all',
  family: 'sizing',
  params: { selector: '' },
  evaluate(s) {
    const header = s.elements.findIndex((e) => e.header);
    if (header < 0) return [];
    const band = s.elements[header].visibleRect;
    return s.elements.flatMap((e, index) => {
      if (index === header || ancestors(s, index).includes(header) || ancestors(s, header).includes(index) || e.position === 'fixed') return [];
      if (!(e.visibleTextRect || (e.interactive && !e.insideInteractive))) return [];
      const v = e.visibleRect;
      const under = v.y < band.y + band.h - 1 && v.y + v.h > band.y + 1 && v.x + v.w > band.x && v.x < band.x + band.w;
      return under ? [{ index, value: `de ${px(v.y)} à ${px(v.y + v.h)}`, expected: `sous ${px(band.y + band.h)}` }] : [];
    });
  },
};

/**
 * Haut du premier élément de contenu du premier écran (élément de contenu, rangée de commande pleine largeur, paragraphe
 * de deux lignes hors d'une commande), ou null quand l'écran n'en montre aucun ou que la page est
 * défilée : l'écran montré n'est alors plus le premier, et ce qui précède le contenu est passé au-dessus.
 */
export function contentStart(s: Snapshot, fullWidthRow: number): number | null {
  if (s.document.scrollY > 0) return null;
  let start: number | null = null;
  for (const e of s.elements) {
    if (e.chrome || e.inHeader || e.position === 'fixed') continue;
    const row = e.interactive && !e.insideInteractive && e.rect.w >= s.viewport.width * fullWidthRow;
    // Un libellé de commande sur deux lignes (bouton, lien) n'est pas un paragraphe de contenu.
    const paragraph = e.textRect && e.textRect.lines >= 2 && !/^h[1-6]$/.test(e.tag) && !e.interactive && !e.insideInteractive;
    if (!e.content && !row && !paragraph) continue;
    const top = e.visibleRect.y;
    if (top < 0 || top >= s.viewport.height || e.visibleRect.h < 1) continue;
    if (start === null || top < start) start = top;
  }
  return start;
}

/** Haut de l'écran, ou d'une fenêtre modale ouverte : son premier texte ou sa première commande, où qu'elle soit posée. */
function screenTop(s: Snapshot): number {
  if (!s.modal) return 0;
  const tops = s.elements.filter((e) => (e.text || e.interactive) && e.visibleRect.h >= 1).map((e) => e.visibleRect.y);
  return Math.max(0, tops.length ? Math.min(...tops) : 0);
}

const chromeHeight: DisplayRule = {
  id: 'chrome-height',
  title: 'Hauteur avant le contenu',
  statement: "Les en-têtes, titres et barres au-dessus du premier contenu occupent au plus la part maximale de la hauteur de l'écran ; dans une fenêtre modale, comptés depuis son premier élément.",
  input: 'all',
  family: 'sizing',
  params: { maximum: 25, fullWidthRow: 0.6, content: 'p, ul, ol, table, img, dl, form' },
  evaluate(s, p) {
    const start = contentStart(s, num(p.fullWidthRow));
    if (start === null) return [];
    const share = Math.round(((start - screenTop(s)) / s.viewport.height) * 100);
    return share > num(p.maximum) ? [{ index: -1, value: `${share} %`, expected: `au plus ${p.maximum} %` }] : [];
  },
};

const chromeRows: DisplayRule = {
  id: 'chrome-rows',
  title: 'Rangées avant le contenu',
  statement: 'Au plus le nombre maximal de rangées de commandes est empilé au-dessus du premier contenu.',
  input: 'all',
  family: 'sizing',
  params: { maximum: 2, fullWidthRow: 0.6 },
  evaluate(s, p) {
    const start = contentStart(s, num(p.fullWidthRow));
    if (start === null) return [];
    const bands: { top: number; bottom: number }[] = [];
    for (const e of s.elements) {
      if (!e.interactive || e.insideInteractive || e.position === 'fixed') continue;
      const { y, h } = e.visibleRect;
      if (h < 1 || y < 0 || y + h > start + 1) continue;
      const middle = y + h / 2;
      if (!bands.some((b) => middle >= b.top && middle <= b.bottom)) bands.push({ top: y, bottom: y + h });
    }
    return bands.length > num(p.maximum) ? [{ index: -1, value: `${bands.length} rangées`, expected: `au plus ${p.maximum}` }] : [];
  },
};

const menuLine: DisplayRule = {
  id: 'menu-line',
  title: 'Ligne de menu coupée',
  statement: "Chaque entrée d'un menu tient sur une ligne, et son éventuelle ligne secondaire aussi.",
  input: 'all',
  family: 'sizing',
  params: {},
  evaluate(s) {
    return s.elements.flatMap((e, index) => {
      if (!/^menuitem/.test(e.role)) return [];
      const sec = e.secondaryLines ?? 0;
      if (e.lines > 1 || sec > 1) {
        const value = sec > 1 && e.lines <= 1 ? `${sec} lignes secondaires` : sec > 0 ? `${e.lines} + ${sec} lignes` : `${e.lines} lignes`;
        return [{ index, value, expected: '1 ligne' }];
      }
      return [];
    });
  },
};

/** Valeur attendue d'une valeur de référence : couleur, police, graisse, longueur, plage (« 40px..52px ») ou « aucun filet ». */
export function designMatches(expected: string, actual: string, tolerance: number): boolean {
  const range = expected.match(/^([\d.]+)px\.\.([\d.]+)px$/);
  if (range) {
    const v = Number.parseFloat(actual);
    return Number.isFinite(v) && v >= Number(range[1]) - tolerance && v <= Number(range[2]) + tolerance;
  }
  if (expected.startsWith('#') || expected === 'transparent' || expected === 'aucun filet') {
    return actual.toUpperCase() === expected.toUpperCase();
  }
  const e = Number.parseFloat(expected);
  const a = Number.parseFloat(actual);
  if (Number.isFinite(e) && Number.isFinite(a) && /^-?[\d.]+(px)?$/.test(expected.trim())) {
    return Math.abs(a - e) <= (expected.endsWith('px') ? tolerance : 0);
  }
  return actual.toLowerCase().startsWith(expected.toLowerCase());
}

export function designWhenApplies(entry: Pick<DesignEntry, 'when' | 'input'>, touch: boolean, phone: boolean): boolean {
  const when = entry.when ?? entry.input ?? 'all';
  const tactile = touch || phone;
  if (when === 'all') return true;
  if (when === 'touch') return tactile;
  if (when === 'pointer-wide') return !tactile;
  if (when === 'finger') return touch;
  if (when === 'mouse' || when === 'pointer') return !touch;
  return true;
}

/** Règle des valeurs de référence : ses entrées viennent du projet ; le relevé porte la valeur calculée de chaque élément visé. */
export const designRuleId = 'design';

const design: DisplayRule = {
  id: designRuleId,
  title: 'Valeur de référence',
  statement: 'Chaque élément visé par une valeur de référence du projet la porte : couleur exacte, graisse exacte, longueur à la tolérance près.',
  input: 'all',
  family: 'conformance',
  params: { tolerance: 1 },
  evaluate(s, p, { design: entries, touch, phone = false }) {
    return s.design.flatMap((m) => {
      const entry = entries[m.entry];
      if (!entry || entry.status === 'contradiction' || !designWhenApplies(entry, touch, phone)) return [];
      const expected = m.expected ?? entry.expected;
      if (designMatches(expected, m.actual, num(p.tolerance))) return [];
      const origin = m.variantName
        ? `variante « ${m.variantName} »${m.variantSource ? `, ${m.variantSource}` : ''}`
        : entry.decision
          ? `décision du ${entry.decision.date}, ${entry.decision.words}`
          : entry.source
            ? `${entry.source.doc}${entry.source.page !== undefined ? ` p. ${entry.source.page}` : ''}${entry.source.element ? `, ${entry.source.element}` : ''}`
            : '';
      const head = `${entry.component ? `${entry.component} · ` : ''}${entry.name} · ${entry.property}${entry.pseudo ? ` (${entry.pseudo})` : ''}`;
      return [
        {
          index: -1,
          value: m.actual,
          expected,
          detail: origin ? `${head} (${origin})` : head,
          box: m.box,
          element: { key: m.key, label: m.label, except: m.except },
        },
      ];
    });
  },
};

export const baseDisplayRules: DisplayRule[] = [
  overlap,
  offScreen,
  horizontalScroll,
  truncatedText,
  clippedContent,
  touchTarget,
  paintedTargetSize,
  coveredTarget,
  textSize,
  iconSize,
  hiddenName,
  truncatedHeading,
  edgeMargin,
  lineLength,
  nestedScroll,
  loneWrap,
  underHeader,
  chromeHeight,
  chromeRows,
  menuLine,
  design,
];

export const displayRules: DisplayRule[] = [...baseDisplayRules, ...listRules, ...balanceRules, ...unityRules, ...conformanceDisplayRules];

export function describe(e: SnapshotElement): string {
  return e.label ? `${e.key} « ${e.label.slice(0, 40)} »` : e.key;
}
