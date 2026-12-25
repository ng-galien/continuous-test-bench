import type { Judgment, JudgmentScreen, OpenJudgments } from './judgment.ts';
import { severities } from './judgment.ts';
import type { CriteriaFile } from './settings/criteria.ts';

/** Textes des jugements pour la commande, le bilan d'un projet et le rapport de finition. */

const plural = (n: number, one: string, many: string): string => `${n} ${n > 1 ? many : one}`;
const day = (at: Date): string => at.toLocaleString('fr-FR', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' });

const shownText = (s: Pick<JudgmentScreen, 'journey' | 'run' | 'step' | 'stepLabel' | 'image'>, fallback: string | null = null): string =>
  [
    s.journey ? `parcours ${s.journey}` : fallback,
    s.run !== null ? `rejeu ${s.run}` : null,
    s.step !== null ? `pas ${s.step}${s.stepLabel ? ` « ${s.stepLabel} »` : ''}` : null,
    s.step === null && s.image ? 'image jointe' : null,
  ].filter((part) => part !== null).join(', ');

export const targetText = (g: Judgment): string => shownText(g, g.unitLabel);

/** Un écran de plus, sur une ligne : ce qu'il montre, sa zone, ce qu'il précise. */
const screenText = (s: JudgmentScreen): string =>
  `${shownText(s) || 'sans écran'}${s.zone && s.image ? `, zone ${s.zone.x},${s.zone.y},${s.zone.width},${s.zone.height} sur ${s.image.width}×${s.image.height}` : ''}${s.note ? ` : ${s.note}` : ''}`;

const rankText = (g: Judgment): string => (g.priority === null ? g.verdict : `P${g.priority} ${g.severity}`);

export const judgmentLine = (g: Judgment): string =>
  `${String(g.id).padStart(4)}  ${rankText(g).padEnd(11)}  ${(g.status ?? (g.rechecks ? `revérifie ${g.rechecks}` : 'sans suite')).padEnd(17)}  ${g.criterion.padEnd(24)}  ${g.observation}`;

export function judgmentText(g: Judgment, criteria: CriteriaFile | null): string {
  const family = criteria?.families.find((f) => f.criteria.some((c) => c.id === g.criterion));
  const criterion = family?.criteria.find((c) => c.id === g.criterion);
  const facts: [string, string | null][] = [
    ['Critère', criterion && family ? `${family.label}, ${criterion.label}` : g.criterion],
    ['Verdict', `${g.verdict}${g.severity ? `, ${g.severity}, priorité ${g.priority}` : ''}`],
    ['Porte sur', targetText(g) || null],
    ['Zone', g.zone ? `${g.zone.x},${g.zone.y},${g.zone.width},${g.zone.height} sur ${g.image?.width}×${g.image?.height}` : null],
    ['Preuve', g.evidence],
    ['Mots du propriétaire', g.ownerWords ? `« ${g.ownerWords} »` : null],
    ['Mesure proposée', g.measure],
    ['Mesuré par', g.measuredBy],
    ['Auteur', `${g.author}, ${g.role}, le ${day(g.at)}`],
    ['Revérifie', g.rechecks === null ? null : `jugement ${g.rechecks}`],
    ['État', g.status],
    ['Correction', g.fix],
  ];
  const steps = g.history.map((h) =>
    `  ${day(h.at)}  ${h.screen ? 'écran ajouté' : h.status}, ${h.by}${h.from ? `, depuis le jugement ${h.from}` : ''}${h.recheck ? `, jugement ${h.recheck}` : ''}${h.measuredBy ? `, mesuré par ${h.measuredBy}` : ''}${h.note ? ` : ${h.note}` : ''}`);
  const more = g.screens.filter((s) => s.ref !== 0).map((s) => `  ${screenText(s)}`);
  return [
    `Jugement ${g.id} · ${g.project}`, g.observation, '',
    ...facts.flatMap(([name, value]) => (value ? [`${name} : ${value}`] : [])),
    ...(more.length ? ['', `Autres écrans (${more.length}) :`, ...more] : []),
    ...(steps.length ? ['', 'Suite :', ...steps] : []),
  ].join('\n');
}

export const criteriaText = (criteria: CriteriaFile): string =>
  criteria.families.map((f) => [f.label, ...f.criteria.map((c) => `  ${c.id.padEnd(24)}${c.label}\n  ${' '.repeat(24)}${c.look}`)].join('\n')).join('\n\n');

/** « 23 jugements ouverts : 4 bloquants, 12 majeurs, 7 mineurs ; 5 corrigés à revérifier ». */
export function openText(o: OpenJudgments): string {
  const parts = severities.flatMap((s) => (o.bySeverity[s] ? [plural(o.bySeverity[s], s, `${s}s`)] : []));
  const open = o.open ? `${plural(o.open, 'jugement ouvert', 'jugements ouverts')} : ${parts.join(', ')}` : 'aucun jugement ouvert';
  return o.fixed ? `${open} ; ${plural(o.fixed, 'corrigé à revérifier', 'corrigés à revérifier')}` : open;
}
