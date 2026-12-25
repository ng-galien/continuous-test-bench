import { Browsers, Tab } from '../browser.ts';
import { initScriptsOf, loadDisplay, loadRules } from '../config.ts';
import { withoutLiving } from '../living.ts';
import { parseTargets } from '../targets.ts';
import { readAccessibility } from './accessibility.ts';
import type { PageAudit, SiteAudit } from './audit-model.ts';
import { readDisplay } from './display-reading.ts';
import { policyOf, SiteGuard, siteRobots, type SiteContract } from './guard.ts';
import { checkLinks } from './links.ts';
import { awaitVisit } from './pace.ts';
import { readLinks, readStorage, readTags } from './page-reading.ts';
import { refusalOf, type SitePolicy } from './policy.ts';
import { statesOf } from './states-reached.ts';
import { Traffic } from './traffic.ts';
import { readVitals, type Vitals } from './vitals.ts';

/** Relevé complet d'un site externe : une page à la fois, au rythme du contrat, sans un geste ni une écriture. */

const pagesMax = 50;
const loadMs = 45_000;
/** Page posée : son contenu ne change plus pendant `steadyMs`. L'attente ne lit pas le réseau, qu'un flux ouvert occupe sans fin, et elle est bornée. */
const steadyMs = 2000;
const settleMaxMs = 15_000;
const desktop = { width: 1440, height: 900 };
const phone = { width: 390, height: 844 };

type Stage = { contract: SiteContract; policy: SitePolicy; browsers: Browsers };
type Opened = { tab: Tab; guard: SiteGuard; traffic: Traffic; console: string[] };

async function readSitemap(contract: SiteContract, policy: SitePolicy): Promise<{ url: string; pages: string[] } | null> {
  const { sitemaps } = await siteRobots(contract.baseUrl);
  const url = new URL(contract.site.sitemap ?? sitemaps[0] ?? '/sitemap.xml', contract.baseUrl).href;
  const response = await fetch(url, { signal: AbortSignal.timeout(10_000) });
  if (!response.ok) return null;
  const listed = [...(await response.text()).matchAll(/<loc>\s*([^<\s]+)\s*<\/loc>/g)].map((match) => new URL((match[1] ?? '').replaceAll('&amp;', '&')));
  return { url, pages: listed.filter((page) => page.origin === policy.origin).map((page) => page.pathname + page.search) };
}

/** Dans la page : vrai quand le nombre d'éléments et la longueur du texte n'ont pas bougé pendant `forMs`. */
function contentSteady(forMs: number): boolean {
  const store = window as { ctbSteady?: { mark: string; since: number } };
  const mark = `${document.getElementsByTagName('*').length}:${document.body?.innerText.length ?? 0}`;
  if (store.ctbSteady?.mark !== mark) store.ctbSteady = { mark, since: performance.now() };
  return performance.now() - store.ctbSteady.since >= forMs;
}

/** Ouvre une page neuve à cette taille, gardée et observée, et attend que son contenu soit posé. */
async function open({ contract, policy, browsers }: Stage, path: string, size: { width: number; height: number }, touch: boolean): Promise<Opened> {
  const tab = await Tab.open(await browsers.get(false), [], initScriptsOf(contract));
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
  await awaitVisit(policy.origin, policy.pageDelayMs);
  await tab.page.goto(contract.baseUrl + path, { waitUntil: 'load', timeout: loadMs });
  await tab.page.waitForFunction(contentSteady, steadyMs, { timeout: settleMaxMs, polling: 250 }).catch(() => undefined);
  return { tab, guard, traffic, console };
}

const inPage = (tab: Tab): Promise<Vitals | null> => tab.page.evaluate(readVitals);

async function phoneVitals(stage: Stage, path: string): Promise<Vitals | null> {
  const { tab } = await open(stage, path, phone, true);
  try {
    return await inPage(tab);
  } finally {
    await tab.close();
  }
}

async function auditPage(stage: Stage, path: string, listed: boolean): Promise<PageAudit> {
  const { contract } = stage;
  const { tab, guard, traffic, console } = await open(stage, path, desktop, false);
  try {
    const { page } = tab;
    const desktopVitals = await inPage(tab);
    const { aria } = await tab.observe();
    const { kept } = withoutLiving(aria, 'aria', loadRules(contract));
    const loaded = traffic.read();
    const cookies = await tab.context.cookies();
    const tags = await page.evaluate(readTags);
    const reading = {
      path,
      listed,
      finalUrl: page.url(),
      status: loaded.status,
      title: tags.title,
      headers: loaded.headers,
      tags,
      links: await page.evaluate(readLinks),
      controls: parseTargets(kept).map(({ role, name }) => ({ role, name })),
      states: statesOf(path, kept),
      cookies: cookies.map(({ name, domain, secure, httpOnly, sameSite, expires }) => ({ name, domain, secure, httpOnly, sameSite, session: expires === -1 })),
      storage: await page.evaluate(readStorage),
      requests: loaded.requests,
      accessibility: await readAccessibility(page),
    };
    const config = loadDisplay(contract);
    const display = config ? await readDisplay(tab, config) : { widths: [], findings: [], images: [], error: 'aucun bench/display.json' };
    return { ...reading, display, console, refused: guard.take(), vitals: { desktop: desktopVitals, phone: null } };
  } finally {
    await tab.close();
  }
}

/** Pages à relever : le plan du site, celles du contrat, puis les liens internes trouvés, dans la limite du contrat. */
function* toVisit(planned: readonly string[], found: ReadonlySet<string>): Generator<string> {
  const seen = new Set<string>();
  for (const source of [planned, found]) {
    for (const path of source) {
      if (seen.has(path)) continue;
      seen.add(path);
      yield path;
    }
  }
}

/** Page HTML du site que désigne un lien ; null pour un autre hôte ou un fichier. */
function internalPage(href: string, origin: string): string | null {
  const url = new URL(href);
  if (url.origin !== origin || /\.(pdf|jpe?g|png|webp|svg|zip|gpx|kml|geojson|json|xml|txt|css|js)$/i.test(url.pathname)) return null;
  return url.pathname + url.search;
}

export type AuditOptions = { userLinks: ReadonlyMap<string, ReadonlySet<string>>; progress: (line: string) => void };

/** Relève le site ; `userLinks` : liens que les parcours ont fait apparaître, vérifiés avec ceux des pages. */
export async function auditSite(contract: SiteContract, { userLinks, progress }: AuditOptions): Promise<SiteAudit> {
  const at = new Date().toISOString();
  const browsers = new Browsers();
  try {
    const policy = await policyOf(contract);
    const stage: Stage = { contract, policy, browsers };
    const sitemap = await readSitemap(contract, policy);
    const listed = new Set(sitemap?.pages ?? []);
    const found = new Set<string>();
    const pages: PageAudit[] = [];
    const skipped: SiteAudit['skipped'] = [];
    const links = new Map<string, Set<string>>();
    const note = (href: string, from: string) => links.set(href.split('#')[0] ?? href, (links.get(href.split('#')[0] ?? href) ?? new Set()).add(from));
    const planned = new Set([...listed, ...(contract.site.pages ?? [])]);
    for (const path of toVisit([...planned], found)) {
      const refusal = refusalOf({ method: 'GET', url: contract.baseUrl + path, document: true, form: false }, policy);
      const reason = refusal ?? (pages.length >= (contract.site.maxPages ?? pagesMax) ? `au-delà de ${contract.site.maxPages ?? pagesMax} pages (site.maxPages)` : null);
      if (reason) {
        skipped.push({ path, reason });
        continue;
      }
      progress(`page ${path}`);
      try {
        const audited = await auditPage(stage, path, listed.has(path));
        if (audited.status >= 400 && !planned.has(path)) {
          skipped.push({ path, reason: `réponse ${audited.status} ; le lien qui y mène est dit mort` });
          continue;
        }
        pages.push(listed.has(path) ? { ...audited, vitals: { ...audited.vitals, phone: await phoneVitals(stage, path) } } : audited);
        for (const { href } of audited.links) {
          note(href, path);
          const internal = /^https?:/.test(href) ? internalPage(href, policy.origin) : null;
          if (internal) found.add(internal);
        }
        const { tags } = audited;
        for (const resource of [...tags.icons, tags.canonical, tags.social['og:image'], tags.social['og:url']]) if (resource) note(new URL(resource, contract.baseUrl).href, `${path} (balise)`);
      } catch (error) {
        skipped.push({ path, failed: true, reason: `page non relevée : ${error instanceof Error ? (error.message.split('\n')[0] ?? '') : String(error)}` });
      }
    }
    for (const [href, from] of userLinks) for (const journey of from) note(href, journey);
    const browser = await browsers.get(false);
    const context = await browser.newContext();
    const userAgent = await (await context.newPage()).evaluate(() => navigator.userAgent);
    await context.close();
    return {
      format: 'ctb-site-audit/1',
      project: contract.name,
      origin: policy.origin,
      at,
      browser: `Chromium ${browser.version()}`,
      userAgent,
      sitemap,
      pages,
      skipped,
      links: await checkLinks(links, policy, userAgent, progress),
      finishedAt: new Date().toISOString(),
    };
  } finally {
    await browsers.close();
  }
}
