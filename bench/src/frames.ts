import type { Frame, Locator, Page } from './browser.ts';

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
