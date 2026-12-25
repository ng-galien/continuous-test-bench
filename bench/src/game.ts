import { BenchError } from './common.ts';
import { openGamePage, type GamePage, type Page } from './browser.ts';
import { settleRendering } from './frames.ts';
import type { Command, Condition, FinishContract, View } from './finish/contract.ts';
import type { Picture } from './finish/pixels.ts';
import { readVisibleParts } from './finish/reading.ts';
import { hearSound, soundScript, type HeardSound } from './finish/sound.ts';

/** Pilote de jeu : pose une situation par la prise de mise au point de la page, tient les touches, lit l'image et l'état. */

type Look = NonNullable<View['look']>;
type Point3 = Look['from'];

/** Ce qu'un jeu expose sous le nom donné au contrat, quand son adresse le demande. */
type GameProbe = {
  hold(on: boolean): void;
  step(count: number, seconds: number): void;
  draw(): void;
  look(at: Look | undefined): void;
  pose(args: Record<string, unknown>): Promise<void>;
  only(names?: string[], grey?: number, not?: boolean): void;
  spot(point: Point3): [number, number];
  read(): unknown;
  /** Compteurs du dernier dessin, quand le jeu les donne. */
  render?(): Partial<Record<RenderCount, number>>;
};

/** Compteurs de rendu : appels de dessin, triangles, temps d'une image en ms. */
export type RenderCount = 'calls' | 'triangles' | 'frame-ms';

export type ScreenText = { text: string; size: number };

const loadTimeoutMs = 60_000;
const renderingTimeoutMs = 5_000;
/** Images redessinées au plus avant de dire que l'image ne s'établit pas. */
const drawLimit = 60;

/**
 * Math.random repris à une graine. Seize bits suivent la graine ; les suivants viennent d'une suite jamais reprise :
 * les identifiants qu'une bibliothèque de dessin tire au hasard restent uniques, sinon ses caches confondent deux textures.
 */
const seededRandom = `(() => {
  const next = (state) => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return [state, ((t ^ (t >>> 14)) >>> 0) / 4294967296];
  };
  let [state, own] = [0, 1];
  globalThis.__ctbSeed = (seed) => { state = Math.imul(seed | 0, 0x9e3779b1); };
  Math.random = () => {
    let drawn, unique;
    [state, drawn] = next(state);
    [own, unique] = next(own);
    return (Math.floor(drawn * 65536) + unique) / 65536;
  };
})();`;

const storageScript = (storage: Record<string, string>): string => `for (const [key, value] of Object.entries(${JSON.stringify(storage)})) localStorage.setItem(key, value);`;

/** Valeur d'un chemin de l'état lu : vehicle.wheels.0.spin. */
export function stateAt(state: unknown, path: string): unknown {
  return path.split('.').reduce<unknown>((value, key) => (typeof value === 'object' && value !== null ? Reflect.get(value, key) : undefined), state);
}

export function holds(state: unknown, condition: Condition): boolean {
  const value = stateAt(state, condition.path);
  if (condition.equals !== undefined && value !== condition.equals) return false;
  if (condition.atLeast === undefined && condition.atMost === undefined) return true;
  return typeof value === 'number' && value >= (condition.atLeast ?? -Infinity) && value <= (condition.atMost ?? Infinity);
}

/** Pixels d'une image PNG, décodée par le navigateur. */
export async function pixelsOfPng(page: Page, png: Buffer): Promise<Picture> {
  const { data, ...size } = await page.evaluate(async (encoded) => {
    const bytes = Uint8Array.from(atob(encoded), (letter) => letter.charCodeAt(0));
    const image = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
    const { width, height } = image;
    const context = new OffscreenCanvas(width, height).getContext('2d');
    if (!context) throw new Error('image illisible : aucun contexte 2d');
    context.drawImage(image, 0, 0);
    const pixels = context.getImageData(0, 0, width, height).data;
    const parts: string[] = [];
    for (let i = 0; i < pixels.length; i += 0x8000) parts.push(String.fromCharCode(...pixels.subarray(i, i + 0x8000)));
    return { width, height, data: btoa(parts.join('')) };
  }, png.toString('base64'));
  return { ...size, data: Buffer.from(data, 'base64') };
}

export class Game {
  private held: string[] = [];
  /** Pas joués depuis la dernière pose. */
  private stepped = 0;
  private readonly opened: GamePage;
  private readonly contract: FinishContract;

  private constructor(opened: GamePage, contract: FinishContract) {
    this.opened = opened;
    this.contract = contract;
  }

  static async open(contract: FinishContract, url = contract.page.url): Promise<Game> {
    const { page } = contract;
    const opened = await openGamePage({ viewport: page.viewport, initScripts: [seededRandom, storageScript(page.storage ?? {}), soundScript], blocked: page.blocked ?? [] });
    try {
      await opened.page.goto(url, { waitUntil: 'commit', timeout: loadTimeoutMs });
      await opened.page.waitForFunction((name) => Reflect.has(window, name), page.probe, { timeout: loadTimeoutMs });
      return new Game(opened, contract);
    } catch (error) {
      await opened.close();
      const reason = opened.faults[0] ?? (error instanceof Error ? error.message.split('\n')[0] : String(error));
      throw new BenchError(`Jeu sans prise ${page.probe} à l'adresse ${url} : ${reason}.`);
    }
  }

  get faults(): readonly string[] {
    return this.opened.faults;
  }

  async close(): Promise<void> {
    await this.opened.close();
  }

  /** Remet le jeu dans une situation : hasard repris à la graine, touches relâchées, image entière. */
  async pose(args: Record<string, unknown>): Promise<void> {
    await this.release(this.held);
    this.stepped = 0;
    await this.opened.page.evaluate(
      async ({ name, given, seed }) => {
        const probe: GameProbe = Reflect.get(window, name);
        const reseed: (seed: number) => void = Reflect.get(window, '__ctbSeed');
        probe.only();
        probe.look(undefined);
        reseed(seed);
        window.__ctbSound?.forget();
        await probe.pose(given);
      },
      { name: this.contract.page.probe, given: { ...this.contract.pose, ...args }, seed: this.contract.seed },
    );
  }

  private async release(keys: readonly string[]): Promise<void> {
    for (const key of keys) await this.opened.page.keyboard.up(key);
    this.held = this.held.filter((key) => !keys.includes(key));
  }

  /** Joue une commande : touches relâchées, touches tenues, puis pas de simulation. */
  async play(command: Command): Promise<void> {
    await this.release(command.release ?? []);
    for (const key of command.press ?? []) {
      await this.opened.page.keyboard.down(key);
      this.held.push(key);
    }
    if (!command.step) return;
    if (!command.until) return this.step(command.step);
    for (let i = 0; i < command.step; i++) {
      if (holds(await this.read(), command.until)) return;
      await this.step(1);
    }
    throw new BenchError(`${command.until.path} n'atteint pas la valeur attendue en ${command.step} pas`);
  }

  /** Avance la simulation ; le hasard repart d'une graine à chaque pas, ce qu'un dessin en tire ne décale pas les suivants. */
  async step(count: number): Promise<void> {
    await this.opened.page.evaluate(
      ({ name, first, steps, seconds }) => {
        const probe: GameProbe = Reflect.get(window, name);
        const reseed: (seed: number) => void = Reflect.get(window, '__ctbSeed');
        for (let i = 0; i < steps; i++) {
          reseed(first + i);
          probe.step(1, seconds);
        }
      },
      { name: this.contract.page.probe, first: this.contract.seed + this.stepped, steps: count, seconds: 1 / this.contract.stepsPerSecond },
    );
    this.stepped += count;
  }

  async read(): Promise<unknown> {
    return this.opened.page.evaluate((name) => {
      const probe: GameProbe = Reflect.get(window, name);
      return probe.read();
    }, this.contract.page.probe);
  }

  /** Compteur du dessin de la situation posée. */
  async renderCount(read: RenderCount): Promise<number> {
    const value = await this.opened.page.evaluate(
      ({ name, wanted }) => {
        const probe: GameProbe = Reflect.get(window, name);
        if (!probe.render) return undefined;
        probe.draw();
        return probe.render()[wanted];
      },
      { name: this.contract.page.probe, wanted: read },
    );
    if (typeof value !== 'number') throw new BenchError(`la prise ${this.contract.page.probe} ne donne pas ${read} (fonction render)`);
    return value;
  }

  hear(ms: number): Promise<HeardSound> {
    return hearSound(this.opened.page.mainFrame(), ms);
  }

  async look(at: Look | undefined): Promise<void> {
    await this.opened.page.evaluate(
      ({ name, look }) => {
        const probe: GameProbe = Reflect.get(window, name);
        probe.look(look);
        probe.draw();
      },
      { name: this.contract.page.probe, look: at },
    );
  }

  /** Dessine ces parties seules sur un fond uni, ou tout sauf elles, ou toute la scène. */
  async show(parts: { only?: string[]; without?: string[]; grey?: number }): Promise<void> {
    await this.opened.page.evaluate(
      ({ name, only, without, grey }) => {
        const probe: GameProbe = Reflect.get(window, name);
        probe.only(only ?? without, grey, !only);
      },
      { name: this.contract.page.probe, only: parts.only, without: parts.without, grey: parts.grey ?? 0 },
    );
  }

  /** Places, en pixels de l'image, de points du repère de l'objet suivi. */
  async spots(points: readonly Point3[]): Promise<[number, number][]> {
    const shares = await this.opened.page.evaluate(
      ({ name, given }) => {
        const probe: GameProbe = Reflect.get(window, name);
        return given.map((point) => probe.spot(point));
      },
      { name: this.contract.page.probe, given: [...points] },
    );
    const { width, height } = this.contract.page.viewport;
    return shares.map(([x, y]) => [x * width, y * height]);
  }

  /** Image du canvas, redessinée simulation figée jusqu'à deux images égales à la tolérance du contrat. */
  async picture(): Promise<Picture> {
    const { page, contract } = { page: this.opened.page, contract: this.contract };
    const taken = await page.evaluate(
      async ({ name, selector, tolerance, limit, size }) => {
        const probe: GameProbe = Reflect.get(window, name);
        const source = document.querySelector(selector);
        const context = new OffscreenCanvas(size.width, size.height).getContext('2d', { willReadFrequently: true });
        if (!(source instanceof HTMLCanvasElement) || !context) return undefined;
        let last: Uint8ClampedArray<ArrayBuffer> | undefined;
        for (let drawn = 0; drawn < limit; drawn++) {
          probe.draw();
          context.drawImage(source, 0, 0, size.width, size.height);
          const now = context.getImageData(0, 0, size.width, size.height).data;
          let changed = 0;
          if (last) for (let i = 0; i < now.length; i++) if (Math.abs((now[i] ?? 0) - (last[i] ?? 0)) > tolerance.level) changed++;
          if (last && changed <= tolerance.share * now.length) {
            const url = await new Promise<string>((resolve, reject) => {
              const reader = new FileReader();
              reader.onload = () => resolve(String(reader.result));
              reader.onerror = () => reject(reader.error);
              reader.readAsDataURL(new Blob([now]));
            });
            return url.slice(url.indexOf(',') + 1);
          }
          last = now;
          await new Promise((resolve) => setTimeout(resolve));
        }
        return '';
      },
      { name: contract.page.probe, selector: contract.page.canvas, tolerance: contract.tolerance, limit: drawLimit, size: contract.page.viewport },
    );
    if (taken === undefined) throw new BenchError(`aucun canvas ${contract.page.canvas}`);
    if (!taken) throw new BenchError(`image encore changeante après ${drawLimit} dessins`);
    return { ...contract.page.viewport, data: Buffer.from(taken, 'base64') };
  }

  /** Texte visible d'un élément de la page et sa taille ; rien quand il est caché, vide ou hors de l'écran. */
  async screenText(selector: string): Promise<ScreenText | undefined> {
    await settleRendering(this.opened.page, renderingTimeoutMs);
    const [part] = await this.opened.page.evaluate(readVisibleParts, selector);
    // Un texte coupé par la fenêtre ou sorti d'une zone défilante n'est pas affiché en entier.
    if (!part || part.share < 0.98) return undefined;
    return this.opened.page.evaluate((wanted) => {
      const element = document.querySelector(wanted);
      const text = element?.textContent.trim();
      if (!element || !text || !element.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return undefined;
      return { text, size: Number.parseFloat(getComputedStyle(element).fontSize) };
    }, selector);
  }

  /** Image de l'écran autour d'un élément, ou l'écran entier s'il n'a pas de place ; `bare` le dessine sans son texte. */
  async screenPicture(selector: string, margin: number, bare = false): Promise<Picture> {
    const { page } = this.opened;
    const { viewport } = this.contract.page;
    await settleRendering(page, renderingTimeoutMs);
    const clip = await page.evaluate(
      ({ wanted, around, size }) => {
        const box = document.querySelector(wanted)?.getBoundingClientRect();
        if (!box || !box.width || !box.height) return { x: 0, y: 0, ...size };
        const pad = around * box.height;
        const [x, y] = [Math.max(0, Math.floor(box.left - pad)), Math.max(0, Math.floor(box.top - pad))];
        return { x, y, width: Math.min(size.width, Math.ceil(box.right + pad)) - x, height: Math.min(size.height, Math.ceil(box.bottom + pad)) - y };
      },
      { wanted: selector, around: margin, size: viewport },
    );
    const png = await page.screenshot({ clip, style: bare ? `${selector}, ${selector} * { -webkit-text-fill-color: transparent !important; transition: none !important; }` : undefined });
    return pixelsOfPng(page, png);
  }

  /** Pages d'une planche HTML autonome : ses articles rangés dans l'ordre, chaque page haute de `height` au plus, sauf un article plus haut seul. */
  async printSheet(html: string, width: number, height: number): Promise<Buffer[]> {
    const page = await this.opened.page.context().newPage();
    try {
      await page.setViewportSize({ width, height: 800 });
      await page.setContent(html, { waitUntil: 'load' });
      const images: Buffer[] = [];
      for (let first = 0, count = 1; first < count; ) {
        ({ first, count } = await page.evaluate(
          ({ from, most }) => {
            const articles = [...document.querySelectorAll('article')];
            const show = (until: number) => {
              articles.forEach((article, i) => (article.hidden = i < from || i >= until));
              for (const section of document.querySelectorAll('section')) section.hidden = from > 0 && !section.querySelector('article:not([hidden])');
            };
            let until = from + 1;
            show(until);
            while (until < articles.length) {
              show(until + 1);
              if (document.body.scrollHeight > most) break;
              until++;
            }
            show(until);
            return { first: until, count: articles.length };
          },
          { from: first, most: height },
        ));
        images.push(await page.screenshot({ fullPage: true }));
      }
      return images;
    } finally {
      await page.close();
    }
  }
}
