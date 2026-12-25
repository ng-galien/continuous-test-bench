import { Tab, type Browsers } from '../browser.ts';
import { drawsOnGpu, initScriptsOf, loadRules } from '../config.ts';
import { sceneReady } from '../page-conditions.ts';
import { SiteGuard, type SiteContract } from './guard.ts';
import { awaitVisit } from './pace.ts';
import type { SitePolicy } from './policy.ts';
import { Traffic } from './traffic.ts';

/** Ouverture d'une page d'un site externe : gardée, observée, au rythme du contrat, jusqu'à ce que son contenu soit posé. */

const loadMs = 45_000;
/** Page posée : son contenu ne change plus pendant `steadyMs`. L'attente ne lit pas le réseau, qu'un flux ouvert occupe sans fin, et elle est bornée. */
const steadyMs = 2000;
const settleMaxMs = 15_000;

export type SiteStage = { contract: SiteContract; policy: SitePolicy; browsers: Browsers };
export type Opened = { tab: Tab; guard: SiteGuard; traffic: Traffic; console: string[] };

/** Dans la page : vrai quand le nombre d'éléments et la longueur du texte n'ont pas bougé pendant `forMs`. */
function contentSteady(forMs: number): boolean {
  const store = window as { ctbSteady?: { mark: string; since: number } };
  const mark = `${document.getElementsByTagName('*').length}:${document.body?.innerText.length ?? 0}`;
  if (store.ctbSteady?.mark !== mark) store.ctbSteady = { mark, since: performance.now() };
  return performance.now() - store.ctbSteady.since >= forMs;
}

/** Page neuve à cette taille, gardée et observée, encore vide. */
export async function blankPage({ contract, policy, browsers }: SiteStage, size: { width: number; height: number }, touch: boolean): Promise<Opened> {
  const tab = await Tab.open(await browsers.get(false, drawsOnGpu(contract)), [], initScriptsOf(contract));
  const cdp = await tab.context.newCDPSession(tab.page);
  const guard = await SiteGuard.on(cdp, policy);
  const traffic = await Traffic.on(cdp, loadRules(contract));
  const console: string[] = [];
  tab.page.on('console', (message) => {
    if (['error', 'warning'].includes(message.type())) console.push(`${message.type()} : ${message.text()}`);
  });
  tab.page.on('pageerror', (error) => console.push(`exception : ${error.message}`));
  await tab.page.setViewportSize(size);
  if (touch) await tab.surface().touch(true);
  return { tab, guard, traffic, console };
}

/** Attend, sans dépasser la limite, que la scène soit prête et que son contenu ne bouge plus. */
export async function settled({ contract }: Pick<SiteStage, 'contract'>, { page }: Pick<Tab, 'page'>): Promise<void> {
  const { ready } = contract.site;
  if (ready) await page.waitForFunction(sceneReady, ready.gone, { timeout: ready.maxMs ?? settleMaxMs, polling: 250 }).catch(() => undefined);
  await page.waitForFunction(contentSteady, steadyMs, { timeout: settleMaxMs, polling: 250 }).catch(() => undefined);
}

/** Ouvre l'adresse et rend les en-têtes de sa réponse. */
export async function visit({ contract, policy }: SiteStage, { page }: Pick<Tab, 'page'>, path: string): Promise<Record<string, string>> {
  await awaitVisit(policy.origin, policy.pageDelayMs);
  const response = await page.goto(contract.baseUrl + path, { waitUntil: 'load', timeout: loadMs });
  return response?.headers() ?? {};
}

export async function openSettled(stage: SiteStage, path: string, size: { width: number; height: number }, touch: boolean): Promise<Opened> {
  const opened = await blankPage(stage, size, touch);
  await visit(stage, opened.tab, path);
  await settled(stage, opened.tab);
  return opened;
}
