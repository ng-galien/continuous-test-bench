import { type Check, type ChecksReading, type Story } from '../checks/model.ts';
import type { Layers } from '../layers.ts';
import type { SiteReport } from '../report.ts';
import { faultsHtml, faultsOf, firstFaults, heldHtml, heldOf, priorities, priorityWords, unmeasured, unmeasuredHtml } from './faults.ts';
import { escaped, fold, items, paragraphs, table } from './html.ts';
import { accessibilityHtml, coverageHtml, displayHtml, findingsOf, journeysHtml, linksHtml, securityHtml, speedHtml, tagsHtml } from './readings.ts';
import { script, style } from './style.ts';
import { strengthsHtml, unverifiedHtml, visitsHtml } from './visits.ts';

/** Rapport complet pour un lecteur qui n'a rien suivi : un seul fichier, toutes ses captures dedans, aucune adresse appelée. */

export type ReaderReport = { report: SiteReport; checks: ChecksReading; story: Story; images: ReadonlyMap<number, string>; layers?: Layers | undefined };
type Part = { id: string; title: string; body: string };

const day = (at: string): string => new Date(at).toLocaleDateString('fr-FR', { day: 'numeric', month: 'long', year: 'numeric' });

function figuresHtml({ report, checks, story }: ReaderReport): string {
  const faults = [...faultsOf(checks), ...checks.manual];
  const figures = [
    ...priorities.map((priority) => [faults.filter((claim) => claim.priority === priority).length, `défauts P${priority} : ${priorityWords[priority]}`]),
    [`${heldOf(checks).length} sur ${checks.results.length}`, 'contrôles tenus ; chacun guette un défaut précis'],
    [`${story.visits.filter(({ verdict }) => verdict === 'échoué').length} sur ${story.visits.length}`, 'intentions de visiteurs sans réponse'],
    [report.audit.pages.length, 'pages relevées, à toutes les largeurs'],
    [report.journeys.length, report.journeys.length > 1 ? 'scénarios rejoués' : 'scénario rejoué'],
    [`${report.audit.links.filter(({ verdict }) => verdict === 'dead').length} sur ${report.audit.links.length}`, 'liens de page morts'],
  ];
  return `<div class="figures">${figures.map(([value, label]) => `<div><strong>${escaped(value)}</strong>${escaped(label)}</div>`).join('')}</div>`;
}

function methodHtml({ report: { audit }, checks, story }: ReaderReport): string {
  const limits = ['Un seul navigateur, une seule machine, un seul réseau : ces vitesses ne sont pas celles de tous les visiteurs.', 'Les contrôles mesurés sont ceux que le projet a écrits, chacun pour un défaut précis : leur part tenue suit les corrections, elle ne note pas le site.', 'Les données qui changent d’elles-mêmes sont celles du moment du relevé.', 'Les mesures disent si un seuil est tenu ; elles ne disent pas, seules, qu’un écran est bon.', 'Sur papier, les listes et les captures repliées ne s’impriment que si on les ouvre.'];
  return `<p>Relevé des pages le ${escaped(day(audit.at))}, contrôles mesurés le ${escaped(day(checks.at))}, avec ${escaped(audit.browser)}.</p>${items(story.method)}<h3>Lire les priorités</h3>${table(['Priorité', 'Sens'], priorities.map((priority) => [`<span class="rank p${priority}">P${priority}</span>`, escaped(priorityWords[priority])]))}<h3>Limites</h3>${items(limits)}`;
}

function rulesHtml({ report }: ReaderReport): string {
  const admitted = report.findings.filter(({ tolerated }) => tolerated);
  return `<p>Certains constats automatiques sont admis par une règle écrite, avec sa raison. Ils sont comptés ici, pas parmi les défauts.</p>${table(['Règle', 'Raison'], report.tolerances.map(({ name, kind, reason }) => [escaped(kind === 'exception d’affichage' ? kind : name.replaceAll('-', ' ')), escaped(reason)]))}${fold(`Constats admis : ${admitted.length}`, table(['Constat', 'Règle', 'Endroits'], admitted.map(({ title, tolerated, where }) => [escaped(title), escaped(tolerated?.replaceAll('-', ' ')), String(where.length)])))}`;
}

function partsOf(given: ReaderReport): Part[] {
  const { report, checks, story, images, layers } = given;
  const scenes = new Set(checks.results.flatMap(({ readings }: Check & { readings: { scene: string }[] }) => readings.map(({ scene }) => scene))).size;
  const missed = unmeasured(checks).length;
  return [
    { id: 'reussi', title: 'Ce qui est très réussi', body: strengthsHtml(story) },
    { id: 'priorites', title: 'À corriger d’abord', body: firstFaults(checks) },
    { id: 'methode', title: 'Méthode et limites', body: methodHtml(given) },
    ...priorities.map((priority) => ({ id: `p${priority}`, title: `Défauts P${priority} : ${priorityWords[priority]}`, body: faultsHtml(checks, priority) })),
    { id: 'visiteurs', title: 'Parcours des visiteurs', body: visitsHtml(story) },
    { id: 'scenarios', title: 'Scénarios rejoués et verdicts', body: journeysHtml(report, images, layers) },
    { id: 'couverture', title: 'Couverture', body: coverageHtml(report, scenes) },
    { id: 'largeurs', title: 'Affichage à toutes les largeurs', body: displayHtml(report, layers) },
    { id: 'vitesse', title: 'Vitesse et poids', body: speedHtml(report) },
    { id: 'accessibilite', title: 'Accessibilité', body: accessibilityHtml(report) },
    { id: 'liens', title: 'Liens', body: linksHtml(report) },
    { id: 'balises', title: 'Balises et référencement', body: tagsHtml(report) },
    { id: 'securite', title: 'Sécurité observée et vie privée', body: securityHtml(report) },
    { id: 'technique', title: 'Requêtes en échec et messages du navigateur', body: findingsOf(report, ['Ressources', 'Console']) },
    { id: 'tenus', title: 'Contrôles tenus', body: heldHtml(checks) },
    { id: 'regles', title: 'Constats admis par une règle', body: rulesHtml(given) },
    { id: 'reste', title: 'Ce qui reste à vérifier', body: `${unverifiedHtml(story)}${missed ? `<h3>Contrôles sans mesure cette fois</h3>${unmeasuredHtml(checks)}` : ''}` },
  ];
}

export function readerHtml(given: ReaderReport): string {
  const { report, story } = given;
  const parts = partsOf(given);
  const title = `${story.site} : rapport de qualité`;
  const summary = `<nav aria-label="Sommaire"><h2>Sommaire</h2><ol>${parts.map((part) => `<li><a href="#${part.id}">${escaped(part.title)}</a></li>`).join('')}</ol></nav>`;
  const head = `<header><h1>${escaped(story.site)}</h1><p class="meta">Rapport de qualité du site <a href="${escaped(report.site.origin)}">${escaped(new URL(report.site.origin).host)}</a>, ${escaped(day(report.audit.at))}</p></header>`;
  return `<!doctype html><html lang="fr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escaped(title)}</title><style>${style}</style></head><body><div class="sheet"><section>${head}<h2>Verdict</h2><div class="verdict">${paragraphs(story.verdict)}</div>${figuresHtml(given)}</section><section>${summary}</section><main>${parts.map((part) => `<section id="${part.id}"><h2>${escaped(part.title)}</h2>${part.body}</section>`).join('')}</main></div><dialog aria-label="Capture en grand"><form method="dialog"><button>Fermer</button></form><p></p><div></div></dialog><script>${script}</script></body></html>`;
}
