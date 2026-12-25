// Liens de l'écran : rubriques, adresse lue et écrite, liens vers les objets.
import { state, render } from './state.ts';
import { esc, svg } from './format.ts';

/** Rubriques : le premier groupe suit le projet choisi, le groupe Banc est commun aux projets ; Propositions n'a pas d'entrée de menu. */
export const views = [
  { id: 'synthese', name: 'Vue d’ensemble', group: 'projet' },
  { id: 'direct', name: 'Exécutions en direct', group: 'projet' },
  { id: 'boucle', name: 'Changements & rejeux', group: 'projet' },
  { id: 'parcours', name: 'Parcours de test', group: 'projet' },
  { id: 'jugements', name: 'Jugements', group: 'projet' },
  { id: 'couverture', name: 'Couverture du code', group: 'projet' },
  { id: 'agents', name: 'Agents connectés', group: 'banc' },
  { id: 'retours', name: 'Retours sur le banc', group: 'banc' },
  { id: 'trace', name: 'Trace', group: 'objet' },
];
const LEGACY: Record<string, string> = { validations: 'propositions', delais: 'boucle', propositions: 'propositions' };
/** Rubriques communes aux projets : leur adresse est #/banc/<rubrique>. */
const BANC = new Set(['agents', 'retours']);
/* Adresse : #/<projet|tous>/<rubrique>/<objet>?<filtres> */

export type Route = { project: string; view: string; obj: string; q: URLSearchParams; banc: boolean };
const savedProject = () => {
  try {
    return localStorage.getItem('ctb.project') || '';
  } catch {
    return '';
  }
};
const viewIds = new Set(views.map((v) => v.id));

export function route(): Route {
  const raw = location.hash.replace(/^#\/?/, '');
  const [path, query = ''] = raw.split('?');
  const parts = path.split('/').filter(Boolean).map((x) => {
    try {
      return decodeURIComponent(x);
    } catch {
      return x;
    }
  });
  const q = new URLSearchParams(query);
  const known = (v: string) => (viewIds.has(v) ? v : LEGACY[v] || '');
  let [p = '', v = '', ...rest] = parts;
  if (parts.length === 1 && known(parts[0])) [p, v, rest] = [savedProject(), parts[0], []];
  let view = known(v) || 'synthese';
  let obj = rest.join('/');
  if (view === 'propositions') {
    view = 'boucle';
    q.set('type', 'propositions');
    obj = obj ? `carte-${obj}` : '';
  }
  const banc = BANC.has(view);
  const project = banc ? '' : p === 'banc' ? savedProject() : p === 'tous' ? '' : p;
  return { project, view, obj, q, banc };
}

/** Adresse d'une rubrique, d'un objet ouvert et de filtres ; le projet est celui choisi sauf mention. */
export function href(view: string, obj = '', project: string | null = null, query = '') {
  const tail = `${view}${obj ? `/${obj.split('/').map(encodeURIComponent).join('/')}` : ''}${query ? `?${query}` : ''}`;
  if (BANC.has(view)) return `#/banc/${tail}`;
  const r = route();
  const p = project === null ? (r.banc ? savedProject() : r.project) : project;
  return `#/${encodeURIComponent(p || 'tous')}/${tail}`;
}
/** Fichier ouvert dans Couverture : chemin sans le nom du projet de l'adresse. */
export function covHref(path: string, project: string | null = null) {
  const p = project ?? (route().banc ? savedProject() : route().project);
  return href('couverture', p && path.startsWith(p + '/') ? path.slice(p.length + 1) : path, project);
}
/** Chemin complet du fichier désigné par l'adresse de Couverture. */
export function covPath(r: { project: string; obj: string }) {
  const obj = r.obj.replace(/:\d+$/, '');
  return r.project && obj && !obj.startsWith(r.project + '/') ? `${r.project}/${obj}` : obj;
}
export const covLine = (r: { obj: string }) => Number(/:(\d+)$/.exec(r.obj)?.[1] || 0) || null;
/** Carte d'une proposition, ou la liste des propositions : Boucle filtrée sur « Propositions ». */
export const propHref = (id: any = '', project: string | null = null) => href('boucle', id ? `carte-${id}` : '', project, 'type=propositions');

/** Adresse canonique à l'arrivée sans adresse, ou depuis une ancienne adresse (#boucle). */
export function canonical() {
  const r = route();
  const want = href(r.view, r.obj, r.project, r.q.toString());
  if (location.hash !== want) history.replaceState(null, '', want);
}

/** Filtres de la rubrique courante, sans nouvelle entrée d'historique. */
export function setQuery(changes: Record<string, string>) {
  const r = route();
  for (const [k, v] of Object.entries(changes)) {
    if (v) r.q.set(k, v);
    else r.q.delete(k);
  }
  history.replaceState(null, '', href(r.view, r.obj, r.project, r.q.toString()));
  state.rendered = '';
  render();
}

/** Projet choisi dans le menu : même rubrique, aucun objet ouvert. */
export function projectHref(name: string) {
  const r = route();
  return href(r.banc ? 'synthese' : r.view, '', name);
}

export const currentView = () => route().view;

/** Écart nommé par l'adresse (?ecart=<id>), donnée par un rapport ; 0 sans écart nommé. */
export const namedDeviation = () => (route().view === 'boucle' ? Number(route().q.get('ecart')) || 0 : 0);

/** Ligne ouverte de Boucle : celle de l'adresse. */
export const boucleOpen = (key: string) => route().view === 'boucle' && route().obj === key;
export const goAttr = (view: string, key: string) => `data-go="${esc(href(view, route().view === view && route().obj === key ? '' : key))}"`;

/** Rubrique d'où la trace a été ouverte : elle reste marquée dans le menu ; Parcours de test par défaut. */
export function traceOrigin(r: Route) {
  const de = r.q.get('de') || '';
  return viewIds.has(de) && de !== 'trace' ? de : 'parcours';
}
/** Réglages d'une adresse de trace, rubrique d'origine comprise. */
export function traceQuery(query: string, origin = currentView() === 'trace' ? traceOrigin(route()) : currentView()) {
  const q = new URLSearchParams(query);
  if (!q.has('de')) q.set('de', origin);
  return q.toString();
}
/** Adresse de la trace d'un rejeu, ou du dernier rejeu d'un parcours ; pas désigné en option ; la rubrique courante est retenue comme origine. */
export function traceHref(obj: string, project: string | null = null, step?: number | null) {
  return href('trace', obj, project, traceQuery(step ? `pas=${step}` : ''));
}
/** Entrée « Trace » : icône et libellé. */
export function traceLink(obj: string, project: string | null = null, step?: number | null, label = 'Trace') {
  return `<a class="btn sm tr-entry" href="${esc(traceHref(obj, project, step))}" data-tip="${esc(label === 'Trace' ? 'Trace du rejeu' : label)}">${svg('trace')}<span>${esc(label)}</span></a>`;
}
