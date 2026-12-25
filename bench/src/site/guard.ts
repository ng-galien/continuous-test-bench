import type { CDPSession } from '../browser.ts';
import type { Contract } from '../config.ts';
import { markVisit } from './pace.ts';
import { refusalOf, sitePolicy, type SitePolicy } from './policy.ts';
import { closedRobots, openRobots, parseRobots, type Robots } from './robots.ts';

/**
 * Garde d'une page ouverte sur un site externe : chaque requête vers le site est arrêtée avant de partir (CDP Fetch), et
 * refusée quand elle écrit, envoie un formulaire ou demande une page que robots.txt ferme. Le cache du navigateur reste
 * le sien et rien n'est ajouté aux requêtes.
 */

export type SiteContract = Contract & Required<Pick<Contract, 'site'>>;
export const isSite = (contract: Contract): contract is SiteContract => contract.site !== undefined;

const robotsKeptMs = 60 * 60_000;
const robotsOf = new Map<string, { at: number; robots: Promise<Robots> }>();

async function readRobots(origin: string): Promise<Robots> {
  const response = await fetch(`${origin}/robots.txt`, { signal: AbortSignal.timeout(10_000) });
  if (response.ok) return parseRobots(await response.text());
  return response.status >= 500 ? closedRobots : openRobots;
}

/** Consignes du site, relues au plus une fois par heure ; un site injoignable n'ouvre rien. */
export function siteRobots(baseUrl: string): Promise<Robots> {
  const { origin } = new URL(baseUrl);
  const known = robotsOf.get(origin);
  if (known && Date.now() - known.at < robotsKeptMs) return known.robots;
  const robots = readRobots(origin).catch(() => {
    robotsOf.delete(origin);
    return closedRobots;
  });
  robotsOf.set(origin, { at: Date.now(), robots });
  return robots;
}

export const policyOf = async (contract: SiteContract): Promise<SitePolicy> => sitePolicy(contract.baseUrl, contract.site, await siteRobots(contract.baseUrl));

export class SiteGuard {
  private refused: string[] = [];
  /** Adresses qu'un formulaire de la page vient de demander. */
  private submitted = new Set<string>();
  private readonly cdp: CDPSession;
  private readonly policy: SitePolicy;

  private constructor(cdp: CDPSession, policy: SitePolicy) {
    this.cdp = cdp;
    this.policy = policy;
  }

  static async on(cdp: CDPSession, policy: SitePolicy): Promise<SiteGuard> {
    const guard = new SiteGuard(cdp, policy);
    cdp.on('Page.frameRequestedNavigation', (e) => {
      if (e.reason === 'formSubmissionGet' || e.reason === 'formSubmissionPost') guard.submitted.add(e.url);
    });
    cdp.on('Fetch.requestPaused', (e) => void guard.judge(e.requestId, { method: e.request.method, url: e.request.url, document: e.resourceType === 'Document' }));
    await cdp.send('Page.enable');
    await cdp.send('Network.setBypassServiceWorker', { bypass: true });
    await cdp.send('Fetch.enable', { patterns: [{ urlPattern: `${policy.origin}/*`, requestStage: 'Request' }] });
    return guard;
  }

  private async judge(requestId: string, asked: { method: string; url: string; document: boolean }): Promise<void> {
    const refusal = refusalOf({ ...asked, form: asked.document && this.submitted.delete(asked.url) }, this.policy);
    if (refusal) this.refused.push(refusal);
    else if (asked.document) markVisit(this.policy.origin);
    const answer = refusal
      ? this.cdp.send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' })
      : this.cdp.send('Fetch.continueRequest', { requestId });
    // Page partie ou fermée pendant l'arrêt : Chromium a déjà abandonné la requête.
    await answer.catch(() => undefined);
  }

  /** Refus prononcés depuis la dernière lecture. */
  take(): string[] {
    return this.refused.splice(0);
  }
}
