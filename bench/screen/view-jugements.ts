// Rubrique Jugements : critères du projet et jugements du produit, par priorité.
import { choice } from './ui.ts';
import { empty, esc, plural } from './format.ts';
import { href, route, setQuery } from './links.ts';
import { chosen, projectsOf } from './scope.ts';
import { criterionLabel, familiesOf, isFixed, isOpen, judgmentCard, type Judgment } from './judged.ts';

const STATES = ['correction lancée', 'revérifié', 'non retenu'];

/** État demandé par l'adresse : sans mention, les ouverts, sans les corrigés à revérifier. */
function inState(g: Judgment, wanted: string) {
  if (wanted === 'tous') return true;
  return wanted ? g.status === wanted : isOpen(g);
}

function criteriaHtml(project: string, judgments: Judgment[], picked: string, wanted: string) {
  const count = (id: string) => judgments.filter((g) => g.criterion === id && inState(g, wanted)).length;
  const link = (id: string) => {
    const q = new URLSearchParams(route().q);
    if (id && id !== picked) q.set('critere', id);
    else q.delete('critere');
    return esc(href('jugements', '', project, q.toString()));
  };
  return familiesOf(project)
    .map(
      (family) => `<section class="jg-family"><h2>${esc(family.label)}</h2>${family.criteria
        .map((c) => {
          const n = count(c.id);
          return `<a class="jg-criterion" href="${link(c.id)}" ${c.id === picked ? 'aria-current="true"' : ''} data-tip="${esc(c.look)}"><span class="jg-cname">${esc(c.label)}</span><span class="num ${n ? '' : 'faint'}">${n}</span></a>`;
        })
        .join('')}</section>`,
    )
    .join('');
}

export function viewJugements(s: any) {
  const r = route();
  const judgments: Judgment[] = s.judgments || [];
  const wanted = r.q.get('etat') || '';
  const picked = r.q.get('critere') || '';
  const project = chosen() || (projectsOf(s).length === 1 ? projectsOf(s)[0].name : '');
  const criterionIn = (g: Judgment) => !picked || g.criterion === picked;
  const list = judgments.filter((g) => String(g.id) === r.obj || (criterionIn(g) && inState(g, wanted)));
  const inCriterion = judgments.filter(criterionIn);
  const states = choice({
    id: 'jg-etat',
    label: 'État',
    value: wanted,
    options: [
      { value: '', label: 'ouverts', count: inCriterion.filter(isOpen).length },
      { value: 'corrigé', label: 'corrigés à revérifier', count: inCriterion.filter(isFixed).length },
      ...STATES.map((x) => ({ value: x, label: x, count: inCriterion.filter((g) => g.status === x).length })),
      { value: 'tous', label: 'tous', count: inCriterion.length },
    ],
    onPick: (v) => setQuery({ etat: v }),
  });
  const criteria = project
    ? criteriaHtml(project, judgments, picked, wanted)
    : projectsOf(s).filter((p) => familiesOf(p.name).length).map((p) => `<h2 class="jg-project ${p.label ? '' : 'mono'}">${esc(p.label || p.name)}</h2>${criteriaHtml(p.name, judgments.filter((g) => g.project === p.name), picked, wanted)}`).join('');
  const label = picked ? criterionLabel(project || judgments.find((g) => g.criterion === picked)?.project || '', picked) : '';
  return `<div class="view-head"><h1>Jugements</h1></div>
    <div class="jg-view">
      <aside class="jg-criteria" aria-label="Critères">${criteria || empty('Aucun critère déclaré')}</aside>
      <div class="jg-main">
        <div class="jg-bar">${states}${label ? `<span class="jg-picked">${esc(label)}</span>` : ''}<span class="faint num">${plural(list.length, 'jugement', 'jugements')}</span></div>
        ${list.length ? list.map((g) => judgmentCard(g, r.obj === String(g.id))).join('') : empty('Aucun jugement')}
      </div>
    </div>`;
}
