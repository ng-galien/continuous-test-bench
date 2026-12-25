import { BenchError } from '../common.ts';
import { Game, holds, stateAt } from '../game.ts';
import { isMeasured, type Answers, type FinishContract, type Measure, type Bounds, type MeasuredPoint, type Point, type View, type Zone } from './contract.ts';
import { changedShare, gapShare, imagePrint, insideOutline, textContrast, type Outline, type Picture } from './pixels.ts';
import { crop, joinPictures, markPixels, outlined } from './picture.ts';
import { allWithin, judgedResult, measuredVerdict, pointHead, type InverseResult, type PointResult } from './report.ts';
import { listenMs, soundValue } from './sound.ts';

/** Joue les situations d'un contrat de finition, en tire captures ciblées et valeurs. */

type Scene = Pick<View, 'pose' | 'play' | 'look' | 'only' | 'without' | 'expect'>;
/** Capture montrée sur la planche. */
export type Shot = { caption: string; picture: Picture };
type Taken = { shots: Shot[]; value?: number };
export type PointOutcome = { result: PointResult; shots: Shot[] };

async function setScene(game: Game, scene: Scene): Promise<void> {
  await game.pose(scene.pose ?? {});
  for (const command of scene.play ?? []) await game.play(command);
  const missed = (await expectations(game, scene))[0];
  if (missed) throw new BenchError(`situation non établie : ${missed}`);
  await game.look(scene.look);
  if (scene.only || scene.without) await game.show({ only: scene.only, without: scene.without });
}

async function expectations(game: Game, scene: Scene): Promise<string[]> {
  if (!scene.expect?.length) return [];
  const state = await game.read();
  return scene.expect.filter((condition) => !holds(state, condition)).map((condition) => `${condition.path} vaut ${JSON.stringify(stateAt(state, condition.path))}`);
}

async function outlineOf(game: Game, zone: Zone | undefined, size: { width: number; height: number }): Promise<Outline> {
  if (zone && 'outline' in zone) return game.spots(zone.outline);
  if (zone && 'around' in zone) {
    const [[x, y] = [0, 0]] = await game.spots([zone.around]);
    const r = zone.radius * size.height;
    return [[x - r, y - r], [x + r, y - r], [x + r, y + r], [x - r, y + r]];
  }
  const [left, top, right, bottom] = zone ? zone.rect : [0, 0, 1, 1];
  return [[left * size.width, top * size.height], [right * size.width, top * size.height], [right * size.width, bottom * size.height], [left * size.width, bottom * size.height]];
}

const retained = (values: number[], over: 'max' | 'min' | 'mean' = 'max'): number =>
  over === 'mean' ? values.reduce((sum, value) => sum + value, 0) / values.length : over === 'min' ? Math.min(...values) : Math.max(...values);

/** Images d'une vue : une seule, ou celles de sa rafale. */
async function frames(game: Game, view: View): Promise<Picture[]> {
  const pictures = [await game.picture()];
  for (let i = 1; i < (view.burst?.frames ?? 1); i++) {
    await game.step(view.burst?.every ?? 1);
    pictures.push(await game.picture());
  }
  return pictures;
}

const numberAt = (state: unknown, path: string): number => {
  const value = stateAt(state, path);
  if (typeof value === 'boolean') return Number(value);
  if (typeof value !== 'number') throw new BenchError(`${path} n'est pas un nombre de l'état lu`);
  return value;
};

const named = (view: View, more?: string): string => [view.label, more].filter(Boolean).join(' · ');

async function takeScreen(game: Game, view: View, selector: string, measure: Measure | undefined): Promise<Taken> {
  const text = await game.screenText(selector);
  const margin = view.margin ?? 1;
  const shots = [{ caption: named(view), picture: await game.screenPicture(selector, margin) }];
  if (measure?.kind === 'text') return { shots, value: text && new RegExp(measure.pattern ?? '', 'u').test(text.text) ? text.size : 0 };
  if (measure?.kind !== 'contrast') return { shots, value: isRead(measure) ? await readValue(game, view, measure) : undefined };
  return { shots, value: text ? textContrast(await game.screenPicture(selector, 0), await game.screenPicture(selector, 0, true)) : 0 };
}

/** Joue le témoin d'une vue ; `poseFrom` reprend la place où la capture est arrivée. */
async function setControl(game: Game, view: View): Promise<void> {
  const { poseFrom = {}, ...control } = view.control ?? {};
  const reached = Object.keys(poseFrom).length ? await game.read() : undefined;
  const pose = { ...(control.pose ?? view.pose), ...Object.fromEntries(Object.entries(poseFrom).map(([name, path]) => [name, stateAt(reached, path)])) };
  await setScene(game, { ...view, ...control, pose });
}

const pointAt = (state: unknown, path: string): number[] => {
  const value = stateAt(state, path);
  const numbers: unknown[] = Array.isArray(value) ? value : ['x', 'y', 'z'].map((axis) => stateAt(value, axis));
  if (!numbers.length || !numbers.every((n) => typeof n === 'number')) throw new BenchError(`${path} n'est pas un point de l'état lu`);
  return numbers;
};

type ReadMeasure = Extract<Measure, { kind: 'state' | 'distance' | 'render' | 'sound' }>;
const isRead = (measure: Measure | undefined): measure is ReadMeasure => measure !== undefined && ['state', 'distance', 'render', 'sound'].includes(measure.kind);

async function readOnce(game: Game, measure: ReadMeasure): Promise<number> {
  if (measure.kind === 'render') return game.renderCount(measure.read);
  if (measure.kind === 'sound') return soundValue(await game.hear(measure.during ?? listenMs), measure.read, measure.band);
  const state = await game.read();
  if (measure.kind === 'state') return numberAt(state, measure.path);
  const [from, to] = [pointAt(state, measure.from), pointAt(state, measure.to)];
  if (from.length !== to.length) throw new BenchError(`${measure.from} et ${measure.to} n'ont pas le même nombre de coordonnées`);
  return Math.hypot(...from.map((n, i) => n - (to[i] ?? 0)));
}

/** Valeur lue, ou son écart avec le témoin que le jeu joue alors ; celui d'un son garde son signe. */
async function readValue(game: Game, view: View, measure: ReadMeasure): Promise<number> {
  const value = await readOnce(game, measure);
  if (!('against' in measure) || !measure.against) return value;
  await setControl(game, view);
  const gap = value - (await readOnce(game, measure));
  return measure.kind === 'sound' ? gap : Math.abs(gap);
}

async function takeCanvas(game: Game, view: View, measure: Measure | undefined): Promise<Taken> {
  const pictures = await frames(game, view);
  const [first] = pictures;
  if (!first) return { shots: [] };
  const outline = await outlineOf(game, view.zone, first);
  const zone = insideOutline(first.width, first.height, outline);
  const framed = (picture: Picture): Picture => crop(view.zone && measure ? outlined(picture, outline) : picture, outline, view.margin ?? 0.4);
  if (measure?.kind === 'gap') {
    await game.show({ only: view.only, grey: 1 });
    const onWhite = await game.picture();
    const open = zone.filter((at) => gapShare(first, onWhite, [at]) > 0);
    return { shots: [{ caption: named(view), picture: framed(markPixels(onWhite, open)) }], value: gapShare(first, onWhite, zone) };
  }
  if (measure?.kind === 'change') {
    await setControl(game, view);
    const before = await frames(game, view);
    const values = pictures.map((picture, i) => changedShare(picture, before[i] ?? first, zone, measure.toward, measure.delta));
    const best = Math.max(0, values.indexOf(measure.over === 'min' ? Math.min(...values) : Math.max(...values)));
    return {
      shots: [{ caption: named(view, 'capture'), picture: framed(pictures[best] ?? first) }, { caption: named(view, 'témoin'), picture: framed(before[best] ?? first) }],
      value: retained(values, measure.over),
    };
  }
  const shots = pictures.length > 1 ? [{ caption: named(view, `${pictures.length} images`), picture: joinPictures(pictures.map(framed)) }] : [{ caption: named(view), picture: framed(first) }];
  if (measure?.kind === 'motion') return { shots, value: retained(pictures.slice(1).map((picture) => changedShare(picture, first, zone, 'any', measure.delta)), measure.over) };
  if (!isRead(measure)) return { shots };
  const value = await readValue(game, view, measure);
  if (!('against' in measure) || !measure.against) return { shots, value };
  return { shots: [{ caption: named(view, 'capture'), picture: framed(first) }, { caption: named(view, 'témoin'), picture: framed(await game.picture()) }], value };
}

async function takeView(game: Game, view: View, measure: Measure | undefined): Promise<Taken> {
  await setScene(game, view);
  return view.screen ? takeScreen(game, view, view.screen, measure) : takeCanvas(game, view, measure);
}

/** Seuils de chaque vue : les siens, sinon ceux du point. */
const viewBounds = (point: MeasuredPoint): Record<'present' | 'absent', Bounds[]> => ({
  present: point.views.map((view) => view.present ?? point.present),
  absent: point.views.map((view) => view.absent ?? point.absent),
});

const measuredResult = (point: MeasuredPoint, taken: readonly Taken[]): PointResult => {
  const values = taken.map((view) => view.value ?? 0);
  const { present, absent } = viewBounds(point);
  return { ...pointHead(point), verdict: measuredVerdict(values, present, absent), values, expected: point.present, ...(point.views.some((view) => view.present) ? { expectedByView: present } : {}) };
};

async function playPoint(game: Game, point: Point, answers: Answers): Promise<PointOutcome> {
  const taken: Taken[] = [];
  for (const view of point.views) taken.push(await takeView(game, view, isMeasured(point) ? point.measure : undefined));
  const shots = taken.flatMap((view) => view.shots);
  if (isMeasured(point)) return { result: measuredResult(point, taken), shots };
  const capture = shots.map((shot) => imagePrint(shot.picture)).join('');
  return { result: { ...pointHead(point), question: point.question, ...judgedResult(answers.answers[point.id], capture) }, shots };
}

/** Moteur d'image du jeu, refusé quand il n'est pas celui du contrat : les captures ne s'y comparent pas. */
export async function engineOf(game: Game, contract: FinishContract): Promise<string> {
  const engine = String(stateAt(await game.read(), 'engine') ?? 'moteur inconnu');
  if (contract.page.engine && contract.page.engine !== engine) throw new BenchError(`Moteur d'image ${engine} ; le contrat attend ${contract.page.engine}.`);
  return engine;
}

const reasonOf = (error: unknown): string => (error instanceof Error ? (error.message.split('\n')[0] ?? '') : String(error));

export const hasInverse = (point: Point): point is MeasuredPoint => isMeasured(point) && point.views.some((view) => view.inverse);

/** Contre-épreuve : le seuil sépare quand les vues disent « présent » et leurs inverses « absent ». */
export async function playInverses(game: Game, points: readonly MeasuredPoint[], told: (id: string) => void): Promise<InverseResult[]> {
  const results: InverseResult[] = [];
  for (const point of points) {
    told(point.id);
    const [values, inverse]: [number[], number[]] = [[], []];
    const head = { id: point.id, label: point.label, values, inverse };
    const views = point.views.filter((view) => view.inverse);
    const { present, absent } = viewBounds({ ...point, views });
    try {
      for (const view of views) {
        values.push((await takeView(game, view, point.measure)).value ?? 0);
        inverse.push((await takeView(game, { ...view, ...view.inverse }, point.measure)).value ?? 0);
      }
      results.push(
        allWithin(values, present)
          ? { ...head, verdict: allWithin(inverse, absent) ? 'separates' : 'blind' }
          : { ...head, verdict: 'unproven', reason: `la situation directe ne dit pas « présent » : ${values.map((value) => value.toPrecision(4)).join(' · ')}` },
      );
    } catch (error) {
      results.push({ ...head, verdict: 'unproven', reason: reasonOf(error) });
    }
  }
  return results;
}

/** Joue les points l'un après l'autre ; celui dont la situation ne s'établit pas le dit, les suivants sont joués. */
export async function playPoints(game: Game, points: readonly Point[], answers: Answers, told: (id: string) => void): Promise<PointOutcome[]> {
  const outcomes: PointOutcome[] = [];
  for (const point of points) {
    told(point.id);
    try {
      outcomes.push(await playPoint(game, point, answers));
    } catch (error) {
      outcomes.push({ result: { ...pointHead(point), verdict: 'unproven', reason: reasonOf(error) }, shots: [] });
    }
  }
  return outcomes;
}
