import { share, type FunctionalCoverage } from './coverage.ts';
import type { AccessibilityIssue, PageAudit, SiteAudit } from './audit-model.ts';
import type { SiteJourney, StepDefect } from './runs.ts';
import type { ShownFinding } from './display-reading.ts';
import { layerRule, type Layers } from './layers.ts';

/** Constats d'un site, tous, classés du plus grave au moins grave ; une tolérance reste un constat, avec la règle qui l'admet. */

export const severities = ['bloquant', 'majeur', 'mineur'] as const;
export type SiteSeverity = (typeof severities)[number];
export const families = ['Parcours', 'Ressources', 'Console', 'Affichage', 'Accessibilité', 'Performance', 'Liens', 'Référencement', 'Sécurité passive', 'Vie privée', 'Couverture'] as const;
export type SiteFamily = (typeof families)[number];
export type SiteFinding = { family: SiteFamily; severity: SiteSeverity; title: string; expected: string; where: string[]; details: string[]; tolerated?: string };

/** Seuils « bon » des Web Vitals, et poids d'une page au premier chargement. */
export const budgets = { ttfbMs: 800, fcpMs: 1800, lcpMs: 2500, cls: 0.1, inpMs: 200, bytes: 2_000_000 } as const;

const unique = (values: readonly string[]): string[] => [...new Set(values)];
const plainPath = (url: string, origin: string): string => (url.startsWith(origin) ? url.slice(origin.length) : url);
/** Adresses d'une même série (images numérotées, fiches) réunies : leurs nombres et identifiants ne les séparent pas. */
const series = (url: string): string => (url.split('?')[0] ?? url).replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, 'N').replace(/\d+/g, 'N');

/** Réunit les constats de même titre et de même gravité : leurs endroits et leurs détails s'ajoutent. */
function merged(findings: readonly SiteFinding[]): SiteFinding[] {
  const kept = new Map<string, SiteFinding>();
  for (const finding of findings) {
    const key = [finding.family, finding.severity, finding.title, finding.tolerated ?? ''].join('|');
    const known = kept.get(key);
    kept.set(key, known ? { ...known, where: unique([...known.where, ...finding.where]), details: unique([...known.details, ...finding.details]) } : finding);
  }
  return [...kept.values()];
}

/** Rejeu conforme à sa référence, que seuls des défauts d'affichage tiennent en écart : chacun est un constat d'affichage. */
export const onlyDisplay = ({ outcome, error, steps }: SiteJourney): boolean => outcome === 'deviations' && !error && steps.some((step) => step.defects.length) && steps.every((step) => step.outcome === 'done' && !step.deviations.length);

export const verdictText = (journey: SiteJourney): string => (onlyDisplay(journey) ? "conforme, avec défauts d'affichage" : outcomeText(journey.outcome));

function journeyFindings(journeys: readonly SiteJourney[]): SiteFinding[] {
  return journeys.flatMap((journey): SiteFinding[] => {
    const at = [`parcours ${journey.name}`];
    if (journey.run === null) return [{ family: 'Parcours', severity: 'mineur', title: `Parcours jamais rejoué : ${journey.title}`, expected: 'un rejeu propre', where: at, details: [] }];
    if (journey.outcome === 'clean' || onlyDisplay(journey)) return [];
    const details = journey.steps.flatMap((step) => [
      ...(step.error ? [`pas ${step.ordinal}, ${step.label} : ${step.error}`] : []),
      ...step.deviations.map((deviation) => `pas ${step.ordinal}, ${step.label} : ${deviation.measure}, ${deviation.kind}, attendu ${short(deviation.reference)}, observé ${short(deviation.observed)}`),
    ]);
    return [{ family: 'Parcours', severity: journey.outcome === 'failed' ? 'bloquant' : 'majeur', title: `${journey.title} : ${outcomeText(journey.outcome)}`, expected: 'un rejeu propre', where: at, details: [...(journey.error ? [journey.error] : []), ...details] }];
  });
}

const short = (value: unknown): string => {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  return text === undefined ? 'rien' : text.length > 400 ? `${text.slice(0, 400)}…` : text;
};

export const outcomeText = (outcome: string | null): string =>
  ({ clean: 'propre', deviations: 'en écart', failed: 'pas impossible', interrupted: 'interrompu', error: 'en erreur' })[outcome ?? ''] ?? 'jamais rejoué';

type Failing = { url: string; status: number; failure?: string; living?: string; at: string };

function resourceFindings(audit: SiteAudit, journeys: readonly SiteJourney[]): SiteFinding[] {
  const seen: Failing[] = [
    ...audit.pages.flatMap((page) => page.requests.map((request) => ({ ...request, at: page.path }))),
    ...journeys.flatMap((journey) =>
      journey.steps.flatMap((step) => {
        const rules = unique(step.tolerated.filter((entry) => entry.measure === 'network').flatMap((entry) => entry.rules));
        return step.measures.network.filter(({ doubled }) => !doubled).map(({ origin, path, status, failure, living }) => ({ url: `${origin ?? audit.origin}${path}`, status, at: `parcours ${journey.name}, pas ${step.ordinal}`, ...(failure ? { failure } : {}), ...(living ? { living: rules.join(', ') || 'règle vivante' } : {}) }));
      }),
    ),
  ];
  const failing = seen.filter((request) => request.failure || request.status >= 400);
  return failing.map((request) => {
    const own = request.url.startsWith(audit.origin);
    return {
      family: 'Ressources',
      severity: own && request.status >= 500 ? 'bloquant' : own ? 'majeur' : 'mineur',
      title: `Requête en échec, ${request.failure ?? `statut ${request.status}`} : ${series(plainPath(request.url, audit.origin))}`,
      expected: 'aucune requête en échec',
      where: [request.at],
      details: [plainPath(request.url, audit.origin)],
      ...(request.living ? { tolerated: request.living } : {}),
    };
  });
}

function consoleFindings(audit: SiteAudit, journeys: readonly SiteJourney[]): SiteFinding[] {
  const lines = [
    ...audit.pages.flatMap((page) => page.console.map((text) => ({ text, at: page.path }))),
    ...journeys.flatMap((journey) => journey.steps.flatMap((step) => step.measures.console.map((text) => ({ text, at: `parcours ${journey.name}, pas ${step.ordinal}` })))),
  ];
  // Une ressource en échec est déjà un constat de la famille Ressources.
  return lines
    .filter(({ text }) => !text.includes('Failed to load resource'))
    .map(({ text, at }) => ({ family: 'Console', severity: text.startsWith('warning') ? 'mineur' : 'majeur', title: `Message de console : ${series(text).slice(0, 160)}`, expected: 'aucun message d’erreur ni d’avertissement', where: [at], details: [text] }));
}

const severeDisplay = new Set(['off-screen', 'horizontal-scroll', 'covered-target', 'overlap', 'clipped-content']);

function displayFinding(defect: ShownFinding | StepDefect, at: string, tolerated?: string): SiteFinding {
  return {
    family: 'Affichage',
    severity: defect.severity !== 'indicator' && severeDisplay.has(defect.rule) ? 'majeur' : 'mineur',
    title: `${defect.title} : ${defect.label || defect.element}`,
    expected: defect.expected,
    where: [at],
    details: [`${at}, ${defect.width} px, ${defect.element} : ${defect.value}${defect.detail ? ` (${defect.detail})` : ''}`],
    ...(tolerated ? { tolerated } : {}),
  };
}

function displayFindings(audit: SiteAudit, journeys: readonly SiteJourney[], layers: Layers | undefined): SiteFinding[] {
  const read = (defects: readonly (ShownFinding | StepDefect)[], at: string): SiteFinding[] => defects.map((defect) => displayFinding(defect, at, layerRule(defect, defects, layers)));
  return [
    ...audit.pages.flatMap((page) => [
      ...read(page.display.findings, page.path),
      ...(page.display.error ? [{ family: 'Affichage' as const, severity: 'majeur' as const, title: `Contrôle d’affichage non abouti : ${page.display.error}`, expected: 'toutes les largeurs mesurées', where: [page.path], details: [] }] : []),
    ]),
    ...journeys.flatMap((journey) => journey.steps.flatMap((step) => read(step.defects, `parcours ${journey.name}, pas ${step.ordinal}`))),
  ];
}

const impacts: Record<string, SiteSeverity> = { critical: 'bloquant', serious: 'majeur', moderate: 'mineur', minor: 'mineur' };

/** Niveau d'une règle : critère WCAG et sa lettre, ou bonne pratique. */
export function accessibilityLevel({ tags }: Pick<AccessibilityIssue, 'tags'>): string {
  const level = tags.find((tag) => /^wcag\d+a+$/.test(tag));
  if (!level) return 'bonne pratique';
  const criteria = tags.filter((tag) => /^wcag\d{3,}$/.test(tag)).map((tag) => tag.slice(4).replace(/^(\d)(\d)(\d+)$/, '$1.$2.$3'));
  return `WCAG ${level.replace(/^wcag\d+/, '').toUpperCase()}${criteria.length ? ` ${criteria.join(', ')}` : ''}`;
}

function accessibilityFindings(audit: SiteAudit): SiteFinding[] {
  return audit.pages.flatMap((page) =>
    page.accessibility.violations.map((issue) => {
      const level = accessibilityLevel(issue);
      return {
        family: 'Accessibilité',
        severity: level.startsWith('WCAG AAA') || level === 'bonne pratique' ? 'mineur' : (impacts[issue.impact] ?? 'mineur'),
        title: `${issue.help} (${level}, ${issue.id})`,
        expected: issue.helpUrl,
        where: [page.path],
        details: issue.nodes.map((node) => `${page.path}, ${node.target} : ${node.failure.replace(/\s+/g, ' ')}`),
      };
    }),
  );
}

export const weightOf = (page: PageAudit): number => page.requests.reduce((total, request) => total + request.bytes, 0);
const megabytes = (bytes: number): string => `${(bytes / 1_000_000).toLocaleString('fr-FR', { maximumFractionDigits: 2 })} Mo`;

function performanceFindings(audit: SiteAudit, journeys: readonly SiteJourney[]): SiteFinding[] {
  const over = (name: string, unit: string, value: number | null, budget: number, at: string): SiteFinding[] =>
    value === null || value <= budget ? [] : [{ family: 'Performance', severity: value > budget * 1.6 ? 'majeur' : 'mineur', title: `${name} au-delà du seuil « bon »`, expected: `au plus ${budget.toLocaleString('fr-FR')}${unit}`, where: [at], details: [`${at} : ${value.toLocaleString('fr-FR')}${unit}`] }];
  const pages = audit.pages.flatMap((page) =>
    (['desktop', 'phone'] as const).flatMap((device) => {
      const vitals = page.vitals[device];
      const at = `${page.path} (${device === 'desktop' ? 'ordinateur' : 'téléphone'})`;
      return vitals ? [...over('Premier octet (TTFB)', ' ms', vitals.ttfbMs, budgets.ttfbMs, at), ...over('Premier affichage (FCP)', ' ms', vitals.fcpMs, budgets.fcpMs, at), ...over('Affichage principal (LCP)', ' ms', vitals.lcpMs, budgets.lcpMs, at), ...over('Stabilité de la mise en page (CLS)', '', vitals.cls, budgets.cls, at)] : [];
    }),
  );
  const weights = audit.pages.filter((page) => weightOf(page) > budgets.bytes).map((page): SiteFinding => ({ family: 'Performance', severity: 'mineur', title: 'Page lourde au premier chargement', expected: `au plus ${megabytes(budgets.bytes)}`, where: [page.path], details: [`${page.path} : ${megabytes(weightOf(page))} en ${page.requests.length} requêtes`] }));
  const steps = journeys.flatMap((journey) =>
    journey.steps.flatMap(({ measures: { vitals }, ordinal, label }) => (vitals ? [...over('Réaction à un geste (INP)', ' ms', vitals.inpMs, budgets.inpMs, `parcours ${journey.name}, pas ${ordinal}, ${label}`), ...over('Stabilité de la mise en page (CLS)', '', vitals.cls, budgets.cls, `parcours ${journey.name}, pas ${ordinal}, ${label}`)] : [])),
  );
  return [...pages, ...weights, ...steps];
}

function linkFindings(audit: SiteAudit): SiteFinding[] {
  const lost = audit.pages.flatMap((page) => page.links.filter((link) => link.fragmentMissing).map((link): SiteFinding => ({ family: 'Liens', severity: 'mineur', title: `Ancre absente de la page : ${link.href}`, expected: 'un élément de cet identifiant', where: [page.path], details: [link.text] })));
  const checked = audit.links.flatMap((link): SiteFinding[] => {
    if (link.verdict === 'dead') return [{ family: 'Liens', severity: 'majeur', title: `Lien mort : ${link.url}`, expected: 'une page', where: link.from, details: [link.note] }];
    if (link.verdict === 'unsure') return [{ family: 'Liens', severity: 'mineur', title: `Lien à vérifier à la main : ${link.url}`, expected: 'une réponse 2xx', where: link.from, details: [link.note] }];
    return link.url.startsWith('http:') ? [{ family: 'Liens', severity: 'mineur', title: `Lien en http : ${link.url}`, expected: 'une adresse https', where: link.from, details: [link.redirect ? `renvoie vers ${link.redirect}` : link.note] }] : [];
  });
  return [...lost, ...checked];
}

function tagFindings(audit: SiteAudit): SiteFinding[] {
  const titles = Map.groupBy(audit.pages.filter((page) => page.listed), (page) => page.title);
  return audit.pages.flatMap((page) => {
    const { tags } = page;
    const wrong = (title: string, expected: string, detail = '', severity: SiteSeverity = 'mineur'): SiteFinding => ({ family: 'Référencement', severity, title, expected, where: [page.path], details: detail ? [`${page.path} : ${detail}`] : [] });
    const top = tags.headings.filter((heading) => heading.level === 1);
    const jump = tags.headings.find((heading, i) => i > 0 && heading.level > (tags.headings[i - 1]?.level ?? 0) + 1);
    return [
      ...(tags.title ? [] : [wrong('Titre de page absent', 'un titre propre à la page', '', 'majeur')]),
      ...(tags.title.length > 65 ? [wrong('Titre de page trop long', 'au plus 65 caractères', `${tags.title.length} caractères, « ${tags.title} »`)] : []),
      ...(page.listed && (titles.get(page.title)?.length ?? 0) > 1 ? [wrong('Même titre sur plusieurs pages', 'un titre propre à la page', page.title)] : []),
      ...(tags.description ? (tags.description.length > 160 || tags.description.length < 50 ? [wrong('Description hors de la longueur affichée par les moteurs', 'de 50 à 160 caractères', `${tags.description.length} caractères`)] : []) : [wrong('Description absente', 'une meta description', '', 'majeur')]),
      ...(tags.lang ? [] : [wrong('Langue de la page absente', 'un attribut lang', '', 'majeur')]),
      ...(tags.viewport ? [] : [wrong('Balise viewport absente', 'width=device-width', '', 'majeur')]),
      ...(tags.viewport && /user-scalable\s*=\s*(no|0)|maximum-scale\s*=\s*1(\.0)?\b/.test(tags.viewport) ? [wrong('Agrandissement empêché', 'une page que le visiteur peut agrandir', tags.viewport, 'majeur')] : []),
      ...(tags.canonical ? [] : [wrong('Adresse canonique absente', 'link rel="canonical"')]),
      ...(tags.social['og:title'] && tags.social['og:description'] && tags.social['og:image'] ? [] : [wrong('Aperçu de partage incomplet', 'og:title, og:description et og:image', `présents : ${Object.keys(tags.social).join(', ') || 'aucun'}`)]),
      ...(tags.structuredData.length ? [] : [wrong('Données structurées absentes', 'un bloc JSON-LD')]),
      ...tags.structuredData.filter((data) => data.error).map((data) => wrong('Données structurées illisibles', 'un JSON-LD valide', data.error, 'majeur')),
      ...(top.length === 1 ? [] : [wrong(top.length ? 'Plusieurs titres de premier niveau' : 'Titre de premier niveau absent', 'un seul h1 affiché', top.map((heading) => heading.text).join(' ; '))]),
      ...(jump ? [wrong('Niveau de titre sauté', 'des niveaux qui se suivent', `h${jump.level} « ${jump.text} »`)] : []),
      ...(tags.icons.length ? [] : [wrong('Icône du site absente', 'link rel="icon"')]),
    ];
  });
}

/** En-têtes attendus d'un site public, et la faiblesse qu'un en-tête présent peut garder. */
const headerRules: { name: string; label: string; severity: SiteSeverity; weak?: (value: string) => string | null }[] = [
  { name: 'strict-transport-security', label: 'HTTPS imposé (HSTS)', severity: 'majeur', weak: (value) => (Number(/max-age=(\d+)/.exec(value)?.[1] ?? 0) < 15_552_000 ? 'durée inférieure à six mois' : null) },
  { name: 'content-security-policy', label: 'Politique de contenu (CSP)', severity: 'majeur', weak: (value) => [/'unsafe-inline'/.test(/script-src[^;]*/.exec(value)?.[0] ?? '') && "script-src admet 'unsafe-inline'", /'unsafe-eval'/.test(value) && "admet 'unsafe-eval'", !/object-src|default-src 'none'/.test(value) && 'object-src non réglé', !/base-uri/.test(value) && 'base-uri non réglé', !/frame-ancestors/.test(value) && 'frame-ancestors non réglé', !/form-action/.test(value) && 'form-action non réglé'].filter(Boolean).join(' ; ') || null },
  { name: 'x-content-type-options', label: 'Type de contenu respecté', severity: 'mineur' },
  { name: 'referrer-policy', label: 'Politique de référent', severity: 'mineur' },
  { name: 'permissions-policy', label: 'Droits de la page', severity: 'mineur' },
  { name: 'cross-origin-opener-policy', label: 'Isolement de la fenêtre (COOP)', severity: 'mineur' },
];

function securityFindings(audit: SiteAudit): SiteFinding[] {
  return audit.pages.flatMap((page) => {
    const wrong = (title: string, severity: SiteSeverity, expected: string, details: string[]): SiteFinding => ({ family: 'Sécurité passive', severity, title, expected, where: [page.path], details });
    const headers = headerRules.flatMap(({ name, label, severity, weak }) => {
      const value = page.headers[name];
      if (value === undefined) return [wrong(`En-tête absent : ${label}, ${name}`, severity, 'un en-tête posé par le serveur', [])];
      const fault = weak?.(value);
      return fault ? [wrong(`En-tête affaibli : ${label}`, 'mineur', name, [fault])] : [];
    });
    const server = page.headers.server ?? '';
    const framed = !page.headers['x-frame-options'] && !page.headers['content-security-policy']?.includes('frame-ancestors');
    const mixed = page.requests.filter((request) => request.url.startsWith('http:')).map((request) => request.url);
    return [
      ...headers,
      ...(framed ? [wrong('Page encadrable par un autre site', 'majeur', 'X-Frame-Options ou frame-ancestors', [])] : []),
      ...(/\d/.test(server) || page.headers['x-powered-by'] ? [wrong('Version du serveur publiée', 'mineur', 'un en-tête sans version', [[server, page.headers['x-powered-by']].filter(Boolean).join(' ; ')])] : []),
      ...(mixed.length ? [wrong('Contenu mixte : ressources en http', 'majeur', 'toutes les ressources en https', mixed)] : []),
      ...(page.tags.unpinned.length ? [wrong('Script ou style d’un autre hôte sans empreinte', 'mineur', 'un attribut integrity', page.tags.unpinned)] : []),
      ...(page.tags.insecureForms.length ? [wrong('Formulaire envoyé en http', 'bloquant', 'une adresse https', page.tags.insecureForms)] : []),
      ...page.cookies.filter((cookie) => !cookie.secure).map((cookie) => wrong(`Cookie sans Secure : ${cookie.name}`, 'majeur', 'l’attribut Secure', [])),
      ...page.cookies.filter((cookie) => !cookie.httpOnly).map((cookie) => wrong(`Cookie lisible par les scripts : ${cookie.name}`, 'mineur', 'l’attribut HttpOnly, sauf besoin de la page', [])),
    ];
  });
}

export const hostsOf = (audit: SiteAudit): { host: string; requests: number; bytes: number; pages: string[] }[] => {
  const seen = audit.pages.flatMap((page) => page.requests.map((request) => ({ host: new URL(request.url).host, bytes: request.bytes, page: page.path })));
  return [...Map.groupBy(seen, (request) => request.host)].map(([host, list]) => ({ host, requests: list.length, bytes: list.reduce((total, request) => total + request.bytes, 0), pages: unique(list.map((request) => request.page)) })).sort((a, b) => b.requests - a.requests);
};

const trackers = /google-analytics|googletagmanager|doubleclick|googlesyndication|facebook\.(net|com)|hotjar|clarity\.ms|matomo|plausible|segment\.(io|com)|mixpanel|criteo|linkedin|tiktok|bat\.bing|sentry/;

function privacyFindings(audit: SiteAudit): SiteFinding[] {
  const own = new URL(audit.origin).hostname;
  const cookies = audit.pages.flatMap((page) => page.cookies.map((cookie): SiteFinding => ({ family: 'Vie privée', severity: cookie.domain.replace(/^\./, '').endsWith(own) ? 'mineur' : 'majeur', title: `Cookie posé à la première visite, avant tout choix : ${cookie.name}`, expected: 'aucun cookie non nécessaire avant accord', where: [page.path], details: [`${cookie.domain}, ${cookie.session ? 'de session' : 'persistant'}`] })));
  const others = hostsOf(audit).filter(({ host }) => host !== new URL(audit.origin).host);
  const traced = others.filter(({ host }) => trackers.test(host)).map(({ host, pages }): SiteFinding => ({ family: 'Vie privée', severity: 'majeur', title: `Mesure d’audience ou pistage d’un tiers avant tout choix : ${host}`, expected: 'aucun traceur avant accord', where: pages, details: [] }));
  const called = others.filter(({ host }) => !trackers.test(host)).map(({ host, pages, requests }): SiteFinding => ({ family: 'Vie privée', severity: 'mineur', title: `Hôte tiers appelé dès le chargement : ${host}`, expected: 'un hôte tiers nommé dans la page de confidentialité', where: pages, details: [`${requests} requêtes, adresse IP du visiteur transmise`] }));
  return [...cookies, ...traced, ...called];
}

function coverageFindings(coverage: FunctionalCoverage): SiteFinding[] {
  return ([['pages', 'Pages du site qu’aucun parcours ne visite'], ['controls', 'Commandes qu’aucun parcours n’actionne']] as const).flatMap(([key, title]) => {
    const measure = coverage[key];
    return measure.missing.length ? [{ family: 'Couverture' as const, severity: 'mineur' as const, title, expected: `tout couvert ; ${share(measure)} % aujourd’hui`, where: unique(measure.missing.map((entry) => entry.detail ?? entry.label)), details: measure.missing.map((entry) => (entry.detail ? `${entry.detail} : ${entry.label}` : entry.label)) }] : [];
  });
}

export function siteFindings(audit: SiteAudit, journeys: readonly SiteJourney[], coverage: FunctionalCoverage, layers?: Layers): SiteFinding[] {
  const unread = audit.skipped.filter((page) => page.failed).map(({ path, reason }): SiteFinding => ({ family: 'Ressources', severity: 'bloquant', title: `Page impossible à relever : ${path}`, expected: 'une page chargée et mesurée', where: [path], details: [reason] }));
  const all = [
    ...unread,
    ...journeyFindings(journeys),
    ...resourceFindings(audit, journeys),
    ...consoleFindings(audit, journeys),
    ...displayFindings(audit, journeys, layers),
    ...accessibilityFindings(audit),
    ...performanceFindings(audit, journeys),
    ...linkFindings(audit),
    ...tagFindings(audit),
    ...securityFindings(audit),
    ...privacyFindings(audit),
    ...coverageFindings(coverage),
  ];
  const rank = (finding: SiteFinding) => (finding.tolerated ? 100 : 0) + severities.indexOf(finding.severity) * 20 + families.indexOf(finding.family);
  return merged(all).sort((a, b) => rank(a) - rank(b) || b.where.length - a.where.length || a.title.localeCompare(b.title, 'fr'));
}
