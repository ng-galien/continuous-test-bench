import type { Browser } from '../browser.ts';
import { BenchError } from '../common.ts';
import { HostedPage, type Json, type PageFault } from './hosted.ts';
import { isWhole, pageText, readMeasure, readWhole, type Reading, type Stage } from './measures.ts';
import { within } from './pixels.ts';
import { readWords } from './reading.ts';
import { boundsText, valueText } from './report.ts';
import type { CheckResult, RuleResult } from './rules-report.ts';
import { ruleResult } from './rules-report.ts';
import { excused, refName, scenesToPlay, type Check, type GameFiles, type Ref, type Rule, type Scene, type Step } from './rules.ts';

/** Joue les scènes d'un référentiel commun sur la page d'un jeu et prend chaque mesure à la fin de sa scène. */

const tapTimeoutMs = 5_000;
const pollMs = 100;

const firstLine = (error: unknown): string => (error instanceof Error ? (error.message.split('\n')[0] ?? '') : String(error));

type Asked = { files: GameFiles; url: string; entries: readonly Rule[]; told: (scene: string) => void; pictured?: (scene: string, png: Buffer) => void };

class Player {
  readonly faults: PageFault[] = [];
  private readonly words = new Map<string, readonly string[]>();
  private readonly notes = new Map<string, number>();
  private readonly saved = new Map<string, Json>();
  private readonly failures = new Map<string, string>();
  private open: { hosted: HostedPage; root: string } | undefined;
  private readonly browser: Browser;
  private readonly files: GameFiles;
  private readonly url: string;

  constructor(browser: Browser, files: GameFiles, url: string) {
    this.browser = browser;
    this.files = files;
    this.url = url;
  }

  private readonly selector = (target: Ref): string => {
    const base = { ...this.files.rules.elements, ...this.files.game.elements }[refName(target)] ?? '';
    return typeof target === 'string' ? base : `:is(${base})${target.with}`;
  };

  private stage(hosted: HostedPage): Stage {
    return { hosted, selector: this.selector, display: this.files.display, notes: this.notes, words: this.words };
  }

  async close(): Promise<void> {
    await this.open?.hosted.close();
    this.open = undefined;
  }

  /** Joue une scène ; rend la raison de son échec, ou un texte vide. */
  async play(id: string, scene: Scene): Promise<string> {
    const before = scene.after && this.failures.get(scene.after);
    const reason = before ? `scène ${scene.after} non établie : ${before}` : await this.perform(id, scene).then(() => '', firstLine);
    if (reason) this.failures.set(id, reason);
    return reason;
  }

  private async perform(id: string, scene: Scene): Promise<void> {
    if (!scene.after) await this.start(id, scene);
    const hosted = this.current();
    for (const [i, step] of scene.steps.entries()) {
      try {
        await this.step(hosted, step);
      } catch (error) {
        throw new BenchError(`commande ${i + 1}, ${Object.keys(step)[0]} : ${firstLine(error)}`);
      }
    }
    await hosted.settle();
    this.words.set(id, await hosted.frame.evaluate(readWords));
    this.saved.set(id, await hosted.lastSaved(this.files.rules.host.save));
  }

  private async start(id: string, scene: Scene): Promise<void> {
    await this.close();
    const { rules, game } = this.files;
    const screen = scene.screen && rules.screens[scene.screen];
    if (!screen) throw new BenchError(`écran inconnu : ${scene.screen}`);
    const url = new URL(this.url);
    for (const [key, value] of Object.entries(scene.query ?? {})) url.searchParams.set(key, value);
    const opening = {
      url: url.href,
      screen,
      saved: scene.saved ? this.stateFor(scene.saved, game.states ?? {}) : null,
      reducedMotion: scene.reducedMotion ?? false,
      safeArea: scene.safeArea ?? 0,
      ...(scene.framed === false ? {} : { host: rules.host }),
    };
    this.open = { hosted: await HostedPage.open(this.browser, opening, (fault) => this.faults.push({ ...fault, text: `${fault.text} (${id})` })), root: id };
  }

  private stateFor(wanted: NonNullable<Scene['saved']>, states: Record<string, Json>): Json {
    if ('state' in wanted) return states[wanted.state] ?? null;
    const state = this.saved.get(wanted.scene) ?? null;
    if (state === null) throw new BenchError(`aucune sauvegarde reçue pendant la scène ${wanted.scene}`);
    return state;
  }

  private current(): HostedPage {
    if (!this.open) throw new BenchError('aucune page ouverte');
    return this.open.hosted;
  }

  async measure(asked: Exclude<Check['measure'], { kind: 'faults' | 'weight' | 'source' }>): Promise<Reading> {
    return readMeasure(this.stage(this.current()), asked);
  }

  async picture(): Promise<Buffer> {
    return this.current().page.screenshot({ scale: 'css' });
  }

  private async step(hosted: HostedPage, step: Step): Promise<void> {
    const { page, frame } = hosted;
    if ('do' in step) {
      for (const inner of { ...this.files.rules.moves, ...this.files.game.moves }[step.do] ?? []) await this.step(hosted, inner);
    } else if ('tap' in step) {
      const target = frame.locator(this.selector(step.tap)).filter({ visible: true }).first();
      await (hosted.screen.touch ? target.tap({ timeout: tapTimeoutMs }) : target.click({ timeout: tapTimeoutMs }));
    } else if ('down' in step) {
      for (const key of step.down) await page.keyboard.down(key);
    } else if ('up' in step) {
      for (const key of step.up) await page.keyboard.up(key);
    } else if ('finger' in step) {
      const at = await this.place(hosted, step.at);
      await hosted.finger(step.finger, at.x, at.y);
    } else if ('lift' in step) await hosted.lift(step.lift);
    else if ('run' in step) await page.waitForTimeout(step.run);
    else if ('until' in step) await this.await(hosted, step);
    else if ('send' in step) await hosted.send(step.send);
    else if ('resize' in step) {
      await page.setViewportSize({ width: step.resize[0], height: step.resize[1] });
      await hosted.settle();
    } else if ('hidden' in step) await hosted.hide(step.hidden);
    else if ('note' in step) this.notes.set(step.note, (await readMeasure(this.stage(hosted), { kind: 'number', target: step.of })).value);
    else if ('call' in step) {
      const owner = step.call.split('.').slice(0, -1).join('.') || 'window';
      await frame.evaluate(`(async () => { await ${step.call}.call(${owner}, ...${JSON.stringify(step.with ?? [])}); })()`);
    } else await hosted.forget();
  }

  private async place(hosted: HostedPage, at: Extract<Step, { finger: number }>['at']): Promise<{ x: number; y: number }> {
    if (Array.isArray(at)) return { x: at[0] * hosted.size.width, y: at[1] * hosted.size.height };
    const box = await hosted.frame.locator(this.selector(at.on)).filter({ visible: true }).first().boundingBox({ timeout: tapTimeoutMs });
    if (!box) throw new BenchError(`élément sans place : ${this.selector(at.on)}`);
    return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  }

  /** Attend qu'une mesure entre dans ses bornes. */
  private async await(hosted: HostedPage, { until, expected, within: cap }: Extract<Step, { until: object }>): Promise<void> {
    if (isWhole(until)) throw new BenchError(`la mesure ${until.kind} ne s'attend pas`);
    const deadline = Date.now() + cap;
    for (;;) {
      const seen = await readMeasure(this.stage(hosted), until).then(({ value }) => ({ value, said: valueText(value) }), (error) => ({ value: NaN, said: firstLine(error) }));
      if (within(seen.value, expected)) return;
      if (Date.now() > deadline) throw new BenchError(`${until.kind}${'target' in until ? ` ${refName(until.target)}` : ''} : ${seen.said}, attendu ${boundsText(expected)} après ${cap} ms`);
      await hosted.page.waitForTimeout(pollMs);
    }
  }
}

const judged = ({ label, scene, expected }: Check, reading: Reading): CheckResult => ({
  label,
  ...(scene ? { scene } : {}),
  verdict: within(reading.value, expected) ? 'respected' : 'broken',
  value: reading.value,
  expected,
  ...(reading.detail ? { detail: reading.detail } : {}),
});
const unproven = ({ label, scene, expected }: Check, reason: string): CheckResult => ({ label, ...(scene ? { scene } : {}), verdict: 'unproven', expected, detail: reason });

/** Verdict de chaque règle ; une règle sans objet pour ce jeu ne joue aucune scène. */
export async function playRules(browser: Browser, { files, url, entries, told, pictured }: Asked): Promise<RuleResult[]> {
  const { game, rules, pageFile } = files;
  const checks = entries.filter((entry) => !excused(entry, game)).flatMap((entry) => ('checks' in entry ? entry.checks : []));
  const results = new Map<Check, CheckResult>();
  const player = new Player(browser, files, url);
  const missed: string[] = [];
  let established = 0;
  try {
    for (const id of scenesToPlay(rules, game, checks)) {
      const scene = rules.scenes[id];
      if (!scene) continue;
      told(id);
      const failure = await player.play(id, scene);
      if (failure) missed.push(`${id} : ${failure}`);
      else established++;
      if (pictured) await player.picture().then((png) => pictured(id, png), () => {});
      for (const check of checks) {
        if (check.scene !== id || isWhole(check.measure)) continue;
        results.set(check, failure ? unproven(check, failure) : await player.measure(check.measure).then((reading) => judged(check, reading), (error) => unproven(check, firstLine(error))));
      }
    }
  } finally {
    await player.close();
  }
  for (const check of checks) {
    if (!isWhole(check.measure)) continue;
    const result = judged(check, readWhole(check.measure, player.faults, await pageText(url, pageFile)));
    const unseen = check.measure.kind !== 'faults' ? '' : missed.length ? `scène non établie, ${missed[0]}` : established ? '' : 'aucune scène jouée';
    results.set(check, unseen && result.verdict === 'respected' ? unproven(check, unseen) : result);
  }
  return entries.map((entry) => ruleResult(entry, excused(entry, game), ('checks' in entry ? entry.checks : []).flatMap((check) => results.get(check) ?? [])));
}
