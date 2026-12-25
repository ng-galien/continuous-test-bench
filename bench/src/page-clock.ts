import type { Page } from './browser.ts';

/**
 * Horloge d'une page tenue par le banc : images demandées, minuteries, `performance.now` et `Date` n'avancent que lorsque
 * le banc fait tourner la page, par images de durée fixe. Entre deux avances la page est immobile, quelle que soit la
 * durée de la mesure. Animations CSS, vidéos, son et Workers gardent l'horloge du navigateur.
 */

/** Images par seconde de l'horloge tenue. */
export const clockRate = 60;

type NativeTimers = Pick<Window, 'requestAnimationFrame' | 'cancelAnimationFrame' | 'setTimeout' | 'clearTimeout' | 'setInterval' | 'clearInterval'>;
type HeldClock = { native: NativeTimers; advance: (frames: number) => Promise<void> };
declare global {
  interface Window {
    __ctbClock?: HeldClock;
  }
}

/** Posée dans chaque document avant ses scripts ; s'exécute seule dans la page. */
function holdClock(rate: number): void {
  const native: NativeTimers = {
    requestAnimationFrame: window.requestAnimationFrame.bind(window),
    cancelAnimationFrame: window.cancelAnimationFrame.bind(window),
    setTimeout: window.setTimeout.bind(window),
    clearTimeout: window.clearTimeout.bind(window),
    setInterval: window.setInterval.bind(window),
    clearInterval: window.clearInterval.bind(window),
  };
  const NativeDate = Date;
  const origin = NativeDate.now();
  const frameMs = 1000 / rate;
  /** Une lecture de l'heure l'avance de 5 µs : une boucle qui attend une heure se termine, à la même lecture à chaque exécution. */
  const readMs = 0.005;
  let now = 0;
  const read = () => (now += readMs);
  type Timer = { at: number; run: () => void; every: number };
  const timers = new Map<number, Timer>();
  const images = new Map<number, FrameRequestCallback>();
  let ids = 0;

  const later = (every: boolean) => (handler: TimerHandler, delay = 0, ...args: unknown[]): number => {
    const wait = Math.max(1, Number(delay) || 0);
    const run = typeof handler === 'function' ? () => void handler(...args) : () => void new Function(handler)();
    timers.set(++ids, { at: now + wait, run, every: every ? wait : 0 });
    return ids;
  };
  const drop = (id?: number) => void timers.delete(Number(id));
  Object.assign(window, {
    setTimeout: later(false),
    setInterval: later(true),
    clearTimeout: drop,
    clearInterval: drop,
    requestAnimationFrame: (draw: FrameRequestCallback) => (images.set(++ids, draw), ids),
    cancelAnimationFrame: (id: number) => void images.delete(id),
  });
  Object.defineProperty(Performance.prototype, 'now', { configurable: true, writable: true, value: read });
  Object.defineProperty(Event.prototype, 'timeStamp', { configurable: true, get: () => now });
  const wall = () => Math.floor(origin + read());
  const HeldDate: DateConstructor = new Proxy(NativeDate, {
    construct: (target, args, called): object => Reflect.construct(target, args.length ? args : [wall()], called === HeldDate ? target : called),
    apply: (target) => new target(wall()).toString(),
    get: (target, key) => (key === 'now' ? wall : Reflect.get(target, key)),
  });
  NativeDate.prototype.constructor = HeldDate;
  window.Date = HeldDate;

  const guarded = (run: () => void) => {
    try {
      run();
    } catch (error) {
      reportError(error);
    }
  };
  // Une minuterie est une tâche : les promesses qu'elle résout passent avant la suivante.
  const channel = new MessageChannel();
  const turns: (() => void)[] = [];
  channel.port1.onmessage = () => turns.shift()?.();
  const turn = () => new Promise<void>((done) => {
    turns.push(done);
    channel.port2.postMessage(0);
  });
  /** Image du navigateur ; une page qu'il ne peint pas avance quand même. */
  const painted = () => new Promise<void>((done) => {
    const spare = native.setTimeout(done, 250);
    native.requestAnimationFrame(() => {
      native.clearTimeout(spare);
      done();
    });
  });
  const frame = async () => {
    const end = Math.max(now, (Math.floor(now / frameMs + 1e-6) + 1) * frameMs);
    for (;;) {
      let next: [number, Timer] | undefined;
      for (const entry of timers) if (entry[1].at <= end && (!next || entry[1].at < next[1].at)) next = entry;
      if (!next) break;
      const [id, timer] = next;
      now = Math.max(now, timer.at);
      if (timer.every) timer.at = now + timer.every;
      else timers.delete(id);
      guarded(timer.run);
      await turn();
    }
    await painted();
    now = Math.max(now, end);
    const time = now;
    const asked = [...images];
    for (const [id, draw] of asked) if (images.delete(id)) guarded(() => draw(time));
    await turn();
  };
  let running: Promise<void> = Promise.resolve();
  window.__ctbClock = {
    native,
    advance: (frames) =>
      (running = running.then(async () => {
        for (let i = 0; i < frames; i++) await frame();
      })),
  };
}

export const clockScript = `(${holdClock.toString()})(${clockRate});`;

/** Conduite de l'horloge d'une page : le temps joué est compté en ms de la page. */
export class PageClock {
  private page: Page;
  /** Temps joué depuis l'ouverture de la page, navigations comprises. */
  played = 0;

  constructor(page: Page) {
    this.page = page;
  }

  /** Fait tourner la page et ses cadres pendant `ms` de leur temps, puis les arrête. */
  async run(ms: number): Promise<void> {
    const frames = Math.max(1, Math.round((ms * clockRate) / 1000));
    this.played += Math.round((frames * 1000) / clockRate);
    // Un document remplacé pendant l'avance n'en rend pas la fin.
    await Promise.all(this.page.frames().map((frame) => frame.evaluate(`window.__ctbClock?.advance(${frames})`).catch(() => {})));
  }

  /** Joue un geste page arrêtée ; un geste qui attend la page (cible pas encore là) la fait tourner jusqu'à sa fin. */
  async during<T>(gesture: Promise<T>, graceMs = 1000): Promise<T> {
    let over = false;
    const ended = gesture.then(() => {}, () => {}).then(() => void (over = true));
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([ended, new Promise((done) => (timer = setTimeout(done, graceMs)))]);
    clearTimeout(timer);
    while (!over) {
      await this.run(100);
      // Le geste fini pendant cette avance a le temps de le dire avant la suivante.
      await Promise.race([ended, new Promise((done) => setTimeout(done, 20))]);
    }
    return gesture;
  }
}
