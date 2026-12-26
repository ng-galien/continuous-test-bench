import crypto from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { test, type Browser, type Frame, type Locator, type Page, type Request } from '@playwright/test';

// <cadres>
/**
 * Cadres d'une page : arbre d'accessibilité avec le contenu des iframes imbriqué à leur place, et cible d'une action
 * cherchée dans la page et tous ses cadres. La projection Playwright (bin/browser-projection-runtime.ts) en porte une copie
 * à l'identique entre ses marques « cadres » ; bench/test/frames.test.ts vérifie leur égalité.
 */

/** Profondeur des cadres lus et parcourus : la page (0), ses iframes (1), et ainsi de suite jusqu'à 3 niveaux. */
export const frameDepth = 3;

/** Cadre désigné par l'auteur d'un pas : titre ou nom de l'iframe, ou rang (0 : la page, puis les iframes dans l'ordre du document). */
export type FrameDesignation = string | number;

export type FrameEntry = { frame: Frame; rank: number; title: string; name: string; inTree: boolean };

const iframeLine = /^(\s*)- iframe$/;

/** Iframes directes d'un cadre, dans l'ordre du document ; `inTree` : présente dans l'arbre d'accessibilité. */
async function childFrames(frame: Frame): Promise<Omit<FrameEntry, 'rank'>[]> {
  const handles = await frame.locator('iframe, frame').elementHandles().catch(() => []);
  const out: Omit<FrameEntry, 'rank'>[] = [];
  for (const handle of handles) {
    const child = await handle.contentFrame().catch(() => null);
    const info = await handle
      .evaluate((node) => {
        const el = node as Element;
        return { title: el.getAttribute('title') ?? '', name: el.getAttribute('name') ?? '', inTree: el.checkVisibility() && !el.closest('[aria-hidden="true"]') };
      })
      .catch(() => null);
    await handle.dispose().catch(() => {});
    if (child && info) out.push({ frame: child, ...info });
  }
  return out;
}

/** Cadres de la page, en profondeur d'abord dans l'ordre du document : la page au rang 0, puis chaque iframe. */
export async function framesInOrder(page: Page): Promise<FrameEntry[]> {
  const out: FrameEntry[] = [{ frame: page.mainFrame(), rank: 0, title: '', name: '', inTree: true }];
  const walk = async (frame: Frame, depth: number) => {
    if (depth >= frameDepth) return;
    for (const child of await childFrames(frame)) {
      out.push({ ...child, rank: out.length });
      await walk(child.frame, depth + 1);
    }
  };
  await walk(page.mainFrame(), 0);
  return out;
}

/** Arbre d'accessibilité du corps d'un cadre ; chaque ligne `- iframe` reçoit le contenu de son cadre, indenté dessous. */
export async function frameAria(frame: Frame, timeout: number, depth = 0): Promise<string[]> {
  const lines = (await frame.locator('body').ariaSnapshot({ timeout })).split('\n').filter((line) => line.trim());
  if (depth >= frameDepth || !lines.some((line) => iframeLine.test(line))) return lines;
  const children = (await childFrames(frame)).filter((child) => child.inTree);
  const out: string[] = [];
  let next = 0;
  for (const line of lines) {
    const match = iframeLine.exec(line);
    if (!match) {
      out.push(line);
      continue;
    }
    const child = children[next++];
    const inner = child ? await frameAria(child.frame, timeout, depth + 1).catch(() => []) : [];
    if (inner.length) out.push(`${match[1]}- iframe:`, ...inner.map((l) => `${match[1]}  ${l}`));
    else out.push(line);
  }
  return out;
}

function frameLabel(entry: FrameEntry): string {
  if (entry.rank === 0) return 'page (rang 0)';
  const named = entry.title ? ` « ${entry.title} »` : entry.name ? ` nommé « ${entry.name} »` : '';
  return `cadre${named} (rang ${entry.rank})`;
}

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Cible d'une action : sans désignation, cherchée dans la page et tous ses cadres ; présente dans un seul cadre, elle y est
 * prise ; présente dans plusieurs, refusée avec la liste des cadres. Une page sans iframe garde l'attente de Playwright.
 * Rend le localisateur et le temps restant pour l'action.
 */
export async function locate(page: Page, target: (root: Frame) => Locator, frame: FrameDesignation | undefined, timeout: number): Promise<{ locator: Locator; timeout: number }> {
  const deadline = Date.now() + timeout;
  for (;;) {
    const frames = await framesInOrder(page);
    if (frame === undefined && frames.length === 1) return { locator: target(page.mainFrame()), timeout: Math.max(1, deadline - Date.now()) };
    const candidates = frame === undefined
      ? frames
      : typeof frame === 'number'
        ? frames.filter((f) => f.rank === frame)
        : frames.filter((f) => f.rank > 0 && (f.title === frame || f.name === frame));
    if (typeof frame === 'string' && candidates.length > 1) {
      throw new Error(`cadre « ${frame} » ambigu : ${candidates.map(frameLabel).join(', ')} ; désignez-le par son rang ("frame": ${candidates[0]!.rank})`);
    }
    const found: FrameEntry[] = [];
    for (const entry of candidates) if (await target(entry.frame).count().catch(() => 0)) found.push(entry);
    if (found.length === 1) return { locator: target(found[0]!.frame), timeout: Math.max(1, deadline - Date.now()) };
    if (found.length > 1) {
      throw new Error(`cible présente dans plusieurs cadres : ${found.map(frameLabel).join(', ')} ; précisez le cadre par "frame" (titre, nom ou rang)`);
    }
    if (Date.now() >= deadline) {
      if (frame !== undefined && !candidates.length) throw new Error(`aucun cadre ${typeof frame === 'number' ? `de rang ${frame}` : `« ${frame} »`} après ${timeout} ms ; cadres : ${frames.map(frameLabel).join(', ')}`);
      throw new Error(`cible introuvable après ${timeout} ms dans ${candidates.length === 1 ? frameLabel(candidates[0]!) : `la page et ses cadres (${frames.map(frameLabel).join(', ')})`}`);
    }
    await pause(Math.min(100, Math.max(0, deadline - Date.now())));
  }
}

/** Appui maintenu : pointeur posé au centre de la cible, enfoncé pendant `ms` (temps écoulé par `elapse`), puis relâché. */
export async function hold(page: Page, target: Locator, ms: number, timeout: number, elapse: (ms: number) => Promise<unknown> = pause): Promise<void> {
  await target.hover({ timeout });
  await page.mouse.down();
  await elapse(ms);
  await page.mouse.up();
}

/** Attente de rendu : animations et transitions de durée finie attendues ; `capped` quand le plafond a été atteint. */
export type Rendered = { animations: number; capped: boolean };

/**
 * Attend, au plus `timeout`, que la page et ses cadres aient joué les tâches déjà en file (minuterie nulle, image suivante)
 * puis fini leurs animations et transitions de durée finie, celles des racines d'ombre ouvertes comprises, et celles
 * qu'elles enchaînent : un panneau qui s'ouvre n'est pas mesuré à mi-course, et une requête lancée par ces tâches est
 * partie avant le retour. Une animation infinie (indicateur de chargement) n'est pas attendue. Un cadre que Chromium ne
 * peint pas (caché, hors de l'écran et d'une autre origine) ne rend pas d'image : passé `unpaintedMs`, il n'a ni rendu
 * ni animation à attendre.
 */
export async function settleRendering(page: Page, timeout: number): Promise<Rendered> {
  const unpaintedMs = 50;
  // Une page à l'horloge tenue par le banc garde ses minuteries d'origine dans __ctbClock.
  const drain = `(({ setTimeout, requestAnimationFrame }) => new Promise((done) => setTimeout(() => {
    const finite = () => {
      const roots = [document];
      for (let i = 0; i < roots.length; i++) for (const el of roots[i].querySelectorAll('*')) if (el.shadowRoot) roots.push(el.shadowRoot);
      return roots.flatMap((root) => root.getAnimations()).filter((a) => a.playState === 'running' && Number.isFinite(a.effect ? a.effect.getComputedTiming().endTime : Infinity));
    };
    let next = false;
    let waited = 0;
    const round = () => {
      const running = finite();
      if (!running.length) return done(waited);
      waited += running.length;
      Promise.all(running.map((a) => a.finished.catch(() => {}))).then(() => requestAnimationFrame(() => setTimeout(round, 0)));
    };
    const after = (painted) => {
      if (next) return;
      next = true;
      setTimeout(() => (painted ? round() : done(0)), 0);
    };
    requestAnimationFrame(() => after(true));
    setTimeout(() => after(false), ${unpaintedMs});
  }, 0)))(window.__ctbClock?.native ?? window)`;
  let capped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const cap = new Promise<number>((resolve) => {
    timer = setTimeout(() => {
      capped = true;
      resolve(0);
    }, timeout);
  });
  try {
    const counts = await Promise.all(page.frames().map((frame) => Promise.race([frame.evaluate(drain).then((n) => Number(n) || 0, () => 0), cap])));
    return { animations: counts.reduce((a, b) => a + b, 0), capped };
  } finally {
    clearTimeout(timer);
  }
}
// </cadres>

type Measure = 'url' | 'aria' | 'text' | 'network';
type Settings = {
  variables: Record<string, { kind: 'unique'; prefix: string }>;
  rules: { name: string; pattern: string; measures: string[] }[];
  screenWaitMs?: number;
  /** Scripts initiaux du projet, installés dans chaque page avant ses propres scripts, comme au banc. */
  initScripts?: string[];
};
type Observation = {
  url: string;
  aria: string[];
  text: string[];
  network: string[];
};
type Screen = Pick<Observation, 'url' | 'aria' | 'text'>;

export const browserOptions = {
  viewport: { width: 1100, height: 800 },
  locale: 'fr-FR',
  actionTimeout: 5000,
  navigationTimeout: 5000,
  trace: 'off',
  screenshot: 'off',
  video: 'off',
} as const;

/** Adresse que la page fabrique, tirée au hasard à chaque ouverture : ni comparée ni attendue, comme au banc (src/compare.ts). */
const blobAddress = /blob:(?:https?:\/\/[^/\s"]+|null)\/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/gi;
const defaultScreenWaitMs = 5000;
const screenPollMs = 100;

function compare(actual: unknown, expected: unknown, label: string) {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) throw new Error(label);
}

function sameScreen(actual: Screen, expected: Screen) {
  return (
    JSON.stringify(actual.url) === JSON.stringify(expected.url) &&
    JSON.stringify(actual.aria) === JSON.stringify(expected.aria) &&
    JSON.stringify(actual.text) === JSON.stringify(expected.text)
  );
}

async function runStep(title: string, body: () => Promise<void>) {
  try {
    test.info();
  } catch {
    return body();
  }
  return test.step(title, body);
}

export async function browserProjection(page: Page, browser: Browser, settings: Settings) {
  const variables = Object.fromEntries(Object.entries(settings.variables).map(([name, spec]) => [name, spec.prefix + '-' + crypto.randomBytes(6).toString('hex')]));
  // Comme au banc : un pas du parcours ne remplace que ${variable}, une action de connexion que {{ secret }}.
  const value = (text: string) => text.replace(/\$\{(\w+)\}/g, (match, name: string) => variables[name] ?? match);
  const secret = (text: string) => text.replace(/\{\{\s*([A-Za-z0-9_]+)\s*\}\}/g, (_match, name: string) => {
    const resolved = process.env['CTB_SECRET_' + name];
    if (!resolved) throw new Error('Secret requis · ' + name);
    return resolved;
  });
  const masked = (text: string, measure: Measure) => {
    text = text.replace(blobAddress, '⟨blob⟩');
    for (const [name, generated] of Object.entries(variables)) text = text.split(generated).join('$' + '{' + name + '}');
    for (const rule of settings.rules) {
      if (rule.measures.includes(measure)) text = text.replace(new RegExp(rule.pattern, 'g'), '⟨' + rule.name + '⟩');
    }
    return text;
  };

  const urls: string[] = [];
  let requests = new Map<Request, { status?: number; done: boolean }>();
  let errors = 0;
  let activity = 0;
  page.on('request', (request) => {
    requests.set(request, { done: false });
    activity = Date.now();
  });
  page.on('response', (response) => {
    const entry = requests.get(response.request());
    if (entry) entry.status = response.status();
  });
  const done = (request: Request) => {
    const entry = requests.get(request);
    if (entry) entry.done = true;
    activity = Date.now();
  };
  page.on('requestfinished', done);
  page.on('requestfailed', done);
  page.on('pageerror', () => errors++);
  page.on('console', (message) => {
    if (message.type() === 'error' && !message.text().startsWith('Failed to load resource')) errors++;
  });
  for (const content of settings.initScripts ?? []) await page.context().addInitScript({ content });
  // Comme l'interception de requêtes du banc, la route désactive le cache HTTP.
  await page.route('**/*', (route) => route.continue());

  const screenWaitMs = settings.screenWaitMs ?? defaultScreenWaitMs;

  async function settle() {
    const deadline = Date.now() + 5000;
    await page.waitForLoadState('load', { timeout: 5000 }).catch(() => {});
    const endOfAction = Date.now();
    for (;;) {
      while (Date.now() - Math.max(activity, endOfAction) < 60 || [...requests.values()].some((entry) => !entry.done)) {
        if (Date.now() >= deadline) throw new Error('Réseau encore actif.');
        await sleep(15);
      }
      // Comme au banc : tâches en file et animations de la page finies, sans requête partie entre-temps.
      const before = activity;
      await settleRendering(page, Math.min(2000, Math.max(0, deadline - Date.now())));
      if (activity === before && ![...requests.values()].some((entry) => !entry.done)) return;
    }
  }

  async function measureScreen() {
    const body = page.locator('body');
    const aria = await frameAria(page.mainFrame(), 3000);
    const text = (await body.innerText({ timeout: 3000 })).split('\n').map((line) => line.trim()).filter(Boolean);
    const url = page.url();
    return {
      rawUrl: url,
      url: masked(url, 'url'),
      aria: aria.map((line) => masked(line, 'aria')),
      text: text.map((line) => masked(line, 'text')),
    };
  }

  // Comme `awaitScreen` au banc : attend jusqu'à `screenWaitMs` qu'un rendu différé atteigne l'écran attendu.
  async function awaitScreen(expected: Screen) {
    const deadline = Date.now() + screenWaitMs;
    for (;;) {
      try {
        const screen = await measureScreen();
        if (sameScreen(screen, expected) || Date.now() >= deadline) return screen;
      } catch (error) {
        if (Date.now() >= deadline) throw error;
      }
      await sleep(Math.min(screenPollMs, Math.max(0, deadline - Date.now())));
      await settle();
    }
  }

  async function login(perform: (page: Page) => Promise<void>) {
    await runStep('Connexion du compte', async () => {
      const context = await browser.newContext({ viewport: browserOptions.viewport, locale: browserOptions.locale });
      for (const content of settings.initScripts ?? []) await context.addInitScript({ content });
      try {
        const signIn = await context.newPage();
        signIn.setDefaultTimeout(browserOptions.actionTimeout);
        signIn.setDefaultNavigationTimeout(browserOptions.navigationTimeout);
        await perform(signIn);
        const cookies = await context.cookies();
        if (!cookies.length) throw new Error('Connexion refusée');
        await page.context().addCookies(cookies);
      } catch (error) {
        throw new Error('Connexion du compte · ' + (error instanceof Error && error.message.startsWith('Secret requis · ') ? error.message : 'connexion en échec.'));
      } finally {
        await context.close();
      }
    });
  }

  async function step(ordinal: number, perform: () => Promise<unknown>, expected: Observation) {
    await runStep('Pas ' + ordinal, async () => {
      requests = new Map();
      errors = 0;
      activity = Date.now();
      try {
        await perform();
        await page.waitForLoadState('load', { timeout: 5000 });
      } catch {
        throw new Error('Pas ' + ordinal + ' · Geste en échec.');
      }
      try {
        await settle();
        const screen = await awaitScreen(expected);
        const network = [...requests].filter(([request]) => !request.url().startsWith('blob:')).map(([request, entry]) => {
          if (entry.status === undefined) throw new Error('Requête sans réponse.');
          const target = new URL(request.url());
          return request.method() + ' ' + masked(target.pathname + target.search, 'network') + ' → ' + entry.status;
        });
        compare(screen.url, expected.url, 'Adresse différente.');
        compare(screen.aria, expected.aria, 'Arbre d’accessibilité différent.');
        compare(screen.text, expected.text, 'Texte affiché différent.');
        compare(network.sort(), expected.network, 'Requêtes différentes.');
        compare(errors, 0, 'Erreur de navigateur.');
        urls.push(screen.rawUrl);
      } catch (error) {
        // Aucun contenu de la page ni argument d'action dans un rapport d'échec.
        const messages = new Set(['Réseau encore actif.', 'Requête sans réponse.', 'Adresse différente.', 'Arbre d’accessibilité différent.', 'Texte affiché différent.', 'Requêtes différentes.', 'Erreur de navigateur.']);
        throw new Error('Pas ' + ordinal + ' · ' + (error instanceof Error && messages.has(error.message) ? error.message : 'Observation en échec.'));
      }
    });
  }
  /** Cible d'un geste, cherchée comme au banc dans la page et ses cadres. */
  const inFrames = (on: Page, build: (root: Frame) => Locator, frame?: FrameDesignation) => locate(on, build, frame, browserOptions.actionTimeout).then((found) => found.locator);
  /** Appui maintenu sur une cible, comme au banc. */
  const holdOn = (on: Page, target: Locator, ms: number) => hold(on, target, ms, browserOptions.actionTimeout);
  return { value, secret, login, step, inFrames, hold: holdOn, visited: (ordinal: number) => urls[ordinal - 1] };
}
