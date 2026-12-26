import { limitText, type CheckResult, type ChecksReading, type Claim, type ManualResult, type Priority, type Reading, type Shot, type Size } from '../checks/model.ts';
import { escaped, fold, picture, plural, table } from './html.ts';

/** Défauts du rapport : chaque contrôle non tenu et chaque point jugé à l'œil, avec sa mesure, son seuil et son écran. */

export const priorityWords: Record<Priority, string> = { 1: 'trompe, bloque ou met en danger', 2: 'fait perdre du temps ou laisse sans réponse', 3: 'finition' };
export const priorities: readonly Priority[] = [1, 2, 3];

export function formatText({ width, height, touch }: Size): string {
  const name = !touch ? (width < 1000 ? 'ordinateur zoomé à 200 %' : 'ordinateur') : width > height ? 'téléphone couché' : width < 600 ? 'téléphone' : 'tablette';
  return `${name}, ${width} × ${height}`;
}

const rankMark = ({ priority }: Pick<Claim, 'priority'>): string => `<span class="rank p${priority}">P${priority}</span>`;
const anchor = ({ id }: Pick<Claim, 'id'>): string => `d-${id.toLowerCase()}`;
const figure = (value: number, unit = ''): string => `${value.toLocaleString('fr-FR')}${unit ? ` ${unit}` : ''}`;
const thresholdText = ({ limit, unit = '' }: CheckResult): string => ('max' in limit && limit.max === 0 ? `0 ${unit} au plus` : limitText({ limit, unit }));
const definitions = (entries: readonly (readonly [string, string])[]): string => `<dl>${entries.map(([term, body]) => `<dt>${term}</dt><dd>${body}</dd>`).join('')}</dl>`;

const readingText = ({ value, note, size, held }: Reading): string => `<li>${escaped(formatText(size))} : <span class="${held ? 'good' : 'bad'}">${escaped(figure(value))}</span>${note ? `, ${escaped(note)}` : ''}</li>`;

function shotsOf(readings: readonly Reading[], shots: readonly Shot[], title: string): string {
  return readings.flatMap(({ shot, box, size }) => {
    const image = shot === undefined ? undefined : shots[shot];
    return image ? [picture(image, box ? [{ box }] : [], `${title} (${formatText(size)})`)] : [];
  }).join('');
}

const card = (claim: Claim, body: string, images: string): string =>
  `<article class="fault${images ? '' : ' bare'}" id="${anchor(claim)}"><h4>${rankMark(claim)}${escaped(claim.title)}</h4>${body}${images ? `<div>${images}</div>` : ''}</article>`;

function measuredCard(result: CheckResult, shots: readonly Shot[]): string {
  const wrong = result.readings.filter(({ held }) => !held);
  return card(
    result,
    definitions([
      ['Où', escaped(result.where)],
      ['Ce qu’on voit', escaped(result.seen)],
      ['Pourquoi', escaped(result.why)],
      ['Attendu', escaped(result.expected)],
      ['Seuil', escaped(thresholdText(result))],
      ['Mesuré', `<ul>${wrong.map(readingText).join('')}</ul>${result.readings.length > wrong.length ? `<p class="meta">${plural(result.readings.length - wrong.length, 'autre mesure conforme', 'autres mesures conformes')}.</p>` : ''}`],
    ]),
    shotsOf(wrong, shots, result.title),
  );
}

function judgedCard(claim: ManualResult, shots: readonly Shot[]): string {
  const image = claim.shot === undefined ? undefined : shots[claim.shot];
  return card(
    claim,
    definitions([
      ['Où', escaped(claim.where)],
      ['Ce qu’on voit', escaped(claim.seen)],
      ['Pourquoi', escaped(claim.why)],
      ['Attendu', escaped(claim.expected)],
      ['Jugé à l’œil', escaped(claim.reason)],
    ]),
    image && claim.size ? picture(image, [], `${claim.title} (${formatText(claim.size)})`) : '',
  );
}

export const faultsOf = ({ results }: ChecksReading): CheckResult[] => results.filter(({ verdict }) => verdict === 'en défaut');
export const unmeasured = ({ results }: ChecksReading): CheckResult[] => results.filter(({ verdict }) => verdict === 'non mesuré');
export const heldOf = ({ results }: ChecksReading): CheckResult[] => results.filter(({ verdict }) => verdict === 'tenu');

/** Défauts d'une priorité, regroupés par sujet, mesurés d'abord. */
export function faultsHtml(checks: ChecksReading, priority: Priority): string {
  const measured = faultsOf(checks).filter((result) => result.priority === priority);
  const judged = checks.manual.filter((claim) => claim.priority === priority);
  const themes = [...new Set([...measured, ...judged].map(({ theme }) => theme))];
  return themes.map((theme) => `<h3>${escaped(theme)}</h3>${measured.filter((result) => result.theme === theme).map((result) => measuredCard(result, checks.shots)).join('')}${judged.filter((claim) => claim.theme === theme).map((claim) => judgedCard(claim, checks.shots)).join('')}`).join('') || '<p class="quiet">Aucun.</p>';
}

export function firstFaults(checks: ChecksReading): string {
  const rows = [...faultsOf(checks), ...checks.manual].filter(({ priority }) => priority === 1);
  return table(['Défaut', 'Où'], rows.map((claim) => [`<a href="#${anchor(claim)}">${escaped(claim.title)}</a>`, escaped(claim.where)]));
}

/** Contrôles tenus, chacun avec sa mesure et sa capture repliée : un contrôle qui mesure à côté de son sujet se voit à l'image. */
export function heldHtml(checks: ChecksReading): string {
  const seen = (result: CheckResult): string => {
    const images = shotsOf(result.readings, checks.shots, subject(result));
    return images && fold('Capture', images);
  };
  return table(['Contrôle', 'Seuil', 'Mesuré'], heldOf(checks).map((result) => [`${escaped(subject(result))}<br><span class="meta">${escaped(result.where)}</span>`, escaped(thresholdText(result)), escaped(result.readings.map(({ value, note }) => `${figure(value)}${note ? ` (${note})` : ''}`).slice(0, 3).join(' ; ')) + seen(result)]));
}

export function unmeasuredHtml(checks: ChecksReading): string {
  return table(['Contrôle', 'Raison'], unmeasured(checks).map((result) => [`${escaped(result.title)}<br><span class="meta">${escaped(result.where)}</span>`, escaped(result.reason)]));
}

/** Un contrôle tenu se nomme par ce qui est obtenu, non par le défaut qu'il guette. */
const subject = ({ expected }: Pick<Claim, 'expected'>): string => expected.replace(/\.$/, '');
