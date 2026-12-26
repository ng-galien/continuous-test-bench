import type pg from 'pg';
import type { Browser, BrowserContext, CDPSession, Frame, Locator, Page, Request, Response, WebSocketRoute } from 'playwright';
import { actionTimeoutAfterCauseMs as actionTimeoutAfterCauseSetting, doubledResponses, browserMinWaitMs, browserQuietMs, browserRenderingWaitMs, browserScreenWaitMs, drawsOnGpu, headlessSessions, traceLateMs, loadDisplay, stateCalls, waitLimitMs, type Contract, type Rules } from './config.ts';
import { mask, signature, type Measures, type NetworkEntry, type SettleTime, type Variables } from './compare.ts';
import { livingRule, withoutLiving } from './living.ts';
import type { V8Script } from './coverage.ts';
import type { ScriptWithSource, ServerCoverage, TakenCoverage } from './inspector.ts';
import type { Runner, StepOptions, StepResult } from './driver.ts';
import type { StepCoverage } from './coverage.ts';
import type { StateCall } from './settings/states.ts';
import { insertSpans, type SpanRow } from './otlp.ts';
import { urlToSource } from './sources.ts';
import { extractSourceMapUrl, inlineSourceMap } from './sourcemap.ts';
import {
  defaultSpanWaitMs,
  hasRemoteCoverageCollector,
  hex,
  mapCoverage,
  mergeStepCoverage,
  resolveRemoteCoverage,
  settleTrace,
  takeRemoteCoverage,
  trackTrace,
  waitForRemoteCoverage,
  waitForServerSpans,
} from './step-trace.ts';
import { frameAria, framesInOrder, hold, locate, settleRendering, type FrameDesignation } from './frames.ts';
import { displayMeasureRule, measureDisplay, type DisplayResult, type DisplaySurface } from './display/sweep.ts';
import type { DisplayConfig } from './display/config.ts';
import { correlate, rewrite, type IdPairs } from './ws-correlation.ts';
import { hrNs } from './clock.ts';
import { clockScript, PageClock } from './page-clock.ts';
import { revealBlocks } from './page-reveal.ts';
import { isDoubled, sceneReady, useDate, useDoubles } from './page-conditions.ts';
import { describeScreen, screenSchema, type Screen } from './screen-format.ts';
import { describePointer, describeWheel, playPointer, playWheel, pointerSchema, wheelSchema, type PointerGesture, type WheelGesture } from './pointer.ts';
import { describeScroll, playScroll, scrollSchema, type ScrollGesture } from './scroll-gesture.ts';
import { nearestTargets, nearestText, parseTargets, summaryRole, titleTargets, volatileName, type Target } from './targets.ts';
import type { SiteSettings } from './settings/site.ts';
import { isSite, policyOf, SiteGuard, type SiteContract } from './site/guard.ts';
import { awaitVisit } from './site/pace.ts';
import { readVitals } from './site/vitals.ts';
import { describeUploads, readUploads, uploadDirOf, type UploadedFile } from './upload.ts';

/** Playwright, chargé au premier lancement d'un navigateur : un module qui importe ce pilote se charge sans lui. */
const chromiumOf = async () => (await import('playwright')).chromium;

/** Pilote de navigateur : Chromium par Playwright, seul module du banc qui l'importe. */

export type BrowserAction =
  | { goto: string }
  | { click: { role: string; name: string; frame?: FrameDesignation } & TargetPick }
  | { fill: { label: string; value: string; frame?: FrameDesignation } & TargetPick }
  | { select: { label: string; option: string; frame?: FrameDesignation } & TargetPick }
  | { press: { key: string; label?: string; frame?: FrameDesignation } }
  | { hover: { role: string; name: string; frame?: FrameDesignation } & TargetPick }
  | { hold: { role: string; name: string; ms: number; frame?: FrameDesignation } & TargetPick }
  | { upload: UploadTarget }
  | { reload: true }
  | { back: true }
  | { forward: true }
  | { revisit: number }
  | { state: string }
  | { viewport: Screen }
  | { pointer: PointerGesture }
  | { wheel: WheelGesture }
  | { scroll: ScrollGesture }
  | { double: string | null }
  | { date: string }
  | { wait: WaitFor };

/** Élément attendu : par rôle et nom exact, ou par texte affiché (contenu, sans tenir compte de la casse) ; cadre facultatif. */
export type WaitTarget = { role: string; name: string; frame?: FrameDesignation } | { text: string; frame?: FrameDesignation };
/**
 * Attente bornée d'un état : élément visible, élément disparu, requête répondue (méthode et chemin, statut facultatif) ;
 * les critères donnés sont tous attendus, au plus `maxMs` (10 s par défaut, plafonné au délai d'un pas).
 */
export type WaitFor = { visible?: WaitTarget; gone?: WaitTarget; request?: { method: string; path: string; status?: number }; maxMs?: number };
export const waitDefaultMs = 10000;

/**
 * Choix parmi plusieurs cibles de même nom : `within`, conteneur nommé (rôle et nom exact) qui contient la cible ;
 * `nth`, rang de la cible parmi celles de ce nom (1 : la première dans l'ordre du document).
 */
export type TargetPick = { within?: { role: string; name: string }; nth?: number };

/**
 * Dépôt de fichiers : `files`, chemins relatifs au dossier bench/ du projet ; cible désignée par `label` (le champ de
 * fichier par son nom accessible) ou par `role` et `name` (le bouton qui ouvre le sélecteur de fichiers).
 */
export type UploadTarget = { files: string[]; label?: string; role?: string; name?: string; frame?: FrameDesignation };

/** Cadre d'une action : titre ou nom de l'iframe, ou rang (0 : la page). */
const frameSchema = { oneOf: [{ type: 'string', minLength: 1 }, { type: 'integer', minimum: 0 }] } as const;

const pickSchema = {
  within: { type: 'object', required: ['role', 'name'], properties: { role: { type: 'string', minLength: 1 }, name: { type: 'string', minLength: 1 } }, additionalProperties: false },
  nth: { type: 'integer', minimum: 1 },
} as const;

const waitTargetSchema = {
  type: 'object',
  oneOf: [
    { required: ['role', 'name'], properties: { role: { type: 'string', minLength: 1 }, name: { type: 'string', minLength: 1 }, frame: frameSchema }, additionalProperties: false },
    { required: ['text'], properties: { text: { type: 'string', minLength: 1 }, frame: frameSchema }, additionalProperties: false },
  ],
} as const;

/** Durée d'un appui maintenu (`hold`), en ms. */
export const holdMinMs = 100;
export const holdMaxMs = 10000;

const namedTargetSchema = {
  type: 'object',
  required: ['role', 'name'],
  properties: { role: { type: 'string', minLength: 1 }, name: { type: 'string', minLength: 1 }, frame: frameSchema, ...pickSchema },
  additionalProperties: false,
} as const;

export const browserActionSchema = {
  type: 'object',
  oneOf: [
    { required: ['goto'], properties: { goto: { type: 'string', pattern: '^/' } }, additionalProperties: false },
    { required: ['click'], properties: { click: namedTargetSchema }, additionalProperties: false },
    { required: ['hover'], properties: { hover: namedTargetSchema }, additionalProperties: false },
    {
      required: ['fill'],
      properties: {
        fill: {
          type: 'object',
          required: ['label', 'value'],
          properties: { label: { type: 'string', minLength: 1 }, value: { type: 'string' }, frame: frameSchema, ...pickSchema },
          additionalProperties: false,
        },
      },
      additionalProperties: false,
    },
    {
      required: ['select'],
      properties: {
        select: {
          type: 'object',
          required: ['label', 'option'],
          properties: { label: { type: 'string', minLength: 1 }, option: { type: 'string' }, frame: frameSchema, ...pickSchema },
          additionalProperties: false,
        },
      },
      additionalProperties: false,
    },
    {
      required: ['press'],
      properties: {
        press: {
          type: 'object',
          required: ['key'],
          properties: { key: { type: 'string', minLength: 1 }, label: { type: 'string' }, frame: frameSchema },
          additionalProperties: false,
        },
      },
      additionalProperties: false,
    },
    {
      required: ['hold'],
      properties: {
        hold: {
          type: 'object',
          required: ['role', 'name', 'ms'],
          properties: {
            role: { type: 'string', minLength: 1 },
            name: { type: 'string', minLength: 1 },
            ms: { type: 'integer', minimum: holdMinMs, maximum: holdMaxMs },
            frame: frameSchema,
            ...pickSchema,
          },
          additionalProperties: false,
        },
      },
      additionalProperties: false,
    },
    {
      required: ['upload'],
      properties: {
        upload: {
          type: 'object',
          required: ['files'],
          properties: {
            files: { type: 'array', minItems: 1, items: { type: 'string', minLength: 1 } },
            label: { type: 'string', minLength: 1 },
            role: { type: 'string', minLength: 1 },
            name: { type: 'string', minLength: 1 },
            frame: frameSchema,
          },
          oneOf: [
            { required: ['label'], not: { anyOf: [{ required: ['role'] }, { required: ['name'] }] } },
            { required: ['role', 'name'], not: { required: ['label'] } },
          ],
          additionalProperties: false,
        },
      },
      additionalProperties: false,
    },
    { required: ['reload'], properties: { reload: { const: true } }, additionalProperties: false },
    { required: ['back'], properties: { back: { const: true } }, additionalProperties: false },
    { required: ['forward'], properties: { forward: { const: true } }, additionalProperties: false },
    { required: ['state'], properties: { state: { type: 'string', minLength: 3, maxLength: 80 } }, additionalProperties: false },
    { required: ['viewport'], properties: { viewport: screenSchema }, additionalProperties: false },
    { required: ['pointer'], properties: { pointer: pointerSchema }, additionalProperties: false },
    { required: ['wheel'], properties: { wheel: wheelSchema }, additionalProperties: false },
    { required: ['scroll'], properties: { scroll: scrollSchema }, additionalProperties: false },
    { required: ['double'], properties: { double: { oneOf: [{ type: 'string', minLength: 3, maxLength: 80 }, { type: 'null' }] } }, additionalProperties: false },
    { required: ['date'], properties: { date: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}(:\\d{2})?(Z|[+-]\\d{2}:\\d{2})$' } }, additionalProperties: false },
    { required: ['revisit'], properties: { revisit: { type: 'integer', minimum: 1 } }, additionalProperties: false },
    {
      required: ['wait'],
      properties: {
        wait: {
          type: 'object',
          properties: {
            visible: waitTargetSchema,
            gone: waitTargetSchema,
            request: {
              type: 'object',
              required: ['method', 'path'],
              properties: { method: { type: 'string', minLength: 1 }, path: { type: 'string', pattern: '^/' }, status: { type: 'integer', minimum: 100, maximum: 599 } },
              additionalProperties: false,
            },
            maxMs: { type: 'integer', minimum: 100, maximum: 120000 },
          },
          anyOf: [{ required: ['visible'] }, { required: ['gone'] }, { required: ['request'] }],
          additionalProperties: false,
        },
      },
      additionalProperties: false,
    },
  ],
} as const;

const picked = (p: TargetPick) => `${p.nth ? ` (n° ${p.nth})` : ''}${p.within ? ` dans ${p.within.role} « ${p.within.name} »` : ''}`;

const inFrame = (frame: FrameDesignation | undefined) => (frame === undefined ? '' : typeof frame === 'number' ? ` (cadre de rang ${frame})` : ` (cadre « ${frame} »)`);

export function describeBrowserAction(action: BrowserAction): string {
  if ('goto' in action) return `aller à ${action.goto}`;
  if ('click' in action) return `cliquer sur ${action.click.role} « ${action.click.name} »${picked(action.click)}${inFrame(action.click.frame)}`;
  if ('hover' in action) return `survoler ${action.hover.role} « ${action.hover.name} »${picked(action.hover)}${inFrame(action.hover.frame)}`;
  if ('fill' in action) return `remplir « ${action.fill.label} »${picked(action.fill)} avec « ${action.fill.value} »${inFrame(action.fill.frame)}`;
  if ('select' in action) return `choisir « ${action.select.option} » dans « ${action.select.label} »${picked(action.select)}${inFrame(action.select.frame)}`;
  if ('hold' in action) return `maintenir l'appui ${action.hold.ms} ms sur ${action.hold.role} « ${action.hold.name} »${picked(action.hold)}${inFrame(action.hold.frame)}`;
  if ('upload' in action) {
    const { files, label, role, name, frame } = action.upload;
    return `déposer ${files.join(', ')} dans ${label !== undefined ? `« ${label} »` : `${role} « ${name} »`}${inFrame(frame)}`;
  }
  if ('reload' in action) return 'recharger la page';
  if ('back' in action) return 'revenir en arrière (navigateur)';
  if ('forward' in action) return 'avancer (navigateur)';
  if ('revisit' in action) return `revenir à l'adresse du pas ${action.revisit}`;
  if ('state' in action) return `mettre la page dans l'état « ${action.state} »`;
  if ('viewport' in action) return describeScreen(action.viewport);
  if ('pointer' in action) return describePointer(action.pointer);
  if ('wheel' in action) return describeWheel(action.wheel);
  if ('scroll' in action) return describeScroll(action.scroll);
  if ('double' in action) return action.double === null ? 'rendre les vraies réponses' : `doubler les réponses : « ${action.double} »`;
  if ('date' in action) return `placer la page au ${action.date}`;
  if ('wait' in action) return describeWait(action.wait);
  return `appuyer sur ${action.press.key}${action.press.label ? ` dans « ${action.press.label} »` : ''}${inFrame(action.press.frame)}`;
}

const waitTargetText = (t: WaitTarget) => ('text' in t ? `texte « ${t.text} »` : `${t.role} « ${t.name} »`) + inFrame(t.frame);

/** Critères d'une attente, dans l'ordre requête, visible, disparu. */
function waitCriteria(w: WaitFor): string[] {
  return [
    ...(w.request ? [`${w.request.method.toUpperCase()} ${w.request.path}${w.request.status ? ` → ${w.request.status}` : ' répondue'}`] : []),
    ...(w.visible ? [`${waitTargetText(w.visible)} visible`] : []),
    ...(w.gone ? [`${waitTargetText(w.gone)} disparu`] : []),
  ];
}

export function describeWait(w: WaitFor): string {
  return `attendre ${waitCriteria(w).join(' et ')} (${Math.round((w.maxMs ?? waitDefaultMs) / 100) / 10} s au plus)`;
}

/** Élément attendu visible dans la page ou l'un de ses cadres (ou dans le cadre désigné). */
async function targetVisible(page: Page, t: WaitTarget, rules: Pick<Rules, 'volatile'> | undefined): Promise<boolean> {
  const frames = await framesInOrder(page);
  const scope = t.frame === undefined ? frames : frames.filter((f) => (typeof t.frame === 'number' ? f.rank === t.frame : f.rank > 0 && (f.title === t.frame || f.name === t.frame)));
  for (const f of scope) {
    const locator = 'text' in t ? f.frame.getByText(t.text) : byRole(f.frame, t.role, t.name, rules);
    const n = await locator.count().catch(() => 0);
    for (let i = 0; i < n; i++) if (await locator.nth(i).isVisible().catch(() => false)) return true;
  }
  return false;
}

/**
 * Attend que tous les critères soient remplis, au plus `maxMs` ; rend dès qu'ils le sont. `answered` dit si une requête
 * de la page de même méthode et chemin (règles volatiles appliquées) a reçu sa réponse pendant le pas. En échec, nomme
 * les critères manquants.
 */
async function waitState(page: Page, w: WaitFor, maxMs: number, rules: Pick<Rules, 'volatile'> | undefined, answered?: (r: NonNullable<WaitFor['request']>) => boolean, elapse: Elapse = (ms) => page.waitForTimeout(ms)): Promise<void> {
  const deadline = Date.now() + maxMs;
  for (;;) {
    const missing: string[] = [];
    if (w.request && answered && !answered(w.request)) missing.push(waitCriteria({ request: w.request })[0]!);
    if (w.visible && !(await targetVisible(page, w.visible, rules))) missing.push(`${waitTargetText(w.visible)} visible`);
    if (w.gone && (await targetVisible(page, w.gone, rules))) missing.push(`${waitTargetText(w.gone)} disparu`);
    if (!missing.length) return;
    if (Date.now() >= deadline) throw new Error(`attente non satisfaite après ${maxMs} ms : ${missing.join(', ')}`);
    await elapse(Math.min(50, Math.max(1, deadline - Date.now())));
  }
}

/** Requête répondue de même méthode et chemin que celle d'une attente (règles volatiles appliquées), statut compris s'il est écrit. */
export function waitRequestMatches(entry: NetworkEntry, want: NonNullable<WaitFor['request']>, volatile: Pick<Rules, 'volatile'> | undefined): boolean {
  if (entry.method !== want.method.toUpperCase() || entry.failure) return false;
  if (want.status !== undefined && entry.status !== want.status) return false;
  const rules = { version: 0, volatile: volatile?.volatile ?? [], budgets: {} } as unknown as Rules;
  const path = want.path.includes('?') ? entry.path : entry.path.split('?')[0]!;
  return path === want.path || mask(path, 'network', rules, {}).masked === mask(want.path, 'network', rules, {}).masked;
}

/**
 * Requêtes d'un pas rejoué qui reviennent au pas `wait` suivant : celles que ce `wait` attend et que la référence du pas
 * n'a pas, en surnombre de la même requête (la plus récente part la première). Une requête que la référence a à ce pas y
 * reste. `next` : action suivante, variables substituées.
 */
export function handOverToWait(
  refNetwork: NetworkEntry[],
  observed: NetworkEntry[],
  next: unknown,
  rules: Rules,
  refVars: Variables,
  obsVars: Variables,
): { kept: NetworkEntry[]; handed: NetworkEntry[] } {
  const want = next && typeof next === 'object' && 'wait' in next ? (next as { wait: WaitFor }).wait.request : undefined;
  if (!want) return { kept: observed, handed: [] };
  const key = (s: { key: string; status: string }) => `${s.key} → ${s.status}`;
  const expected = new Map<string, number>();
  for (const r of refNetwork) {
    const k = key(signature(r, rules, refVars));
    expected.set(k, (expected.get(k) ?? 0) + 1);
  }
  const handed = new Set<NetworkEntry>();
  const seen = new Map<string, number>();
  for (const o of [...observed].reverse()) {
    if (!waitRequestMatches(o, want, rules)) continue;
    const k = key(signature(o, rules, obsVars));
    const count = observed.filter((x) => waitRequestMatches(x, want, rules) && key(signature(x, rules, obsVars)) === k).length;
    const already = seen.get(k) ?? 0;
    if (count - already > (expected.get(k) ?? 0)) {
      handed.add(o);
      seen.set(k, already + 1);
    }
  }
  return { kept: observed.filter((o) => !handed.has(o)), handed: observed.filter((o) => handed.has(o)) };
}

type FullscreenWindow = Window & { __ctbFullscreen?: Element };

/**
 * Sort la page du plein écran, en gardant l'élément qui l'était (window.__ctbFullscreen), et attend que la fenêtre soit
 * revenue à l'état normal : une fenêtre en plein écran refuse d'être redimensionnée. Sans plein écran, ne fait rien.
 */
async function leaveFullscreen(page: Page, cdp: CDPSession): Promise<void> {
  const left = await page
    .evaluate(async () => {
      const element = document.fullscreenElement;
      if (!element) return false;
      (window as FullscreenWindow).__ctbFullscreen = element;
      await document.exitFullscreen();
      return true;
    })
    .catch(() => false);
  if (!left) return;
  const { windowId } = await cdp.send('Browser.getWindowForTarget');
  const deadline = Date.now() + 2000;
  while ((await cdp.send('Browser.getWindowBounds', { windowId })).bounds.windowState === 'fullscreen' && Date.now() < deadline) {
    await page.waitForTimeout(20);
  }
}

/** Remet en plein écran l'élément que leaveFullscreen en a sorti, par un geste de l'utilisateur simulé. */
async function backToFullscreen(cdp: CDPSession): Promise<void> {
  const expression = `(async () => { const w = window; const e = w.__ctbFullscreen; if (!e) return; delete w.__ctbFullscreen; if (e.isConnected && !document.fullscreenElement) await e.requestFullscreen(); })()`;
  await cdp.send('Runtime.evaluate', { expression, userGesture: true, awaitPromise: true }).catch(() => null);
}

/** Plafond d'une attente : `maxMs` (10 s par défaut), au plus celui du projet (`steps.waitMs`) ou le délai d'un pas moins 3 s laissées à sa mesure. */
export const waitCapMs = (w: WaitFor, contract: Pick<Contract, 'steps'> = {}) => Math.min(w.maxMs ?? waitDefaultMs, waitLimitMs(contract));

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const quietMs = browserQuietMs();
const minWaitMs = browserMinWaitMs();
export const actionTimeoutDefaultMs = 5000;
/** Geste sur un site externe : sa page vient d'internet. */
const siteActionTimeoutMs = 12000;
/** Durée sans changement d'écran qui clôt un pas enregistré. */
const stableScreenMs = 400;
/** Horloge tenue : temps de page joué d'un trait entre deux regards sur le réseau, et après un geste sans durée de référence. */
const clockSliceMs = 100;
const clockAfterGestureMs = 300;
export const actionTimeoutAfterCauseMs = actionTimeoutAfterCauseSetting();

/** Requête de la page ; `answered` : réponse reçue (en-têtes au moins), terminée ou flux encore ouvert. */
type Tracked = { entry: NetworkEntry; started: number; startedNs: bigint; endedNs?: bigint; request: Request; answered?: true; settled?: true; measured?: true };

/**
 * Corps de réponse reçu en entier, d'après le réseau (octets reçus égaux à Content-Length) : la requête est finie pour le
 * pas même quand la page ne lit pas ce corps (Chromium ne la dit alors finie qu'à sa lecture, ou abandonnée).
 */
export class ReceivedBodies {
  private expected = new Map<string, { url: string; length: number; got: number }>();
  private onComplete: (url: string) => void;
  constructor(onComplete: (url: string) => void) {
    this.onComplete = onComplete;
  }
  response(e: { requestId: string; response: { url: string; headers: Record<string, string> } }): void {
    const header = Object.entries(e.response.headers).find(([k]) => k.toLowerCase() === 'content-length')?.[1];
    const length = header !== undefined && /^\d+$/.test(header.trim()) ? Number(header) : null;
    if (length === null) return;
    this.expected.set(e.requestId, { url: e.response.url, length, got: 0 });
    this.check(e.requestId);
  }
  data(e: { requestId: string; dataLength: number; encodedDataLength: number }): void {
    const x = this.expected.get(e.requestId);
    if (!x) return;
    x.got += Math.max(e.dataLength, e.encodedDataLength);
    this.check(e.requestId);
  }
  forget(e: { requestId: string }): void {
    this.expected.delete(e.requestId);
  }
  private check(id: string): void {
    const x = this.expected.get(id);
    if (!x || x.got < x.length) return;
    this.expected.delete(id);
    this.onComplete(x.url);
  }
}

/**
 * Abandon d'une requête qui ne dit rien de l'application : corps déjà reçu en entier (la page ne l'a pas lu avant son
 * propre délai), ou document parti pendant la requête (keepalive, sendBeacon au départ d'une page, que le navigateur
 * poursuit hors de la page).
 */
export function benignAbort(failure: string, o: { bodyReceived: boolean; departedDuring: boolean }): 'body-received' | 'page-departed' | null {
  if (!/ERR_ABORTED/.test(failure)) return null;
  if (o.bodyReceived) return 'body-received';
  if (o.departedDuring) return 'page-departed';
  return null;
}

/** Attente bornée des tâches en file et des animations de la page, à chaque calme du réseau et avant chaque relevé. */
const renderingWaitMs = browserRenderingWaitMs();

/** Attente bornée de la réponse à une trame WebSocket envoyée par la page (message poussé en retour). */
const wsReplyMs = 2000;
/** Attente bornée, à la clôture d'un pas, des requêtes encore en vol. */
const inflightAtCloseMs = 10000;
/** Attente au plus de zones passagères vides (display.json transientWaitMs). */
export const transientWaitDefaultMs = 5000;

type TransientWindow = { __ctbTransient?: { selectors: string[] }; __ctbTransientSeen?: (text: string) => void };

/**
 * Posé dans chaque document de la page du parcours : relève, dès son apparition, le texte de chaque notification d'une
 * zone passagère (enfant de la zone, ou la zone elle-même sans enfant), sans les sous-arbres aria-hidden ; un texte qui
 * change est relevé de nouveau.
 */
function recordTransient(selectors: string[]): void {
  const w = window as unknown as TransientWindow;
  if (w.__ctbTransient) {
    w.__ctbTransient.selectors = selectors;
    return;
  }
  const state = { selectors };
  w.__ctbTransient = state;
  const last = new WeakMap<Element, string>();
  const textOf = (node: Node): string => {
    if (node.nodeType === Node.TEXT_NODE) return node.textContent ?? '';
    if (!(node instanceof Element) || node.getAttribute('aria-hidden') === 'true' || node.hasAttribute('hidden')) return '';
    let out = '';
    for (const child of Array.from(node.childNodes)) out += ` ${textOf(child)}`;
    return out;
  };
  const scan = () => {
    for (const selector of state.selectors) {
      let zones: Element[] = [];
      try {
        zones = Array.from(document.querySelectorAll(selector));
      } catch {
        continue;
      }
      for (const zone of zones) {
        for (const unit of zone.children.length ? Array.from(zone.children) : [zone]) {
          const text = textOf(unit).replace(/\s+/g, ' ').trim();
          if (text && last.get(unit) !== text) {
            last.set(unit, text);
            w.__ctbTransientSeen?.(text);
          }
        }
      }
    }
  };
  const start = () => {
    new MutationObserver(scan).observe(document.documentElement, { childList: true, subtree: true, characterData: true });
    scan();
  };
  if (document.documentElement) start();
  else document.addEventListener('readystatechange', start, { once: true });
}

/** Zones passagères vides : aucune présente, ou sans enfant ni texte. */
function transientEmpty(selectors: string[]): boolean {
  for (const selector of selectors) {
    let zones: Element[] = [];
    try {
      zones = Array.from(document.querySelectorAll(selector));
    } catch {
      continue;
    }
    if (zones.some((zone) => zone.children.length > 0 || (zone.textContent ?? '').trim() !== '')) return false;
  }
  return true;
}

/** Retire les zones passagères de l'arbre d'accessibilité le temps d'un relevé et rend leurs lignes de texte ; showTransient les rend telles qu'elles étaient. */
function hideTransient(selectors: string[]): string[] {
  const lines: string[] = [];
  for (const selector of selectors) {
    let zones: HTMLElement[] = [];
    try {
      zones = Array.from(document.querySelectorAll<HTMLElement>(selector));
    } catch {
      continue;
    }
    for (const zone of zones) {
      lines.push(...zone.innerText.split('\n').map((l) => l.trim()).filter(Boolean));
      if (zone.hasAttribute('data-ctb-transient')) continue;
      zone.setAttribute('data-ctb-transient', zone.getAttribute('aria-hidden') ?? 'ctb-absent');
      zone.setAttribute('aria-hidden', 'true');
    }
  }
  return lines;
}

function showTransient(): void {
  for (const zone of Array.from(document.querySelectorAll('[data-ctb-transient]'))) {
    const was = zone.getAttribute('data-ctb-transient');
    if (was === 'ctb-absent' || was === null) zone.removeAttribute('aria-hidden');
    else zone.setAttribute('aria-hidden', was);
    zone.removeAttribute('data-ctb-transient');
  }
}

/**
 * Masque le contenu des zones passagères (`display: none` sur leurs enfants) : la page de mesure, qui vient de rejouer
 * une notification, a la mise en page de la page du parcours, dont le pas a attendu que la zone soit vide.
 */
function maskTransientContent(selectors: string[]): void {
  const style = document.createElement('style');
  style.id = '__ctbTransientMask';
  style.textContent = selectors.map((selector) => `:is(${selector}) > * { display: none !important; }`).join('\n');
  document.head.append(style);
}

function unmaskTransientContent(): void {
  document.getElementById('__ctbTransientMask')?.remove();
}

/** Détenteur de la fenêtre du serveur pour une page : un pas, ou la page hors de ses pas. */
type Holder = { traceId: string | null; spanId: string | null; keep: boolean; scripts: ScriptWithSource[]; missed?: string };

/**
 * En-têtes d'une requête de l'application avec traceparent du pas. Il part avec les seules requêtes des origines de
 * l'application, passées par Fetch : ni route Playwright (cache du navigateur et contrôles CORS préalables intacts), ni
 * en-tête vers une autre origine.
 */
function traced(headers: Record<string, string>, holder: Holder, spanId: string): { headers?: { name: string; value: string }[] } {
  if (!holder.traceId) return {};
  const kept = Object.entries(headers).filter(([k]) => k.toLowerCase() !== 'traceparent').map(([name, value]) => ({ name, value }));
  return { headers: [...kept, { name: 'traceparent', value: `00-${holder.traceId}-${spanId}-01` }] };
}

/** Span d'une requête du navigateur, tiré quand son traceparent part : le span serveur qui le reçoit en est l'enfant. */
export type RequestSpan = { traceId: string; spanId: string; parentSpanId: string | null };

/** Plafond des spans de requête en attente de leur requête : au-delà, les plus anciens sont oubliés. */
const sentSpansMax = 1000;

/**
 * Spans de requête tirés à l'envoi, par méthode et adresse, dans l'ordre d'envoi. La requête finie reprend le sien à
 * l'écriture de la trace du pas : deux requêtes identiques se rangent dans leur ordre d'envoi.
 */
export class SentSpans {
  private byRequest = new Map<string, RequestSpan[]>();
  private count = 0;

  /** Tire le span d'une requête qui part sous la trace de ce détenteur ; rien n'est retenu hors d'un pas. */
  draw(method: string, url: string, holder: Pick<Holder, 'traceId' | 'spanId'>): string {
    const spanId = hex(8);
    if (!holder.traceId) return spanId;
    // Une requête partie sous la trace d'un pas clos garde cette trace ouverte pour ses spans tardifs.
    trackTrace(holder.traceId, traceLateMs());
    const key = `${method} ${url}`;
    const list = this.byRequest.get(key) ?? [];
    list.push({ traceId: holder.traceId, spanId, parentSpanId: holder.spanId });
    this.byRequest.set(key, list);
    if (++this.count > sentSpansMax) this.forgetOldest();
    return spanId;
  }

  /** Reprend le span tiré pour cette requête, s'il en est un. */
  take(method: string, url: string): RequestSpan | undefined {
    const key = `${method} ${url}`;
    const list = this.byRequest.get(key);
    const span = list?.shift();
    if (span) this.count--;
    if (list && !list.length) this.byRequest.delete(key);
    return span;
  }

  private forgetOldest(): void {
    const first = this.byRequest.entries().next();
    if (first.done) return;
    const [key, list] = first.value;
    list.shift();
    this.count--;
    if (!list.length) this.byRequest.delete(key);
  }
}

/**
 * Requêtes d'une page vers l'application, retenues par Chromium (CDP Fetch) jusqu'à ce que la page détienne la fenêtre
 * exclusive du serveur. La fenêtre est rendue quand ses requêtes sont finies et leurs traces reçues : la couverture
 * relevée alors est celle du serveur pour ces requêtes seules, même quand d'autres pages travaillent en même temps.
 */
const OPEN_REQUEST_TIMEOUT_MS = 4000;

class AppRequests {
  private cdp: CDPSession;
  private server: ServerCoverage | null = null;
  private pool: pg.Pool | null = null;
  private keepSource: (url: string) => boolean = () => false;
  private started = false;
  /** Requête admise et non finie : trace sous laquelle elle est partie et instant d'ouverture. */
  private open = new Map<string, { trace: string | null; openedAt: number }>();
  /** Requêtes finies par trace : le serveur en a envoyé autant de traces. */
  private finished = new Map<string, number>();
  private holding: Holder | null = null;
  private releasing: Promise<void> | null = null;
  private turn: Promise<void> = Promise.resolve();
  private closed = false;
  /** Requêtes retenues, pas encore rendues au réseau : la page attend encore leur réponse. */
  waiting = 0;
  /** Instant où la dernière requête retenue est partie. */
  admittedAt = 0;
  private current: Holder = { traceId: null, spanId: null, keep: false, scripts: [] };
  /** Spans des requêtes parties sous un traceparent, repris à l'écriture de la trace du pas. */
  readonly sent = new SentSpans();
  /** Garde en lecture seule d'un site externe, à la place de la retenue d'une application observée. */
  private guard: SiteGuard | null = null;

  constructor(cdp: CDPSession) {
    this.cdp = cdp;
  }

  /** Serveur observé, base des traces et origine de l'application : la retenue commence au premier pas. */
  async use(server: ServerCoverage, pool: pg.Pool, contract: Contract): Promise<void> {
    this.server = server;
    this.pool = pool;
    this.keepSource = (url) => Boolean(urlToSource(contract, url));
    if (this.started) return;
    this.started = true;
    if (isSite(contract)) {
      this.guard = await SiteGuard.on(this.cdp, await policyOf(contract));
      return;
    }
    const appOrigin = new URL(contract.baseUrl).origin;
    const origins = [appOrigin, ...(contract.traces?.origins ?? []).map((o) => new URL(o).origin).filter((o) => o !== appOrigin)];
    this.cdp.on('Fetch.requestPaused', (e: { requestId: string; networkId?: string; request: { url: string; method: string; headers: Record<string, string> } }) => {
      if (new URL(e.request.url).origin !== appOrigin) {
        // Autre origine déclarée de l'application : traceparent du pas courant, sans retenue ni fenêtre du serveur.
        const spanId = this.sent.draw(e.request.method, e.request.url, this.current);
        void this.cdp.send('Fetch.continueRequest', { requestId: e.requestId, ...traced(e.request.headers, this.current, spanId) }).catch(() => {});
        return;
      }
      this.waiting++;
      this.turn = this.turn.then(() => this.admit(e.requestId, e.networkId ?? e.requestId, e.request)).finally(() => {
        this.waiting = Math.max(0, this.waiting - 1);
        this.admittedAt = Date.now();
      });
    });
    const done = (ok: boolean) => (e: { requestId: string }) => {
      const entry = this.open.get(e.requestId);
      if (!entry) return;
      this.open.delete(e.requestId);
      if (ok && entry.trace) this.finished.set(entry.trace, (this.finished.get(entry.trace) ?? 0) + 1);
      this.settle();
    };
    this.cdp.on('Network.loadingFinished', done(true));
    this.cdp.on('Network.loadingFailed', done(false));
    await this.cdp.send('Network.enable');
    await this.cdp.send('Fetch.enable', { patterns: origins.map((o) => ({ urlPattern: `${o}/*`, requestStage: 'Request' as const })) });
  }

  /** Requêtes du pas que la garde d'un site externe a refusées. */
  refused(): string[] {
    return this.guard?.take() ?? [];
  }

  private async admit(requestId: string, networkId: string, request: { url: string; method: string; headers: Record<string, string> }): Promise<void> {
    const holder = this.current;
    while (!this.closed && (this.releasing || (this.holding && this.holding !== holder))) await this.drain();
    if (!this.closed && this.holding !== holder) {
      if (this.server) await this.server.hold(holder);
      if (this.closed) await this.server?.release(holder);
      else this.holding = holder;
    }
    if (this.closed) return;
    this.open.set(networkId, { trace: holder.traceId, openedAt: Date.now() });
    const spanId = this.sent.draw(request.method, request.url, holder);
    await this.cdp.send('Fetch.continueRequest', { requestId, ...traced(request.headers, holder, spanId) }).catch(() => {
      this.open.delete(networkId);
      this.settle();
    });
  }

  /** Écarte les requêtes (iframe sandboxée, keepalive) dont Chromium ne signale pas la fin sur la session parente. */
  private pruneStale(): void {
    const now = Date.now();
    for (const [id, entry] of this.open) {
      if (now - entry.openedAt >= OPEN_REQUEST_TIMEOUT_MS) this.open.delete(id);
    }
  }

  private settle(): void {
    this.pruneStale();
    if (!this.holding || this.open.size || this.releasing) return;
    const holder = this.holding;
    this.releasing = (async () => {
      if (this.open.size || this.holding !== holder) return;
      const scripts: TakenCoverage = this.server ? await this.server.release(holder, this.keepSource) : [];
      if (holder.keep) holder.scripts.push(...scripts);
      if (holder.keep && scripts.missed) holder.missed ??= scripts.missed;
      if (this.holding === holder) this.holding = null;
    })().finally(() => {
      this.releasing = null;
      this.settle();
    });
  }

  private async drain(): Promise<void> {
    this.pruneStale();
    this.settle();
    await (this.releasing ?? sleep(5));
  }

  /** Ouvre la fenêtre d'un pas : ses requêtes partent sous sa trace et la couverture du serveur pour elles lui revient. */
  begin(traceId: string, spanId: string): Holder {
    this.current = { traceId, spanId, keep: true, scripts: [] };
    return this.current;
  }

  /** Clôt le pas : sa fenêtre est rendue après ses traces ; les requêtes tardives de la page gardent sa trace, hors du pas. */
  async end(holder: Holder): Promise<TakenCoverage> {
    this.current = { traceId: holder.traceId, spanId: holder.spanId, keep: false, scripts: [] };
    await this.turn;
    while (this.holding === holder) await this.drain();
    return Object.assign(holder.scripts, holder.missed ? { missed: holder.missed } : {});
  }

  /** Page fermée : une fenêtre détenue est rendue, les requêtes retenues ne partent plus. */
  async close(): Promise<void> {
    this.closed = true;
    this.open.clear();
    const holder = this.holding;
    this.holding = null;
    if (holder && this.server) await this.server.release(holder);
  }
}

/** Titre d'un bloc dépliable, sans rôle d'accessibilité que Playwright cherche : désigné par le nom de son élément. */
function bySummary(root: Frame | Locator, name: string, rules: { volatile: Rules['volatile'] } | undefined): Locator {
  const titles = root.locator(summaryRole);
  const variable = volatileName(name, rules)?.source.slice(1, -1);
  const text = variable ?? name.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+');
  return titles.filter({ hasText: new RegExp(`^\\s*${text}\\s*$`) }).or(titles.and(root.getByLabel(name, { exact: true })));
}

/** Cible par rôle et nom : nom exact, ou, quand une règle volatile du projet en couvre une partie, toute valeur de cette partie. */
function byRole(root: Frame | Locator, role: string, name: string, rules: { volatile: Rules['volatile'] } | undefined): Locator {
  if (role === summaryRole) return bySummary(root, name, rules);
  const exact = root.getByRole(role as Parameters<Frame['getByRole']>[0], { name, exact: true });
  const variable = volatileName(name, rules);
  return variable ? exact.or(root.getByRole(role as Parameters<Frame['getByRole']>[0], { name: variable })) : exact;
}

function byLabel(root: Frame | Locator, label: string, rules: { volatile: Rules['volatile'] } | undefined): Locator {
  const exact = root.getByLabel(label, { exact: true });
  const variable = volatileName(label, rules);
  return variable ? exact.or(root.getByLabel(variable)) : exact;
}

/** Racine où chercher une cible : le conteneur nommé (`within`), ou le cadre. */
const scopeOf = (root: Frame, within: TargetPick['within']): Frame | Locator => (within ? root.getByRole(within.role as Parameters<Frame['getByRole']>[0], { name: within.name, exact: true }) : root);

/**
 * Cible retenue parmi celles de ce nom : le rang `nth` s'il est donné ; sinon, quand un dialogue modal est ouvert,
 * celle du dialogue (le contenu derrière est inerte pour l'utilisateur) ; plusieurs restantes : refus qui donne le moyen
 * d'en viser une.
 */
async function chosen(locator: Locator, p: TargetPick): Promise<Locator> {
  if (p.nth) {
    const n = await locator.count();
    if (p.nth > n) throw new Error(`cible n° ${p.nth} absente : ${n} cible${n > 1 ? 's' : ''} de ce nom`);
    return locator.nth(p.nth - 1);
  }
  const n = await locator.count();
  if (n <= 1) return locator;
  const inModal = locator.locator('xpath=self::*[ancestor::*[@aria-modal="true"] or ancestor::dialog[@open]]');
  if ((await inModal.count()) === 1) return inModal;
  throw new Error(`${n} cibles de ce nom : précisez "nth" (1 à ${n}, ordre du document) ou "within" {"role", "name"} du conteneur ; session_targets donne le rang de chacune`);
}

/** Appelle dans l'ordre des fonctions de la page, chacune sur son propriétaire ; s'exécute seule dans la page. */
export async function callInPage(calls: StateCall[]): Promise<void> {
  for (const { call, with: given = [] } of calls) {
    const names = call.split('.');
    const last = names.pop() ?? '';
    const owner = names.reduce<unknown>((value, key) => (value === undefined || value === null ? undefined : Reflect.get(Object(value), key)), window);
    const run: unknown = owner === undefined || owner === null ? undefined : Reflect.get(Object(owner), last);
    if (typeof run !== 'function') throw new Error(`fonction absente de la page : ${call}`);
    await Reflect.apply(run, owner, given);
  }
}

/** Laisse passer `ms` : temps de la machine, ou temps de la page quand le banc tient son horloge. */
type Elapse = (ms: number) => Promise<void>;

/** Pages qu'un parcours a mises au doigt : la mesure d'affichage les y ramène. */
const touchScreens = new WeakSet<Page>();

/** Met la page au format d'écran du parcours, au doigt ou à la souris. */
async function setScreen(page: Page, cdp: CDPSession, { width, height, touch = false }: Screen): Promise<void> {
  await page.setViewportSize({ width, height });
  if (touch !== touchScreens.has(page)) await emulateTouch(cdp, touch);
  if (touch) touchScreens.add(page);
  else touchScreens.delete(page);
}

/** Action d'un pas ; une cible introuvable est dite avec les trois cibles de la page aux noms les plus proches. */
async function perform(page: Page, action: BrowserAction, baseUrl: string, timeout: number, visited: string[], uploadDir = '', rules?: Pick<Rules, 'volatile'>, answered?: (r: NonNullable<WaitFor['request']>) => boolean, clock?: PageClock, contract?: Contract): Promise<void> {
  try {
    const elapse = clock && ((ms: number) => clock.run(ms));
    const gesture = performAction(page, action, baseUrl, timeout, visited, uploadDir, rules, answered, elapse, contract);
    // Une attente et un appui maintenu font tourner la page eux-mêmes ; les autres gestes se jouent page arrêtée.
    if (!clock || 'wait' in action || 'hold' in action) await gesture;
    // Une mise en état peut attendre les images de la page.
    else if ('state' in action) await clock.during(gesture, 0);
    else await clock.during(gesture, ['goto', 'reload', 'back', 'forward', 'revisit'].some((key) => key in action) ? 4000 : 2000);
  } catch (e) {
    const message = String((e as Error).message || e);
    const wanted = wantedOf(action);
    if (!wanted || !/cible introuvable|Timeout \d+ms exceeded/.test(message)) throw e;
    const targets = [...parseTargets(await frameAria(page.mainFrame(), 2000).catch(() => [])), ...(await summaryTargets(page))];
    // Cible présente sous ce nom exact : le geste a échoué pour une autre raison (masquée, recouverte).
    if (targets.some((t) => t.name === wanted.name && (!wanted.role || t.role === wanted.role))) throw e;
    const near = nearestTargets(targets, wanted);
    throw new Error(`cible ${wanted.role ? `${wanted.role} ` : ''}« ${wanted.name} » introuvable${near.length ? ` ; cibles proches : ${nearestText(near)}` : ' ; aucune cible actionnable nommée sur la page'} (${message.split('\n')[0]})`);
  }
}

/** Titres des blocs dépliables visibles de la page, que l'arbre d'accessibilité ne dit pas actionnables. */
async function summaryTargets(page: Page): Promise<Target[]> {
  const names = await page.locator(`${summaryRole}:visible`).evaluateAll((titles) => titles.map((title) => (title.getAttribute('aria-label') ?? title.textContent ?? '').replace(/\s+/g, ' ').trim())).catch(() => []);
  return titleTargets(names);
}

/** Rôle et nom (ou libellé) visés par une action, pour proposer les cibles proches. */
function wantedOf(action: BrowserAction): { role?: string; name: string } | null {
  if ('click' in action) return { role: action.click.role, name: action.click.name };
  if ('hover' in action) return { role: action.hover.role, name: action.hover.name };
  if ('hold' in action) return { role: action.hold.role, name: action.hold.name };
  if ('fill' in action) return { role: 'textbox', name: action.fill.label };
  if ('select' in action) return { role: 'combobox', name: action.select.label };
  if ('press' in action && action.press.label) return { role: 'textbox', name: action.press.label };
  if ('upload' in action) return action.upload.label !== undefined ? { name: action.upload.label } : { role: action.upload.role, name: action.upload.name ?? '' };
  return null;
}

async function performAction(page: Page, action: BrowserAction, baseUrl: string, timeout: number, visited: string[], uploadDir: string, rules: Pick<Rules, 'volatile'> | undefined, answered?: (r: NonNullable<WaitFor['request']>) => boolean, elapse?: Elapse, contract?: Contract): Promise<void> {
  if ('wait' in action) return waitState(page, action.wait, waitCapMs(action.wait, contract), rules, answered, elapse);
  if ('state' in action) {
    if (!contract) throw new Error(`état « ${action.state} » : sans projet`);
    const limit = waitLimitMs(contract);
    // État inconnu refusé avant d'armer le délai : un rejet sans course arrêterait le banc.
    const calls = stateCalls(contract, action.state);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<never>((_, refuse) => {
      timer = setTimeout(() => refuse(new Error(`état « ${action.state} » non établi après ${limit} ms`)), limit);
    });
    return Promise.race([page.evaluate(callInPage, calls), late]).finally(() => clearTimeout(timer));
  }
  if ('viewport' in action) throw new Error("format d'écran : un pas de parcours seulement, pas une connexion");
  if ('pointer' in action) return playPointer(page, action.pointer, ({ role, name }) => byRole(page.mainFrame(), role, name, rules), timeout);
  if ('wheel' in action) return playWheel(page, action.wheel, ({ role, name }) => byRole(page.mainFrame(), role, name, rules), timeout);
  if ('scroll' in action) return playScroll(page, action.scroll, async ({ role, name }) => (await locate(page, (root) => byRole(root, role, name, rules), undefined, timeout)).locator, timeout);
  if ('double' in action) {
    if (!contract) throw new Error('réponses doublées : sans projet');
    return useDoubles(page, action.double === null ? [] : doubledResponses(contract, action.double));
  }
  if ('date' in action) {
    if (contract?.browser?.clock) throw new Error("date : l'horloge de la page est tenue par le banc (browser.clock)");
    return useDate(page, action.date);
  }
  if ('goto' in action) await page.goto(baseUrl + action.goto, { timeout });
  else if ('reload' in action) await page.reload({ timeout });
  else if ('back' in action) {
    // Retour du navigateur : popstate pour une page à une seule adresse, document précédent sinon ; refusé sans historique.
    if (!(await page.evaluate(() => history.length > 1))) throw new Error("retour impossible : aucune page avant celle-ci dans l'historique");
    await page.goBack({ timeout, waitUntil: 'commit' });
  } else if ('forward' in action) await page.goForward({ timeout, waitUntil: 'commit' });
  else if ('revisit' in action) {
    const url = visited[action.revisit - 1];
    if (!url) throw new Error(`aucun pas ${action.revisit} avant ce pas : revisit nomme un pas précédent de l'exécution (1 à ${visited.length})`);
    await page.goto(url, { timeout });
  }
  else if ('click' in action) {
    const { role, name, frame } = action.click;
    const found = await locate(page, (root) => byRole(scopeOf(root, action.click.within), role, name, rules), frame, timeout);
    await (await chosen(found.locator, action.click)).click({ timeout: found.timeout });
  } else if ('hover' in action) {
    const { role, name, frame } = action.hover;
    const found = await locate(page, (root) => byRole(scopeOf(root, action.hover.within), role, name, rules), frame, timeout);
    await (await chosen(found.locator, action.hover)).hover({ timeout: found.timeout });
  } else if ('hold' in action) {
    const { role, name, ms, frame } = action.hold;
    const found = await locate(page, (root) => byRole(scopeOf(root, action.hold.within), role, name, rules), frame, timeout);
    await hold(page, await chosen(found.locator, action.hold), ms, found.timeout, elapse);
  } else if ('upload' in action) {
    const { files, label, role, name, frame } = action.upload;
    const payload = readUploads(uploadDir, files);
    if (label !== undefined) {
      const found = await locate(page, (root) => byLabel(root, label, rules), frame, timeout);
      await found.locator.setInputFiles(payload, { timeout: found.timeout });
    } else {
      const found = await locate(page, (root) => byRole(root, role ?? '', name ?? '', rules), frame, timeout);
      const chooser = page.waitForEvent('filechooser', { timeout: found.timeout });
      chooser.catch(() => {});
      await found.locator.click({ timeout: found.timeout });
      const opened = await chooser.catch(() => null);
      if (!opened) throw new Error(`${role} « ${name} » n'a pas ouvert de sélecteur de fichiers`);
      await opened.setFiles(payload, { timeout: found.timeout });
    }
  } else if ('fill' in action) {
    const { label, value, frame } = action.fill;
    const found = await locate(page, (root) => byLabel(scopeOf(root, action.fill.within), label, rules), frame, timeout);
    await (await chosen(found.locator, action.fill)).fill(value, { timeout: found.timeout });
  } else if ('select' in action) {
    const { label, option, frame } = action.select;
    const found = await locate(page, (root) => byLabel(scopeOf(root, action.select.within), label, rules), frame, timeout);
    await (await chosen(found.locator, action.select)).selectOption({ label: option }, { timeout: found.timeout });
  } else if (action.press.label) {
    const { label, key, frame } = action.press;
    const found = await locate(page, (root) => byLabel(root, label, rules), frame, timeout);
    await found.locator.press(key, { timeout: found.timeout });
  } else await page.keyboard.press(action.press.key);
}

/** Cookie d'une session de compte, sous la forme que Playwright pose dans un contexte. */
export type SessionCookie = { name: string; value: string; domain: string; path: string; expires: number; httpOnly?: boolean; secure?: boolean; sameSite?: 'Strict' | 'Lax' | 'None' };

/**
 * Permissions accordées aux pages d'un rejeu, d'une session et de leur page de mesure : le presse-papiers, comme un
 * utilisateur qui l'a autorisé ; une copie se confirme alors par navigator.clipboard plutôt que par son repli.
 */
export const pagePermissions = ['clipboard-read', 'clipboard-write'];

/**
 * Connexion de navigateur d'un compte : les actions jouées une fois dans un contexte neuf, sans mesure ; rend les cookies
 * du contexte. Une action impossible lève une erreur qui nomme son rang et `shown`, sa description sans valeur secrète.
 */
export async function browserLogin(browser: Browser, baseUrl: string, actions: BrowserAction[], shown: string[], traceId: string, timeoutMs = 5000, initScripts: string[] = []): Promise<{ cookies: SessionCookie[]; path: string; alerts: string[]; origins: Set<string> }> {
  const context = await browser.newContext({ viewport: { width: 1100, height: 800 }, locale: 'fr-FR' });
  for (const content of initScripts) await context.addInitScript({ content });
  try {
    const page = await context.newPage();
    const origins = new Set<string>();
    page.on('request', (request) => origins.add(new URL(request.url()).origin));
    for (const [i, action] of actions.entries()) {
      try {
        await page.setExtraHTTPHeaders({ traceparent: `00-${traceId}-${hex(8)}-01` });
        await perform(page, action, baseUrl, timeoutMs, []);
        await page.waitForLoadState(i === actions.length - 1 ? 'networkidle' : 'load', { timeout: timeoutMs }).catch(() => {});
      } catch (e) {
        throw new Error(`pas ${i + 1} (${shown[i]}) : ${String((e as Error).message || e).split('\n')[0]}`);
      }
    }
    const cookies = (await context.cookies()).map((c) => ({ name: c.name, value: c.value, domain: c.domain, path: c.path, expires: c.expires, httpOnly: c.httpOnly, secure: c.secure, sameSite: c.sameSite }));
    const alerts = (await page.locator('[role="alert"]').allInnerTexts().catch(() => [])).map((t) => t.trim()).filter(Boolean);
    return { cookies, path: new URL(page.url()).pathname, alerts, origins };
  } finally {
    await context.close().catch(() => {});
  }
}

/**
 * Sans cache de compilation, un script rechargé dans le même onglet (goto suivant) est recompilé : V8 en rend les blocs.
 * Avec le cache, ses fonctions déjà compilées ne sont connues que par leur appel jusqu'à la fin de la session.
 */
/** Ni cache de compilation de V8 ni cache de code de Chromium : un script chargé depuis l'un d'eux perd le détail de ses blocs. */
export const measuredChromiumArgs = ['--js-flags=--no-compilation-cache', '--v8-cache-options=none'];

/** Chromium sans son, sur la carte graphique : le navigateur ordinaire du banc dessine en WebGL 2 logiciel, sans WebGPU. */
export const gpuChromiumArgs = [
  '--mute-audio',
  '--enable-gpu',
  '--ignore-gpu-blocklist',
  ...(process.platform === 'darwin' ? ['--use-angle=metal'] : ['--enable-unsafe-webgpu', '--enable-features=Vulkan']),
];

/** Écran tactile (pointer: coarse, hover: none), ou souris. */
export async function emulateTouch(cdp: CDPSession, on: boolean): Promise<void> {
  // Chromium refuse 0 point de contact, même pour couper l'émulation : 1 hors tactile.
  await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: on, maxTouchPoints: on ? 5 : 1 });
  const [pointer, hover] = on ? ['coarse', 'none'] : ['fine', 'hover'];
  await cdp.send('Emulation.setEmulatedMedia', {
    features: [
      { name: 'pointer', value: pointer },
      { name: 'any-pointer', value: pointer },
      { name: 'hover', value: hover },
      { name: 'any-hover', value: hover },
    ],
  });
}

/** Types du pilote, pour les modules qui conduisent une page sans dépendre de playwright. */
export type { Browser, BrowserContext, CDPSession, Frame, Locator, Page, Request } from 'playwright';

/** Navigateur d'un jeu, sans fenêtre ni son. */
export const launchGameBrowser = async (): Promise<Browser> => (await chromiumOf()).launch({ headless: true, args: gpuChromiumArgs });

/** Image entière d'une page HTML autonome, sans fenêtre ni son. */
export async function pictureOfHtml(html: string, width: number): Promise<Buffer> {
  const browser = await (await chromiumOf()).launch({ headless: true, args: ['--mute-audio'] });
  try {
    const page = await browser.newPage({ viewport: { width, height: 800 } });
    await page.setContent(html, { waitUntil: 'load' });
    return await page.screenshot({ fullPage: true });
  } finally {
    await browser.close();
  }
}

export type GamePage = { page: Page; faults: string[]; close: () => Promise<void> };

/** Page neuve pour un jeu : scripts posés avant les siens, adresses refusées, erreurs relevées. */
export async function openGamePage(options: { viewport: { width: number; height: number }; initScripts: string[]; blocked: readonly string[] }): Promise<GamePage> {
  const browser = await launchGameBrowser();
  try {
    const context = await browser.newContext({ viewport: options.viewport, deviceScaleFactor: 1, locale: 'fr-FR' });
    const page = await context.newPage();
    const faults: string[] = [];
    page.on('pageerror', (error) => faults.push(error.message));
    for (const url of options.blocked) await page.route(url, (route) => route.abort());
    for (const content of options.initScripts) await page.addInitScript({ content });
    return { page, faults, close: () => browser.close() };
  } catch (error) {
    await browser.close();
    throw error;
  }
}

/** Empreinte de l'état d'une page indépendante de la mise en page : adresse, titre, focus, états ARIA, valeurs des champs. */
type StatePrint = [string, string, string, string, string];
const stateParts = ['adresse', 'titre', 'focus', 'états ARIA', 'valeurs des champs'];

async function statePrint(page: Page): Promise<StatePrint | null> {
  return page
    .evaluate((): [string, string, string, string, string] => {
      const name = (e: Element) => e.tagName.toLowerCase() + (e.id ? `#${e.id}` : '');
      const attrs = ['aria-expanded', 'aria-checked', 'aria-selected', 'aria-pressed', 'aria-current', 'aria-label', 'open'];
      const states = [...document.querySelectorAll(attrs.map((a) => `[${a}]`).join(','))].map((e) => `${name(e)}:${attrs.map((a) => e.getAttribute(a) ?? '').join(',')}`);
      const fields = [...document.querySelectorAll('input, textarea, select')].map((e) => (e as HTMLInputElement).value);
      return [location.href, document.title, document.activeElement ? name(document.activeElement) : '', states.join('|'), fields.join('|')];
    })
    .catch(() => null);
}

/** Premier pas de la mesure dont l'empreinte diffère de celle d'avant la mesure : largeur, rang, parties changées. */
export function firstChange(start: StatePrint | null, marks: { at: { width: number; touch: boolean; step: number; of: number; restored?: true }; print: StatePrint | null }[]) {
  if (!start) return null;
  for (const m of marks) {
    if (!m.print) continue;
    const parts = stateParts.filter((_, i) => m.print![i] !== start[i]);
    if (!parts.length) continue;
    const where = m.at.restored
      ? `au retour à la largeur de départ ${m.at.width} px`
      : `à la largeur ${m.at.width} px${m.at.touch ? ' tactile' : ''} (pas ${m.at.step} sur ${m.at.of} de la mesure)`;
    return { width: m.at.width, step: m.at.restored ? null : m.at.step, text: `état changé ${where} : ${parts.join(', ')}` };
  }
  return null;
}

/**
 * Navigateurs du banc : un sans fenêtre pour les rejeux, un visible pour les sessions, et les mêmes sur la carte graphique
 * pour les projets qui la déclarent (`browser.gpu`) ; lancés au premier usage, avec la même mesure de couverture.
 */
export class Browsers {
  private open = new Map<string, Promise<Browser>>();

  async get(visible: boolean, gpu = false): Promise<Browser> {
    const key = `${visible ? 'visible' : 'sans fenêtre'}${gpu ? ', carte graphique' : ''}`;
    const known = this.open.get(key);
    if (known && (await known.then((b) => b.isConnected(), () => false))) return known;
    // Une autre demande a pu relancer ce navigateur pendant l'attente.
    const current = this.open.get(key);
    if (current && current !== known) return current;
    const launched = chromiumOf().then((chromium) =>
      chromium.launch({ headless: visible ? headlessSessions() : true, args: gpu ? [...measuredChromiumArgs, ...gpuChromiumArgs] : measuredChromiumArgs }),
    );
    this.open.set(key, launched);
    return launched;
  }

  async close(): Promise<void> {
    await Promise.all([...this.open.values()].map((launched) => launched.then((b) => b.close()).catch(() => {})));
  }
}

/** Geste joué sur la page du parcours, rejoué tel quel par la page de mesure ; `playedMs` : temps de page du pas, horloge tenue ; `restore` : rechargement d'une adresse. */
type JourneyEntry = { action: BrowserAction; baseUrl: string; uploadDir: string; contract: Contract; visited: string[]; failed: boolean; playedMs?: number } | { restore: string | null };

/** Réponse reçue par la page du parcours, rendue à la page de mesure à la même requête. */
type Observed = { status: number; headers: Record<string, string>; body: Buffer };

/** WebSocket de la page du parcours : trames envoyées ; trames reçues, avec le nombre de gestes joués et de trames envoyées à leur réception. */
type ObservedSocket = { url: string; sent: (string | Buffer)[]; frames: { after: number; sentBefore: number; payload: string | Buffer }[] };

/** Types de ressources dont la réponse est rendue telle qu'observée ; toute méthode autre que GET et HEAD l'est aussi. */
const observedTypes = new Set(['document', 'fetch', 'xhr']);

/** Page de mesure : contexte isolé (cookies, stockage, workers) qui suit la page du parcours en rejouant ses pas. */
type Mirror = {
  context: BrowserContext;
  page: Page;
  clock: PageClock | undefined;
  cdp: CDPSession;
  /** Pas du parcours déjà rejoués. */
  done: number;
  /** Rang de la prochaine réponse observée à rendre, par requête. */
  used: Map<string, number>;
  /** Pendant la mesure, les lectures vont au serveur et aucune réponse observée n'est consommée. */
  state: { measuring: boolean };
  /** WebSocket de la page de mesure, chacune liée à celle de même adresse et de même rang sur la page du parcours. */
  sockets: { route: WebSocketRoute; observed: ObservedSocket | undefined; sent: number; written: number; ids: IdPairs }[];
  inflight: number;
  lastActivity: number;
  /** Mesurée au moins une fois : une page jamais mesurée qui diffère du parcours n'est pas reconstruite. */
  measured: boolean;
};

const pointerFine = [
  { name: 'pointer', value: 'fine' },
  { name: 'any-pointer', value: 'fine' },
  { name: 'hover', value: 'hover' },
  { name: 'any-hover', value: 'hover' },
];

/** Différence de deux arbres d'accessibilité, vide s'ils sont égaux : lignes propres à chacun, trois au plus. */
export function ariaDifference(left: string[], right: string[], leftLabel: string, rightLabel: string): string {
  if (left.length === right.length && left.every((line, i) => line === right[i])) return '';
  const shown = (lines: string[]) => lines.slice(0, 3).map((l) => l.trim()).join(' ; ') + (lines.length > 3 ? ` (+${lines.length - 3})` : '');
  const onlyLeft = left.filter((l) => !right.includes(l));
  const onlyRight = right.filter((l) => !left.includes(l));
  const parts = [onlyLeft.length ? `${leftLabel} : ${shown(onlyLeft)}` : '', onlyRight.length ? `${rightLabel} : ${shown(onlyRight)}` : ''].filter(Boolean);
  return parts.join(' · ') || 'mêmes éléments dans un autre ordre';
}

const namedLine = /^(\s*- )([\w-]+) "((?:[^"\\]|\\.)*)"(.*)$/;

/**
 * Renommages seuls entre deux arbres : mêmes lignes au même rang, sauf des éléments de même rôle et mêmes attributs dont
 * seul le nom a changé (« Copié ! » revenu à « Copier »). Rend la liste des renommages, vide quand les arbres diffèrent
 * autrement (élément apparu, disparu, rôle ou état changé) ou sont égaux.
 */
export function renamedOnly(before: string[], after: string[]): string[] {
  if (before.length !== after.length) return [];
  const renamed: string[] = [];
  for (let i = 0; i < before.length; i++) {
    if (before[i] === after[i]) continue;
    const a = namedLine.exec(before[i]);
    const b = namedLine.exec(after[i]);
    if (!a || !b || a[1] !== b[1] || a[2] !== b[2] || a[4] !== b[4]) return [];
    renamed.push(`${a[2]} « ${a[3]} » → « ${b[3]} »`);
  }
  return renamed;
}

/** Texte dont chaque nombre est ramené au même : deux images d'une page animée ne diffèrent plus par leurs compteurs. */
const sameNumbers = (text: string): string => text.replace(/\d+/g, '0');

export class Tab implements Runner {
  readonly kind = 'browser';
  context: BrowserContext;
  page: Page;
  cdp: CDPSession;
  private tracked: Tracked[] = [];
  /** Requêtes mesurées au dernier pas, par l'entrée rendue dans ses mesures : un pas `wait` reprend celles qu'on lui remet. */
  private measuredEntries = new Map<NetworkEntry, Tracked>();
  /** Action du pas en cours tant qu'elle n'a pas rendu la main ; null ensuite. */
  private acting: BrowserAction | null = null;
  /** Règles volatiles du projet appliquées aux noms des cibles (StepOptions.rules), reprises par la page de mesure. */
  private nameRules: Pick<Rules, 'volatile'> | undefined;
  /** Instants des navigations du document principal : une requête abandonnée après l'une d'elles est partie avec sa page. */
  departures: number[] = [];
  private inflight = 0;
  private lastActivity = Date.now();
  /** Dernière trame WebSocket envoyée par la page, dernière reçue. */
  private wsSentAt = 0;
  private wsReceivedAt = 0;
  private consoleErrors: string[] = [];
  /** Page unique d'un site externe : fenêtres ouvertes par la page, refermées. */
  private alone = false;
  private readonly closedWindows: string[] = [];
  private initScripts: string[] = [];
  private cookies: SessionCookie[] = [];
  /** Gestes joués sur la page du parcours depuis son ouverture ou son dernier rechargement par `restore`. */
  private journey: JourneyEntry[] = [];
  private observed = new Map<string, Observed[]>();
  private sockets: ObservedSocket[] = [];
  /** La mesure a changé la page du parcours : les mesures suivantes se font à part. */
  private apart = false;
  private observing = new Set<Promise<void>>();
  private mirror: Mirror | null = null;

  private requests: AppRequests;
  /** Zones passagères du projet (display.json) : sélecteurs, attente au plus, fichier lu, sélecteurs posés dans la page. */
  private transient = { selectors: [] as string[], waitMs: transientWaitDefaultMs, from: null as string | null, installed: '' };
  /** Textes des notifications apparues depuis le début du pas en cours. */
  private transientSeen: string[] = [];
  /** Page dessinée sur la carte graphique, redessinée sans fin : ses nombres (chronomètre, vitesse) changent à chaque image. */
  private animated = false;
  /** Horloge de la page quand le contrat la fait tenir par le banc (clockScript parmi les scripts initiaux). */
  private clock: PageClock | undefined;
  /** Normalise un arbre avant la comparaison d'avant et d'après la mesure d'affichage : règles volatiles du projet. */
  private sameAria: (lines: string[]) => string[] = (lines) => lines;

  private constructor(context: BrowserContext, page: Page, cdp: CDPSession) {
    this.context = context;
    this.page = page;
    this.cdp = cdp;
    this.requests = new AppRequests(cdp);
  }

  /**
   * Ouvre un onglet dans un contexte neuf ; `cookies` : session d'un compte, posée avant le premier pas ; `initScripts` :
   * textes des scripts initiaux du projet, installés dans chaque page avant ses propres scripts.
   */
  static async open(browser: Browser, cookies: SessionCookie[] = [], initScripts: string[] = []): Promise<Tab> {
    const context = await browser.newContext({ viewport: { width: 1100, height: 800 }, locale: 'fr-FR', permissions: pagePermissions });
    for (const content of initScripts) await context.addInitScript({ content });
    if (cookies.length) await context.addCookies(cookies);
    const page = await context.newPage();
    const cdp = await context.newCDPSession(page);
    await cdp.send('Emulation.setEmulatedMedia', {
      features: [
        { name: 'pointer', value: 'fine' },
        { name: 'any-pointer', value: 'fine' },
        { name: 'hover', value: 'hover' },
        { name: 'any-hover', value: 'hover' },
      ],
    });
    const tab = new Tab(context, page, cdp);
    tab.initScripts = initScripts;
    if (initScripts.includes(clockScript)) tab.clock = new PageClock(page);
    tab.cookies = cookies;
    page.on('response', (response) => tab.retain(response));
    await tab.collect(cdp, '');
    const pageTarget = ((await cdp.send('Target.getTargetInfo')) as { targetInfo: { targetId: string } }).targetInfo.targetId;
    page.on('framenavigated', (frame) => void tab.attachFrame(frame, pageTarget));
    page.on('framedetached', (frame) => {
      const known = tab.frameSessions.get(frame);
      tab.frameSessions.delete(frame);
      void known?.cdp.detach().catch(() => {});
    });
    page.on('websocket', (ws) => {
      const observed: ObservedSocket = { url: ws.url(), sent: [], frames: [] };
      tab.sockets.push(observed);
      ws.on('framereceived', (frame) => observed.frames.push({ after: tab.journey.length, sentBefore: observed.sent.length, payload: frame.payload }));
      ws.on('framesent', (frame) => {
        observed.sent.push(frame.payload);
        tab.wsSentAt = tab.lastActivity = Date.now();
      });
      ws.on('framereceived', () => {
        tab.wsReceivedAt = tab.lastActivity = Date.now();
      });
    });
    page.on('request', (request) => {
      const living = tab.isLiving(request);
      if (!living) {
        tab.inflight++;
        tab.lastActivity = Date.now();
      }
      const url = new URL(request.url());
      tab.tracked.push({
        entry: { method: request.method(), origin: url.origin, path: url.pathname + url.search, status: 0, type: request.resourceType(), durationMs: 0, ...(living ? { living } : {}) },
        started: Date.now(),
        startedNs: hrNs(),
        request,
      });
    });
    // Corps reçu en entier : la requête compte pour finie, la page le lise ou non.
    const bodies = new ReceivedBodies((url) => {
      const t = tab.tracked.find((x) => x.answered && !x.settled && x.request.url() === url);
      if (!t) return;
      t.settled = true;
      t.entry.durationMs = Date.now() - t.started;
      t.endedNs = hrNs();
      if (t.entry.living) return;
      tab.inflight = Math.max(0, tab.inflight - 1);
      tab.lastActivity = Date.now();
    });
    cdp.on('Network.responseReceived', (e) => bodies.response(e));
    cdp.on('Network.dataReceived', (e) => bodies.data(e));
    cdp.on('Network.loadingFinished', (e) => bodies.forget(e));
    cdp.on('Network.loadingFailed', (e) => bodies.forget(e));
    await cdp.send('Network.enable');
    // Départ du document : dès la requête de navigation du cadre principal, avant le déchargement qui abandonne ses requêtes.
    page.on('request', (request) => {
      if (request.isNavigationRequest() && request.frame() === page.mainFrame()) tab.departures.push(Date.now());
    });
    const done = async (request: Request, failure?: string) => {
      const t = tab.tracked.find((x) => x.request === request);
      if (t?.settled) return;
      if (t) {
        t.answered = true;
        t.entry.durationMs = Date.now() - t.started;
        t.endedNs = hrNs();
        const benign = failure ? benignAbort(failure, { bodyReceived: false, departedDuring: tab.departures.some((at) => at >= t.started) }) : null;
        if (benign === 'page-departed') t.entry.departed = true;
        else if (failure) t.entry.failure = failure;
        else t.entry.status = (await request.response().catch(() => null))?.status() ?? 0;
      }
      if (t?.entry.living) return;
      tab.inflight = Math.max(0, tab.inflight - 1);
      tab.lastActivity = Date.now();
    };
    page.on('response', (response) => {
      const t = tab.tracked.find((x) => x.request === response.request());
      if (t && !t.answered) {
        t.answered = true;
        t.entry.status = response.status();
        t.entry.durationMs = Date.now() - t.started;
        t.endedNs = hrNs();
      }
    });
    page.on('requestfinished', (r) => void done(r));
    page.on('requestfailed', (r) => void done(r, r.failure()?.errorText || 'échec'));
    page.on('console', (msg) => {
      if (msg.type() === 'error' && !msg.text().startsWith('Failed to load resource')) tab.consoleErrors.push(msg.text());
    });
    page.on('pageerror', (error) => tab.consoleErrors.push(`pageerror: ${error.message}`));
    return tab;
  }

  /**
   * Collecte V8 d'une session : scripts analysés (cartes de sources) et couverture précise. La couverture d'un document
   * qui part (navigation, rechargement) est relevée pendant son beforeunload, où le document est arrêté sur un point
   * d'arrêt d'événement : une fois la navigation commencée, Chromium ne transmet plus de commande au document sortant.
   */
  private async collect(cdp: CDPSession, key: string): Promise<void> {
    cdp.on('Debugger.scriptParsed', (e: { scriptId?: string; sourceMapURL?: string }) => {
      if (e.scriptId && e.sourceMapURL) this.sourceMapUrls.set(key + e.scriptId, e.sourceMapURL);
    });
    cdp.on('Debugger.paused', (e: { reason: string; data?: { eventName?: string } }) => {
      if (e.reason !== 'EventListener' || e.data?.eventName !== 'listener:beforeunload') return;
      this.departing = this.departing.then(async () => {
        try {
          const contract = this.coverageContract;
          if (contract) this.departed.push(...(await this.takeSessionCoverage(contract, cdp, key)));
        } finally {
          await cdp.send('Debugger.resume').catch(() => {});
        }
      });
    });
    await cdp.send('Debugger.enable');
    await cdp.send('Profiler.enable');
    await cdp.send('Profiler.startPreciseCoverage', { callCount: true, detailed: true });
    const listener = "addEventListener('beforeunload', () => {})";
    await cdp.send('Page.enable').catch(() => {});
    await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: listener }).catch(() => {});
    await cdp.send('Runtime.evaluate', { expression: listener }).catch(() => {});
    await cdp.send('DOMDebugger.setEventListenerBreakpoint', { eventName: 'beforeunload' }).catch(() => {});
  }

  /** Contrat du pas en cours : la couverture d'un document qui part n'est relevée que pendant un pas. */
  private coverageContract: Contract | null = null;
  /** Couverture des documents partis pendant le pas, ajoutée à celle relevée à sa fin. */
  private departed: (V8Script & { source?: string; sourceMap?: string })[] = [];
  private departing: Promise<void> = Promise.resolve();

  /** Iframes que Chromium exécute dans un autre processus : leur propre session V8, rattachée à chaque navigation. */
  frameSessions = new Map<Frame, { cdp: CDPSession; targetId: string; key: string }>();
  private frameKeys = 0;

  private async attachFrame(frame: Frame, pageTarget: string): Promise<void> {
    if (frame === this.page.mainFrame()) return;
    const session = await this.context.newCDPSession(frame).catch(() => null);
    if (!session) return;
    const info = (await session.send('Target.getTargetInfo').catch(() => null)) as { targetInfo: { targetId: string } } | null;
    const targetId = info?.targetInfo.targetId;
    const known = this.frameSessions.get(frame);
    if (!targetId || targetId === pageTarget || known?.targetId === targetId) {
      await session.detach().catch(() => {});
      return;
    }
    if (known) await known.cdp.detach().catch(() => {});
    const key = `${++this.frameKeys}:`;
    this.frameSessions.set(frame, { cdp: session, targetId, key });
    await this.collect(session, key).catch(() => {});
  }

  /** Sessions V8 de la page et de ses iframes hors processus. */
  private v8Sessions(): { cdp: CDPSession; key: string }[] {
    return [{ cdp: this.cdp, key: '' }, ...this.frameSessions.values()];
  }

  async close(): Promise<void> {
    await this.closeMirror();
    await this.preparing;
    await this.closeMirror();
    await this.requests.close();
    await this.context.close().catch(() => {});
  }

  observe() {
    return this.measure();
  }

  /** Recharge l'adresse donnée, ou une page vide ; rend l'adresse chargée. */
  restore(url: string | null): Promise<string | null> {
    this.journey = [{ restore: url }];
    this.observed.clear();
    this.sockets = [];
    void this.closeMirror();
    return url ? this.page.goto(url, { timeout: 5000 }).then(() => url, () => null) : this.page.goto('about:blank').then(() => null, () => null);
  }

  /** Retient la réponse d'une requête de la page du parcours que la page de mesure devra recevoir à l'identique. */
  private retain(response: Response): void {
    const request = response.request();
    const method = request.method();
    if (!observedTypes.has(request.resourceType()) && (method === 'GET' || method === 'HEAD')) return;
    const headers = response.headers();
    if ((headers['content-type'] ?? '').includes('text/event-stream')) return;
    // Le corps rendu est décodé : ses en-têtes d'encodage et de longueur ne valent plus.
    for (const name of ['content-encoding', 'content-length', 'transfer-encoding']) delete headers[name];
    const seen: Observed = { status: response.status(), headers, body: Buffer.alloc(0) };
    const key = `${method} ${response.url()}`;
    this.observed.set(key, [...(this.observed.get(key) ?? []), seen]);
    const reading: Promise<void> = response.body().then((body) => {
      seen.body = body;
    }, () => {}).finally(() => this.observing.delete(reading));
    this.observing.add(reading);
  }

  /**
   * Page de mesure dans un contexte isolé, aux cookies et scripts initiaux de la page du parcours. Une requête déjà vue
   * sur la page du parcours reçoit la réponse observée au même rang ; une écriture jamais vue est bloquée ; une lecture
   * jamais vue va au serveur. Les trames WebSocket de la page de mesure ne partent pas.
   */
  private async openMirror(): Promise<Mirror> {
    const browser = this.context.browser();
    if (!browser) throw new Error('navigateur de la page du parcours introuvable');
    const context = await browser.newContext({ viewport: this.page.viewportSize() ?? { width: 1100, height: 800 }, locale: 'fr-FR', serviceWorkers: 'block', permissions: pagePermissions });
    try {
      for (const content of this.initScripts) await context.addInitScript({ content });
      if (this.cookies.length) await context.addCookies(this.cookies);
      const used = new Map<string, number>();
      const state = { measuring: false };
      await context.route('**/*', (route) => {
        const request = route.request();
        const method = request.method();
        if (!state.measuring) {
          const key = `${method} ${request.url()}`;
          const rank = used.get(key) ?? 0;
          const seen = this.observed.get(key)?.[rank];
          if (seen) {
            used.set(key, rank + 1);
            return route.fulfill(seen).catch(() => {});
          }
        }
        return (method === 'GET' || method === 'HEAD' ? route.continue() : route.abort('blockedbyclient')).catch(() => {});
      });
      const sockets: Mirror['sockets'] = [];
      const opened = new Map<string, number>();
      // Aucune trame ne part vers le serveur ; la page de mesure reçoit celles de la page du parcours, dans leur ordre,
      // chacune après les écritures qui la précédaient, et aux identifiants que la page de mesure a tirés pour ces écritures.
      await context.routeWebSocket(/.*/, (route) => {
        const rank = opened.get(route.url()) ?? 0;
        opened.set(route.url(), rank + 1);
        const socket: Mirror['sockets'][number] = { route, observed: this.sockets.filter((s) => s.url === route.url())[rank], sent: 0, written: 0, ids: new Map() };
        route.onMessage((payload) => {
          const seen = socket.observed?.sent[socket.written];
          if (seen !== undefined) correlate(socket.ids, seen, payload);
          socket.written++;
          if (this.mirror) this.pushFrames(this.mirror);
        });
        sockets.push(socket);
        if (this.mirror) this.pushFrames(this.mirror);
      });
      const page = await context.newPage();
      const cdp = await context.newCDPSession(page);
      await cdp.send('Emulation.setEmulatedMedia', { features: pointerFine });
      const mirror: Mirror = {
        context,
        page,
        clock: this.clock && new PageClock(page),
        cdp,
        done: 0,
        used,
        state,
        sockets,
        inflight: 0,
        lastActivity: Date.now(),
        measured: false,
      };
      page.on('request', (request) => {
        if (this.isLiving(request)) return;
        mirror.inflight++;
        mirror.lastActivity = Date.now();
      });
      const done = (request: Request) => {
        if (this.isLiving(request)) return;
        mirror.inflight = Math.max(0, mirror.inflight - 1);
        mirror.lastActivity = Date.now();
      };
      page.on('requestfinished', done);
      page.on('requestfailed', done);
      return mirror;
    } catch (e) {
      await context.close().catch(() => {});
      throw e;
    }
  }

  /**
   * Envoie à la page de mesure les trames reçues par la page du parcours jusqu'au geste qu'elle a rejoué. Une trame reçue
   * après une écriture attend que la page de mesure ait fait la même (sauf `force`) : son accusé porte alors ses identifiants.
   * Rend vrai quand une trame reste retenue.
   */
  private pushFrames(mirror: Mirror, force = false): boolean {
    let held = false;
    for (const socket of mirror.sockets) {
      const frames = socket.observed?.frames ?? [];
      while (socket.sent < frames.length && frames[socket.sent]!.after <= mirror.done) {
        const frame = frames[socket.sent]!;
        if (!force && socket.written < frame.sentBefore) {
          held = true;
          break;
        }
        socket.route.send(rewrite(socket.ids, frame.payload));
        socket.sent++;
      }
    }
    return held;
  }

  private async closeMirror(): Promise<void> {
    this.mirrorGeneration++;
    const mirror = this.mirror;
    this.mirror = null;
    await mirror?.context.close().catch(() => {});
  }

  /** Page de mesure en construction pendant que le parcours continue ; la mesure suivante l'attend. */
  private preparing: Promise<void> | null = null;
  /** Change à chaque fermeture de la page de mesure : une construction d'une génération passée s'arrête. */
  private mirrorGeneration = 0;

  /**
   * Reconstruit en arrière-plan une page de mesure aux pas déjà joués, après une mesure qui a changé la précédente : le
   * pas suivant du parcours se joue pendant ce temps, et la mesure suivante n'a plus que ce pas à rejouer.
   */
  private prepareMirror(): void {
    const generation = this.mirrorGeneration;
    const upTo = this.journey.length;
    this.preparing = (async () => {
      const mirror = await this.openMirror();
      if (generation !== this.mirrorGeneration) return void (await mirror.context.close().catch(() => {}));
      this.mirror = mirror;
      this.pushFrames(mirror);
      const failure = await this.replay(mirror, upTo, { replayed: 0 }, generation);
      // Un pas impossible est rejoué par la mesure suivante, qui en dit la raison.
      if (failure && generation === this.mirrorGeneration) await this.closeMirror();
    })()
      .catch(() => {})
      .finally(() => {
        this.preparing = null;
      });
  }

  /** Rejoue sur la page de mesure les pas du parcours jusqu'au rang `upTo` ; rend la raison d'un pas impossible. */
  private async replay(mirror: Mirror, upTo: number, stats: { replayed: number }, generation = this.mirrorGeneration): Promise<string> {
    while (mirror.done < upTo) {
      if (generation !== this.mirrorGeneration) return 'page de mesure fermée';
      const entry = this.journey[mirror.done]!;
      const from = mirror.clock?.played ?? 0;
      try {
        if ('restore' in entry) await mirror.page.goto(entry.restore ?? 'about:blank', { timeout: 5000 });
        else if ('viewport' in entry.action) await setScreen(mirror.page, mirror.cdp, entry.action.viewport);
        else await perform(mirror.page, entry.action, entry.baseUrl, actionTimeoutDefaultMs, entry.visited, entry.uploadDir, this.nameRules, undefined, mirror.clock, entry.contract);
      } catch (e) {
        if (!('restore' in entry) && !entry.failed) {
          return `pas ${mirror.done + 1} (${describeBrowserAction(entry.action)}) impossible sur la page de mesure : ${String((e as Error).message || e).split('\n')[0]}`;
        }
      }
      mirror.done++;
      stats.replayed++;
      this.pushFrames(mirror);
      await this.settleMirror(mirror);
      if (mirror.clock && 'playedMs' in entry && entry.playedMs !== undefined) {
        while (mirror.clock.played - from < entry.playedMs) {
          await mirror.clock.run(Math.min(clockSliceMs, entry.playedMs - (mirror.clock.played - from)));
          await this.settleMirror(mirror);
        }
      }
      // Écriture que la page de mesure n'a pas refaite : les trames qui la suivaient partent quand même.
      if (this.pushFrames(mirror, true)) await this.settleMirror(mirror);
    }
    return '';
  }

  private async settleMirror(mirror: Mirror): Promise<void> {
    const deadline = Date.now() + 10000;
    const actionEnd = Date.now();
    await mirror.page.waitForLoadState('load', { timeout: 10000 }).catch(() => {});
    while (Date.now() < deadline) {
      if (mirror.inflight === 0 && Date.now() - mirror.lastActivity >= quietMs && Date.now() - actionEnd >= minWaitMs) return;
      await sleep(10);
    }
  }

  /** Arbre d'accessibilité de la page, zones passagères exclues. */
  private async aria(page: Page): Promise<string[]> {
    return (await this.withoutTransient(page, () => frameAria(page.mainFrame(), 3000).catch(() => []))).value;
  }

  /** Relevé fait zones passagères retirées de l'arbre ; rend aussi les lignes de texte de ces zones. */
  private async withoutTransient<T>(page: Page, read: () => Promise<T>): Promise<{ value: T; transientLines: string[] }> {
    const selectors = this.transient.selectors;
    if (!selectors.length) return { value: await read(), transientLines: [] };
    const transientLines = await page.evaluate(hideTransient, selectors).catch(() => []);
    try {
      return { value: await read(), transientLines };
    } finally {
      await page.evaluate(showTransient).catch(() => {});
    }
  }

  /** Lit les zones passagères de display.json une fois par fichier et pose leur relevé dans la page du parcours. */
  private async useTransient(contract: Contract): Promise<void> {
    const from = contract.display ?? '';
    if (this.transient.from !== from) {
      this.transient.from = from;
      let display: ReturnType<typeof loadDisplay> = null;
      try {
        display = loadDisplay(contract);
      } catch {
        display = null;
      }
      this.transient.selectors = display?.transientSelectors ?? [];
      this.transient.waitMs = display?.transientWaitMs ?? transientWaitDefaultMs;
    }
    const key = JSON.stringify(this.transient.selectors);
    if (!this.transient.selectors.length || this.transient.installed === key) return;
    if (!this.transient.installed) {
      await this.context.exposeBinding('__ctbTransientSeen', (source: { page: Page | null }, text: string) => {
        if (source.page === this.page && typeof text === 'string') this.transientSeen.push(text);
      });
    }
    this.transient.installed = key;
    await this.context.addInitScript(recordTransient, this.transient.selectors);
    await this.page.evaluate(recordTransient, this.transient.selectors).catch(() => {});
  }

  /** Attend, au plus l'attente déclarée, que les zones passagères de la page soient vides ; null sans zone déclarée. */
  private async transientGone(page: Page): Promise<{ ms: number; capped: boolean } | null> {
    const selectors = this.transient.selectors;
    if (!selectors.length) return null;
    // Horloge tenue : rien ne disparaît entre deux pas ; la notification est masquée pendant la mesure.
    if (this.clock) return { ms: 0, capped: false };
    const started = Date.now();
    const capped = await page
      .waitForFunction(transientEmpty, selectors, { timeout: Math.max(1, this.transient.waitMs), polling: 50 })
      .then(() => false)
      .catch(() => true);
    return { ms: Date.now() - started, capped };
  }

  /** Arbre de la page au plus tard après `waitMs`, dès qu'il égale `target`. */
  private async converge(page: Page, target: string[], waitMs: number): Promise<string[]> {
    const deadline = Date.now() + waitMs;
    for (;;) {
      const aria = await this.aria(page);
      if (!ariaDifference(this.sameAria(target), this.sameAria(aria), '', '') || Date.now() >= deadline) return aria;
      await sleep(100);
    }
  }

  /**
   * Amène la page de mesure à l'état de la page du parcours en rejouant les pas qui lui manquent ; une page de mesure qui
   * en diffère est reconstruite une fois depuis le premier pas. Rend la différence restante, vide quand les arbres sont égaux.
   */
  private async follow(target: string[], stats: { replayed: number; opened: number; rebuiltFor?: string }): Promise<string> {
    await Promise.race([Promise.all(this.observing), sleep(2000)]);
    if (this.preparing) await this.preparing;
    for (;;) {
      if (!this.mirror) {
        this.mirror = await this.openMirror();
        stats.opened++;
      }
      const mirror = this.mirror;
      const fresh = !mirror.measured;
      this.pushFrames(mirror);
      const failure = await this.replay(mirror, this.journey.length, stats);
      const difference =
        failure || ariaDifference(this.sameAria(target), this.sameAria(await this.converge(mirror.page, target, 3000)), 'page du parcours seulement', 'page de mesure seulement');
      if (!difference) return '';
      await this.closeMirror();
      if (fresh) return difference;
      stats.rebuiltFor = difference;
    }
  }

  private onFrame: ((jpeg: string) => void) | null = null;
  private handleFrame = (frame: { data: string; sessionId: number }) => {
    void this.cdp.send('Page.screencastFrameAck', { sessionId: frame.sessionId }).catch(() => {});
    this.onFrame?.(frame.data);
  };

  /** Images de la page en JPEG, émises par Chromium à chaque repeint, tant que la source est démarrée. */
  frames(): { start(onFrame: (jpeg: string) => void): Promise<void>; stop(): Promise<void> } {
    return {
      start: async (onFrame) => {
        if (this.onFrame) return;
        this.onFrame = onFrame;
        this.cdp.on('Page.screencastFrame', this.handleFrame);
        await this.cdp.send('Page.startScreencast', { format: 'jpeg', quality: 60, maxWidth: 1100, maxHeight: 800 });
      },
      stop: async () => {
        if (!this.onFrame) return;
        this.onFrame = null;
        this.cdp.off('Page.screencastFrame', this.handleFrame);
        await this.cdp.send('Page.stopScreencast');
      },
    };
  }

  /** Temps d'attente de stabilisation du pas en cours, sommé sur ses appels à settle(). */
  private settleTime: SettleTime = { networkMs: 0, renderingMs: 0, capped: false };

  /** Signal « scène prête » du site, qui remplace le silence du réseau. */
  private ready: SiteSettings['ready'];

  /** Rien n'est plus attendu : la scène est prête quand le site dit à quoi cela se voit, sinon le réseau s'est tu. */
  private async calm(actionEnd: number): Promise<boolean> {
    if (this.requests.waiting || Date.now() - actionEnd < minWaitMs) return false;
    if (this.ready) return this.page.evaluate(sceneReady, this.ready.gone).catch(() => false);
    const quiet = Date.now() - Math.max(this.lastActivity, this.requests.admittedAt);
    // Une trame envoyée sans trame reçue depuis attend sa réponse, au plus wsReplyMs.
    const awaitingReply = this.wsSentAt > this.wsReceivedAt && Date.now() - this.wsSentAt < wsReplyMs;
    return this.inflight === 0 && !awaitingReply && quiet >= quietMs;
  }

  /** `until` : temps de page à atteindre avant le calme, horloge tenue. */
  private async settle(until = 0): Promise<void> {
    const started = Date.now();
    let rendering = 0;
    try {
      await this.settleWithin(started + (this.ready?.maxMs ?? 10000), until, (ms, capped) => {
        rendering += ms;
        if (capped) this.settleTime.capped = true;
      });
    } finally {
      this.settleTime.renderingMs += rendering;
      this.settleTime.networkMs += Date.now() - started - rendering;
    }
  }

  private async settleWithin(deadline: number, until: number, rendered: (ms: number, capped: boolean) => void): Promise<void> {
    const actionEnd = Date.now();
    await this.page.waitForLoadState('load', { timeout: 10000 }).catch(() => {});
    while (Date.now() < deadline) {
      if (await this.calm(actionEnd)) {
        // Le calme du réseau ne suffit pas : une tâche encore en file dans la page (minuterie, rendu, page occupée) peut
        // lancer une requête, une transition peut montrer un élément qui s'en va. Calme seulement si rien n'a bougé depuis.
        const activity = Math.max(this.lastActivity, this.requests.admittedAt);
        if (this.clock && this.clock.played < until) {
          await this.clock.run(Math.min(clockSliceMs, until - this.clock.played));
          continue;
        }
        const limit = Math.min(renderingWaitMs, Math.max(0, deadline - Date.now()));
        const renderStart = Date.now();
        const { capped } = await settleRendering(this.page, limit);
        rendered(Date.now() - renderStart, capped);
        if (this.ready || (this.inflight === 0 && this.requests.waiting === 0 && Math.max(this.lastActivity, this.requests.admittedAt) === activity)) return;
        continue;
      }
      await sleep(10);
    }
    this.settleTime.capped = true;
  }

  /** Attend, au plus `ms`, la réponse des requêtes du pas encore sans réponse. */
  private async finishRequests(ms: number): Promise<void> {
    const deadline = Date.now() + ms;
    while (this.tracked.some((t) => !t.answered && !t.entry.living) && Date.now() < deadline) await sleep(10);
  }

  /** Pas sur un site externe : la page précédente est assez ancienne, et une fenêtre que la page ouvre est refermée. */
  private async visitSite(contract: SiteContract): Promise<void> {
    if (!this.alone) {
      this.alone = true;
      this.page.on('popup', (popup) => {
        this.closedWindows.push(`fenêtre refermée, une page à la fois : ${popup.url()}`);
        void popup.close().catch(() => undefined);
      });
    }
    const { origin, pageDelayMs } = await policyOf(contract);
    await awaitVisit(origin, pageDelayMs);
  }

  /** Ce qu'un pas sur un site externe a refusé, refermé, ou laissé hors de la comparaison en échec. */
  private siteWarnings(entries: NetworkEntry[]): string[] {
    const failed = entries.filter((e) => e.living && (e.failure || e.status >= 400)).length;
    return [...this.requests.refused(), ...this.closedWindows.splice(0), ...(failed ? [`${failed} requête(s) vivante(s) en échec, hors de la comparaison et des invariants`] : [])];
  }

  /** Requête vivante du projet (flux, tuiles) : elle n'est pas attendue. */
  private isLiving(request: Request): boolean {
    const url = new URL(request.url());
    return livingRule(url.pathname + url.search, 'network', this.nameRules) !== null;
  }

  private sources = new Map<string, string>();
  private sourceMapUrls = new Map<string, string>();
  private sourceMapBodies = new Map<string, string | null>();

  private async fetchSourceMap(scriptUrl: string, rawMapUrl: string): Promise<string | null> {
    if (rawMapUrl.startsWith('data:')) return inlineSourceMap(rawMapUrl);
    let resolvedUrl: string;
    try {
      resolvedUrl = new URL(rawMapUrl, scriptUrl).href;
    } catch {
      return null;
    }
    if (this.sourceMapBodies.has(resolvedUrl)) return this.sourceMapBodies.get(resolvedUrl)!;
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 3000);
      timer.unref?.();
      try {
        const res = await fetch(resolvedUrl, { signal: ctrl.signal });
        if (!res.ok) {
          this.sourceMapBodies.set(resolvedUrl, null);
          return null;
        }
        const text = await res.text();
        this.sourceMapBodies.set(resolvedUrl, text);
        return text;
      } finally {
        clearTimeout(timer);
      }
    } catch {
      this.sourceMapBodies.set(resolvedUrl, null);
      return null;
    }
  }

  async reactionCoverage(contract: Contract, pool: pg.Pool): Promise<StepCoverage> {
    await this.awaitStableScreen(browserScreenWaitMs()).catch(() => null);
    return mapCoverage(pool, contract, await this.takeBrowserCoverage(contract));
  }

  async takeBrowserCoverage(contract: Contract): Promise<(V8Script & { source?: string; sourceMap?: string })[]> {
    await this.departing;
    const all: (V8Script & { source?: string; sourceMap?: string })[] = this.departed.splice(0);
    for (const { cdp, key } of this.v8Sessions()) all.push(...(await this.takeSessionCoverage(contract, cdp, key)));
    return all;
  }

  private async takeSessionCoverage(contract: Contract, cdp: CDPSession, key: string): Promise<(V8Script & { source?: string; sourceMap?: string })[]> {
    const taken = (await cdp.send('Profiler.takePreciseCoverage').catch(() => ({ result: [] }))) as any;
    const scripts = taken.result as (V8Script & { source?: string; sourceMap?: string })[];
    const appOrigin = new URL(contract.baseUrl).origin;
    const hasBrowserSources = contract.sources.some((src) => src.side === 'browser');
    for (const s of scripts) {
      if (!s.scriptId || !s.url) continue;
      const direct = urlToSource(contract, s.url);
      let sameOriginBundle = false;
      if (!direct && hasBrowserSources) {
        try {
          sameOriginBundle = new URL(s.url).origin === appOrigin;
        } catch {
          sameOriginBundle = false;
        }
      }
      if (!direct && !sameOriginBundle) continue;
      if (!this.sources.has(key + s.scriptId)) {
        const r = (await cdp.send('Debugger.getScriptSource', { scriptId: s.scriptId }).catch(() => null)) as any;
        if (r) this.sources.set(key + s.scriptId, r.scriptSource);
      }
      s.source = this.sources.get(key + s.scriptId);
      if (!direct && sameOriginBundle && s.source) {
        const smUrl = this.sourceMapUrls.get(key + s.scriptId) || extractSourceMapUrl(s.source);
        if (smUrl) {
          const body = await this.fetchSourceMap(s.url, smUrl);
          if (body) s.sourceMap = body;
        }
      }
    }
    return scripts;
  }

  /** Pose les cookies d'une session renouvelée. */
  async setCookies(cookies: SessionCookie[]): Promise<void> {
    if (!cookies.length) return;
    this.cookies = [...this.cookies.filter((c) => !cookies.some((n) => n.name === c.name && n.domain === c.domain && n.path === c.path)), ...cookies];
    await this.context.addCookies(cookies);
    await this.mirror?.context.addCookies(cookies).catch(() => {});
  }

  /**
   * Mesure l'affichage de la page dans son état, à toutes les largeurs du projet. Par défaut sur la page du parcours ;
   * à part (`measure: "apart"`, ou après une mesure qui a changé la page du parcours) dans la page de mesure, amenée à
   * l'état du parcours. Dans tous les cas l'arbre d'accessibilité de la page du parcours doit être celui d'avant la mesure.
   */
  async display(config: DisplayConfig, rules?: Rules): Promise<DisplayResult> {
    this.sameAria = (lines) => {
      const masked = rules ? withoutLiving(lines, 'aria', rules).kept.map((line) => mask(line, 'aria', rules, {}).masked) : lines;
      return this.animated ? masked.map(sameNumbers) : masked;
    };
    const zones = config.transientSelectors ?? [];
    if (zones.length) {
      this.transient.selectors = zones;
      this.transient.waitMs = config.transientWaitMs ?? transientWaitDefaultMs;
      // Une notification apparue pendant la mesure n'est pas un défaut de la page mesurée.
      config = { ...config, ignoreSelectors: [...(config.ignoreSelectors ?? []), ...zones] };
    }
    await this.transientGone(this.page);
    const before = await this.aria(this.page);
    const width = this.page.viewportSize()?.width ?? 1100;
    const defect = (result: DisplayResult, title: string, value: string, expected: string) => {
      result.error ??= value;
      result.findings.push({ rule: displayMeasureRule, title, width, touch: false, element: 'page', label: 'arbre d’accessibilité', value, expected });
      return result;
    };
    let result: DisplayResult;
    if ((this.apart || config.measure === 'apart') && !this.alone && this.journey.length) {
      const t0 = performance.now();
      const stats: { replayed: number; opened: number; rebuiltFor?: string } = { replayed: 0, opened: 0 };
      const difference = await this.follow(before, stats).catch((e) => `page de mesure : ${String((e as Error).message || e).split('\n')[0]}`);
      if (difference) {
        result = defect({ widths: [], findings: [], images: [], durationMs: Math.round(performance.now() - t0) }, 'Page de mesure différente de la page du parcours', difference, 'la page de mesure à l’état de la page du parcours');
      } else {
        const followMs = Math.round(performance.now() - t0);
        const mirror = this.mirror!;
        // Une notification rejouée sur la page de mesure n'est pas attendue : elle est masquée pendant la mesure.
        const masked = zones.length > 0 && (await mirror.page.evaluate(maskTransientContent, zones).then(() => true, () => false));
        mirror.state.measuring = true;
        mirror.measured = true;
        try {
          result = await measureDisplay(this.surface(mirror.page, mirror.cdp), config);
        } finally {
          await backToFullscreen(mirror.cdp);
          mirror.state.measuring = false;
          if (masked) await mirror.page.evaluate(unmaskTransientContent).catch(() => {});
        }
        // Une page de mesure que la mesure a changée est remplacée, reconstruite pendant le pas suivant du parcours.
        const a0 = performance.now();
        await this.settleMirror(mirror);
        await settleRendering(mirror.page, renderingWaitMs);
        if (ariaDifference(this.sameAria(before), this.sameAria(await this.aria(mirror.page)), '', '')) {
          await this.closeMirror();
          this.prepareMirror();
        }
        result.apart = { followMs, ...stats, afterMs: Math.round(performance.now() - a0) };
        result.durationMs = Math.round(performance.now() - t0);
      }
    } else {
      // Empreinte d'état prise après chaque largeur : dit à quel pas de la mesure la page a changé, si elle change.
      const start = await statePrint(this.page);
      const marks: { at: Parameters<NonNullable<DisplaySurface['checkpoint']>>[0]; print: StatePrint | null }[] = [];
      const masked = this.clock !== undefined && zones.length > 0 && (await this.page.evaluate(maskTransientContent, zones).then(() => true, () => false));
      const surface: DisplaySurface = { ...this.surface(), checkpoint: async (at) => void marks.push({ at, print: await statePrint(this.page) }) };
      try {
        result = await measureDisplay(surface, config);
      } finally {
        await backToFullscreen(this.cdp);
        if (masked) await this.page.evaluate(unmaskTransientContent).catch(() => {});
      }
      this.changedAt = firstChange(start, marks);
    }
    const after = await this.converge(this.page, before, 1000);
    const changed = ariaDifference(this.sameAria(before), this.sameAria(after), 'disparu', 'apparu');
    // Seuls des noms ont changé, éléments et états inchangés : un libellé passager revenu seul (« Copié ! ») pendant la
    // mesure. Les largeurs mesurées restent jugées ; la mesure est dite non concluante, sans défaut ni page de mesure à part.
    const renamed = changed ? renamedOnly(this.sameAria(before), this.sameAria(after)) : [];
    if (renamed.length) {
      const at = this.changedAt;
      result.findings.push({
        rule: displayMeasureRule,
        title: 'Mesure non concluante à cette largeur',
        width: at?.width ?? width,
        touch: false,
        element: 'page',
        label: 'arbre d’accessibilité',
        value: `nom changé seul pendant la mesure : ${renamed.join(' ; ')}`,
        expected: 'la page du parcours inchangée pendant la mesure',
        detail: at ? at.text : 'largeur du changement non déterminée ; les autres largeurs sont mesurées',
        severity: 'indicator',
      });
    } else if (changed) {
      this.apart = true;
      const at = this.changedAt;
      defect(
        result,
        'Mesure d’affichage qui change la page du parcours',
        changed,
        config.measure === 'apart' || this.alone ? 'la page du parcours inchangée par la mesure' : 'la page du parcours inchangée par la mesure ; déclarez "measure": "apart" dans display.json',
      );
      const finding = result.findings[result.findings.length - 1];
      finding.detail = at ? at.text : 'pas de la mesure où l’état a changé non déterminé (adresse, titre, focus, états ARIA et champs inchangés à chaque largeur)';
      if (at) finding.width = at.width;
    }
    this.changedAt = null;
    return result;
  }

  /** Premier pas de la mesure d'affichage en cours où l'empreinte d'état a changé. */
  private changedAt: ReturnType<typeof firstChange> = null;

  /** Page vue par le moteur d'affichage ; par défaut la page du parcours. */
  surface(page: Page = this.page, cdp: CDPSession = this.cdp): DisplaySurface {
    return {
      viewport: () => page.viewportSize() ?? { width: 1100, height: 800 },
      touching: () => touchScreens.has(page),
      resize: async (width, height) => {
        // Une fenêtre en plein écran ne se redimensionne pas : la page en sort, et y revient après la mesure (backToFullscreen).
        await leaveFullscreen(page, cdp);
        await page.setViewportSize({ width, height });
      },
      /**
       * Chaque fonction du moteur est posée une fois par document (window.__ctbDisplay) puis appelée par son nom : une
       * fonction renvoyée à chaque appel serait un script de plus pour la couverture du pas suivant. Le résultat revient
       * en JSON, que Playwright transmet plus vite qu'un objet de centaines de champs.
       */
      evaluate: async (fn, arg) => {
        const call = `(async () => { const f = window.__ctbDisplay?.[${JSON.stringify(fn.name)}]; if (!f) return '\u0000'; return JSON.stringify(await f(${JSON.stringify(arg ?? null)})); })()`;
        let text = (await page.evaluate(call)) as string | undefined;
        if (text === '\u0000') {
          await page.evaluate(`window.__ctbDisplay = Object.assign(window.__ctbDisplay || {}, { ${JSON.stringify(fn.name)}: (({ setTimeout, requestAnimationFrame }) => (${fn.toString()}))(window.__ctbClock?.native ?? window) })`);
          text = (await page.evaluate(call)) as string | undefined;
        }
        return text === undefined ? (undefined as any) : JSON.parse(text);
      },
      screenshot: async (maxHeight) => {
        await revealBlocks(page, maxHeight, renderingWaitMs);
        const size = await page.evaluate(() => ({ width: document.documentElement.clientWidth, height: document.documentElement.scrollHeight }));
        const height = Math.min(size.height, maxHeight);
        const jpeg = await page.screenshot({ type: 'jpeg', quality: 60, fullPage: true, clip: { x: 0, y: 0, width: size.width, height } });
        return { jpeg, width: size.width, height };
      },
      settle: () => settleRendering(page, renderingWaitMs),
      touch: async (on) => {
        if (!on) await page.emulateMedia({});
        await emulateTouch(cdp, on);
      },
    };
  }


  /**
   * Attend, au plus `waitMs`, que l'écran de la page satisfasse `expected` : une application qui charge lentement (écran
   * de chargement, minuteur, message poussé, requêtes encore à venir) est mesurée une fois son écran affiché, ses
   * requêtes restant dans le pas. Sans correspondance, le pas est comparé à la fin du délai.
   */
  private async awaitScreen(
    expected: (screen: { url: string; aria: string[]; text: string[] }) => boolean,
    waitMs: number,
  ): Promise<{ matched: boolean; waitedMs: number; measured: Omit<Measures, 'network' | 'console' | 'durationMs'> }> {
    const start = Date.now();
    const deadline = start + waitMs;
    for (;;) {
      const measured = await this.measure();
      if (expected(measured)) return { matched: true, waitedMs: Date.now() - start, measured };
      if (Date.now() >= deadline) return { matched: false, waitedMs: Date.now() - start, measured };
      await this.elapse(Math.min(100, Math.max(0, deadline - Date.now())));
      await this.settle();
    }
  }

  /** Temps qui passe pour la page : celui de son horloge quand le banc la tient. */
  private elapse(ms: number): Promise<unknown> {
    return this.clock ? this.clock.run(ms) : sleep(ms);
  }

  /**
   * Sans écran attendu (enregistrement) : attend, au plus `waitMs`, que l'écran ne change plus pendant `stableScreenMs`.
   * Un écran de chargement suivi d'une requête que l'application n'a pas encore envoyée n'est pas pris pour l'écran du pas.
   * Les nombres d'une page animée ne comptent pas.
   */
  private async awaitStableScreen(waitMs: number): Promise<Omit<Measures, 'network' | 'console' | 'durationMs'>> {
    const deadline = Date.now() + waitMs;
    const still = (lines: string[], measure: string) => {
      const { kept } = withoutLiving(lines, measure, this.nameRules);
      return this.animated ? kept.map(sameNumbers) : kept;
    };
    const key = (m: { url: string; aria: string[]; text: string[] }) => JSON.stringify([m.url, still(m.aria, 'aria'), still(m.text, 'text')]);
    let measured = await this.measure();
    let last = key(measured);
    const time = () => this.clock?.played ?? Date.now();
    let since = time();
    while (Date.now() < deadline && time() - since < stableScreenMs) {
      await this.elapse(this.clock ? clockSliceMs : Math.min(100, Math.max(0, deadline - Date.now())));
      await this.settle();
      measured = await this.measure();
      const now = key(measured);
      if (now !== last) {
        last = now;
        since = time();
      }
    }
    return measured;
  }

  async shot(): Promise<{ jpeg: Uint8Array; width: number; height: number }> {
    const size = this.page.viewportSize() ?? (await this.page.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight })));
    const jpeg = await this.page.screenshot({ type: 'jpeg', quality: 70, timeout: 5000 });
    return { jpeg, width: size.width, height: size.height };
  }

  async measure(): Promise<Omit<Measures, 'network' | 'console' | 'durationMs'>> {
    const page = this.page;
    const { value: aria, transientLines } = await this.withoutTransient(page, () => frameAria(page.mainFrame(), 3000).catch(() => []));
    const text = (await page.locator('body').innerText({ timeout: 3000 }).catch(() => ''))
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean);
    // Le texte des zones passagères est relevé à part (measures.transient), une fois par notification.
    for (const line of transientLines) {
      const at = text.indexOf(line);
      if (at >= 0) text.splice(at, 1);
    }
    const pageHeight = await page.evaluate(() => document.documentElement.scrollHeight).catch(() => 0);
    return { url: page.url(), aria, text, pageHeight };
  }

  /** Requête de la page répondue pendant ce pas (ou restée en vol au pas précédent), de même méthode et chemin. */
  private answeredDuringStep(want: NonNullable<WaitFor['request']>): boolean {
    return this.tracked.some((t) => t.answered && waitRequestMatches(t.entry, want, this.nameRules));
  }

  /** Titres des blocs dépliables, à la suite des cibles de l'arbre d'accessibilité. */
  summaries(): Promise<Target[]> {
    return summaryTargets(this.page);
  }

  waitingOn(): string {
    if (this.acting) return `l'action ${describeBrowserAction(this.acting)}`;
    const pending = this.tracked.filter((t) => !t.answered && !t.settled).map((t) => `${t.entry.method} ${t.entry.path}`);
    if (pending.length) return `la réponse de ${[...new Set(pending)].slice(0, 5).join(', ')}${pending.length > 5 ? ` et ${pending.length - 5} autres` : ''}`;
    return 'la stabilisation du rendu ou l\'écran attendu';
  }

  async step(options: StepOptions): Promise<StepResult> {
    const { action: anyAction, contract, pool, server, actionTimeoutMs = contract.site ? siteActionTimeoutMs : actionTimeoutDefaultMs, visited = [], onTrace, expectScreen, screenWaitMs = browserScreenWaitMs() } = options;
    const action = anyAction as BrowserAction;
    await this.requests.use(server, pool, contract);
    this.ready = contract.site?.ready;
    if (isSite(contract)) await this.visitSite(contract);
    const traceId = trackTrace(hex(16));
    onTrace?.(traceId);
    const actionSpanId = hex(8);
    await this.useTransient(contract);
    this.transientSeen = [];
    await this.departing;
    for (const { cdp } of this.v8Sessions()) await cdp.send('Profiler.takePreciseCoverage').catch(() => null);
    this.departed = [];
    this.coverageContract = contract;
    this.nameRules = options.rules;
    this.animated = drawsOnGpu(contract);
    const holder = this.requests.begin(traceId, actionSpanId);
    this.lastActivity = Date.now();
    // Une requête restée en vol à la clôture du pas précédent est rangée au pas où elle se termine.
    // Requête finie entre deux pas (minuterie après le pas précédent, pendant que l'agent choisit le suivant) : un pas
    // `wait` la prend, elle lui appartient ; un autre pas ne la compte pas.
    // Requête mesurée au pas précédent que le rejeu remet à ce `wait` (handOverToWait) : elle lui appartient aussi.
    const handed = new Set((options.handedOver ?? []).map((e) => this.measuredEntries.get(e)).filter((t): t is Tracked => t !== undefined));
    this.tracked = this.tracked.filter((t) => !t.answered || ('wait' in action && (!t.measured || handed.has(t))));
    this.measuredEntries = new Map();
    this.consoleErrors = [];
    this.settleTime = { networkMs: 0, renderingMs: 0, capped: false };
    const startedAt = new Date();
    const t0 = performance.now();
    const startNs = hrNs(t0);
    let error: string | null = null;
    let uploaded: UploadedFile[] | null = null;
    // Inscrit avant le geste : une trame WebSocket reçue pendant le pas est rendue à la page de mesure après ce geste.
    const uploadDir = uploadDirOf(contract.dir);
    const entry: Exclude<JourneyEntry, { restore: string | null }> = { action, baseUrl: contract.baseUrl, uploadDir, contract, visited: [...visited], failed: false };
    this.journey.push(entry);
    const playedBefore = this.clock?.played ?? 0;
    try {
      if ('upload' in action) uploaded = describeUploads(uploadDir, action.upload.files);
      this.acting = action;
      if ('viewport' in action) await setScreen(this.page, this.cdp, action.viewport);
      else await perform(this.page, action, contract.baseUrl, actionTimeoutMs, visited, uploadDir, this.nameRules, (want) => this.answeredDuringStep(want), this.clock, contract);
    } catch (e) {
      error = String((e as Error).message || e).split('\n')[0];
      entry.failed = true;
    } finally {
      this.acting = null;
    }
    // Horloge tenue : la page joue la durée que la référence a gardée, sinon une durée fixe après le geste.
    if (this.clock) await this.settle(options.playedMs === undefined ? this.clock.played + clockAfterGestureMs : playedBefore + options.playedMs);
    else await this.settle();
    const t1 = performance.now();
    const durationMs = Math.round(t1 - t0);
    let screen: StepResult['screen'];
    let lastMeasure: Omit<Measures, 'network' | 'console' | 'durationMs'> | null = null;
    if (!error && expectScreen && screenWaitMs > 0) {
      const awaited = await this.awaitScreen(expectScreen, screenWaitMs);
      screen = { matched: awaited.matched, waitedMs: awaited.waitedMs };
      lastMeasure = awaited.measured;
    } else if (!error && screenWaitMs > 0 && options.playedMs === undefined) {
      lastMeasure = await this.awaitStableScreen(screenWaitMs);
    }
    await this.finishRequests(inflightAtCloseMs);
    const finished = this.tracked.filter((t) => t.answered);
    // Une requête reprise d'un pas précédent a déjà son span et sa trace serveur dans ce pas-là.
    const fresh = finished.filter((t) => !t.measured);
    for (const t of finished) t.measured = true;
    const network = finished.map((t) => ({ ...t.entry, ...(isDoubled(t.request) ? { doubled: true as const } : {}) }));
    this.measuredEntries = new Map(network.map((e, i) => [e, finished[i]!]));
    const appOrigin = new URL(contract.baseUrl).origin;
    const staticOrInternal = /(?:^\/__ctb\/|^\/(?:favicon\.ico|icon\.svg|apple-touch-icon)|\.(?:css|m?js|map|png|jpe?g|webp|svg|woff2?|ttf|ico)(?:[?#]|$))/i;
    const expectedServer = fresh.filter(
      (t) =>
        !contract.site &&
        t.request.url().startsWith(appOrigin) &&
        !t.entry.failure &&
        t.entry.method !== 'OPTIONS' &&
        t.entry.status !== 0 &&
        t.entry.status !== 304 &&
        !staticOrInternal.test(t.entry.path),
    ).length;
    const serverScripts = await this.requests.end(holder);
    const spanWaitMs = defaultSpanWaitMs(contract.baseUrl);
    const expectedSpans = contract.traces ? expectedServer : 0;
    const received = await waitForServerSpans(pool, traceId, expectedSpans, spanWaitMs);
    if (expectedServer > 0 && hasRemoteCoverageCollector()) {
      await waitForRemoteCoverage(traceId).catch(() => 0);
    }
    const warnings = received < expectedSpans ? [`traces serveur : ${received} reçue(s) sur ${expectedSpans} requête(s) vers l'application après ${spanWaitMs} ms`] : [];
    if (contract.site) warnings.push(...this.siteWarnings(fresh.map((t) => t.entry)));
    const vitals = contract.site ? await this.page.evaluate(readVitals).catch(() => null) : null;
    const baseMeasure = lastMeasure && lastMeasure.url === this.page.url() ? lastMeasure : await this.measure();
    // Une notification encore affichée disparaîtrait pendant la mesure d'affichage ou entre deux pas : le pas attend qu'elle parte.
    const gone = await this.transientGone(this.page);
    if (this.clock) entry.playedMs = this.clock.played - playedBefore;
    if (gone) {
      this.settleTime.transientMs = gone.ms;
      if (gone.capped) this.settleTime.transientCapped = true;
    }
    const measures: Measures = {
      ...baseMeasure,
      network,
      console: [...this.consoleErrors],
      durationMs,
      settle: { ...this.settleTime },
      ...(entry.playedMs === undefined ? {} : { playedMs: entry.playedMs }),
      ...(uploaded ? { uploaded } : {}),
      ...(vitals ? { vitals } : {}),
      ...(gone ? { transient: [...this.transientSeen] } : {}),
    };
    const browserScripts = await this.takeBrowserCoverage(contract);
    const localCoverage = await mapCoverage(pool, contract, [...browserScripts, ...serverScripts]);
    const remoteCoverage = await resolveRemoteCoverage(pool, contract, takeRemoteCoverage(traceId));
    const coverage = mergeStepCoverage(localCoverage, remoteCoverage);
    const endNs = hrNs(t1);
    const spans: SpanRow[] = [
      {
        trace_id: traceId,
        span_id: actionSpanId,
        parent_span_id: null,
        source: 'bench',
        service: 'continuous-test-bench',
        name: describeBrowserAction(action),
        kind: 1,
        start_ns: String(startNs),
        end_ns: String(endNs),
        status_code: error ? 2 : 1,
        attributes: { action, error },
      },
      ...fresh.map((t) => {
        const s = t.startedNs;
        // Le span de la requête est celui que son traceparent a porté : le span serveur qui l'a reçu en est l'enfant.
        const sent = this.requests.sent.take(t.request.method(), t.request.url());
        return {
          trace_id: sent?.traceId ?? traceId,
          span_id: sent?.spanId ?? hex(8),
          parent_span_id: sent ? sent.parentSpanId : actionSpanId,
          source: 'browser' as const,
          service: 'chromium',
          name: `${t.entry.method} ${t.entry.path}`,
          kind: 3,
          start_ns: String(s),
          end_ns: String(t.endedNs ?? s + BigInt(t.entry.durationMs) * 1000000n),
          status_code: t.entry.failure || t.entry.status >= 500 ? 2 : 1,
          attributes: { 'http.request.method': t.entry.method, 'url.path': t.entry.path, 'http.response.status_code': t.entry.status, type: t.entry.type },
        };
      }),
    ];
    await insertSpans(pool, spans);
    settleTrace(traceId);
    const serverCoverageExpected = contract.coverage === undefined || Boolean(contract.coverage.server) || hasRemoteCoverageCollector();
    if (serverCoverageExpected && !Object.values(coverage).some((c) => c.side === 'server') && expectedServer) {
      warnings.push(
        `couverture serveur absente : ${serverScripts.missed ?? (hasRemoteCoverageCollector() ? 'aucune donnée reçue pour cette trace' : 'inspecteur non joint')}`,
      );
    }
    return { action, outcome: error ? 'failed' : 'done', error, measures, coverage, traceId, startedAt, durationMs, warnings, ...(screen ? { screen } : {}) };
  }
}
