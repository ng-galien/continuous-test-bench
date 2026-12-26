import type { DisplayReading } from './audit-model.ts';
import { share, type Measure } from './coverage.ts';
import { accessibilityLevel, budgets, families, hostsOf, outcomeText, severities, verdictText, weightOf, type SiteFinding } from './findings.ts';
import { limitText, type CheckResult, type Shot } from './checks/model.ts';
import { countOf, openFindings, type SiteReport } from './report.ts';
import type { SiteJourney } from './runs.ts';

/** Rapport d'un site externe en une page HTML autonome : images comprises, aucun script, aucune adresse appelée. */

const escaped = (text: unknown): string => String(text ?? '').replace(/[&<>"]/g, (letter) => `&#${letter.charCodeAt(0)};`);
const jpeg = (data: string) => `data:image/jpeg;base64,${data}`;
const plural = (n: number, one: string, many: string): string => `${n.toLocaleString('fr-FR')} ${n > 1 ? many : one}`;
const table = (heads: readonly string[], rows: readonly (readonly string[])[]): string =>
  rows.length ? `<div class="table"><table><thead><tr>${heads.map((head) => `<th scope="col">${escaped(head)}</th>`).join('')}</tr></thead><tbody>${rows.map((row) => `<tr>${row.map((cell) => `<td>${cell}</td>`).join('')}</tr>`).join('')}</tbody></table></div>` : '<p class="none">Aucun élément.</p>';
const fold = (title: string, body: string): string => `<details><summary>${title}</summary>${body}</details>`;
const items = (lines: readonly string[]): string => `<ul>${lines.map((line) => `<li>${escaped(line)}</li>`).join('')}</ul>`;
const section = (id: string, title: string, body: string): string => `<section id="${id}"><h2>${escaped(title)}</h2>${body}</section>`;

type Spot = { width: number; box?: { x: number; y: number; w: number; h: number } | undefined; title: string; element: string; label: string; value: string; expected: string };

/** Capture d'une largeur, chaque défaut encadré et numéroté. */
function shot(source: string, size: { width: number; height: number }, spots: readonly Spot[], caption: string): string {
  const frames = spots.map(({ box }, i) => (box ? `<i style="left:${(box.x / size.width) * 100}%;top:${(box.y / size.height) * 100}%;width:${(box.w / size.width) * 100}%;height:${(box.h / size.height) * 100}%"><b>${i + 1}</b></i>` : '')).join('');
  const lines = spots.map((spot) => `<li><strong>${escaped(spot.title)}</strong> ${escaped(spot.label || spot.element)} : ${escaped(spot.value)}, attendu ${escaped(spot.expected)} <code>${escaped(spot.element)}</code></li>`).join('');
  return `<figure><div class="shot" style="max-width:${Math.min(size.width, 720)}px"><img loading="lazy" alt="${escaped(caption)}" src="${jpeg(source)}">${frames}</div><figcaption>${escaped(caption)}</figcaption><ol>${lines}</ol></figure>`;
}

function displayHtml({ widths, findings, images, error }: DisplayReading): string {
  const rows = widths.map(({ width, height, touch }) => {
    const spots = findings.filter((finding) => finding.width === width);
    const image = images.find((entry) => entry.width === width);
    const title = `${width} × ${height}, ${touch ? 'doigt' : 'souris'} : ${spots.length ? plural(spots.length, 'défaut', 'défauts') : 'conforme'}`;
    if (!spots.length) return `<p class="ok">${escaped(title)}</p>`;
    return fold(escaped(title), image ? shot(image.jpeg, { width: image.imageWidth, height: image.imageHeight }, spots, title) : items(spots.map((spot) => `${spot.title} ${spot.label || spot.element} : ${spot.value}`)));
  });
  return `${error ? `<p class="bad">${escaped(error)}</p>` : ''}${rows.join('')}`;
}

const findingHtml = ({ family, severity, title, expected, where, details, tolerated }: SiteFinding): string =>
  `<article class="${severity}"><h3><span class="mark">${severity}</span><span class="family">${escaped(family)}</span>${escaped(title)}</h3><p>Attendu : ${/^https?:/.test(expected) ? `<a href="${escaped(expected)}">${escaped(expected)}</a>` : escaped(expected)}.${tolerated ? ` Toléré par la règle <code>${escaped(tolerated)}</code>.` : ''}</p>${fold(`${plural(where.length, 'endroit', 'endroits')}, ${plural(details.length, 'détail', 'détails')}`, items([...where, ...details.filter((detail) => !where.includes(detail))]))}</article>`;

function findingsHtml(report: SiteReport): string {
  const all = openFindings(report);
  if (!all.length) return '<p class="none">Aucun constat.</p>';
  const matrix = table(['Famille', ...severities], families.filter((family) => all.some((finding) => finding.family === family)).map((family) => [escaped(family), ...severities.map((severity) => String(all.filter((finding) => finding.family === family && finding.severity === severity).length))]));
  return matrix + all.map(findingHtml).join('');
}

function stepHtml(step: SiteJourney['steps'][number], images: ReadonlyMap<number, string>): string {
  const shots = [...Map.groupBy(step.defects, (defect) => defect.width)].map(([width, defects]) => {
    const image = defects.find((defect) => defect.image)?.image;
    const source = image && images.get(image.id);
    const caption = `Largeur ${width} : ${plural(defects.length, 'défaut', 'défauts')}`;
    return source && image ? shot(source, image, defects, caption) : items(defects.map((defect) => `${width} px, ${defect.title} ${defect.label || defect.element} : ${defect.value}`));
  });
  const notes = [
    ...(step.error ? [step.error] : []),
    ...step.deviations.map((deviation) => `${deviation.measure}, ${deviation.kind} : attendu ${JSON.stringify(deviation.reference)}, observé ${JSON.stringify(deviation.observed)}`),
    ...step.warnings,
    ...step.tolerated.map((entry) => `${entry.measure} : ${entry.reference} → ${entry.observed}, règle ${entry.rules.join(', ')}`),
  ];
  return `<li>${step.screen ? `<img loading="lazy" alt="Écran du pas ${step.ordinal}" src="${jpeg(step.screen)}">` : ''}<div><h4>${escaped(step.label)}</h4><p>${step.outcome === 'done' ? 'joué' : 'impossible'}, ${escaped(new URL(step.measures.url || '/', 'https://site.test').pathname)}, ${step.measures.network.length} requêtes</p>${notes.length ? fold(plural(notes.length, 'écart ou note', 'écarts et notes'), items(notes)) : ''}${shots.length ? fold(plural(step.defects.length, 'défaut d’affichage', 'défauts d’affichage'), shots.join('')) : ''}</div></li>`;
}

function journeyHtml(journey: SiteJourney, images: ReadonlyMap<number, string>): string {
  const steps = journey.steps.map((step) => stepHtml(step, images));
  return `<article class="journey"><h3><span class="mark ${journey.outcome === 'clean' ? 'good' : 'wrong'}">${escaped(verdictText(journey))}</span>${escaped(journey.title)}</h3><p>${escaped(journey.intent ?? '')}</p><p class="meta"><code>${escaped(journey.name)}</code> ${journey.run ? `rejeu ${journey.run} du ${new Date(journey.at ?? 0).toLocaleString('fr-FR')}` : 'jamais rejoué'}${journey.reread ? ', recomparé avec les règles en vigueur' : ''} ; dernières issues : ${escaped(journey.history.map(outcomeText).join(', ') || 'aucune')}</p>${fold(plural(steps.length, 'pas', 'pas'), `<ol class="steps">${steps.join('')}</ol>`)}</article>`;
}

const entries = (lines: Measure['covered']): string => items(lines.map((entry) => [entry.label, entry.detail, entry.by.join(', ')].filter(Boolean).join(' ; ')));
const measureHtml = (title: string, measure: Measure): string =>
  [
    `<h3>${escaped(title)} : ${measure.covered.length} sur ${measure.covered.length + measure.missing.length}, ${share(measure)} %</h3>`,
    measure.missing.length ? fold(`${measure.missing.length} non couverts`, entries(measure.missing)) : '',
    measure.leftOut.length ? fold(`${measure.leftOut.length} laissés de côté, avec leur motif`, entries(measure.leftOut)) : '',
    measure.covered.length ? fold(`${measure.covered.length} couverts`, entries(measure.covered)) : '',
  ].join('');

const rated = (value: number | null, budget: number, unit = ''): string => (value === null ? 'non mesuré' : `<span class="${value <= budget ? 'good-text' : 'wrong-text'}">${value.toLocaleString('fr-FR')}${unit}</span>`);

function performanceHtml({ audit }: SiteReport): string {
  const rows = audit.pages.flatMap((page) =>
    (['desktop', 'phone'] as const).flatMap((device) => {
      const vitals = page.vitals[device];
      const weight = device === 'desktop' ? `${rated(Math.round(weightOf(page) / 1000), budgets.bytes / 1000, ' ko')}, ${page.requests.length} requêtes` : '';
      return vitals ? [[escaped(page.path), device === 'desktop' ? 'ordinateur' : 'téléphone', rated(vitals.ttfbMs, budgets.ttfbMs, ' ms'), rated(vitals.fcpMs, budgets.fcpMs, ' ms'), `${rated(vitals.lcpMs, budgets.lcpMs, ' ms')} <code>${escaped(vitals.lcpElement)}</code>`, rated(vitals.cls, budgets.cls), weight]] : [];
    }),
  );
  return table(['Page', 'Écran', 'TTFB', 'FCP', 'LCP', 'CLS', 'Poids'], rows);
}

function accessibilityHtml({ audit }: SiteReport): string {
  const pages = audit.pages.map(({ path, accessibility }) => {
    const issues = accessibility.violations.map((issue) => fold(`${escaped(issue.help)} : ${escaped(accessibilityLevel(issue))}, ${escaped(issue.impact)}, ${plural(issue.nodes.length, 'élément', 'éléments')}`, table(['Élément', 'Extrait', 'Défaut'], issue.nodes.map((node) => [`<code>${escaped(node.target)}</code>`, `<code>${escaped(node.html)}</code>`, escaped(node.failure)]))));
    return `<h3>${escaped(path)} : ${plural(accessibility.violations.length, 'règle enfreinte', 'règles enfreintes')}, ${accessibility.passes} respectées, ${accessibility.undecided.length} non concluantes</h3>${issues.join('')}`;
  });
  return `<p>Moteur ${escaped(audit.pages[0]?.accessibility.engine ?? 'axe-core')}, toutes ses règles, à la largeur 1440.</p>${pages.join('')}`;
}

const linkWords = { ok: 'valide', dead: 'mort', unsure: 'à vérifier', unchecked: 'non vérifié' } as const;

function linksHtml({ audit }: SiteReport): string {
  const order = ['dead', 'unsure', 'unchecked', 'ok'] as const;
  const sorted = order.flatMap((verdict) => audit.links.filter((link) => link.verdict === verdict));
  return table(['Lien', 'Verdict', 'Constat', 'Présent sur'], sorted.map((link) => [`<code>${escaped(link.url)}</code>${link.redirect ? `<br>vers <code>${escaped(link.redirect)}</code>` : ''}`, `<span class="${link.verdict === 'ok' ? 'good-text' : link.verdict === 'dead' ? 'wrong-text' : ''}">${linkWords[link.verdict]}</span>`, escaped(link.note), escaped(link.from.join(', '))]));
}

function securityHtml({ audit }: SiteReport): string {
  const [page] = audit.pages;
  const yes = (value: boolean): string => (value ? 'oui' : 'non');
  const headers = table(['En-tête', 'Valeur'], Object.entries(page?.headers ?? {}).map(([name, value]) => [`<code>${escaped(name)}</code>`, escaped(value)]));
  const cookies = table(['Page', 'Cookie', 'Domaine', 'Secure', 'HttpOnly', 'SameSite'], audit.pages.flatMap((entry) => entry.cookies.map((cookie) => [escaped(entry.path), escaped(cookie.name), escaped(cookie.domain), yes(cookie.secure), yes(cookie.httpOnly), escaped(cookie.sameSite)])));
  const hosts = table(['Hôte', 'Requêtes', 'Poids', 'Pages'], hostsOf(audit).map((entry) => [escaped(entry.host), String(entry.requests), `${Math.round(entry.bytes / 1000).toLocaleString('fr-FR')} ko`, String(entry.pages.length)]));
  return `<h3>En-têtes reçus, ${escaped(page?.path)}</h3>${headers}<h3>Cookies à la première visite</h3>${cookies}<h3>Hôtes appelés</h3>${hosts}`;
}

/** Un contrôle : verdict, seuil, chaque mesure et, repliées, ses captures. */
function checkHtml(result: CheckResult, shots: readonly Shot[]): string {
  const { title, where, verdict, reason, readings } = result;
  const wanted = limitText(result);
  const measured = readings.map(({ size, value, note, held }) => `${size.width} × ${size.height} : ${value.toLocaleString('fr-FR')}${note ? `, ${note}` : ''}${held ? '' : ' (hors seuil)'}`);
  const images = readings.flatMap(({ shot: rank, size, value, box, scene }) => {
    const image = rank === undefined ? undefined : shots[rank];
    return image ? [shot(image.jpeg, image, [{ width: size.width, box, title, element: scene, label: '', value: value.toLocaleString('fr-FR'), expected: wanted }], `${title}, ${size.width} × ${size.height}`)] : [];
  });
  return `<article><h3><span class="mark ${verdict === 'tenu' ? 'good' : verdict === 'en défaut' ? 'wrong' : ''}">${verdict}</span>${escaped(title)}</h3><p>${escaped(where)} ; seuil : ${escaped(wanted)}.${reason ? ` ${escaped(reason)}.` : ''}</p>${measured.length ? items(measured) : ''}${images.length ? fold(plural(images.length, 'capture', 'captures'), images.join('')) : ''}</article>`;
}

const style = `*{box-sizing:border-box}body{margin:0;font:15px/1.5 system-ui,sans-serif;color:#16212e;background:#eef2f6}main,header.top{max-width:1180px;margin:auto;padding:20px}h1{font-size:26px;margin:0}h2{font-size:21px;margin:0 0 12px}h3{font-size:16px;margin:16px 0 6px}h4{font-size:15px;margin:0}
section{background:#fff;border:1px solid #cdd6e0;padding:18px;margin:0 0 18px}nav{display:flex;flex-wrap:wrap;gap:4px 18px;margin:14px 0}a{color:#1c5fb0}h1,h2,h3,h4,p,summary{overflow-wrap:anywhere}code{font:12.5px/1.4 ui-monospace,monospace;overflow-wrap:anywhere;color:#40506a}
.figures{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:10px;margin-top:14px}.figures div{background:#fff;border:1px solid #cdd6e0;padding:10px 12px}.figures strong{display:block;font-size:24px;font-variant-numeric:tabular-nums}
.table{overflow-x:auto}table{border-collapse:collapse;width:100%;font-size:14px}th,td{text-align:left;vertical-align:top;padding:6px 8px;border-bottom:1px solid #dde4eb;overflow-wrap:anywhere}th{background:#f3f6f9}
article{border-top:1px solid #dde4eb;padding:10px 0}article h3{margin:0 0 4px}.mark{display:inline-block;min-width:76px;margin-right:8px;padding:1px 7px;border-radius:3px;font-size:12.5px;color:#fff;background:#526277;text-align:center}.bloquant .mark,.mark.wrong{background:#b3202f}.majeur .mark{background:#6b3fa8}.mark.good{background:#177245}.family{color:#526277;font-weight:400;margin-right:8px}
p{margin:4px 0}.meta,.none{color:#526277}.good-text,.ok{color:#177245}.wrong-text,.bad{color:#b3202f}details{margin:6px 0}summary{cursor:pointer;list-style:none;color:#1c5fb0}summary::-webkit-details-marker{display:none}summary::before{content:"+";display:inline-block;width:16px;font-weight:700}details[open]>summary::before{content:"−"}
ul,ol{margin:6px 0;padding-left:26px}li{overflow-wrap:anywhere}figure{margin:10px 0}.shot{position:relative;border:1px solid #cdd6e0}.shot img{display:block;width:100%}.shot i{position:absolute;border:2px solid #b3202f}.shot b{position:absolute;left:0;top:0;font:700 11px/14px system-ui;color:#fff;background:#b3202f;padding:0 3px}figcaption{color:#526277;font-size:13.5px}
.steps{list-style:none;padding:0}.steps>li{display:grid;grid-template-columns:260px 1fr;gap:14px;padding:10px 0;border-top:1px solid #dde4eb}.steps>li>img{width:100%;border:1px solid #cdd6e0}.steps>li>div:only-child{grid-column:1/-1}@media(max-width:700px){.steps>li{grid-template-columns:1fr}}`;

export function siteHtml(report: SiteReport, images: ReadonlyMap<number, string>): string {
  const { audit, journeys, coverage, tolerances, uncovered } = report;
  const tolerated = report.findings.filter((finding) => finding.tolerated);
  const clean = journeys.filter((journey) => journey.outcome === 'clean').length;
  const figures = [
    ...severities.map((severity) => [String(countOf(report, severity)), `constats ${severity}s`]),
    [`${clean} / ${journeys.length}`, 'parcours propres'],
    [`${share(coverage.pages)} %`, 'pages visitées'],
    [`${share(coverage.controls)} %`, 'commandes actionnées'],
    [String(coverage.states.length), 'états atteints'],
    [String(audit.links.filter((link) => link.verdict === 'dead').length), `liens morts sur ${audit.links.length}`],
  ].map(([figure, label]) => `<div><strong>${escaped(figure)}</strong>${escaped(label)}</div>`);
  const rules = table(['Règle', 'Nature', 'Motif', 'Usages aux derniers rejeux'], tolerances.map((entry) => [`<code>${escaped(entry.name)}</code>`, escaped(entry.kind), escaped(entry.reason), entry.used ? String(entry.used) : '']));
  const parts: [string, string, string][] = [
    ['constats', 'Constats, du plus grave au moins grave', findingsHtml(report)],
    ['parcours', 'Parcours et verdicts', journeys.map((journey) => journeyHtml(journey, images)).join('') || '<p class="none">Aucun parcours.</p>'],
    ...(audit.checks ? [['controles', 'Contrôles mesurés', audit.checks.results.map((result) => checkHtml(result, audit.checks?.shots ?? [])).join('')] as [string, string, string]] : []),
    ['couverture', 'Couverture fonctionnelle', `${measureHtml('Pages visitées', coverage.pages)}${measureHtml('Commandes actionnées', coverage.controls)}${measureHtml('Liens vérifiés', coverage.links)}<h3>États atteints : ${coverage.states.length}</h3>${fold('Liste', items(coverage.states))}`],
    ['affichage', 'Affichage par largeur', audit.pages.map((page) => `<h3>${escaped(page.path)}</h3>${displayHtml(page.display)}`).join('')],
    ['performance', 'Vitesse et poids', performanceHtml(report)],
    ['accessibilite', 'Accessibilité', accessibilityHtml(report)],
    ['liens', 'Liens', linksHtml(report)],
    ['securite', 'Sécurité passive et hôtes tiers', securityHtml(report)],
    ['tolerances', 'Tolérances', `${rules}<h3>Constats qu’elles couvrent : ${tolerated.length}</h3>${tolerated.map(findingHtml).join('')}`],
    ['non-couvert', 'Non couvert', items(uncovered)],
  ];
  const head = `<h1>${escaped(report.site.name)}, rapport de test</h1><p><a href="${escaped(report.site.origin)}">${escaped(report.site.origin)}</a>, relevé du ${escaped(new Date(audit.at).toLocaleString('fr-FR'))}, ${escaped(audit.browser)}, ${plural(audit.pages.length, 'page relevée', 'pages relevées')}</p><p class="meta">Document local : ses captures appartiennent au site. Identité présentée : <code>${escaped(audit.userAgent)}</code></p>`;
  return `<!doctype html><html lang="fr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escaped(report.site.name)}, rapport de test</title><style>${style}</style></head><body><header class="top">${head}<div class="figures">${figures.join('')}</div><nav aria-label="Sommaire">${parts.map(([id, title]) => `<a href="#${id}">${escaped(title)}</a>`).join('')}</nav></header><main>${parts.map(([id, title, body]) => section(id, title, body)).join('')}</main></body></html>`;
}
