import type { Page } from '../../browser.ts';
import { useDate, useDoubles } from '../../page-conditions.ts';
import type { DoubledResponse } from '../../settings/doubles.ts';
import { blankPage, settled, visit, type Opened, type SiteStage } from '../opening.ts';
import { readVitals, type Vitals } from '../vitals.ts';
import type { LinkAudit, RequestSeen } from '../audit-model.ts';
import { checkLinks } from '../links.ts';
import { probeScript, type Found, type Probe, type ProbedWindow } from './probe.ts';
import type { Box, Reading, Scene, Shot } from './model.ts';

/** Ce dont une scène dispose : une page gardée, ses gestes, ses mesures, et `say`, qui rend la valeur d'un contrôle. */

/** Réseau bridé, processeur ralenti quatre fois ; par défaut une 4G lente. */
export type Network = { kbits: number; latencyMs: number };
const slow4g: Network = { kbits: 1600, latencyMs: 150 };
const gestureMs = 8000;
const bodyKeptMax = 3_000_000;

/** Dans la page : luminance de chaque point d'une image PNG, triées. */
async function lightsOf(base64: string): Promise<number[]> {
  const bitmap = await createImageBitmap(new Blob([Uint8Array.from(atob(base64), (char) => char.charCodeAt(0))], { type: 'image/png' }));
  const context = new OffscreenCanvas(bitmap.width, bitmap.height).getContext('2d');
  if (!context) return [];
  context.drawImage(bitmap, 0, 0);
  const { data } = context.getImageData(0, 0, bitmap.width, bitmap.height);
  const linear = (channel = 0) => (channel / 255 <= 0.03928 ? channel / 255 / 12.92 : ((channel / 255 + 0.055) / 1.055) ** 2.4);
  return Array.from({ length: data.length / 4 }, (_, i) => 0.2126 * linear(data[4 * i]) + 0.7152 * linear(data[4 * i + 1]) + 0.0722 * linear(data[4 * i + 2])).sort((a, b) => a - b);
}

export type Received = { url: string; status: number; body: unknown };
type Said = Omit<Reading, 'held' | 'shot'> & { check: string; shot: number };

export class Stage {
  readonly page: Page;
  /** Réponses JSON reçues, dans l'ordre. */
  readonly received: Received[] = [];
  readonly said: Said[] = [];
  readonly shots: Shot[] = [];
  /** Écran qui montre chaque point jugé à l'œil. */
  readonly pictures = new Map<string, number>();
  /** En-têtes de la dernière page ouverte. */
  headers: Readonly<Record<string, string>> = {};
  private readonly site: SiteStage;
  private readonly opened: Opened;
  private readonly scene: Scene;

  private constructor(site: SiteStage, opened: Opened, scene: Scene) {
    this.site = site;
    this.opened = opened;
    this.scene = scene;
    this.page = opened.tab.page;
  }

  static async open(site: SiteStage, scene: Scene): Promise<Stage> {
    const stage = new Stage(site, await blankPage(site, scene.size, scene.size.touch), scene);
    await stage.page.addInitScript({ content: probeScript });
    stage.page.on('response', (response) => {
      if (!/json/.test(response.headers()['content-type'] ?? '')) return;
      // Un corps illisible (réponse abandonnée, page quittée) n'est pas une réponse reçue.
      response.text().then(
        (text) => text.length <= bodyKeptMax && stage.received.push({ url: response.url(), status: response.status(), body: JSON.parse(text) }),
        () => undefined,
      ).catch(() => undefined);
    });
    return stage;
  }

  /** Ouvre une page du site et attend que son contenu soit posé. */
  async open(path: string): Promise<void> {
    await this.arrive(path);
    await this.settle();
  }

  /** Ouvre une page du site sans attendre au-delà de son chargement. */
  async arrive(path: string): Promise<void> {
    this.headers = await visit(this.site, this.opened.tab, path);
  }

  async reload(): Promise<void> {
    const { pathname, search, hash } = new URL(this.page.url());
    await this.open(pathname + search + hash);
  }

  settle(): Promise<void> {
    return settled(this.site, this.opened.tab);
  }

  doubles(responses: DoubledResponse[]): Promise<void> {
    return useDoubles(this.page, responses);
  }

  date(date: string): Promise<void> {
    return useDate(this.page, date);
  }

  async slow({ kbits, latencyMs }: Network = slow4g): Promise<void> {
    const cdp = await this.opened.tab.context.newCDPSession(this.page);
    await cdp.send('Network.enable');
    await cdp.send('Network.emulateNetworkConditions', { offline: false, latency: latencyMs, downloadThroughput: kbits * 125, uploadThroughput: kbits * 60 });
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 });
  }

  offline(on = true): Promise<void> {
    return this.opened.tab.context.setOffline(on);
  }

  click(selector: string): Promise<void> {
    return this.page.locator(selector).filter({ visible: true }).first().click({ timeout: gestureMs });
  }

  /** Clique la commande de ce rôle et de ce nom. */
  press(role: 'button' | 'link' | 'tab', name: string | RegExp): Promise<void> {
    return this.page.getByRole(role, { name }).filter({ visible: true }).first().click({ timeout: gestureMs });
  }

  fill(selector: string, value: string): Promise<void> {
    return this.page.locator(selector).filter({ visible: true }).first().fill(value, { timeout: gestureMs });
  }

  key(name: string): Promise<void> {
    return this.page.keyboard.press(name);
  }

  /** Délai, en ms, avant que l'élément affiche ce motif ; null s'il ne vient pas dans ce temps. */
  async until(selector: string, pattern: RegExp, maxMs: number): Promise<number | null> {
    const started = Date.now();
    const shows = ([wanted, source, flags]: readonly [string, string, string]) => [...document.querySelectorAll<HTMLElement>(wanted)].some((element) => element.checkVisibility() && new RegExp(source, flags).test(element.innerText));
    return this.page.waitForFunction(shows, [selector, pattern.source, pattern.flags] as const, { timeout: maxMs, polling: 100 }).then(() => Date.now() - started, () => null);
  }

  /** Texte affiché par les éléments, à la suite ; vide quand aucun n'est visible. */
  text(selector: string): Promise<string> {
    return this.page.evaluate((wanted) => [...document.querySelectorAll<HTMLElement>(wanted)].filter((element) => element.checkVisibility()).map((element) => element.innerText).join('\n'), selector);
  }

  /** Mesure de la page ; `null` quand rien ne répond au sélecteur. */
  probe<K extends keyof Probe>(name: K, ...given: Parameters<Probe[K]>): Promise<ReturnType<Probe[K]>> {
    const run = ([wanted, args]: readonly [keyof Probe, unknown[]]) => {
      const probe = (window as unknown as ProbedWindow).ctbProbe;
      return (probe[wanted] as (...list: unknown[]) => Found | null)(...args);
    };
    return this.page.evaluate(run, [name, given] as const) as Promise<ReturnType<Probe[K]>>;
  }

  /** Rend la mesure d'une sonde pour un contrôle ; une cible absente est une scène fautive, pas un contrôle tenu. */
  async measure<K extends keyof Probe>(check: string, name: K, ...given: Parameters<Probe[K]>): Promise<void> {
    const found: Found | null = await this.probe(name, ...given);
    if (!found) throw new Error(`${check} : rien à mesurer sur ${given.join(', ')}`);
    await this.say(check, found.value, found.note, found.box);
  }

  /** Part de la hauteur de l'écran, en %, où l'élément est au premier plan. */
  heightShare(selector: string): Promise<number> {
    return this.page.evaluate((wanted) => {
      const rows = Array.from({ length: innerHeight }, (_, y) => document.elementsFromPoint(innerWidth / 2, y)[0]);
      return Math.round((100 * rows.filter((element) => element?.closest(wanted)).length) / innerHeight);
    }, selector);
  }

  /** Luminances, triées, de l'image d'un élément ; `nth` se dit dans le sélecteur. */
  private async drawn(selector: string, core = 1): Promise<{ lights: number[]; box: Box } | null> {
    const box = await this.page.locator(selector).filter({ visible: true }).first().boundingBox({ timeout: gestureMs }).catch(() => null);
    if (!box) return null;
    const [width, height] = [box.width * core, box.height * core];
    const clip = { x: box.x + (box.width - width) / 2, y: box.y + (box.height - height) / 2, width, height };
    const image = (await this.page.screenshot({ type: 'png', clip })).toString('base64');
    return { lights: await this.page.evaluate(lightsOf, image), box: { x: box.x, y: box.y, w: box.width, h: box.height } };
  }

  /** Contraste, sur l'image, entre le fond d'un élément et son dessin le plus marqué ; `core` : part centrale lue, quand le bord touche une autre surface. */
  async drawnContrast(selector: string, core = 1): Promise<{ value: number; box: Box } | null> {
    const drawn = await this.drawn(selector, core);
    if (!drawn) return null;
    const at = (share: number) => drawn.lights[Math.floor(share * (drawn.lights.length - 1))] ?? 0;
    const ratio = (a: number, b: number) => (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
    return { value: Math.round(Math.max(ratio(at(0.01), at(0.5)), ratio(at(0.99), at(0.5))) * 100) / 100, box: drawn.box };
  }

  /** Luminance du fond d'un élément, de 0 à 1, lue sur l'image. */
  async drawnTone(selector: string): Promise<number> {
    const drawn = await this.drawn(selector);
    if (!drawn) throw new Error(`rien à mesurer sur ${selector}`);
    return drawn.lights[Math.floor(drawn.lights.length / 2)] ?? 0;
  }

  /** État d'une adresse, vérifiée hors de la page, au rythme de son hôte. */
  async link(url: string): Promise<LinkAudit> {
    const [checked] = await checkLinks(new Map([[url, new Set([this.page.url()])]]), this.site.policy, await this.page.evaluate(() => navigator.userAgent), () => undefined);
    if (!checked) throw new Error(`${url} : adresse non vérifiée`);
    return checked;
  }

  requests(): RequestSeen[] {
    return this.opened.traffic.read().requests;
  }

  vitals(): Promise<Vitals | null> {
    return this.page.evaluate(readVitals);
  }

  /** Fenêtre telle qu'elle est, rangée une fois par état. */
  private async shoot(): Promise<number> {
    const { width, height } = this.scene.size;
    const jpeg = (await this.page.screenshot({ type: 'jpeg', quality: 90 })).toString('base64');
    if (this.shots.at(-1)?.jpeg !== jpeg) this.shots.push({ jpeg, width, height });
    return this.shots.length - 1;
  }

  /** Rend la valeur mesurée d'un contrôle, avec l'écran du moment et la zone qui la porte. */
  async say(check: string, value: number, note = '', box?: Box): Promise<void> {
    if (!this.scene.checks.includes(check)) throw new Error(`${check} : la scène « ${this.scene.name} » ne le déclare pas`);
    this.said.push({ check, scene: this.scene.name, size: this.scene.size, value, note, shot: await this.shoot(), ...(box ? { box } : {}) });
  }

  /** Montre l'écran du moment pour un point jugé à l'œil. */
  async picture(claim: string): Promise<void> {
    if (!this.scene.checks.includes(claim)) throw new Error(`${claim} : la scène « ${this.scene.name} » ne le déclare pas`);
    this.pictures.set(claim, await this.shoot());
  }

  close(): Promise<void> {
    return this.opened.tab.close();
  }
}
