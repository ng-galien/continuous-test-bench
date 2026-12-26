import type pg from 'pg';
import type { Contract, Rules } from './config.ts';
import type { Measures, NetworkEntry } from './compare.ts';
import type { StepCoverage } from './coverage.ts';
import { mergeStepCoverage } from './step-trace.ts';
import type { ServerCoverage } from './inspector.ts';
import type { FrameSource } from './live.ts';
import type { DisplayConfig } from './display/config.ts';
import type { DisplayResult } from './display/sweep.ts';
import type { Target } from './targets.ts';
import { browserActionSchema, describeBrowserAction, Tab, type BrowserAction, type Browsers, type SessionCookie } from './browser.ts';
import { describeHttpAction, httpActionSchema, HttpClient, type HttpAction } from './http.ts';

/** Interface d'un pilote : le moteur exécute et mesure un pas sans connaître le navigateur ni le client HTTP. */

export type Action = BrowserAction | HttpAction;
export type DriverKind = 'browser' | 'http';

export type StepResult = {
  action: Action;
  outcome: 'done' | 'failed';
  error: string | null;
  measures: Measures;
  coverage: StepCoverage;
  traceId: string;
  startedAt: Date;
  durationMs: number;
  warnings: string[];
  /** Attente de l'écran attendu : atteint ou non, durée ajoutée par le banc (hors durée du pas). */
  screen?: { matched: boolean; waitedMs: number };
};

export type StepOptions = {
  action: Action;
  contract: Contract;
  pool: pg.Pool;
  server: ServerCoverage;
  actionTimeoutMs?: number;
  /** Adresse de chaque pas précédent de l'exécution, pour revisit. */
  visited?: string[];
  /** Valeurs des variables sensibles, masquées dans ce que le pilote écrit (traces). */
  hidden?: Record<string, string>;
  /** Valeurs des variables, pour les {{nom}} des captures et des assertions d'un pas HTTP. */
  variables?: Record<string, string>;
  /** Reçoit l'identifiant de trace du pas avant l'action. */
  onTrace?: (traceId: string) => void;
  /**
   * Écran attendu après l'action (rejeu d'une référence) : le pilote de navigateur attend, au plus `screenWaitMs`, que
   * l'adresse, l'arbre d'accessibilité et le texte de la page le satisfassent avant de mesurer le pas.
   */
  expectScreen?: (screen: { url: string; aria: string[]; text: string[] }) => boolean;
  screenWaitMs?: number;
  /** Temps de page que la référence a joué à ce pas (horloge tenue par le banc) : le pilote joue la même durée. */
  playedMs?: number;
  /** Règles volatiles du projet : une partie variable du nom d'une cible (compteur) ne la fait pas manquer. */
  rules?: Pick<Rules, 'volatile'>;
  /**
   * Pas `wait` rejoué : requêtes mesurées au pas précédent (entrées de ses mesures) que sa référence n'attendait pas et
   * que ce `wait` attend ; elles lui appartiennent (handOverToWait).
   */
  handedOver?: NetworkEntry[];
};

export interface Runner {
  readonly kind: DriverKind;
  step(options: StepOptions): Promise<StepResult>;
  /** Ce que le pas en cours attend encore (action, réponses en vol, rendu), pour le message d'un pas coupé. */
  waitingOn?(): string;
  /**
   * Mesure l'affichage de la page pilotée ; absent pour un pilote sans page. `rules` : règles volatiles du projet,
   * appliquées à la comparaison de l'arbre d'avant et d'après la mesure.
   */
  display?(config: DisplayConfig, rules?: Rules): Promise<DisplayResult>;
  /** Copie de la fenêtre pilotée (jpeg) ; absent pour un pilote sans page. */
  shot?(): Promise<Shot>;
  /** Titres des blocs dépliables de la page, désignables par un pas ; absent pour un pilote sans page. */
  summaries?(): Promise<Target[]>;
  /** Images de la page pilotée ; null pour un pilote sans page. */
  frames(): FrameSource | null;
  observe(): Promise<unknown>;
  /**
   * Couverture du code de la page exécuté depuis le pas précédent, une fois l'écran stable : réaction de la page à un pas
   * joué à côté d'elle (pas HTTP sous un compte). Absent pour un pilote sans page.
   */
  reactionCoverage?(contract: Contract, pool: pg.Pool): Promise<StepCoverage>;
  /** Pose les cookies d'une session de compte renouvelée ; absent pour un pilote sans navigateur. */
  setCookies?(cookies: SessionCookie[]): Promise<void>;
  /** Remet le pilote sur l'adresse d'un pas après un redémarrage de l'application ; rend l'adresse rechargée. */
  restore(url: string | null): Promise<string | null>;
  close(): Promise<void>;
}

/** Copie de la fenêtre d'un pas. */
export type Shot = { jpeg: Uint8Array; width: number; height: number };

/**
 * Écran d'un pas puis sa mesure d'affichage, dans cet ordre : le balayage des largeurs redimensionne la page, ce qui referme
 * un menu ou laisse une scène à une autre taille. La capture montre l'écran que la personne a sous les yeux.
 */
export async function shotThenDisplay<D>(shot: () => Promise<Shot | null>, display: () => Promise<D>): Promise<{ shot: Shot | null; display: D }> {
  const taken = await shot();
  return { shot: taken, display: await display() };
}

/**
 * Pilote d'un pas HTTP joué à côté d'une page (compte `as` dans un parcours de navigateur) : le code que la page exécute
 * en réaction (notification poussée, rendu) est attribué à ce pas.
 */
export function besidePage(client: Runner, page: Runner): Runner {
  return {
    kind: client.kind,
    frames: () => client.frames(),
    observe: () => client.observe(),
    restore: (url) => client.restore(url),
    close: () => client.close(),
    waitingOn: () => client.waitingOn?.() ?? 'la réponse du serveur',
    async step(options) {
      const result = await client.step(options);
      if (result.outcome !== 'done' || !page.reactionCoverage) return result;
      const reaction = await page.reactionCoverage(options.contract, options.pool).catch(() => null);
      return reaction ? { ...result, coverage: mergeStepCoverage(result.coverage, reaction) } : result;
    },
  };
}

/** Pas d'un parcours enregistré : action de navigateur, ou pas HTTP lu d'un texte Hurl. */
export const actionSchema = { type: 'object', oneOf: [...browserActionSchema.oneOf, httpActionSchema] } as const;
/** Action qu'un agent envoie par session_act : de navigateur seulement ; un pas HTTP s'écrit en texte Hurl. */
export const browserInputSchema = { type: 'object', oneOf: browserActionSchema.oneOf } as const;

export const kindOf = (action: unknown): DriverKind => (action && typeof action === 'object' && 'request' in action ? 'http' : 'browser');

/**
 * Sorte d'un parcours : celle de son premier pas qui n'est pas joué sous un autre compte (`as`) ; un parcours de
 * navigateur peut commencer par une requête d'un autre compte, sa page s'ouvrant au premier pas de navigateur.
 */
export const journeyKind = (actions: readonly unknown[]): DriverKind => {
  const own = actions.find((a) => asAccountOf(a) === null);
  return own === undefined ? (actions.length ? 'http' : 'browser') : kindOf(own);
};

/** Compte d'un pas HTTP joué sous un autre compte que celui du parcours ; null sinon. */
export function asAccountOf(action: unknown): string | null {
  if (!action || typeof action !== 'object' || !('request' in action) || !('as' in action)) return null;
  return typeof action.as === 'string' ? action.as : null;
}

export function describeAction(action: Action): string {
  return kindOf(action) === 'http' ? describeHttpAction(action as HttpAction) : describeBrowserAction(action as BrowserAction);
}

/**
 * Ouvre le pilote d'une sorte : un onglet de navigateur (visible pour une session) ou un client HTTP. `cookies` : session
 * d'un compte, posée dans le contexte du navigateur ; un pas HTTP reçoit la sienne par ses variables. `initScripts` : textes
 * des scripts initiaux du projet, installés dans chaque page du navigateur. `gpu` : navigateur sur la carte graphique.
 */
export async function openRunner(kind: DriverKind, browsers: Browsers, visible: boolean, cookies: SessionCookie[] = [], initScripts: string[] = [], gpu = false): Promise<Runner> {
  if (kind === 'http') return new HttpClient();
  return Tab.open(await browsers.get(visible, gpu), cookies, initScripts);
}
