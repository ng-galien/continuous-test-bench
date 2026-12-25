import { emulateTouch, type Browser, type BrowserContext, type CDPSession, type Frame, type Page } from '../browser.ts';
import { BenchError } from '../common.ts';
import type { DisplaySurface } from '../display/sweep.ts';
import { settleRendering } from '../frames.ts';
import { pixelsOfPng } from '../game.ts';
import type { Picture } from './pixels.ts';
import { pageScript } from './reading.ts';
import type { Rules } from './rules.ts';
import { hearSound, soundScript, type HeardSound } from './sound.ts';

/** Page d'un jeu dans une page hôte tenue par le banc : messages échangés, doigts, onglet masqué, fautes relevées. */

export type Json = Rules['host']['onLoad'][number][string];
type Message = Record<string, Json>;
export type PageFault = { of: 'console' | 'network' | 'foreign'; text: string };

export type Opening = {
  url: string;
  screen: Rules['screens'][string];
  /** Page seule, sans page hôte, quand elle manque. */
  host?: Rules['host'];
  /** État rendu au jeu. */
  saved: Json;
  reducedMotion: boolean;
  safeArea: number;
};

const loadTimeoutMs = 60_000;
/** Un jeu se redessine sans fin : l'attente d'une image stable s'arrête là. */
const settleTimeoutMs = 500;

/** Vrai quand la valeur porte tout ce que demande `wanted`. */
export function carries(value: unknown, wanted: unknown): boolean {
  if (typeof wanted !== 'object' || wanted === null || Array.isArray(wanted)) return JSON.stringify(value) === JSON.stringify(wanted);
  return typeof value === 'object' && value !== null && Object.entries(wanted).every(([key, inner]) => carries(Reflect.get(value, key), inner));
}

/** Message à envoyer, l'état gardé mis à la place de "$saved". */
const filled = (message: Message, saved: Json): Message => Object.fromEntries(Object.entries(message).map(([key, value]) => [key, value === '$saved' ? saved : value]));

/** Document de la page hôte : le jeu dans son cadre, les messages gardés, les réponses déclarées. */
function hostHtml(address: string, { sandbox, onLoad, replies }: Rules['host'], saved: Json): string {
  const talk = JSON.stringify({ onLoad: onLoad.map((message) => filled(message, saved)), replies: replies.map(({ to, send }) => ({ to, send: send.map((message) => filled(message, saved)) })) });
  return `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>hôte</title>
<style>html,body{margin:0;height:100%;overflow:hidden}iframe{position:fixed;inset:0;width:100%;height:100%;border:0}</style>
<iframe sandbox="${sandbox}"></iframe><script>
const talk = ${talk.replaceAll('<', '\\u003c')}, frame = document.querySelector('iframe'), carries = ${carries.toString()};
const send = (messages) => { for (const message of messages) frame.contentWindow.postMessage(message, '*'); };
window.__ctbHost = { heard: [], all: [], send };
addEventListener('message', ({ source, data }) => {
  if (source !== frame.contentWindow) return;
  __ctbHost.heard.push(data); __ctbHost.all.push(data);
  for (const reply of talk.replies) if (carries(data, reply.to)) send(reply.send);
});
frame.addEventListener('load', () => send(talk.onLoad));
frame.src = ${JSON.stringify(address)};
</script>`;
}

export class HostedPage {
  readonly page: Page;
  readonly frame: Frame;
  readonly screen: Opening['screen'];
  private readonly context: BrowserContext;
  private readonly sessions: CDPSession[];
  private readonly fingers = new Map<number, { x: number; y: number }>();

  private constructor(page: Page, frame: Frame, screen: Opening['screen'], sessions: CDPSession[]) {
    this.page = page;
    this.frame = frame;
    this.screen = screen;
    this.context = page.context();
    this.sessions = sessions;
  }

  static async open(browser: Browser, opening: Opening, onFault: (fault: PageFault) => void): Promise<HostedPage> {
    const { url, screen, host, saved } = opening;
    const context = await browser.newContext({
      viewport: { width: screen.width, height: screen.height },
      deviceScaleFactor: screen.scale ?? 1,
      hasTouch: screen.touch,
      isMobile: screen.touch,
      locale: 'fr-FR',
      reducedMotion: opening.reducedMotion ? 'reduce' : 'no-preference',
    });
    try {
      await context.addInitScript({ content: pageScript });
      await context.addInitScript({ content: soundScript });
      const page = await context.newPage();
      const { origin } = new URL(url);
      page.on('console', (message) => void (message.type() === 'error' && onFault({ of: 'console', text: message.text().split('\n')[0] ?? '' })));
      page.on('pageerror', (error) => onFault({ of: 'console', text: error.message }));
      page.on('requestfailed', (request) => {
        const reason = request.failure()?.errorText ?? '';
        if (reason !== 'net::ERR_ABORTED') onFault({ of: 'network', text: `${request.url()} ${reason}` });
      });
      page.on('response', (response) => void (response.status() >= 400 && onFault({ of: 'network', text: `${response.url()} ${response.status()}` })));
      page.on('request', (request) => {
        const asked = new URL(request.url());
        if (/^(https?|wss?):$/.test(asked.protocol) && asked.origin !== origin) onFault({ of: 'foreign', text: request.url() });
      });
      const cdp = await context.newCDPSession(page);
      if (opening.safeArea) {
        const inset = opening.safeArea;
        await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: { top: inset, left: inset, bottom: inset, right: inset } });
      }
      if (!host) {
        await page.goto(url, { waitUntil: 'load', timeout: loadTimeoutMs });
        return new HostedPage(page, page.mainFrame(), screen, [cdp]);
      }
      const address = new URL('/__ctb-host', origin).href;
      await page.route(address, (route) => route.fulfill({ contentType: 'text/html; charset=utf-8', body: hostHtml(url, host, saved) }));
      await page.goto(address, { waitUntil: 'load', timeout: loadTimeoutMs });
      const frame = await (await page.waitForSelector('iframe')).contentFrame();
      if (!frame) throw new BenchError('cadre du jeu absent de la page hôte');
      await frame.waitForLoadState('load', { timeout: loadTimeoutMs });
      // Un cadre isolé peut tourner dans son propre processus : il reçoit alors ses réglages d'écran à part.
      const own = await context.newCDPSession(frame).then((session) => [session], () => []);
      return new HostedPage(page, frame, screen, [cdp, ...own]);
    } catch (error) {
      await context.close();
      throw error;
    }
  }

  close(): Promise<void> {
    return this.context.close();
  }

  get size(): { width: number; height: number } {
    return this.page.viewportSize() ?? this.screen;
  }

  async heard(): Promise<unknown[]> {
    return JSON.parse(await this.page.evaluate("JSON.stringify(window.__ctbHost?.heard ?? [])"));
  }

  /** Valeur de la dernière sauvegarde envoyée à l'hôte ; `null` du langage JSON quand il n'y en a pas eu. */
  async lastSaved({ match, path }: Rules['host']['save']): Promise<Json> {
    const all: unknown[] = JSON.parse(await this.page.evaluate("JSON.stringify(window.__ctbHost?.all ?? [])"));
    const last = all.findLast((message) => carries(message, match));
    return last === undefined ? null : (Reflect.get(Object(last), path) ?? null);
  }

  async send(message: Message): Promise<void> {
    await this.page.evaluate(`__ctbHost.send([${JSON.stringify(message)}])`);
  }

  async forget(): Promise<void> {
    await this.page.evaluate('if (window.__ctbHost) __ctbHost.heard.length = 0');
    await this.frame.evaluate('__ctbPage.forget(); window.__ctbSound?.forget()');
  }

  hear(ms: number): Promise<HeardSound> {
    return hearSound(this.frame, ms);
  }

  /** Sort de chaque glissement relevé : vrai quand la page l'a gardé pour elle. */
  touches(): Promise<boolean[]> {
    return this.frame.evaluate('__ctbPage.touches()');
  }

  async hide(on: boolean): Promise<void> {
    for (const frame of this.page.frames()) await frame.evaluate(`__ctbPage.hide(${on})`);
  }

  settle(): Promise<{ capped: boolean }> {
    return settleRendering(this.page, settleTimeoutMs);
  }

  /** Pose un doigt, ou glisse celui qui est posé ; les autres restent. */
  async finger(id: number, x: number, y: number): Promise<void> {
    const type = this.fingers.has(id) ? 'touchMove' : 'touchStart';
    this.fingers.set(id, { x, y });
    await this.dispatch(type, [...this.fingers]);
  }

  /** Lève un doigt : une fin de contact ne nomme que les doigts levés. */
  async lift(id: number): Promise<void> {
    const at = this.fingers.get(id);
    if (!at) throw new BenchError(`doigt ${id} non posé`);
    this.fingers.delete(id);
    await this.dispatch('touchEnd', [[id, at]]);
  }

  fingerAt(id: number): { x: number; y: number } | undefined {
    return this.fingers.get(id);
  }

  private async dispatch(type: 'touchStart' | 'touchMove' | 'touchEnd', fingers: [number, { x: number; y: number }][]): Promise<void> {
    const [cdp] = this.sessions;
    await cdp?.send('Input.dispatchTouchEvent', { type, touchPoints: fingers.map(([id, at]) => ({ id, ...at })) });
  }

  async picture(style?: string): Promise<Picture> {
    return pixelsOfPng(this.page, await this.page.screenshot({ style }));
  }

  /** Page vue par le moteur d'affichage : la fenêtre change de taille, le jeu est mesuré dans son cadre. */
  surface(): DisplaySurface {
    return {
      viewport: () => this.size,
      resize: (width, height) => this.page.setViewportSize({ width, height }),
      evaluate: async (read, arg) => {
        const answer = await this.frame.evaluate(`(async () => JSON.stringify(await (${read.toString()})(${JSON.stringify(arg ?? null)})))()`);
        return typeof answer === 'string' ? JSON.parse(answer) : undefined;
      },
      screenshot: () => Promise.resolve({ jpeg: new Uint8Array(), width: 0, height: 0 }),
      settle: () => this.settle(),
      touch: async (on) => {
        for (const session of this.sessions) await emulateTouch(session, on);
      },
    };
  }
}
