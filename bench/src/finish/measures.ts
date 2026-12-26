import fs from 'node:fs';
import zlib from 'node:zlib';
import { BenchError } from '../common.ts';
import type { DisplayConfig } from '../display/config.ts';
import { displayRules } from '../display/rules.ts';
import { measureDisplay } from '../display/sweep.ts';
import { carries, type HostedPage, type PageFault } from './hosted.ts';
import { crop } from './picture.ts';
import { changedShare, colorContrast, colorDistance, meanLight, textContrast, type Outline, type Picture } from './pixels.ts';
import { readAnimated, readElements, readMoves, readOverflow, readPaints, readReach, readStorage, readVisibleParts, readWords, touchReach, type Paint, type SeenElement, type SeenPage, type VisiblePart } from './reading.ts';
import { colorProperties, type ColorProperty, type Ref, type RuleMeasure } from './rules.ts';
import { listenMs, soundValue } from './sound.ts';

/** Mesures d'une page de jeu : une valeur, et les éléments ou messages qui la donnent. */

export type Reading = { value: number; detail?: string };

/** Élément tel qu'il était quand une commande l'a gardé. */
export type Kept = { picture: Picture; paints: Readonly<Partial<Record<ColorProperty, Paint>>> };

export type Stage = {
  hosted: HostedPage;
  selector: (target: Ref) => string;
  display: DisplayConfig;
  /** Valeurs notées par les commandes de la scène. */
  notes: ReadonlyMap<string, number>;
  kept: ReadonlyMap<string, Kept>;
  /** Textes affichés à la fin des scènes déjà jouées. */
  words: ReadonlyMap<string, readonly string[]>;
};

type BoxRead = Extract<RuleMeasure, { kind: 'box' }>['read'];
type SceneMeasure = Exclude<RuleMeasure, { kind: 'faults' | 'weight' | 'source' }>;

const listed = (names: readonly string[]): string => [...new Set(names)].slice(0, 6).join(', ') + (names.length > 6 ? ', …' : '');
const counted = (names: readonly string[]): Reading => ({ value: names.length, ...(names.length ? { detail: listed(names) } : {}) });
const px = (value: number): number => Math.round(value * 10) / 10;

/** Écart entre deux éléments, négatif quand ils se recouvrent. */
function gapBetween(a: SeenElement, b: SeenElement): number {
  return Math.max(Math.max(a.x, b.x) - Math.min(a.x + a.width, b.x + b.width), Math.max(a.y, b.y) - Math.min(a.y + a.height, b.y + b.height));
}

/** Valeur d'un élément, et le pire des éléments : le plus petit, ou le plus grand. */
const boxReads: Record<Exclude<BoxRead, 'gap'>, { worst: 'least' | 'most'; of: (box: SeenElement, page: SeenPage) => number }> = {
  side: { worst: 'least', of: (box) => px(Math.min(box.width, box.height)) },
  touch: { worst: 'least', of: (box) => box.touch ?? 0 },
  height: { worst: 'most', of: (box) => px(box.height) },
  'height-share': { worst: 'most', of: (box, page) => box.height / page.height },
  aside: { worst: 'least', of: (box, page) => px(Math.min(box.x, page.width - box.x - box.width)) },
  above: { worst: 'least', of: (box, page) => px(Math.min(box.y, page.height - box.y - box.height)) },
  outside: { worst: 'most', of: (box, page) => px(Math.max(0, -box.x, -box.y, box.x + box.width - page.width, box.y + box.height - page.height)) },
  cover: {
    worst: 'least',
    of: (box, page) => {
      const wide = Math.min(page.width, box.x + box.width) - Math.max(0, box.x);
      const high = Math.min(page.height, box.y + box.height) - Math.max(0, box.y);
      return (Math.max(0, wide) * Math.max(0, high)) / (page.width * page.height);
    },
  },
  stretch: { worst: 'most', of: (box) => (box.ratio ? Math.abs(box.ratio / (box.width / box.height) - 1) : 1) },
  alpha: { worst: 'most', of: (box) => box.alpha },
};

/** Place des éléments visibles, au pire d'entre eux. */
export function boxReading(page: SeenPage, read: BoxRead): Reading {
  const shown = page.elements.filter((element) => element.shown);
  if (read === 'gap') {
    const pairs = shown.flatMap((a, i) => shown.slice(i + 1).map((b) => ({ value: px(gapBetween(a, b)), detail: `${a.name} et ${b.name}` })));
    const [closest] = pairs.sort((a, b) => a.value - b.value);
    if (!closest) throw new BenchError('moins de deux éléments visibles');
    return closest;
  }
  const { worst, of } = boxReads[read];
  const sign = worst === 'least' ? 1 : -1;
  const [first] = shown.map((element) => ({ value: of(element, page), detail: element.name })).sort((a, b) => sign * (a.value - b.value));
  if (!first) throw new BenchError('aucun élément visible');
  return first;
}

/** Premier nombre d'un texte ; une durée mm:ss vaut ses secondes. */
export function numberIn(text: string): number {
  const time = /(\d+):(\d+(?:[.,]\d+)?)/.exec(text);
  const plain = /-?\d+(?:[.,]\d+)?/.exec(text);
  const value = (digits = ''): number => Number(digits.replace(',', '.'));
  if (time) return value(time[1]) * 60 + value(time[2]);
  if (!plain) throw new BenchError(`aucun nombre dans « ${text} »`);
  return value(plain[0]);
}

const at = (message: unknown, path: string | undefined): unknown => (path ? path.split('.').reduce<unknown>((value, key) => Reflect.get(Object(value), key), message) : message);

/** Messages reçus par l'hôte qui portent `match` : nombre, plus gros, ou valeurs hors du motif. */
export function messageReading(heard: readonly unknown[], { match, read, path, pattern }: Extract<RuleMeasure, { kind: 'message' }>): Reading {
  const values = heard.filter((message) => carries(message, match)).map((message) => at(message, path));
  if (read === 'count') return { value: values.length };
  if (read === 'bytes') return { value: Math.max(0, ...values.map((value) => Buffer.byteLength(JSON.stringify(value) ?? ''))) };
  const wanted = new RegExp(pattern ?? '', 'u');
  if (!values.length) throw new BenchError('aucun message à vérifier');
  return counted(values.filter((value) => !wanted.test(typeof value === 'string' ? value : (JSON.stringify(value) ?? ''))).map((value) => JSON.stringify(value) ?? 'absent'));
}

/** Part des textes, chiffres et sigles écartés, affichés aussi dans l'autre scène. */
export function sameWords(now: readonly string[], before: readonly string[]): Reading {
  const lettered = now.filter((word) => /\p{L}{3}/u.test(word));
  if (!lettered.length) throw new BenchError('aucun texte affiché');
  const same = lettered.filter((word) => before.includes(word));
  return { value: same.length / lettered.length, ...(same.length ? { detail: listed(same) } : {}) };
}

const outlineOf = ({ x, y, width, height }: Omit<VisiblePart, 'share'>, scale: number): Outline =>
  [[x, y], [x + width, y], [x + width, y + height], [x, y + height]].map(([left = 0, top = 0]) => [left * scale, top * scale] as const);

async function seen({ hosted, selector }: Stage, target: Ref, property = '', reach = 0): Promise<SeenPage> {
  return hosted.frame.evaluate(readElements, { selector: selector(target), property, reach });
}

async function shownOf(stage: Stage, target: Ref): Promise<SeenElement[]> {
  const shown = (await seen(stage, target)).elements.filter((element) => element.shown);
  if (!shown.length) throw new BenchError(`aucun élément visible : ${stage.selector(target)}`);
  return shown;
}

const cut = (picture: Picture, part: Omit<VisiblePart, 'share'>, width: number): Picture => crop(picture, outlineOf(part, picture.width / width), 0);

/** Part visible à partir de laquelle un texte montre assez de ses traits pour se mesurer. */
const readableShare = 0.5;

async function contrastReading(stage: Stage, target: Ref): Promise<Reading> {
  const { hosted } = stage;
  const selector = stage.selector(target);
  const parts = await hosted.frame.evaluate(readVisibleParts, selector);
  const texts = (await seen(stage, target)).elements.flatMap((element, i) => {
    const part = parts[i];
    return element.shown && element.text && part && part.share >= readableShare ? [{ text: element.text, part }] : [];
  });
  const written = await hosted.picture();
  const bare = await hosted.picture(`:is(${selector}), :is(${selector}) * { -webkit-text-fill-color: transparent !important; transition: none !important; }`);
  const [faintest] = texts
    .map(({ text, part }) => ({ value: textContrast(cut(written, part, hosted.size.width), cut(bare, part, hosted.size.width)), detail: text.slice(0, 40) }))
    .sort((a, b) => a.value - b.value);
  if (!faintest) throw new BenchError(`aucun texte visible à mesurer : ${selector}`);
  return faintest;
}

async function paintsOf({ hosted, selector }: Stage, target: Ref, property: ColorProperty = 'background-color'): Promise<Paint[]> {
  const paints = await hosted.frame.evaluate(readPaints, { selector: selector(target), property });
  if (!paints.length) throw new BenchError(`aucun élément visible : ${selector(target)}`);
  return paints;
}

async function pictureOf(stage: Stage, target: Ref): Promise<Picture> {
  const [first] = await shownOf(stage, target);
  if (!first) throw new BenchError('aucun élément visible');
  return cut(await stage.hosted.picture(), first, stage.hosted.size.width);
}

/** État d'un élément, à comparer plus tard : son image et ses couleurs. */
export async function keptState(stage: Stage, target: Ref): Promise<Kept> {
  const picture = await pictureOf(stage, target);
  const paints = await Promise.all(colorProperties.map(async (property) => [property, (await paintsOf(stage, target, property))[0]] as const));
  return { picture, paints: Object.fromEntries(paints) };
}

function keptAs({ kept }: Stage, name: string): Kept {
  const state = kept.get(name);
  if (!state) throw new BenchError(`état non gardé : ${name}`);
  return state;
}

const hexOf = ({ r, g, b }: Paint): string => `#${[r, g, b].map((part) => Math.round(part).toString(16).padStart(2, '0')).join('').toUpperCase()}`;

/** Plus petit écart entre la couleur des éléments et celle d'un autre, ou d'un état gardé. */
async function colorReading(stage: Stage, { target, property = 'background-color', to, read }: Extract<RuleMeasure, { kind: 'color' }>): Promise<Reading> {
  const other = 'kept' in to ? keptAs(stage, to.kept).paints[property] : (await paintsOf(stage, to.target, to.property ?? property))[0];
  if (!other) throw new BenchError(`couleur absente : ${property}`);
  const gap = read === 'contrast' ? colorContrast : colorDistance;
  const [closest] = (await paintsOf(stage, target, property)).map((paint) => ({ value: gap(paint, other), detail: `${paint.name} ${hexOf(paint)}, ${other.name} ${hexOf(other)}` })).sort((a, b) => a.value - b.value);
  if (!closest) throw new BenchError('aucun élément visible');
  return closest;
}

async function changedReading(stage: Stage, { target, since, delta = 16 }: Extract<RuleMeasure, { kind: 'changed' }>): Promise<Reading> {
  const { picture: before } = keptAs(stage, since);
  const now = await pictureOf(stage, target);
  if (now.width !== before.width || now.height !== before.height) return { value: 1, detail: `taille ${before.width} × ${before.height}, puis ${now.width} × ${now.height}` };
  return { value: changedShare(now, before, Array.from({ length: now.width * now.height }, (_, i) => i), 'any', delta) };
}

async function reachableReading({ hosted, selector }: Stage, target: Ref): Promise<Reading> {
  const seen = await hosted.frame.evaluate(readReach, selector(target));
  if (!seen.length) throw new BenchError(`aucun élément affiché : ${selector(target)}`);
  const lost = seen.filter(({ reached }) => !reached);
  return { value: (seen.length - lost.length) / seen.length, ...(lost.length ? { detail: listed(lost.map(({ name, why }) => `${name} ${why}`)) } : {}) };
}

async function displayReading({ hosted, display }: Stage, rules: readonly string[]): Promise<Reading> {
  const only = Object.fromEntries(displayRules.map(({ id }) => [id, { ...display.rules[id], enabled: rules.includes(id) }]));
  const surface = hosted.surface();
  const { findings, error } = await measureDisplay(surface, { ...display, rules: only, design: [] });
  await surface.touch(hosted.screen.touch);
  if (error) throw new BenchError(error);
  return counted(findings.filter((finding) => finding.severity !== 'indicator').map((finding) => `${finding.rule} ${finding.element || finding.label} ${finding.value} à ${finding.width} px`));
}

/** Mesure prise sur la page, à la fin d'une scène ou pendant une attente. */
export async function readMeasure(stage: Stage, asked: SceneMeasure): Promise<Reading> {
  const { hosted, selector } = stage;
  const { frame } = hosted;
  switch (asked.kind) {
    case 'count':
    case 'present': {
      const wanted = new RegExp(asked.pattern ?? '', 'u');
      const { elements } = await seen(stage, asked.target);
      return counted(elements.filter((element) => (element.shown || asked.kind === 'present') && wanted.test(element.text)).map((element) => element.name));
    }
    case 'style': {
      const { elements } = await seen(stage, asked.target, asked.property);
      if (!elements.length) throw new BenchError(`élément absent : ${selector(asked.target)}`);
      const wanted = new RegExp(asked.pattern, 'u');
      return counted(elements.filter((element) => !wanted.test(element.style)).map((element) => `${element.name} ${asked.property}: ${element.style}`));
    }
    case 'box':
      return boxReading(await seen(stage, asked.target, '', asked.read === 'touch' ? touchReach : 0), asked.read);
    case 'scroll':
      return { value: await frame.evaluate(readOverflow) };
    case 'number': {
      const [first] = (await seen(stage, asked.target)).elements;
      if (!first) throw new BenchError(`élément absent : ${selector(asked.target)}`);
      const before = asked.minus === undefined ? 0 : stage.notes.get(asked.minus);
      if (before === undefined) throw new BenchError(`valeur non notée : ${asked.minus}`);
      return { value: numberIn(first.text) - before };
    }
    case 'moves': {
      const value = await frame.evaluate(readMoves, { selector: selector(asked.target), during: asked.during });
      if (value < 0) throw new BenchError(`élément absent : ${selector(asked.target)}`);
      return { value };
    }
    case 'words': {
      const wanted = new RegExp(asked.pattern, 'u');
      return counted((await frame.evaluate(readWords)).filter((word) => wanted.test(word)));
    }
    case 'same-words':
      return sameWords(await frame.evaluate(readWords), stage.words.get(asked.as) ?? []);
    case 'unnamed': {
      const lines = (await frame.locator('body').ariaSnapshot()).split('\n');
      return counted(lines.filter((line) => /^\s*- (button|link|switch|slider|checkbox|radio|tab)(?=$|:| \[)/.test(line)).map((line) => line.trim().slice(2)));
    }
    case 'brightness': {
      const [first] = await shownOf(stage, asked.target);
      if (!first) throw new BenchError('aucun élément visible');
      return { value: meanLight(cut(await hosted.picture(), first, hosted.size.width)) };
    }
    case 'contrast':
      return contrastReading(stage, asked.target);
    case 'animated':
      return counted(await frame.evaluate(readAnimated));
    case 'message':
      return messageReading(await hosted.heard(), asked);
    case 'storage': {
      const wanted = new RegExp(asked.pattern, 'u');
      return { value: (await frame.evaluate(readStorage)).filter((value) => wanted.test(value)).length };
    }
    case 'unblocked': {
      const kept = await hosted.touches();
      if (!kept.length) throw new BenchError('aucun glissement reçu par la page');
      return { value: kept.filter((blocked) => !blocked).length / kept.length };
    }
    case 'reach': {
      const finger = hosted.fingerAt(asked.finger);
      const [first] = await shownOf(stage, asked.target);
      if (!finger || !first) throw new BenchError(`doigt ${asked.finger} non posé`);
      return { value: px(Math.hypot(first.x + first.width / 2 - finger.x, first.y + first.height / 2 - finger.y)) };
    }
    case 'reachable':
      return reachableReading(stage, asked.target);
    case 'color':
      return colorReading(stage, asked);
    case 'changed':
      return changedReading(stage, asked);
    case 'sound':
      return { value: soundValue(await hosted.hear(asked.during ?? listenMs), asked.read, asked.band) };
    case 'display':
      return displayReading(stage, asked.rules);
  }
}

/** Texte de la page : son fichier, ou ce que rend le serveur. */
export async function pageText(url: string, file: string | undefined): Promise<Buffer> {
  if (file) return fs.readFileSync(file);
  const response = await fetch(url);
  if (!response.ok) throw new BenchError(`${url} : HTTP ${response.status}`);
  return Buffer.from(await response.arrayBuffer());
}

/** Mesure de la page entière : fautes de toutes les scènes, poids, texte source. */
export function readWhole(asked: Extract<RuleMeasure, { kind: 'faults' | 'weight' | 'source' }>, faults: readonly PageFault[], text: Buffer): Reading {
  if (asked.kind === 'faults') return counted(faults.filter((fault) => fault.of === asked.of).map((fault) => fault.text));
  if (asked.kind === 'weight') return { value: zlib.gzipSync(text, { level: 9 }).length };
  return counted([...text.toString('utf8').matchAll(new RegExp(asked.pattern, 'gu'))].map((found) => found[0]));
}

export const isWhole = (asked: RuleMeasure): asked is Extract<RuleMeasure, { kind: 'faults' | 'weight' | 'source' }> => asked.kind === 'faults' || asked.kind === 'weight' || asked.kind === 'source';
