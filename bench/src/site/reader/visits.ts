import type { Story, Visit } from '../checks/model.ts';
import { escaped, items, table } from './html.ts';

/** Partie « Parcours des visiteurs » : ce que chaque intention coûte, ce qu'elle obtient, ce qu'il faudrait. */

const verdictMark = ({ verdict }: Pick<Visit, 'verdict'>): string => `<span class="${verdict === 'échoué' ? 'bad' : verdict === 'réussi' ? 'good' : 'p2'}">${escaped(verdict)}</span>`;

export function visitsHtml({ visits, visitsNote, elsewhere, proposals }: Story): string {
  const summary = table(['Intention', 'Gestes', 'Attente, bonne connexion', 'Attente, réseau faible', 'Verdict'], visits.map((visit) => [escaped(visit.intent), escaped(visit.gestures), escaped(visit.fast), escaped(visit.slow), verdictMark(visit)]));
  const details = visits.map((visit) => `<article class="visit"><h4>${escaped(visit.intent)}</h4><p class="meta">Verdict : ${verdictMark(visit)}</p><div class="two"><p><strong>Obtenu.</strong> ${escaped(visit.found)}</p><p><strong>Manque.</strong> ${escaped(visit.missing)}</p></div><p><strong>Parcours idéal.</strong> ${escaped(visit.ideal)}</p></article>`);
  return [
    `<p class="meta">${escaped(visitsNote)}</p>`,
    summary,
    '<h3>Intention par intention</h3>',
    ...details,
    '<h3>Par rapport à ce que l’on ferait ailleurs</h3>',
    table(['Intention', 'Sur le site', 'Ailleurs', 'Conclusion'], elsewhere.map((entry) => [entry.intent, entry.here, entry.there, entry.conclusion].map(escaped))),
    '<h3>Propositions, par bénéfice pour le visiteur</h3>',
    table(['Rang', 'Proposition', 'Ce que le visiteur gagne', 'Donnée nécessaire'], proposals.map((entry, i) => [String(i + 1), escaped(entry.title), escaped(entry.gain), escaped(entry.data)])),
  ].join('');
}

export const strengthsHtml = ({ strengths }: Story): string => `<div class="two">${strengths.map(({ title, text }) => `<div><h4>${escaped(title)}</h4><p>${escaped(text)}</p></div>`).join('')}</div>`;
export const unverifiedHtml = ({ unverified }: Story): string => items(unverified);
