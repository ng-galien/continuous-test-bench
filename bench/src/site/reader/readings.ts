import type { DisplayReading, PageAudit, SiteAudit } from '../audit-model.ts';
import { share, type Measure } from '../coverage.ts';
import { accessibilityLevel, budgets, hostsOf, onlyDisplay, outcomeText, weightOf, type SiteFamily, type SiteFinding } from '../findings.ts';
import { layerRule, type Layers } from '../layers.ts';
import { openFindings, type SiteReport } from '../report.ts';
import type { SiteJourney } from '../runs.ts';
import { escaped, fold, items, picture, plural, table } from './html.ts';

/** Relevé automatique du rapport : scénarios rejoués, couverture, largeurs, vitesse, accessibilité, liens, balises, sécurité. */

const rated = (value: number | null, budget: number, unit = ''): string => (value === null ? 'non mesuré' : `<span class="${value <= budget ? 'good' : 'bad'}">${value.toLocaleString('fr-FR')}${unit}</span>`);
/** Les endroits d'un constat disent « parcours <nom interne> » ; le lecteur connaît le titre du scénario. */
const titled = (text: string, journeys: readonly SiteJourney[]): string => journeys.reduce((said, { name, title }) => said.replaceAll(`parcours ${name}`, `scénario « ${title} »`), text);

const journeyVerdict = (journey: SiteJourney): string => {
  if (journey.outcome === 'clean') return '<span class="good">conforme</span>';
  return onlyDisplay(journey) ? '<span class="p2">contenu conforme, défauts d’affichage</span>' : `<span class="bad">${escaped(outcomeText(journey.outcome))}</span>`;
};

/** Défauts d'affichage sans ceux que la règle des couches admet. */
const proper = <T extends Parameters<typeof layerRule>[0]>(findings: readonly T[], layers: Layers | undefined): T[] => findings.filter((finding) => !layerRule(finding, findings, layers));

export function journeysHtml({ journeys: played }: SiteReport, images: ReadonlyMap<number, string>, layers?: Layers): string {
  const journeys = played.map((journey) => ({ ...journey, steps: journey.steps.map((step) => ({ ...step, defects: proper(step.defects, layers) })) }));
  const summary = table(['Scénario', 'Pas', 'Verdict', 'Défauts d’affichage relevés'], journeys.map((journey) => [`${escaped(journey.title)}<br><span class="meta">${escaped(journey.intent)}</span>`, String(journey.steps.length), journeyVerdict(journey), String(journey.steps.reduce((total, step) => total + step.defects.length, 0))]));
  const details = journeys.map((journey) => {
    const screens = journey.steps.flatMap((step) => {
      const caption = `${step.ordinal}. ${step.label}`;
      const size = step.screen ? jpegSize(step.screen) : null;
      return step.screen && size ? [picture({ jpeg: step.screen, ...size }, [], caption)] : [];
    });
    const wrong = journey.steps.flatMap((step) => [...Map.groupBy(step.defects, ({ width }) => width)].flatMap(([width, defects]) => {
      const image = defects.find((defect) => defect.image)?.image;
      const jpeg = image && images.get(image.id);
      return image && jpeg ? [`${picture({ jpeg, width: image.width, height: image.height }, framesOf(defects), `Pas ${step.ordinal}, largeur ${width} px : ${plural(defects.length, 'défaut', 'défauts')}`)}${numbered(defects)}`] : [];
    }));
    return `<h3>${escaped(journey.title)}</h3><p>${escaped(journey.intent)}</p>${fold(`${plural(screens.length, 'écran', 'écrans')} du scénario`, `<div class="gallery">${screens.join('')}</div>`)}${wrong.length ? fold(`${plural(wrong.length, 'capture', 'captures')} des défauts d’affichage`, wrong.join('')) : ''}`;
  });
  return `<p>Un scénario est joué une première fois et relu, puis rejoué ; son contenu doit rester le même, hors données vivantes.</p>${summary}${details.join('')}`;
}

/** Taille d'une image JPEG, lue dans son en-tête. */
export function jpegSize(base64: string): { width: number; height: number } | null {
  const bytes = Buffer.from(base64, 'base64');
  for (let at = 2; at + 9 < bytes.length; at += 2 + bytes.readUInt16BE(at + 2)) {
    const mark = bytes[at + 1] ?? 0;
    if (mark >= 0xc0 && mark <= 0xc3) return { height: bytes.readUInt16BE(at + 5), width: bytes.readUInt16BE(at + 7) };
  }
  return null;
}

type Shown = { title: string; element: string; label: string; value: string; expected: string; box?: { x: number; y: number; w: number; h: number } | undefined };
const framesOf = (spots: readonly Shown[]) => spots.flatMap(({ box }, i) => (box ? [{ box, mark: String(i + 1) }] : []));
const numbered = (spots: readonly Shown[]): string => `<ol>${spots.map((spot) => `<li>${escaped(spot.title)}, ${escaped(spot.label || spot.element)} : ${escaped(spot.value)}, attendu ${escaped(spot.expected)}</li>`).join('')}</ol>`;

function widthsHtml({ widths, findings, images }: DisplayReading): string {
  return widths.toSorted((a, b) => a.width - b.width).map(({ width, height, touch }) => {
    const spots = findings.filter((finding) => finding.width === width);
    const title = `${width} × ${height}, ${touch ? 'au doigt' : 'à la souris'} : ${spots.length ? plural(spots.length, 'défaut', 'défauts') : 'conforme'}`;
    const image = images.find((entry) => entry.width === width);
    if (!spots.length) return `<p class="good">${escaped(title)}</p>`;
    return fold(title, `${image ? picture({ jpeg: image.jpeg, width: image.imageWidth, height: image.imageHeight }, framesOf(spots), title) : ''}${numbered(spots)}`);
  }).join('');
}

export function displayHtml({ audit }: SiteReport, layers?: Layers): string {
  const pages = audit.pages.map((page) => ({ ...page, display: { ...page.display, findings: proper(page.display.findings, layers) } }));
  const all = pages.flatMap(({ path, display }) => display.findings.map((finding) => ({ ...finding, path })));
  const families = [...Map.groupBy(all, ({ title }) => title)].toSorted(([, a], [, b]) => b.length - a.length);
  const distinct = (values: readonly string[]): string => new Set(values).size.toLocaleString('fr-FR');
  const summary = table(['Règle', 'Attendu, par exemple', 'Éléments distincts', 'Pages', 'Relevés, toutes largeurs'], families.map(([title, found]) => [escaped(title), escaped(found[0]?.expected), distinct(found.map(({ element }) => element)), distinct(found.map(({ path }) => path)), found.length.toLocaleString('fr-FR')]));
  return `<p>Chaque page est mesurée à plusieurs largeurs. Un même élément en défaut compte une fois par page et par largeur. Un cadre numéroté montre chaque défaut sur la capture ; la liste le décrit.</p>${summary}${pages.map((page) => `<h3>${escaped(page.title || page.path)}</h3><p class="meta"><code>${escaped(page.path)}</code></p>${widthsHtml(page.display)}`).join('')}`;
}

/** Rôles d'accessibilité, dits au lecteur. */
const roles: Record<string, string> = { button: 'commande', link: 'lien', row: 'ligne', option: 'choix', searchbox: 'recherche', textbox: 'champ', tab: 'onglet', combobox: 'liste' };
const said = (label: string): string => label.replace(/^[a-z]+(?= «)/, (role) => roles[role] ?? role);

const listed = (lines: Measure['covered'], journeys: readonly SiteJourney[]): string => items(lines.map((entry) => titled([said(entry.label), entry.detail].filter(Boolean).join(' ; '), journeys)));
const measureHtml = (title: string, measure: Measure, journeys: readonly SiteJourney[]): string =>
  `<h3>${escaped(title)} : ${measure.covered.length} sur ${measure.covered.length + measure.missing.length}, ${share(measure)} %</h3>${measure.covered.length ? fold(`${plural(measure.covered.length, 'couvert', 'couverts')}`, listed(measure.covered, journeys)) : ''}${measure.missing.length ? fold(`${plural(measure.missing.length, 'non couvert', 'non couverts')}`, listed(measure.missing, journeys)) : ''}${measure.leftOut.length ? fold(`${plural(measure.leftOut.length, 'laissé de côté', 'laissés de côté')}, avec le motif`, listed(measure.leftOut, journeys)) : ''}`;

export function coverageHtml({ coverage, audit, journeys }: SiteReport, scenes: number): string {
  return `<p>Les scénarios rejoués s’ajoutent aux contrôles mesurés, qui ont ouvert ${plural(scenes, 'situation différente', 'situations différentes')} du site, et au relevé automatique de ${plural(audit.pages.length, 'page', 'pages')}. Les chiffres ci-dessous ne comptent que les scénarios.</p>${measureHtml('Pages visitées', coverage.pages, journeys)}${measureHtml('Commandes actionnées', coverage.controls, journeys)}<h3>États atteints : ${coverage.states.length}</h3>${fold('Liste des états', items(coverage.states))}`;
}

const device = { desktop: 'ordinateur', phone: 'téléphone' } as const;
export function speedHtml({ audit }: SiteReport): string {
  const row = (page: PageAudit, on: keyof typeof device): string[][] => {
    const vitals = page.vitals[on];
    const weight = on === 'desktop' ? `${rated(Math.round(weightOf(page) / 1000), budgets.bytes / 1000, ' ko')}, ${page.requests.length} requêtes` : '';
    return vitals ? [[`<code>${escaped(page.path)}</code>`, device[on], rated(vitals.ttfbMs, budgets.ttfbMs, ' ms'), rated(vitals.fcpMs, budgets.fcpMs, ' ms'), rated(vitals.lcpMs, budgets.lcpMs, ' ms'), rated(vitals.cls, budgets.cls), weight]] : [];
  };
  return `<p>Mesuré sur une connexion rapide, une fois par page. Les mesures en réseau lent sont avec les défauts de vitesse. Seuils : premier octet ${budgets.ttfbMs} ms, premier affichage ${budgets.fcpMs} ms, élément principal ${budgets.lcpMs} ms, saut de mise en page ${budgets.cls.toLocaleString('fr-FR')}, poids ${budgets.bytes / 1_000_000} Mo.</p>${table(['Page', 'Écran', 'Premier octet', 'Premier affichage', 'Élément principal', 'Saut de mise en page', 'Poids'], audit.pages.flatMap((page) => [...row(page, 'desktop'), ...row(page, 'phone')]))}`;
}

export function accessibilityHtml({ audit }: SiteReport): string {
  return `<p>Lecture par un moteur automatique, axe-core, qui applique les règles du référentiel WCAG. Il ne remplace ni un lecteur d’écran, ni un jugement humain ; les défauts d’accessibilité jugés les plus gênants figurent plus haut.</p>${audit.pages.map(({ path, accessibility }) => `<h3><code>${escaped(path)}</code> : ${plural(accessibility.violations.length, 'règle enfreinte', 'règles enfreintes')}, ${accessibility.passes} respectées</h3>${accessibility.violations.map((issue) => fold(`${issue.help} (${accessibilityLevel(issue)}), ${plural(issue.nodes.length, 'élément', 'éléments')}`, table(['Élément', 'Constat'], issue.nodes.map((node) => [`<code>${escaped(node.target)}</code>`, escaped(node.failure)])))).join('')}`).join('')}`;
}

const linkWords = { ok: 'valide', dead: 'mort', unsure: 'à vérifier', unchecked: 'non suivi' } as const;
export function linksHtml({ audit, journeys }: SiteReport): string {
  const order = ['dead', 'unsure', 'unchecked', 'ok'] as const;
  const links = order.flatMap((verdict) => audit.links.filter((link) => link.verdict === verdict));
  return table(['Lien', 'Verdict', 'Constat', 'Présent sur'], links.map((link) => [`<code>${escaped(link.url)}</code>`, `<span class="${{ ok: 'good', dead: 'bad', unsure: 'p2', unchecked: 'quiet' }[link.verdict]}">${linkWords[link.verdict]}</span>`, escaped(link.note), escaped(titled(link.from.join(', '), journeys))]));
}

const gravity = { bloquant: 'grave', majeur: 'important', mineur: 'mineur' } as const;
const findingRow = ({ severity, title, expected, where }: SiteFinding, journeys: readonly SiteJourney[]): string[] => [escaped(title), gravity[severity], escaped(expected), escaped(titled(where.slice(0, 6).join(', '), journeys) + (where.length > 6 ? `, et ${where.length - 6} autres` : ''))];
export function findingsOf(report: SiteReport, families: readonly SiteFamily[]): string {
  return table(['Constat', 'Gravité', 'Attendu', 'Où'], openFindings(report).filter(({ family }) => families.includes(family)).map((finding) => findingRow(finding, report.journeys)));
}

export function tagsHtml(report: SiteReport): string {
  const said = (text: string | null | undefined): string => (text ? escaped(text) : '<span class="bad">absent</span>');
  const pages = report.audit.pages.filter(({ listed }) => listed);
  return `${table(['Page', 'Titre', 'Description', 'Langue', 'Adresse de référence', 'Image de partage'], pages.map(({ path, tags }) => [`<code>${escaped(path)}</code>`, said(tags.title), said(tags.description), said(tags.lang), said(tags.canonical), said(tags.social['og:image'])]))}<h3>Constats</h3>${findingsOf(report, ['Référencement'])}`;
}

const protective = ['strict-transport-security', 'content-security-policy', 'x-content-type-options', 'referrer-policy', 'permissions-policy', 'x-frame-options', 'cross-origin-opener-policy'];
export function securityHtml(report: SiteReport): string {
  const { audit } = report;
  const headers = audit.pages[0]?.headers ?? {};
  const cookies = [...new Map(audit.pages.flatMap((page) => page.cookies).map((cookie) => [cookie.name, cookie])).values()];
  return `<p>Observation des seules réponses reçues par un visiteur ordinaire. Aucune tentative d’intrusion n’a été faite.</p><h3>En-têtes de protection</h3>${table(['En-tête', 'Valeur'], protective.map((name) => [`<code>${name}</code>`, headers[name] ? escaped(headers[name]) : '<span class="bad">absent</span>']))}<h3>Cookies à la première visite</h3>${table(['Cookie', 'Sécurisé', 'Lisible par les scripts', 'Même site'], cookies.map((cookie) => [escaped(cookie.name), cookie.secure ? 'oui' : 'non', cookie.httpOnly ? 'non' : 'oui', escaped(cookie.sameSite)]))}<h3>Services extérieurs appelés</h3>${table(['Service', 'Requêtes', 'Poids'], servicesOf(audit))}<h3>Constats</h3>${findingsOf(report, ['Sécurité passive', 'Vie privée'])}`;
}
const servicesOf = (audit: SiteAudit): string[][] => hostsOf(audit).map(({ host, requests, bytes }) => [escaped(host), requests.toLocaleString('fr-FR'), `${Math.round(bytes / 1000).toLocaleString('fr-FR')} ko`]);
