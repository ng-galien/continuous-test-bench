// Jugements qualitatifs : lecture de l'instantané, image jugée avec ses zones, texte et suite d'un jugement.
import { state } from './state.ts';
import { esc, plural, svg, tag, time } from './format.ts';
import { href, traceHref } from './links.ts';

export type JudgmentStep = { at: string; by: string | null; status: string | null; note: string | null; measuredBy: string | null; recheck: number | null; screen: number | null; from: number | null };
type Zone = { x: number; y: number; width: number; height: number };
type Size = { width: number; height: number };
/** Écran d'un jugement ; ref 0 : le premier. */
export type JudgmentScreen = { ref: number; at: string; by: string; note: string | null; journey: string | null; run: number | null; step: number | null; stepLabel: string | null; zone: Zone | null; image: Size | null };
export type Judgment = {
  id: number;
  at: string;
  project: string;
  unitLabel: string | null;
  criterion: string;
  verdict: string;
  severity: string | null;
  priority: number | null;
  observation: string;
  evidence: string | null;
  measure: string | null;
  ownerWords: string | null;
  author: string;
  role: string;
  journey: string | null;
  run: number | null;
  step: number | null;
  stepLabel: string | null;
  zone: { x: number; y: number; width: number; height: number } | null;
  image: { width: number; height: number } | null;
  status: string | null;
  fix: string | null;
  measuredBy: string | null;
  rechecks: number | null;
  screens: JudgmentScreen[];
  history: JudgmentStep[];
};
export type Criterion = { id: string; label: string; look: string };
export type CriterionFamily = { id: string; label: string; criteria: Criterion[] };
type Shot = { url: string; width: number; height: number };
export type FinishLine = { id: string; label: string; level: string; verdict: string };
export type FinishPart = { title: string; score: number; kept: number; total: number; unmet: FinishLine[]; stale: boolean };
export type FinishSummary = { label: string; at: string; parts: FinishPart[] };

const SEVERITIES = ['bloquant', 'majeur', 'mineur'];
const OPEN = new Set(['ouvert', 'correction lancée']);
const FIXED = 'corrigé';

/** Jugements du projet, ou de tous, du plus prioritaire au moins prioritaire. */
export const judgmentsOf = (project: string | null): Judgment[] => (state.snap?.judgments || []).filter((g: Judgment) => !project || g.project === project);
export const familiesOf = (project: string): CriterionFamily[] => state.snap?.criteria?.[project] || [];
/** Dernier rapport de finition du projet ; null sans fiche déclarée ou sans rapport rangé. */
export const finishOf = (project: string): FinishSummary | null => state.snap?.finish?.[project] ?? null;
/** Ouvert : rien ne le corrige encore. Un jugement corrigé attend sa revérification, compté à part. */
export const isOpen = (g: Judgment) => g.status !== null && OPEN.has(g.status);
export const isFixed = (g: Judgment) => g.status === FIXED;
/** À traiter : ouvert, ou corrigé à revérifier. */
export const isPending = (g: Judgment) => isOpen(g) || isFixed(g);
export const fixedText = (n: number) => plural(n, 'corrigé à revérifier', 'corrigés à revérifier');
export const screensOf = (g: Judgment): JudgmentScreen[] => g.screens || [];
/** Écrans du jugement qui portent une image. */
export const picturesOf = (g: Judgment) => screensOf(g).filter((s): s is JudgmentScreen & { image: Size } => s.image !== null);
const pictureUrl = (g: Judgment, s: JudgmentScreen) => (s.ref ? `/api/judgment/${g.id}/screen/${s.ref}` : `/api/judgment/${g.id}/image`);

export function criterionLabel(project: string, id: string): string {
  for (const family of familiesOf(project)) for (const c of family.criteria) if (c.id === id) return c.label;
  return id;
}

/** Écrans d'un jugement sur un parcours : ceux d'un rejeu, et tous tant que le jugement reste à traiter. */
export const screensOn = (g: Judgment, journey: string, run: number | null = null) =>
  screensOf(g).filter((s) => s.journey === journey && (run === null || s.run === run || isPending(g)));

/** Jugements à montrer sur les écrans d'un rejeu : les siens, et ceux encore à traiter du même parcours. */
export const judgmentsOnRun = (project: string | null, journey: string, run: number) =>
  judgmentsOf(project).filter((g) => screensOn(g, journey, run).length);

/** Jugements d'un projet : ouverts et le plus grave d'entre eux ; à part, les corrigés à revérifier. */
export function openSummary(project: string | null) {
  const all = judgmentsOf(project);
  const open = all.filter(isOpen);
  const fixed = all.filter(isFixed).length;
  const rank = (g: Judgment) => SEVERITIES.indexOf(g.severity || 'mineur');
  const worst = open.reduce<Judgment | null>((top, g) => (!top || rank(g) < rank(top) ? g : top), null);
  return { open: open.length, fixed, worst, text: open.length ? plural(open.length, 'jugement ouvert', 'jugements ouverts') : 'Aucun jugement ouvert' };
}

export const severityTag = (g: Judgment) =>
  g.verdict === 'satisfaisant' ? tag('satisfaisant', 'green') : `<span class="tag jg-sev ${esc(g.severity || '')}">${esc(g.severity || g.verdict)}</span>`;

const STATUS_TONE: Record<string, string> = { ouvert: 'red', 'correction lancée': 'blue', corrigé: 'blue', revérifié: 'green' };
export const statusTag = (status: string) => tag(status, STATUS_TONE[status] || '');

/** Lien « n jugements ouverts » suivi de la gravité du plus grave, puis des corrigés à revérifier. */
export function openLink(project: string | null, cls = '') {
  const { fixed, worst, text } = openSummary(project);
  return `<a class="jg-open ${cls}" href="${esc(href('jugements', '', project))}"${worst ? ` data-tip="${esc(worst.observation)}"` : ''}>${svg('jugements')}<span>${esc(text)}</span>${worst ? severityTag(worst) : ''}${fixed ? tag(fixedText(fixed), 'blue') : ''}</a>`;
}

/** Image à ses proportions, chaque zone jugée tracée et numérotée ; une zone mesurée sur une image d'une autre taille est mise à l'échelle. */
export type Zoned = { g: Judgment; zone: Zone | null; image: Size | null; note?: string | null };
const zoneBox = (zone: Zone, image: Size) => {
  const pct = (n: number, size: number) => `${((n / size) * 100).toFixed(3)}%`;
  return `left:${pct(zone.x, image.width)};top:${pct(zone.y, image.height)};width:${pct(zone.width, image.width)};height:${pct(zone.height, image.height)}`;
};
export function shotHtml(shot: Shot, zoned: Zoned[], alt: string, maxHeight = 480) {
  const zones = zoned.flatMap(({ g, zone, image, note }) => {
    if (!zone || !image) return [];
    return `<a class="jg-zone ${esc(g.severity || '')} ${zone.y / image.height > 0.06 ? 'above' : ''}" href="${esc(href('jugements', String(g.id), g.project))}" style="${zoneBox(zone, image)}" aria-label="Jugement ${g.id}" data-tip="${esc(note || g.observation)}"><span>${g.id}</span></a>`;
  });
  return `<div class="jg-shot" style="aspect-ratio:${shot.width}/${shot.height};max-width:${Math.round((maxHeight * shot.width) / shot.height)}px"><img src="${esc(shot.url)}" alt="${esc(alt)}" loading="lazy">${zones.join('')}</div>`;
}

/** Zones d'un jugement sur l'écran d'un pas d'un parcours. */
export const zonesOn = (judgments: Judgment[], journey: string, step: number, run: number | null = null): Zoned[] =>
  judgments.flatMap((g) => screensOn(g, journey, run).filter((s) => s.step === step).map((s) => ({ g, zone: s.zone, image: s.image, note: s.note })));
/** Jugements qui ont un écran à ce pas du parcours. */
export const judgedAt = (judgments: Judgment[], journey: string, step: number, run: number | null = null) =>
  judgments.filter((g) => screensOn(g, journey, run).some((s) => s.step === step));

const screenShot = (g: Judgment, s: JudgmentScreen & { image: Size }, maxHeight?: number) =>
  shotHtml({ url: pictureUrl(g, s), ...s.image }, [{ g, zone: s.zone, image: s.image, note: s.note }], `Écran du jugement ${g.id}`, maxHeight);

/** Premier écran du jugement qui porte une image. */
export const judgedShot = (g: Judgment, maxHeight?: number) => {
  const [first] = picturesOf(g);
  return first ? screenShot(g, first, maxHeight) : '';
};

/** Vignette du premier écran d'un jugement, zone encadrée ; vide sans image. Elle ne porte aucun lien : sa ligne en est un. */
export function thumbHtml(g: Judgment) {
  const pictures = picturesOf(g);
  const [first] = pictures;
  if (!first) return '';
  const zone = first.zone ? `<span class="jg-zone ${esc(g.severity || '')}" style="${zoneBox(first.zone, first.image)}"></span>` : '';
  const more = pictures.length > 1 ? `<span class="jg-thumb-n num" data-tip="${esc(plural(pictures.length, 'écran', 'écrans'))}">${pictures.length}</span>` : '';
  return `<span class="jg-thumb" style="aspect-ratio:${first.image.width}/${first.image.height}"><img src="${esc(pictureUrl(g, first))}" alt="Écran du jugement ${g.id}" loading="lazy" decoding="async">${zone}${more}</span>`;
}

/** Jugement en une ligne, à côté de l'écran qu'il juge. */
export const noteHtml = (g: Judgment) =>
  `<a class="jg-note" href="${esc(href('jugements', String(g.id), g.project))}"><span class="num jg-id">${g.id}</span>${severityTag(g)}${g.status ? statusTag(g.status) : ''}<span class="jg-note-text">${esc(g.observation)}</span></a>`;

type Where = Pick<JudgmentScreen, 'journey' | 'step' | 'stepLabel' | 'run'>;
function whereHtml(project: string, w: Where) {
  const parts: string[] = [];
  if (w.journey) parts.push(`<a class="mono" href="${esc(href('parcours', w.journey, project))}">${esc(w.journey)}</a>`);
  if (w.step !== null) parts.push(`<span>pas ${w.step}${w.stepLabel ? `, ${esc(w.stepLabel)}` : ''}</span>`);
  if (w.run !== null) parts.push(`<a class="num" href="${esc(traceHref(String(w.run), project, w.step))}">rejeu ${w.run}</a>`);
  return parts.join('<span class="faint" aria-hidden="true">·</span>');
}
const targetHtml = (g: Judgment) => whereHtml(g.project, g) || (g.unitLabel ? `<span>${esc(g.unitLabel)}</span>` : '');
const whereText = (w: Where) => [w.journey, w.step !== null ? `pas ${w.step}` : '', w.run !== null ? `rejeu ${w.run}` : ''].filter(Boolean).join(', ');

function historyHtml(g: Judgment) {
  if (!g.history.length) return '';
  return `<div class="jg-history" aria-label="Suite">${g.history
    .map((h) => `<div class="jg-step">${h.screen ? tag('écran ajouté') : h.status ? statusTag(h.status) : ''}<span>${esc(h.by || '')}</span><span class="faint num">${time(h.at)}</span>${h.from ? `<span class="faint num" data-tip="jugement réuni à celui-ci">jugement ${h.from}</span>` : ''}${h.recheck ? `<a class="num" href="${esc(href('jugements', String(h.recheck), g.project))}">jugement ${h.recheck}</a>` : ''}${h.measuredBy ? `<span class="mono">${esc(h.measuredBy)}</span>` : ''}${h.note ? `<span class="jg-step-note">${esc(h.note)}</span>` : ''}</div>`)
    .join('')}</div>`;
}

/** Tous les écrans d'un jugement : chaque image avec sa zone, ce qu'elle montre et ce qu'elle précise ; un écran sans image garde sa ligne. */
function screensHtml(g: Judgment, open: boolean) {
  const screens = screensOf(g);
  const pictures = picturesOf(g);
  if (pictures.length < 2 && screens.length < 2) return pictures[0] ? `<div class="jg-image">${screenShot(g, pictures[0], open ? 620 : 300)}</div>` : '';
  const figure = (s: JudgmentScreen) => {
    const picture = s.image ? screenShot(g, { ...s, image: s.image }, open ? 460 : 200) : '';
    return `<figure class="jg-fig ${picture ? '' : 'no-shot'}">${picture}<figcaption>${whereHtml(g.project, s) || '<span>image jointe</span>'}${s.note ? `<span class="jg-fig-note">${esc(s.note)}</span>` : ''}</figcaption></figure>`;
  };
  return `<div class="jg-image jg-many" aria-label="${esc(plural(screens.length, 'écran', 'écrans'))}">${screens.map(figure).join('')}</div>`;
}

/** Texte d'un jugement prêt à coller ailleurs : numéro, cible, constat, preuve, mesure, suite. */
export function judgmentText(g: Judgment): string {
  const where = screensOf(g).length > 1 ? screensOf(g).map((s) => whereText(s) || 'image jointe').join(' ; ') : whereText(g);
  const head = [`Jugement ${g.id}`, [g.project, g.unitLabel].filter(Boolean).join(', '), criterionLabel(g.project, g.criterion), [g.priority ? `P${g.priority}` : '', g.severity || g.verdict, g.status || ''].filter(Boolean).join(' ')].filter(Boolean).join(' · ');
  const lines = [head, g.observation];
  if (g.ownerWords) lines.push(`« ${g.ownerWords} »`);
  if (where) lines.push(`${screensOf(g).length > 1 ? 'Écrans' : 'Écran'} : ${where}`);
  if (g.evidence) lines.push(`Preuve : ${g.evidence}`);
  if (g.measure) lines.push(`Mesure proposée : ${g.measure}`);
  if (g.fix) lines.push(`Correction : ${g.fix}`);
  if (g.measuredBy) lines.push(`Mesuré par : ${g.measuredBy}`);
  lines.push(`Auteur : ${g.author}, ${g.role}`);
  return lines.join('\n');
}

const COPY_ICON = '<svg viewBox="0 0 20 20" aria-hidden="true"><rect x="7" y="7" width="9.5" height="9.5" rx="1.5"/><path d="M13 7V5a1.5 1.5 0 0 0-1.5-1.5H5A1.5 1.5 0 0 0 3.5 5v6.5A1.5 1.5 0 0 0 5 13h2"/></svg>';

/** Fiche d'un jugement : l'écran jugé et sa zone, le texte à côté. */
export function judgmentCard(g: Judgment, open: boolean) {
  const fact = (label: string, body: string) => (body ? `<dt>${label}</dt><dd>${body}</dd>` : '');
  const screens = screensHtml(g, open);
  const many = screensOf(g).length > 1;
  return `<article class="jg ${open ? 'open' : ''} ${screens ? '' : 'no-shot'} ${many ? 'many' : ''}" id="jugement-${g.id}">
    ${screens}
    <div class="jg-text">
      <div class="jg-head"><a class="num jg-id" href="${esc(href('jugements', open ? '' : String(g.id), g.project, location.hash.split('?')[1] || ''))}" aria-expanded="${open}">Jugement ${g.id}</a>${g.priority ? `<span class="tag num" data-tip="priorité">P${g.priority}</span>` : ''}${severityTag(g)}${g.status ? statusTag(g.status) : ''}<span class="jg-crit">${esc(criterionLabel(g.project, g.criterion))}</span><button type="button" class="icon-btn sm jg-copy" data-copy="${esc(judgmentText(g))}" aria-label="Copier le jugement ${g.id}" data-tip="Copier">${COPY_ICON}</button></div>
      <p class="jg-obs">${esc(g.observation)}</p>
      ${g.ownerWords ? `<blockquote class="jg-words">« ${esc(g.ownerWords)} »</blockquote>` : ''}
      <dl class="jg-facts">
        ${many ? fact('Écrans', `<span class="num">${screensOf(g).length}</span>`) : fact(g.journey ? 'Écran' : 'Produit', targetHtml(g))}
        ${fact('Preuve', esc(g.evidence || ''))}
        ${fact('Mesure proposée', esc(g.measure || ''))}
        ${fact('Mesuré par', g.measuredBy ? `<span class="mono">${esc(g.measuredBy)}</span>` : '')}
        ${fact('Revérifie', g.rechecks ? `<a class="num" href="${esc(href('jugements', String(g.rechecks), g.project))}">jugement ${g.rechecks}</a>` : '')}
        ${fact('Auteur', `${esc(g.author)}, ${esc(g.role)}, <span class="num">${time(g.at)}</span>`)}
      </dl>
      ${historyHtml(g)}
    </div>
  </article>`;
}

/** Écrans d'un rejeu, chacun avec les jugements qui portent sur lui ; un jugement dont l'écran n'est plus gardé montre l'image jugée. */
export function runScreensHtml(run: { id: number; project: string | null; journey: string }, screens: (Shot & { step: number; label: string })[]) {
  const judgments = judgmentsOnRun(run.project, run.journey, run.id);
  const shown = new Set(screens.map((s) => s.step));
  const apart = judgments.filter((g) => !screensOn(g, run.journey, run.id).some((s) => s.step !== null && shown.has(s.step)));
  if (!screens.length && !apart.length) return '';
  const figures = screens.map((s) => {
    const own = judgedAt(judgments, run.journey, s.step, run.id);
    return `<figure class="jg-fig ${own.length ? 'judged' : ''}">${shotHtml(s, zonesOn(judgments, run.journey, s.step, run.id), `Écran du pas ${s.step}`, 320)}<figcaption><b class="num">${s.step}</b> ${esc(s.label)}</figcaption>${own.map(noteHtml).join('')}</figure>`;
  });
  const others = apart.map((g) => `<figure class="jg-fig judged">${judgedShot(g, 320)}${noteHtml(g)}</figure>`);
  return `<div class="block-title">Écrans<span>${plural(screens.length, 'écran', 'écrans')}</span></div><div class="jg-screens">${figures.join('')}${others.join('')}</div>`;
}
