import { createExplorer, sharePercent, type Explorer } from './explorer.ts';
import { createLive } from './live.ts';
import { createThread, type ThreadStep } from './thread.ts';
import { defectsHtml, mergeSteps, type Defect } from './display.ts';
import { accountTag, baseName, kindGlyph, kindName, KINDS } from './kind.ts';
import { choice, initUi, refreshCard, hideCard, type Card } from './ui.ts';
import { ruleCard } from './display.ts';
import { createSearch, type SearchItem } from './search.ts';

const byId = (id: string) => document.getElementById(id) as HTMLElement;
declare global {
  interface Window {
    monaco: any;
    require: any;
    MonacoEnvironment: any;
    ctbStarted: boolean;
  }
}


/** Rubriques : le premier groupe suit le projet choisi, le groupe Banc est commun aux projets ; Propositions n'a pas d'entrée de menu. */
const views = [
  { id: 'synthese', name: 'Synthèse', group: 'projet' },
  { id: 'direct', name: 'Direct', group: 'projet' },
  { id: 'boucle', name: 'Boucle', group: 'projet' },
  { id: 'parcours', name: 'Parcours', group: 'projet' },
  { id: 'couverture', name: 'Couverture', group: 'projet' },
  { id: 'agents', name: 'Agents', group: 'banc' },
  { id: 'retours', name: 'Retours', group: 'banc' },
];
const LEGACY: Record<string, string> = { validations: 'propositions', delais: 'boucle', propositions: 'propositions' };
/** Rubriques communes aux projets : leur adresse est #/banc/<rubrique>. */
const BANC = new Set(['agents', 'retours']);

const state: { [k: string]: any; open: Set<string>; runs: Map<number, any>; runsLoading: Set<number>; drafts: Map<number, { reason: string }>; busy: Set<number>; formErrors: Map<number, string> } = {
  snap: null,
  error: null,
  connected: false,
  receivedAt: 0,
  pulse: null,
  pulseAt: 0,
  open: new Set(),
  runs: new Map(),
  runsLoading: new Set(),
  drafts: new Map(),
  busy: new Set(),
  formErrors: new Map(),
  replays: new Map(),
  agentRange: 0,
  loopLimit: 40,
  feedbackNature: '',
  feedbackAgent: '',
  feedbackStatus: 'ouvert',
  fbNew: { nature: '', text: '' },
  fbReasons: new Map<number, string>(),
  rendered: '',
  agentsAll: false,
  revealPending: true,
};

const OUTCOME: Record<string, any> = {
  clean: ['propre', 'green'],
  deviations: ['écarts', 'red'],
  failed: ['pas impossible', 'red'],
  interrupted: ['interrompu', ''],
  error: ['erreur', 'red'],
  null: ['en cours', 'blue'],
};
const MEASURE: Record<string, any> = { status: 'statut', body: 'corps', headers: 'en-têtes', aria: "arbre d'accessibilité", text: 'texte', network: 'réseau', action: 'action', latencyMs: 'durée du pas', requests: 'requêtes', pageHeight: 'hauteur de page', console: 'console' };
const CLASS: Record<string, any> = { strict: 'invariant strict', budget: 'budget', invariant: 'invariant global' };
const KIND: Record<string, any> = { added: 'ajouté', removed: 'manquant', changed: 'changé', impossible: 'impossible', exceeded: 'dépassé', budget: 'dépassé' };
const PROPOSAL_STATUS: Record<string, any> = { pending: ['en attente', 'blue'], validated: ['validée', 'green'], rejected: ['refusée', ''], withdrawn: ['retirée', ''] };
const KINDP: Record<string, any> = { reference: 'référence', replacement: 'remplacement' };
const NATURES = ['lent', 'pénible', 'ambigu', 'manquant', 'utile'];
const EVENT: Record<string, any> = {
  action: ['action', 'var(--slate-mark)'],
  'session-opened': ['session', 'var(--ink)'],
  'replay-started': ['rejeu demandé', 'var(--blue)'],
  proposal: ['proposition', 'var(--blue)'],
  validation: ['validation', 'var(--green)'],
  rejection: ['refus', 'var(--red)'],
  'proposal-withdrawn': ['retrait', 'var(--ink-3)'],
  feedback: ['retour', 'var(--ink-3)'],
};

const esc = (v: any) => String(v ?? '').replace(/[&<>"']/g, (c) => (({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }) as Record<string, string>)[c]);
const nf = new Intl.NumberFormat('fr-FR', { maximumFractionDigits: 1 });

function sameDay(a: any, b: any) {
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
}
function time(t: any) {
  if (!t) return '';
  const d = new Date(t);
  const hm = d.toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  return sameDay(d, new Date()) ? hm : `${d.toLocaleDateString('fr-FR', { day: 'numeric', month: 'short' })} ${hm.slice(0, 5)}`;
}
function dur(ms: any) {
  if (ms === null || ms === undefined) return '';
  if (ms < 1000) return `${Math.round(ms)} ms`;
  if (ms < 60000) return `${nf.format(ms / 1000)} s`;
  const m = Math.floor(ms / 60000);
  const s = Math.round((ms % 60000) / 1000);
  if (m < 60) return `${m} min ${String(s).padStart(2, '0')} s`;
  return `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, '0')} min`;
}
const since = (t: any) => dur(Date.now() - new Date(t).getTime());
const plural = (n: any, one: any, many: any) => `${n} ${n > 1 ? many : one}`;
const tag = (text: any, color = '') => `<span class="tag ${color}">${esc(text)}</span>`;
/** Issue saine : point vert et mot gris, sans fond ; le fond reste aux issues rouges et à « en cours ». */
const okMark = (text: any) => `<span class="oc"><span class="dot ok"></span>${esc(text)}</span>`;
const outcomeTag = (o: any) => {
  if (o === 'clean') return okMark('propre');
  const [t, c] = OUTCOME[o ?? 'null'] || [o, ''];
  return tag(t, c);
};
const info = (text: any) => `<span class="info" tabindex="0" role="note" aria-label="${esc(text)}" data-tip="${esc(text)}">i</span>`;
/* Adresse : #/<projet|tous>/<rubrique>/<objet>?<filtres> */

type Route = { project: string; view: string; obj: string; q: URLSearchParams; banc: boolean };
const savedProject = () => {
  try {
    return localStorage.getItem('ctb.project') || '';
  } catch {
    return '';
  }
};
const viewIds = new Set(views.map((v) => v.id));

function route(): Route {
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
function href(view: string, obj = '', project: string | null = null, query = '') {
  const tail = `${view}${obj ? `/${obj.split('/').map(encodeURIComponent).join('/')}` : ''}${query ? `?${query}` : ''}`;
  if (BANC.has(view)) return `#/banc/${tail}`;
  const r = route();
  const p = project === null ? (r.banc ? savedProject() : r.project) : project;
  return `#/${encodeURIComponent(p || 'tous')}/${tail}`;
}
/** Fichier ouvert dans Couverture : chemin sans le nom du projet de l'adresse. */
function covHref(path: string, project: string | null = null) {
  const p = project ?? (route().banc ? savedProject() : route().project);
  return href('couverture', p && path.startsWith(p + '/') ? path.slice(p.length + 1) : path, project);
}
/** Chemin complet du fichier désigné par l'adresse de Couverture. */
function covPath(r: { project: string; obj: string }) {
  const obj = r.obj.replace(/:\d+$/, '');
  return r.project && obj && !obj.startsWith(r.project + '/') ? `${r.project}/${obj}` : obj;
}
const covLine = (r: { obj: string }) => Number(/:(\d+)$/.exec(r.obj)?.[1] || 0) || null;
/** Carte d'une proposition, ou la liste des propositions : Boucle filtrée sur « Propositions ». */
const propHref = (id: any = '', project: string | null = null) => href('boucle', id ? `carte-${id}` : '', project, 'type=propositions');

/** Adresse canonique à l'arrivée sans adresse, ou depuis une ancienne adresse (#boucle). */
function canonical() {
  const r = route();
  const want = href(r.view, r.obj, r.project, r.q.toString());
  if (location.hash !== want) history.replaceState(null, '', want);
}

/** Filtres de la rubrique courante, sans nouvelle entrée d'historique. */
function setQuery(changes: Record<string, string>) {
  const r = route();
  for (const [k, v] of Object.entries(changes)) {
    if (v) r.q.set(k, v);
    else r.q.delete(k);
  }
  history.replaceState(null, '', href(r.view, r.obj, r.project, r.q.toString()));
  state.rendered = '';
  render();
}

/* Projets */

const projectsOf = (s: any): { name: string; url: string; app: any }[] => s?.projects || [];
/** Projet choisi, s'il est inscrit ; '' : tous. */
const chosen = () => {
  const p = route().project;
  return projectsOf(state.snap).some((x) => x.name === p) ? p : '';
};
/** Projet dont les chemins s'écrivent sans son nom : le projet choisi, ou le seul inscrit. */
const scopeName = () => chosen() || (projectsOf(state.snap).length === 1 ? projectsOf(state.snap)[0].name : '');
/** Vue de tous les projets, quand il y en a plusieurs : chaque ligne nomme son projet. */
const allProjects = () => !chosen() && projectsOf(state.snap).length > 1;
const projTag = (name: any) => (allProjects() && name ? `<span class="proj">${esc(name)}</span>` : '');
/** Colonne projet des rubriques communes aux projets. */
const projCol = (name: any) => (projectsOf(state.snap).length > 1 ? `<span class="proj">${esc(name || 'banc')}</span>` : '');
const short = (p: any) => {
  const n = scopeName();
  return n && String(p).startsWith(n + '/') ? String(p).slice(n.length + 1) : String(p);
};
/** Chemin sans le nom de son projet, quand la ligne nomme déjà le projet. */
const inProject = (project: any, p: any) => (project && String(p).startsWith(project + '/') ? String(p).slice(project.length + 1) : short(p));

/** Préfixe le plus partagé des noms d'agents (« continuous-test-bench- »), retiré à l'affichage ; le nom entier reste au survol. */
let agentPrefix = '';
function computeAgentPrefix(s: any) {
  const counts = new Map<string, number>();
  for (const name of new Set<string>((s?.agents || []).map((a: any) => a.agent)))
    for (let i = name.indexOf('-'); i > 0 && i < name.length - 1; i = name.indexOf('-', i + 1)) counts.set(name.slice(0, i + 1), (counts.get(name.slice(0, i + 1)) || 0) + 1);
  const top = Math.max(0, ...counts.values());
  agentPrefix = top >= 2 ? [...counts].filter(([, n]) => n === top).map(([p]) => p).sort((a, b) => b.length - a.length)[0] : '';
}
const agentName = (n: any) => {
  const name = String(n ?? '');
  return agentPrefix && name.startsWith(agentPrefix) && name.length > agentPrefix.length ? name.slice(agentPrefix.length) : name;
};
const agentHtml = (n: any) => `<span class="agent" data-card="agent|${esc(n)}">${esc(agentName(n))}</span>`;

/** Sorte d'un parcours inscrit ; celle de ses pas pour un parcours inconnu. */
function journeyKind(project: string | null, name: string, http = false) {
  return journeyOf(project ?? '', name)?.kind || (http ? 'http' : 'browser');
}
/** Étiquette du compte d'un parcours nommé : colonne account du parcours, sinon le nom. */
const journeyAccount = (project: string | null | undefined, name: string) => accountTag(name, journeyOf(project ?? '', name)?.account);
const DEVIANT = new Set(['deviations', 'failed', 'error']);
const deviant = (o: any) => DEVIANT.has(o);

/** Instantané réduit au projet choisi ; tel quel pour tous. */
function scoped(s: any) {
  if (!s || (s.error && !Array.isArray(s.loop))) return s;
  const p = chosen();
  const lastChanges = Object.values(s.lastChanges || {}) as any[];
  const latest = (list: any[]) => list.sort((a, b) => b.id - a.id)[0] ?? null;
  const counts = s.changeCounts || {};
  if (!p) return { ...s, lastChange: latest(lastChanges), changeCount: Object.values(counts as Record<string, number>).reduce((a, b) => a + b, 0) };
  const own = (x: any) => x.project === p;
  return {
    ...s,
    loop: (s.loop || []).filter(own),
    journeys: (s.journeys || []).filter(own),
    pending: (s.pending || []).filter(own),
    decisions: (s.decisions || []).filter(own),
    feedback: (s.feedback || []).filter((f: any) => !f.project || own(f)),
    delays: (s.delays || []).filter(own),
    activeRuns: (s.activeRuns || []).filter(own),
    bench: s.bench ? { ...s.bench, sessions: (s.bench.sessions || []).filter(own) } : s.bench,
    lastChange: latest(lastChanges.filter(own)),
    changeCount: counts[p] ?? 0,
    coverage: s.coverage?.byProject?.[p] ?? s.coverage,
    projects: projectsOf(s).filter((x) => x.name === p),
  };
}

/** Projet choisi dans le menu : même rubrique, aucun objet ouvert. */
function projectHref(name: string) {
  const r = route();
  return href(r.banc ? 'synthese' : r.view, '', name);
}

/** Arbre de couverture réduit aux fichiers du projet choisi. */
function scopedTree(tree: any) {
  const p = chosen();
  if (!p) return tree;
  const index = new Map<number, number>();
  const files = tree.files.filter((f: any, i: number) => {
    if (!f.p.startsWith(p + '/')) return false;
    index.set(i, index.size);
    return true;
  });
  /* Les fonctions désignent leur fichier par son rang : rangs renumérotés dans la liste réduite. */
  const functions = (tree.functions || []).filter((fn: any) => index.has(fn[0])).map((fn: any) => [index.get(fn[0]), ...fn.slice(1)]);
  return { ...tree, files, functions };
}

/** État vide : une ligne grise. */
const empty = (title: any, _sub = '') => `<div class="empty">${esc(title)}</div>`;

/* Icônes */

const ICON: Record<string, any> = {
  synthese: '<rect x="3" y="3" width="6" height="8" rx="1"/><rect x="11" y="3" width="6" height="5" rx="1"/><rect x="3" y="13" width="6" height="4" rx="1"/><rect x="11" y="10" width="6" height="7" rx="1"/>',
  change: '<path d="M5 2.5h6.5L15 6v11.5H5z"/><path d="M11.5 2.5V6H15"/><path d="M8 11h4M10 9v4"/>',
  instance: '<rect x="3" y="3.5" width="14" height="5" rx="1"/><rect x="3" y="11.5" width="14" height="5" rx="1"/><path d="M6 6h.01M6 14h.01"/>',
  tous: '<path d="m10 3 7 3.5-7 3.5-7-3.5z"/><path d="m3 10 7 3.5 7-3.5"/><path d="m3 13.5 7 3.5 7-3.5"/>',
  propositions: '<rect x="3" y="3" width="14" height="14" rx="2"/><path d="m6.5 10.2 2.4 2.4 4.6-5"/>',
  direct: '<rect x="2.5" y="3.5" width="15" height="10.5" rx="1.5"/><path d="M7 17h6M10 14v3"/><path d="m8.6 6.4 3.6 2.35-3.6 2.35z"/>',
  boucle: '<path d="M4 10a6 6 0 0 1 10.2-4.3L16 7.5"/><path d="M16 3.5v4h-4"/><path d="M16 10a6 6 0 0 1-10.2 4.3L4 12.5"/><path d="M4 16.5v-4h4"/>',
  parcours: '<circle cx="5" cy="5" r="1.8"/><circle cx="15" cy="15" r="1.8"/><path d="M6.8 5H13a2.5 2.5 0 0 1 0 5H7a2.5 2.5 0 0 0 0 5h6.2"/>',
  couverture: '<circle cx="10" cy="10" r="7"/><path d="M10 3v7l5 5"/>',
  agents: '<circle cx="7.5" cy="7" r="2.6"/><path d="M2.8 16.5a4.8 4.8 0 0 1 9.4 0"/><circle cx="14" cy="7.8" r="2.1"/><path d="M13.6 12.1a4 4 0 0 1 3.9 4.4"/>',
  retours: '<path d="M3.5 4.5h13v9h-7l-3.8 3v-3H3.5z"/><path d="M7 8h6M7 10.6h4"/>',
  delais: '<circle cx="10" cy="11" r="6"/><path d="M10 7.8V11l2.2 1.6M8 2.8h4"/>',
  fold: '<path d="M2.5 5.5v10h15V7.5H9.5L8 5.5z"/>',
  foldOpen: '<path d="M2.5 15.5v-10H8l1.5 2h6v2"/><path d="M2.5 15.5 5 9.5h13l-2.5 6z"/>',
  menuOpen: '<rect x="2.5" y="3.5" width="15" height="13" rx="1.5"/><path d="M7.5 3.5v13" /><path d="M4.4 6.5h1.3M4.4 9h1.3M4.4 11.5h1.3"/>',
  menuGutter: '<rect x="2.5" y="3.5" width="15" height="13" rx="1.5"/><path d="M5.5 3.5v13"/>',
  drawer: '<path d="M3.5 5.5h13M3.5 10h13M3.5 14.5h13"/>',
  close: '<path d="m5 5 10 10M15 5 5 15"/>',
  rejouer: '<circle cx="10" cy="10" r="7"/><path d="m8.5 7 4.5 3-4.5 3z"/>',
};
const svg = (name: any) => `<svg viewBox="0 0 20 20" aria-hidden="true">${ICON[name]}</svg>`;

/* Menu */

const menu: { [k: string]: any } = { mode: 'étendu', width: 232 };
try {
  Object.assign(menu, JSON.parse(localStorage.getItem('ctb.menu') || '{}'));
} catch {}
const MIN_W = 176;
const MAX_W = 360;

function saveMenu() {
  document.documentElement.dataset.menu = menu.mode === 'gouttière' ? 'gouttière' : '';
  if (menu.mode !== 'gouttière') delete document.documentElement.dataset.menu;
  document.documentElement.style.setProperty('--menu-w', `${menu.width}px`);
  try {
    localStorage.setItem('ctb.menu', JSON.stringify(menu));
  } catch {}
  renderMenuToggle();
  state.rendered = '';
  render();
}

function renderMenuToggle() {
  const t = byId('menu-toggle');
  const gutter = menu.mode === 'gouttière';
  t.innerHTML = svg(gutter ? 'menuGutter' : 'menuOpen');
  const label = gutter ? 'Étendre le menu' : 'Réduire le menu';
  t.dataset.tip = label;
  t.setAttribute('aria-label', label);
  t.setAttribute('aria-expanded', String(!gutter));
  const d = byId('drawer-toggle');
  const open = document.body.classList.contains('drawer-open');
  d.innerHTML = svg(open ? 'close' : 'drawer');
  d.setAttribute('aria-label', open ? 'Fermer le menu' : 'Ouvrir le menu');
  d.setAttribute('aria-expanded', String(open));
}

function setDrawer(open: any) {
  document.body.classList.toggle('drawer-open', open);
  renderMenuToggle();
}

function initMenu() {
  menu.width = Math.min(MAX_W, Math.max(MIN_W, Number(menu.width) || 232));
  renderMenuToggle();
  byId('menu-toggle').addEventListener('click', () => {
    menu.mode = menu.mode === 'gouttière' ? 'étendu' : 'gouttière';
    saveMenu();
  });
  byId('drawer-toggle').addEventListener('click', () => setDrawer(!document.body.classList.contains('drawer-open')));
  byId('scrim').addEventListener('click', () => setDrawer(false));
  byId('nav').addEventListener('click', (ev) => {
    if ((ev.target as HTMLElement).closest<HTMLElement>('a')) setDrawer(false);
  });
  const resizer = byId('resizer');
  resizer.addEventListener('pointerdown', (ev) => {
    ev.preventDefault();
    resizer.setPointerCapture(ev.pointerId);
    document.body.classList.add('resizing');
    const move = (e: any) => {
      const w = Math.round(e.clientX);
      document.documentElement.style.setProperty('--menu-w', `${Math.min(MAX_W, Math.max(MIN_W, w))}px`);
      menu.width = Math.min(MAX_W, Math.max(MIN_W, w));
      menu.collapseHint = w < 120;
    };
    const up = () => {
      resizer.removeEventListener('pointermove', move);
      resizer.removeEventListener('pointerup', up);
      document.body.classList.remove('resizing');
      if (menu.collapseHint) {
        menu.mode = 'gouttière';
        menu.width = Math.max(menu.width, 232);
      }
      delete menu.collapseHint;
      saveMenu();
    };
    resizer.addEventListener('pointermove', move);
    resizer.addEventListener('pointerup', up);
  });
  resizer.addEventListener('dblclick', () => {
    menu.width = 232;
    saveMenu();
  });
  resizer.addEventListener('keydown', (ev) => {
    if (ev.key !== 'ArrowLeft' && ev.key !== 'ArrowRight') return;
    ev.preventDefault();
    menu.width = Math.min(MAX_W, Math.max(MIN_W, menu.width + (ev.key === 'ArrowRight' ? 16 : -16)));
    saveMenu();
  });
  document.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape') setDrawer(false);
  });
}

/* État du banc */

const BASE: Record<string, any> = { injoignable: 'base injoignable', 'lecture trop lente': 'lecture de la base trop lente', 'lecture en erreur': 'lecture de la base en erreur' };
const FEMININE: Record<string, any> = { 'en marche': 'en marche', 'ne répond pas': 'ne répond pas', arrêté: 'arrêtée' };
const probeState = (p: any) => p?.state || p?.process || null;

function liveStatus() {
  const s = state.snap;
  const heard = Math.max(state.pulseAt, state.receivedAt);
  const pulseNewer = state.pulse && state.pulseAt >= state.receivedAt;
  const stamps = [state.pulse?.dataAt, s?.dataAt || (s && !s.error ? s.now : null)].filter(Boolean).map((t) => new Date(t).getTime());
  const dataAt = stamps.length ? new Date(Math.max(...stamps)) : null;
  const ref = pulseNewer ? state.pulse.now : s?.now;
  const dataAge = dataAt && ref ? new Date(ref).getTime() - dataAt.getTime() : 0;
  const probes = (pulseNewer ? state.pulse.probes : s?.probes) || state.pulse?.probes || {};
  const base = probeState(probes.base) || (s?.error ? 'injoignable' : 'en marche');
  const lost = heard ? Date.now() - heard > 6000 : !state.connected;
  const refresh = (state.pulse?.refresh || s?.refresh)?.state;
  let reason = null;
  if (!heard && !state.connected) reason = 'écran injoignable';
  else if (lost) reason = 'liaison perdue';
  else if (base !== 'en marche') reason = BASE[base] || `base ${base}`;
  else if (refresh && refresh !== 'en marche') reason = refresh;
  else if (dataAge > 6000) reason = 'base du banc non relue';
  return { stale: Boolean(reason), reason, dataAt, heard, probes, base };
}

function renderLive(ls: any) {
  const ok = !ls.stale;
  const text = ok ? 'direct' : ls.reason;
  const sub = ls.dataAt ? `données de ${time(ls.dataAt)}` : '';
  const dot = `<span class="dot ${ok ? 'ok pulse' : 'bad'}" data-tip="${esc(`${text}${sub ? `, ${sub}` : ''}`)}"></span>`;
  byId('live').innerHTML = `${dot}<span class="live-text"><b class="${ok ? '' : 'bad'}">${esc(text)}</b><span>${esc(sub)}</span></span>`;
  byId('topbar-live').innerHTML = `${dot}<span>${esc(ok ? 'direct' : ls.reason)}</span>`;
}

/** Rejeux en cours, d'une seule source : le fil du direct quand il est ouvert, sinon l'état du banc. */
function currentRuns(s: any): { project: string; journey: string; step: number; steps: number; key: string }[] {
  const sum = live.summary();
  if (sum.linked)
    return sum.running.map((e) => {
      const x = live.info(e.id)!;
      return { project: e.project || '', journey: e.journey, step: x.step, steps: e.total || 0, key: x.key };
    });
  return (s?.activeRuns || []).map((r: any) => ({ project: r.project, journey: r.journey, step: r.step, steps: r.steps || 0, key: r.run ? String(r.run) : '' }));
}

/** Bandeau d'une ligne : banc, un point par instance, rejeu en cours avec son pas, dernier changement. */
function renderBand() {
  const s = scoped(state.snap);
  const band = byId('band');
  const ls = liveStatus();
  renderLive(ls);
  if (!s) {
    band.innerHTML = '';
    return;
  }
  const b = s.bench || {};
  const stale = ls.stale;
  const benchState = probeState(ls.probes.bench) || 'inconnu';
  const benchOk = benchState === 'en marche';
  const baseOk = ls.base === 'en marche';
  const dc = (ok: any, extra = 'ok') => (stale ? 'hollow' : ok ? extra : 'bad');
  const benchValue = !benchOk ? `banc ${benchState}` : !baseOk ? BASE[ls.base] || `base ${ls.base}` : 'Banc';
  const items = [
    `<span class="bd-item bd-bench ${benchOk && baseOk ? '' : 'bad'}" data-tip="${esc(['banc', benchState, b.phase, b.phase_since ? `depuis ${time(b.phase_since)}` : ''].filter(Boolean).join(', '))}"><span class="dot ${dc(benchOk && baseOk)}"></span><b>${esc(benchValue)}</b></span>`,
  ];

  const apps = projectsOf(state.snap)
    .filter((p) => !chosen() || p.name === chosen())
    .map((p) => {
      const st = probeState(ls.probes.apps?.[p.name]) || 'inconnue';
      return `<a class="bd-inst ${st === 'en marche' ? '' : 'bad'}" tabindex="-1" href="${esc(href('synthese', '', p.name))}" data-card="projet|${esc(p.name)}"><span class="dot ${dc(st === 'en marche')}"></span><span class="bd-inst-name mono">${esc(p.name)}</span><span class="bd-inst-init mono">${esc(initials(p.name))}</span>${st === 'en marche' ? '' : `<span class="bd-inst-state">${esc(FEMININE[st] || st)}</span>`}</a>`;
    });
  if (apps.length) items.push(`<span class="bd-item bd-insts">${apps.join('')}</span>`);

  const known = benchOk && baseOk && !stale;
  const runs = known ? currentRuns(s) : [];
  if (!known) items.push(`<span class="bd-item bd-run stale"><span class="dot hollow"></span>rejeu inconnu</span>`);
  else if (runs.length) {
    const r = runs[0];
    const total = r.steps || 0;
    const list = runs.map((x: any) => `${x.project ? `${x.project} ` : ''}${x.journey}, pas ${x.step}${x.steps ? ` sur ${x.steps}` : ''}`).join(' ; ');
    const bar = total && runs.length === 1 ? `<span class="stepbar">${Array.from({ length: total }, (_, i) => `<i class="${i + 1 < r.step ? 'done' : i + 1 === r.step ? 'now' : ''}"></i>`).join('')}</span>` : '';
    const text =
      runs.length > 1
        ? `<b>${plural(runs.length, 'rejeu', 'rejeux')}</b><span class="bd-run-names mono">${esc(runs.map((x: any) => x.journey).join(', '))}</span>`
        : `${kindGlyph(journeyKind(r.project, r.journey))}<b class="mono bd-run-name">${esc(r.journey)}</b><span class="num bd-step">pas ${r.step}${total ? `/${total}` : ''}</span>`;
    items.push(`<a class="bd-item bd-run run" href="${esc(href('direct', runs.length === 1 ? runs[0].key : ''))}" aria-label="${esc(list)}"><span class="dot busy pulse"></span>${text}${bar}</a>`);
  } else items.push(`<span class="bd-item bd-run faint"><span class="dot"></span>aucun rejeu</span>`);

  const lc = s.lastChange;
  const noData = s.error && !Array.isArray(s.loop);
  if (lc) {
    const files = lc.files.map(short).join(', ');
    items.push(
      `<a class="bd-item bd-change ${stale ? 'stale' : ''}" href="${esc(href('boucle', `changement-${lc.id}`, lc.project && chosen() ? lc.project : null))}" data-card="change|${lc.id}"><span class="dot ${stale ? 'hollow' : !lc.responded ? 'busy pulse' : ''}"></span><span class="num">n° ${lc.id}</span><span class="num faint">${time(lc.at)}</span><span class="mono bd-file">${esc(files)}</span></a>`,
    );
  } else items.push(`<span class="bd-item bd-change faint">${noData ? 'changement inconnu' : 'aucun changement'}</span>`);

  const sim = simulated ? `<span class="tag sim-tag" data-tip="?panne=${esc(simulated)}">simulé : ${esc(SIMULATED[simulated])}</span>` : '';
  const staleRow = stale
    ? `<div class="stale-row"><span class="dot bad"></span><b>${esc(ls.reason)}</b><span>${ls.dataAt ? `état daté de ${time(ls.dataAt)}, périmé` : 'aucun état reçu'}</span>${sim}</div>`
    : sim
      ? `<div class="stale-row sim">${sim}</div>`
      : '';
  const html = staleRow + `<div class="band-row">${items.join('')}</div>`;
  if (band.innerHTML !== html) band.innerHTML = html;
}

/** Nombre de parcours en écart d'un projet, ou de tous. */
const deviantCount = (project: string) => (state.snap?.journeys || []).filter((j: any) => (!project || j.project === project) && deviant(j.lastRun?.outcome)).length;
const initials = (name: string) =>
  name
    .split(/[-_ ]+/)
    .filter(Boolean)
    .map((w) => w[0])
    .join('')
    .slice(0, 2);

function renderNav() {
  const r = route();
  const current = r.view;
  const s = scoped(state.snap);
  const pending = s?.pending?.length || 0;
  const uncovered = s?.coverage?.uncovered?.length || 0;
  const runningNow = currentRuns(s).length + (s?.bench?.sessions?.length || 0);
  const devs = (s?.journeys || []).filter((j: any) => deviant(j.lastRun?.outcome)).length;
  const counts: Record<string, string> = {
    direct: runningNow ? `<span class="count blue">${runningNow}</span>` : '',
    boucle: pending ? `<span class="count blue" data-tip="${plural(pending, 'proposition en attente', 'propositions en attente')}">${pending}</span>` : '',
    parcours: devs ? `<span class="count red" data-tip="${plural(devs, 'parcours en écart', 'parcours en écart')}">${devs}</span>` : '',
    couverture: uncovered ? `<span class="count red">${uncovered}</span>` : '',
  };
  const gutter = menu.mode === 'gouttière';
  const link = (v: any) => `<a href="${esc(href(v.id))}" ${v.id === current ? 'aria-current="page"' : ''} ${gutter ? `data-tip="${v.name}"` : ''}>${svg(v.id)}<span>${v.name}</span>${counts[v.id] || ''}</a>`;
  const list = projectsOf(state.snap);
  const pick = r.banc ? null : chosen();
  const projects =
    list.length > 1
      ? `<div class="nav-projects" aria-label="Projets">${[{ name: '', label: 'Tous les projets' }, ...list.map((p) => ({ name: p.name, label: p.name }))]
          .map((p) => {
            const n = deviantCount(p.name);
            const st = p.name ? probeState(liveStatus().probes.apps?.[p.name]) : null;
            const dot = p.name ? `<span class="dot ${st === 'en marche' ? 'ok' : st ? 'bad' : 'hollow'}"></span>` : '';
            const ico = p.name ? `<span class="np-ico"><span class="np-init">${esc(initials(p.name))}</span>${dot}</span>` : `<span class="np-ico">${svg('tous')}</span>`;
            return `<a class="np" href="${esc(projectHref(p.name))}" ${p.name === pick ? 'aria-current="true"' : ''} ${p.name ? `data-card="projet|${esc(p.name)}"` : 'data-tip="Tous les projets"'}>${ico}<span class="np-name ${p.name ? 'mono' : ''}">${esc(p.label)}</span>${n ? `<span class="count red" data-tip="${plural(n, 'parcours en écart', 'parcours en écart')}">${n}</span>` : ''}</a>`;
          })
          .join('')}</div>`
      : '';
  const html = `${projects}<div class="nav-group">${views.filter((v) => v.group === 'projet').map(link).join('')}</div><div class="nav-group banc"><div class="nav-title">Banc</div>${views.filter((v) => v.group === 'banc').map(link).join('')}</div>`;
  const nav = byId('nav');
  if (nav.innerHTML !== html) nav.innerHTML = html;
  const name = views.find((v) => v.id === current)!.name;
  const title = byId('topbar-title');
  if (title.textContent !== name) title.textContent = name;
  const pb = byId('topbar-project');
  const pt = list.length < 2 ? '' : r.banc ? '<span>Banc</span>' : pick ? `<span class="np-init">${esc(initials(pick))}</span><span class="mono">${esc(pick)}</span>` : '<span>Tous les projets</span>';
  pb.hidden = !pt;
  if (pb.innerHTML !== pt) pb.innerHTML = pt;
}

const currentView = () => route().view;

/* Écarts regroupés */

function value(v: any) {
  if (v === null || v === undefined) return '<span class="absent">absent</span>';
  const text = typeof v === 'string' ? v : JSON.stringify(v, null, 1);
  return `<pre>${esc(text.replace(/^\s+/, ''))}</pre>`;
}

const clean = (t: any) => String(t ?? '').replace(/\s*\(https?:\/\/[^)]*\)/g, '').replace(/\s+https?:\/\/\S+/g, '');
const fnLabel = (name: any) => (/^\(.*\)$/.test(name) ? `<span class="fn-state">${esc(name.slice(1, -1))}</span>` : `<b>${esc(name)}</b>`);
function causeHtml(cause: any) {
  if (!cause) return '';
  const [where, ...rest] = String(cause).split('\n');
  const msg = rest.filter(Boolean).pop() || '';
  const located = /:\d+$/.test(where);
  return `<div class="cause"><span class="cause-label">Cause</span>${located ? `<span class="mono">${esc(short(where))}</span>` : ''}<span>${esc(located ? msg : String(cause).split('\n').filter(Boolean).pop())}</span></div>`;
}

/** Fonction désignée : lien vers sa source dans Couverture, fiche au survol. */
const fnLink = (f: any) =>
  `<a href="${esc(covHref(f.file))}" class="src-link fn-link" data-source="${esc(f.file)}|${f.lines?.[0] || 1}" data-card="fn|${esc(f.file)}|${esc(f.function)}|${f.lines?.[0] || ''}">${(() => {
    const path = short(f.file);
    const cut = path.lastIndexOf('/') + 1;
    return `${cut ? `<span class="fn-dir">&lrm;${esc(path.slice(0, cut))}&lrm;</span>` : ''}<span class="fn-file">${esc(path.slice(cut))}</span>`;
  })()}<span class="fn-name">${fnLabel(f.function)}</span></a>`;

function blame(fns: any) {
  if (!fns?.length) return '<span class="faint">aucune fonction modifiée exécutée dans ce pas</span>';
  return fns
    .map((f: any) => `<span class="blame">${fnLink(f)}${f.lines?.length ? ` <span class="faint">lignes ${esc(f.lines.join(', '))}</span>` : ''}${f.inEarlierStep ? ` <span class="faint">exécutée au pas ${f.inEarlierStep}</span>` : ''}</span>`)
    .join('<br>');
}

/** Écart nommé par l'adresse (?ecart=<id>), donnée par un rapport ; 0 sans écart nommé. */
const namedDeviation = () => (route().view === 'boucle' ? Number(route().q.get('ecart')) || 0 : 0);

function groupHtml(g: any, explanation: any) {
  const steps = g.steps.length > 1 ? `pas ${g.steps.join(', ')}` : `pas ${g.steps[0]}`;
  const named = namedDeviation();
  const hit = named && (g.ids || []).includes(named);
  return `<div class="group ${hit ? 'designated' : ''}" ${hit ? `id="ecart-${named}"` : ''}>
    <div class="group-head"><strong>${esc(MEASURE[g.measure] || g.measure)} ${esc(KIND[g.kind] || g.kind)}</strong>
      <span>${esc(steps)}</span><span class="faint">${esc(CLASS[g.class] || g.class)}</span>
      ${g.ids.length > 1 ? `<span class="faint">${g.ids.length} écarts</span>` : ''}
      ${g.firstAction ? `<span class="muted">${esc(g.firstAction)}</span>` : ''}</div>
    <div class="diff"><div><div class="diff-name">Avant</div>${value(g.reference ?? g.before)}</div><div><div class="diff-name">Après</div>${value(g.observed ?? g.after)}</div></div>
    <div class="group-foot"><div><span class="explain-name">Fonction désignée</span><br>${blame(g.changedFunctions || g.functions)}</div>
    ${explanation !== undefined ? `<div><span class="explain-name">Explication de l'agent</span><br><span class="explain">${explanation ? esc(explanation) : '<span class="warn">aucune</span>'}</span></div>` : ''}</div>
  </div>`;
}

function decisionHtml(p: any) {
  const [t, c] = PROPOSAL_STATUS[p.status] || [p.status, ''];
  return `<div class="decision">
    <strong>Proposition ${p.proposal}</strong>${tag(KINDP[p.kind] || p.kind)}${tag(t, c)}
    <span class="muted">par ${esc(p.proposedBy)} à ${time(p.createdAt)}</span>
    ${p.decision ? `<span class="muted">${p.decision.decision === 'validated' ? 'validée' : 'refusée'} par <b>${esc(p.decision.by)}</b> à ${time(p.decision.at)}</span><span class="why">${esc(p.decision.reason)}</span>` : p.withdrawal ? `<span class="muted">retirée par <b>${esc(p.withdrawal.by)}</b> à ${time(p.withdrawal.at)}</span>` : p.status === 'pending' ? `<a href="${esc(propHref(String(p.proposal)))}">carte de la proposition</a>` : ''}
  </div>`;
}

function runDetailHtml(runId: any) {
  const d = state.runs.get(runId);
  if (!d) {
    loadRun(runId);
    return '<div class="loading">chargement</div>';
  }
  if (d.error) return `<div class="warn">${esc(d.error)}</div>`;
  const explain = new Map();
  for (const p of d.proposals) for (const e of p.explanations || []) explain.set(Number(e.deviation), e.explanation);
  const hasExplain = explain.size > 0;
  let html = '';
  if (d.run.error) html += `<div class="block-title">Erreur</div><div class="warn">${esc(clean(d.run.error))}</div>`;
  if (d.groups.length) {
    html += `<div class="block-title">${plural(d.groups.length, "groupe d'écarts", "groupes d'écarts")}<span>${plural(d.groups.reduce((n: any, g: any) => n + g.ids.length, 0), 'écart', 'écarts')}</span></div>`;
    html += d.groups.map((g: any) => groupHtml(g, hasExplain ? explain.get(g.ids[0]) ?? null : undefined)).join('');
  } else if (d.run.outcome === 'clean') html += `<div class="block-title">Aucun écart, ${plural(d.run.steps, 'pas rejoué', 'pas rejoués')}</div>`;
  if (d.volatileIgnored.length) {
    html += `<div class="block-title">Valeurs ignorées au rejeu ${info('Valeurs désignées par les règles volatiles : remplacées avant la comparaison, présence de l\'élément vérifiée.')}</div>
      <ul class="plain-list">${d.volatileIgnored.slice(0, 12).map((v: any) => `<li class="ignored">pas ${v.step}, ${esc(MEASURE[v.measure] || v.measure)} : ${esc(v.reference)} → ${esc(v.observed)} <span class="faint">${esc((v.rules || []).join(', '))}</span></li>`).join('')}${d.volatileIgnored.length > 12 ? `<li class="faint">et ${d.volatileIgnored.length - 12} autres</li>` : ''}</ul>`;
  }
  if (d.proposals.length) html += `<div class="block-title">Suite</div>${d.proposals.map(decisionHtml).join('')}`;
  return html;
}

async function loadRun(id: any) {
  if (state.runsLoading.has(id)) return;
  state.runsLoading.add(id);
  try {
    const res = await fetch(`/api/run/${id}`);
    const body = await res.json();
    state.runs.set(id, res.ok ? body : { error: res.status >= 500 ? 'Base du banc injoignable' : body.error || 'Exécution illisible' });
  } catch {
    state.runs.set(id, { error: 'Écran de suivi injoignable' });
  } finally {
    state.runsLoading.delete(id);
    render();
    refreshCard();
  }
}

/* Boucle */

/** Ligne ouverte de Boucle : celle de l'adresse. */
const boucleOpen = (key: string) => route().view === 'boucle' && route().obj === key;
const goAttr = (view: string, key: string) => `data-go="${esc(href(view, route().view === view && route().obj === key ? '' : key))}"`;

const runBad = (o: any) => Boolean(o) && o !== 'clean' && o !== 'interrupted';

/** Écarts d'un changement repris depuis : la dernière exécution de chacun de ses parcours en écart est propre et plus récente.
 « by » nomme le premier changement après lequel tous sont propres, ou un rejeu demandé. */
function recovery(c: any): { all: boolean; journeys: Set<string>; label: string } {
  const bad = c.runs.filter((r: any) => runBad(r.outcome));
  const journeys = new Set<string>();
  for (const r of bad) {
    const project = r.project ?? c.project;
    const j = (state.snap?.journeys || []).find((x: any) => x.name === r.journey && (!project || x.project === project));
    if (j?.lastRun && j.lastRun.outcome === 'clean' && j.lastRun.id > r.run) journeys.add(r.journey);
  }
  const all = bad.length > 0 && journeys.size === bad.length && !(c.appDown && !bad.length);
  if (!all) return { all: false, journeys, label: '' };
  const later = (state.snap?.loop || []).filter((x: any) => x.type === 'change' && x.project === c.project && x.id > c.id).sort((a: any, b: any) => a.id - b.id);
  let by = 0;
  for (const name of journeys) {
    const hit = later.find((x: any) => x.runs.some((r: any) => r.journey === name && r.outcome === 'clean'));
    if (!hit) return { all, journeys, label: 'repris par rejeu' };
    by = Math.max(by, hit.id);
  }
  return { all, journeys, label: `repris au changement ${by}` };
}
const reprise = (label: string) => `<span class="tag reprise">${esc(label)}</span>`;

/** Bilan d'un changement : « 13 propres » ou « 3 en écart sur 12 » ; gris quand ses écarts sont repris. */
function balance(runs: any[], rec?: { all: boolean; label: string }) {
  const done = runs.filter((r) => r.outcome && r.outcome !== 'interrupted');
  const bad = done.filter((r) => r.outcome !== 'clean').length;
  if (!runs.length) return '';
  if (!done.length) return tag(runs.some((r) => !r.outcome) ? 'rejeu en cours' : 'interrompu', runs.some((r) => !r.outcome) ? 'blue' : '');
  if (bad && rec?.all) return reprise(rec.label);
  return bad ? tag(`${bad} en écart sur ${done.length}`, 'red') : okMark(`${done.length} ${done.length > 1 ? 'propres' : 'propre'}`);
}

/** Parcours propres d'un changement en bande : une cellule par parcours, son nom au survol. */
function cleanStrip(project: string, runs: any[]) {
  const clean = runs.filter((r) => r.outcome === 'clean' || r.outcome === null || r.outcome === 'interrupted');
  if (!clean.length) return '';
  return `<span class="strip sm" data-strip role="group" aria-label="parcours propres">${clean.map((r, i) => `<i class="${r.outcome ?? 'running'}" tabindex="${i ? -1 : 0}" data-card="run|${esc(r.project ?? project ?? '')}|${esc(r.journey)}|${r.run}"></i>`).join('')}</span>`;
}

const propTags = (props: any[]) => props.map((p: any) => `<a class="tag ${(PROPOSAL_STATUS[p.status] || [])[1] || ''}" href="${esc(propHref(String(p.proposal)))}">proposition ${p.proposal} ${(PROPOSAL_STATUS[p.status] || [p.status])[0]}</a>`).join('');

const otherRunProject = (project: string | undefined, changed: string) => project && project !== changed ? `<span class="proj">${esc(project)}</span>` : '';

/** Parcours d'un changement en écart, nommés : glyphe, nom, issue, groupes, propositions. */
function deviantRuns(project: string, runs: any[], back = new Set<string>()) {
  return runs
    .filter((r) => runBad(r.outcome))
    .map((r) => `<span class="run-chip" data-card="run|${esc(r.project ?? project ?? '')}|${esc(r.journey)}|${r.run}">${kindGlyph(journeyKind(r.project ?? project, r.journey))}<span class="mono">${esc(baseName(r.journey))}</span>${journeyAccount(r.project ?? project, r.journey)}${otherRunProject(r.project, project)}${back.has(r.journey) ? tag(OUTCOME[r.outcome][0]) : outcomeTag(r.outcome)}${r.groups ? `<span class="faint nowrap">${plural(r.groups, 'groupe', 'groupes')}</span>` : ''}${propTags(r.proposals)}</span>`)
    .join('');
}

/** Erreur commune à tous les rejeux en écart d'un changement, dite une fois. */
function sharedError(runs: any[]) {
  const bad = runs.filter((r) => runBad(r.outcome));
  const first = bad[0]?.error;
  return bad.length > 1 && first && bad.every((r) => r.error === first) ? String(first) : '';
}

function changeRow(c: any) {
  const key = `changement-${c.id}`;
  const open = boucleOpen(key) || state.open.has(key);
  const first = c.files[0] ? inProject(c.project, c.files[0].path) : '';
  const more = c.files.length > 1 ? ` <span class="faint">+${c.files.length - 1}</span>` : '';
  const side = [];
  const rec = recovery(c);
  if (c.appDown && !rec.all) side.push(tag('application en panne', 'red'));
  if (!c.responded) side.push(tag('rejeu en cours', 'blue'));
  else if (c.interrupted) side.push(tag('interrompu'));
  else {
    side.push(c.runs.length ? balance(c.runs, rec) : `<span class="faint">aucun rejeu</span>`);
    side.push(`<span class="num faint">${dur(c.delayMs)}</span>`);
  }
  const lines = [];
  const devs = deviantRuns(c.project, c.runs, rec.journeys);
  const strip = cleanStrip(c.project, c.runs);
  if (devs || strip) lines.push(`<div class="runs">${devs}${strip}</div>`);
  const fnBlamed = c.runs.flatMap((r: any) => r.functions).filter((f: any, i: any, a: any) => a.findIndex((x: any) => x.file === f.file && x.function === f.function) === i);
  if (fnBlamed.length) lines.push(`<div class="blame"><span class="faint">désignée</span> ${fnBlamed.map((f: any) => fnLink(f)).join(', ')}</div>`);
  if (c.appDown?.cause) lines.push(causeHtml(c.appDown.cause));
  if (c.uncovered.length) lines.push(`<div class="warn">${plural(c.uncovered.length, 'fonction non exercée', 'fonctions non exercées')}</div>`);
  let body = '';
  if (open) {
    body += `<div class="block-title">Fichiers modifiés</div><ul class="plain-list">${c.files.map((f: any) => `<li class="file">${esc(f.path)} ${f.functions?.length ? `<span class="fn">${esc(f.functions.join(', '))}</span>` : ''} <span class="faint">${f.lines?.length ? `lignes ${esc(f.lines.join(', '))}` : 'aucune ligne'}</span></li>`).join('')}</ul>`;
    if (c.includes?.length) body += `<div class="block-title">Reprend les changements</div><div>${esc(c.includes.join(', '))}</div>`;
    if (c.interrupted) body += `<div class="block-title">Interruption</div><div>${esc(c.interrupted)}</div>`;
    const common = sharedError(c.runs);
    if (c.appDown && (c.appDown.cause || !common)) body += `<div class="block-title">Application en panne</div>${c.appDown.cause ? causeHtml(c.appDown.cause) : '<div class="muted">aucune cause lue</div>'}`;
    if (c.responded) body += `<div class="block-title">Réponse</div><div>${time(c.responseAt)}, ${dur(c.delayMs)} après la détection${c.notReplayed.length ? `<span class="muted">, non rejoués : ${esc(c.notReplayed.join(', '))}</span>` : ''}</div>`;
    if (common) body += `<div class="block-title">Cause commune<span class="faint">${plural(c.runs.filter((r: any) => runBad(r.outcome)).length, 'rejeu', 'rejeux')}</span></div><div class="warn">${esc(clean(common))}</div>`;
    for (const r of c.runs.filter((r: any) => r.outcome !== 'clean' && !(common && r.error === common))) {
      body += `<h3 style="margin-top:16px" class="run-chip">${kindGlyph(journeyKind(r.project ?? c.project, r.journey))}<span class="mono">${esc(baseName(r.journey))}</span>${journeyAccount(r.project ?? c.project, r.journey)}${otherRunProject(r.project, c.project)}<span class="faint">exécution ${r.run}</span>${outcomeTag(r.outcome)}</h3>`;
      body += r.outcome === null ? '<div class="loading">rejeu en cours</div>' : runDetailHtml(r.run);
    }
    if (c.uncovered.length) body += `<div class="block-title">Code modifié non exercé</div><ul class="plain-list">${c.uncovered.map((u: any) => `<li class="blame">${fnLink(u)} <span class="faint">lignes ${esc(u.lines.join(', '))}</span></li>`).join('')}</ul>`;
    if (c.unlinked.length) body += `<div class="block-title">Fichiers reliés à aucun parcours</div><ul class="plain-list">${c.unlinked.map((u: any) => `<li><span class="file">${esc(short(u.file))}</span> <span class="faint">${esc(u.reason)}</span></li>`).join('')}</ul>`;
  }
  return `<div class="row ${open ? 'open' : ''}" id="${key}">
    <div class="row-head" role="button" tabindex="0" aria-expanded="${open}" ${goAttr('boucle', key)}>
      <span class="row-time">${time(c.at)}</span>
      <span class="row-title" data-card="change|${c.id}">${svg('change')}<strong>Changement ${c.id}</strong>${projTag(c.project)}<span class="file">${esc(first)}${more}</span>${c.origin === 'startup' ? tag('au démarrage') : ''}${c.includes?.length ? `<span class="faint">reprend ${esc(c.includes.join(', '))}</span>` : ''}</span>
      <span class="row-side">${side.join('')}</span>
      ${lines.length ? `<span class="row-lines">${lines.join('')}</span>` : ''}
    </div>
    ${open ? `<div class="row-body">${body}</div>` : ''}
  </div>`;
}

function replayRow(r: any) {
  const key = `rejeu-${r.id}`;
  const open = boucleOpen(key) || state.open.has(key);
  return `<div class="row ${open ? 'open' : ''}" id="${key}">
    <div class="row-head" role="button" tabindex="0" aria-expanded="${open}" ${goAttr('boucle', key)}>
      <span class="row-time">${time(r.at)}</span>
      <span class="row-title">${kindGlyph(journeyKind(r.project, r.journey))}<strong class="mono">${esc(baseName(r.journey))}</strong>${journeyAccount(r.project, r.journey)}${projTag(r.project)}<span class="faint">demandé</span>${r.by ? `<span class="faint">${agentHtml(r.by)}</span>` : ''}</span>
      <span class="row-side">${outcomeTag(r.outcome)}${r.finishedAt ? `<span class="num faint">${dur(new Date(r.finishedAt).getTime() - new Date(r.at).getTime())}</span>` : ''}</span>
      ${r.outcome === 'deviations' || r.error || r.proposals.length ? `<span class="row-lines">${r.outcome === 'deviations' ? `<span class="faint">${plural(r.deviations, 'écart', 'écarts')}</span>` : ''}${r.error ? `<span class="warn">${esc(clean(r.error))}</span>` : ''}${r.proposals.length ? `<span class="runs">${propTags(r.proposals)}</span>` : ''}</span>` : ''}
    </div>
    ${open ? `<div class="row-body"><h3 class="run-chip"><span>Exécution ${r.id}</span></h3>${r.outcome === null ? '<div class="loading">rejeu en cours</div>' : runDetailHtml(r.id)}</div>` : ''}
  </div>`;
}


/** Délais de réponse : nuage des réponses par changement, avec la médiane. */
function delaysChart(all: any[], med: number | null) {
  const width = Math.max(320, (byId('main').clientWidth || 900) - 26 - 48);
  const height = 170;
  const left = 46;
  const bottom = 22;
  const cap = Math.max(quantile(all.map((d: any) => d.delayMs), 0.95) * 1.4, 5000);
  const maxV = Math.min(Math.max(...all.map((d: any) => d.delayMs), 1000), cap);
  const niceMax = Math.ceil(maxV / 1000 / 5) * 5 * 1000 || 5000;
  const plotW = width - left - 6;
  const plotH = height - bottom - 8;
  const t0 = new Date(all[0].at).getTime();
  const t1 = Math.max(new Date(all[all.length - 1].at).getTime(), t0 + 60000);
  const x = (t: any) => left + ((new Date(t).getTime() - t0) / (t1 - t0)) * plotW;
  const y = (v: any) => 8 + plotH - (Math.min(v, niceMax) / niceMax) * plotH;
  let svg = '';
  for (let i = 0; i <= 5; i++) {
    const v = (niceMax * i) / 5;
    svg += `<line class="grid" x1="${left}" x2="${width - 6}" y1="${y(v)}" y2="${y(v)}"/><text x="${left - 6}" y="${y(v) + 4}" text-anchor="end">${nf.format(v / 1000)} s</text>`;
  }
  for (let i = 0; i <= 4; i++) {
    const t = t0 + ((t1 - t0) * i) / 4;
    svg += `<text x="${left + (plotW * i) / 4}" y="${height - 5}" text-anchor="${i === 0 ? 'start' : i === 4 ? 'end' : 'middle'}">${esc(time(t).slice(0, -3) || time(t))}</text>`;
  }
  if (med !== null) svg += `<line x1="${left}" x2="${width - 6}" y1="${y(med)}" y2="${y(med)}" stroke="var(--blue)" stroke-dasharray="5 4" stroke-width="1"/><text class="halo" x="${width - 10}" y="${y(med) - 6}" text-anchor="end" style="fill:var(--blue)">médiane ${dur(med)}</text>`;
  for (const d of all) {
    const link = `data-go="${esc(href('boucle', `changement-${d.change}`))}"`;
    if (d.delayMs > niceMax) {
      const xx = x(d.at);
      svg += `<path data-card="point|${d.change}" ${link} class="pt" d="M${(xx - 5).toFixed(1)} ${y(niceMax) + 7} L${xx.toFixed(1)} ${y(niceMax) - 1} L${(xx + 5).toFixed(1)} ${y(niceMax) + 7} Z" fill="var(--red)"></path><text x="${(xx + 8).toFixed(1)}" y="${y(niceMax) + 7}" style="fill:var(--red)">${dur(d.delayMs)}</text>`;
      continue;
    }
    if (d.appDown) {
      const xx = x(d.at);
      const yy = y(d.delayMs);
      svg += `<rect data-card="point|${d.change}" ${link} class="pt" x="${(xx - 4.5).toFixed(1)}" y="${(yy - 4.5).toFixed(1)}" width="9" height="9" fill="var(--surface)" stroke="var(--red)" stroke-width="1.8"></rect>`;
      continue;
    }
    const color = d.interrupted ? 'var(--slate-mark)' : d.deviations ? 'var(--red)' : 'var(--green)';
    svg += `<circle data-card="point|${d.change}" ${link} class="pt" cx="${x(d.at).toFixed(1)}" cy="${y(d.delayMs).toFixed(1)}" r="${d.interrupted ? 3 : 4}" fill="${d.interrupted ? 'var(--surface)' : color}" stroke="${color}" stroke-width="1.5"></circle>`;
  }
  const legend = `<div class="legend"><span><i style="background:var(--green)"></i>propre</span><span><i style="background:var(--red)"></i>écart</span><span><i style="border:1.5px solid var(--slate-mark);background:var(--surface)"></i>interrompu</span>${all.some((d: any) => d.appDown) ? '<span><i style="border:1.8px solid var(--red);background:var(--surface);border-radius:0"></i>application en panne</span>' : ''}${all.some((d: any) => d.delayMs > niceMax) ? '<span><i style="background:var(--red);clip-path:polygon(50% 0,100% 100%,0 100%)"></i>hors échelle</span>' : ''}</div>`;
  return `<div class="chart delays"><svg viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" role="img" aria-label="Délai de réponse par changement de code">${svg}</svg>${legend}</div>`;
}

const LOOP_TYPES: [string, string][] = [['changements', 'Changements'], ['rejeux', 'Rejeux'], ['propositions', 'Propositions']];

/** Exécution nommée par l'adresse boucle/rejeu-<id> : un rejeu demandé, sinon le changement qui la porte. */
function resolveRunAddress(loop: any[]): number | null {
  const m = /^rejeu-(\d+)$/.exec(route().obj);
  if (!m) return null;
  const id = Number(m[1]);
  const r = route();
  if (loop.some((x: any) => x.type === 'replay' && x.id === id)) {
    if (r.q.get('type') !== 'rejeux') {
      r.q.set('type', 'rejeux');
      history.replaceState(null, '', href('boucle', r.obj, r.project, r.q.toString()));
    }
    const at = loop.filter((x: any) => x.type === 'replay').findIndex((x: any) => x.id === id);
    if (at >= state.loopLimit) state.loopLimit = at + 1;
    return null;
  }
  const changes = loop.filter((x: any) => x.type === 'change');
  const at = changes.findIndex((x: any) => x.runs.some((y: any) => y.run === id));
  if (at >= 0) {
    r.q.delete('type');
    history.replaceState(null, '', href('boucle', `changement-${changes[at].id}`, r.project, r.q.toString()));
    if (at >= state.loopLimit) state.loopLimit = at + 1;
    return null;
  }
  return id;
}

/** Ligne d'une exécution hors du fil de Boucle, lue par son détail. */
function lostRunRow(id: number) {
  const d = state.runs.get(id);
  if (!d) {
    loadRun(id);
    return '<div class="loading">chargement</div>';
  }
  if (d.error) return `<div class="warn">${esc(d.error)}</div>`;
  const x = d.run;
  return replayRow({ id, project: route().project || null, at: x.startedAt, journey: x.journey, by: x.by, outcome: x.outcome, error: x.error, deviations: d.groups.reduce((n: number, g: any) => n + g.ids.length, 0), finishedAt: x.finishedAt, proposals: [] });
}

function viewBoucle(s: any) {
  const lost = resolveRunAddress(s.loop || []);
  const loop = s.loop || [];
  const all = s.delays || [];
  const ok = all.filter((d: any) => !d.interrupted);
  const vals = ok.map((d: any) => d.delayMs);
  const med = median(vals);
  const q = route().q;
  const type = LOOP_TYPES.some(([k]) => k === q.get('type')) ? q.get('type')! : 'changements';
  const changes = loop.filter((x: any) => x.type === 'change');
  const replays = loop.filter((x: any) => x.type === 'replay');
  const devJ = (s.journeys || []).filter((j: any) => deviant(j.lastRun?.outcome)).length;
  const figures = `<div class="figures tight">
    <div class="figure"><div class="figure-value num">${s.changeCount ?? changes.length}</div><div class="figure-name">changements</div></div>
    <div class="figure"><div class="figure-value num">${vals.length ? dur(vals[vals.length - 1]) : '—'}</div><div class="figure-name">dernière réponse</div></div>
    <div class="figure"><div class="figure-value num">${med === null ? '—' : dur(med)}</div><div class="figure-name">réponse médiane</div></div>
    <div class="figure"><div class="figure-value num">${vals.length ? dur(quantile(vals, 0.9)) : '—'}</div><div class="figure-name">9 sur 10 sous</div></div>
    <div class="figure"><div class="figure-value num">${vals.length ? dur(Math.max(...vals)) : '—'}</div><div class="figure-name">la plus longue</div></div>
    <a class="figure" href="${esc(href('parcours', '', null, 'voir=ecart'))}"><div class="figure-value num ${devJ ? 'red' : ''}">${devJ}</div><div class="figure-name">parcours en écart</div></a>
  </div>`;
  const chart = all.length ? delaysChart(all, med) : '';
  const counts: Record<string, number> = { changements: changes.length, rejeux: replays.length, propositions: (s.pending || []).length };
  /* Un seul compte de changements à l'écran : le chiffre exact ; le filtre ne compte que les propositions en attente. */
  const seg = `<span class="seg" role="group" aria-label="Fil">${LOOP_TYPES.map(([k, l]) => `<button type="button" data-loop-type="${k}" aria-pressed="${type === k}">${l}${k === 'propositions' && counts[k] ? `<span class="num faint">${counts[k]}</span>` : ''}</button>`).join('')}</span>`;
  let list = '';
  if (type === 'propositions') {
    list = viewPropositions(s);
  } else {
    const items = type === 'rejeux' ? replays : changes;
    const rows = (lost ? lostRunRow(lost) : '') + items.slice(0, state.loopLimit).map((x: any) => (x.type === 'change' ? changeRow(x) : replayRow(x))).join('');
    list = rows
      ? `<div class="list">${rows}</div>${items.length > state.loopLimit ? `<div class="more-row"><button type="button" class="btn" data-more>${Math.min(40, items.length - state.loopLimit)} plus anciens</button></div>` : ''}`
      : empty(type === 'rejeux' ? 'Aucun rejeu demandé' : 'Aucun changement');
  }
  return `<div class="view-head"><h1>Boucle</h1></div><div class="filters">${seg}</div>${type === 'changements' ? figures + chart : ''}${list}`;
}

/* Validations */

function stepHtml(p: any, st: any) {
  const key = `step-${p.id}-${st.step}`;
  const open = state.open.has(key);
  const breaches = Array.isArray(st.invariants) ? st.invariants : [];
  const inv = breaches.length ? tag(plural(breaches.length, 'invariant enfreint', 'invariants enfreints'), 'red') : okMark('invariants respectés');
  return `<div class="step">
    <div class="step-head" role="button" tabindex="0" aria-expanded="${open}" data-toggle="${key}">
      <span class="step-n">${st.step}</span><span>${esc(st.action)}</span>
      <span class="row-side">${st.ignoredAtReplay.length ? `<span class="faint">${plural(st.ignoredAtReplay.length, 'valeur ignorée', 'valeurs ignorées')}</span>` : ''}${inv}<span class="num faint">${dur(st.durationMs)}</span></span>
      <span class="step-url">${esc(st.url)}</span>
    </div>
    ${open ? `<div class="step-body">
      ${breaches.length ? `<div class="block-title">Invariants enfreints</div><ul class="plain-list">${breaches.map((b: any) => `<li class="warn">${esc(MEASURE[b.measure] || b.measure)} ${esc(KIND[b.kind] || b.kind)} : ${esc(JSON.stringify(b.observed))}</li>`).join('')}</ul>` : ''}
      ${st.ignoredAtReplay.length ? `<div class="block-title">Ignoré au rejeu ${info('Valeur remplacée avant comparaison ; la présence de l\'élément reste vérifiée.')}</div><ul class="plain-list">${st.ignoredAtReplay.map((i: any) => `<li class="ignored">${esc(MEASURE[i.measure] || i.measure)} « ${esc(i.value.trim())} » comparé comme « ${esc(i.asCompared.trim())} » <span class="faint">${esc(i.rules.join(', '))}</span></li>`).join('')}</ul>` : ''}
      <div class="block-title">Réseau</div><ul class="plain-list">${st.network.length ? st.network.map((n: any) => `<li class="ignored">${esc(n)}</li>`).join('') : '<li class="faint">aucune requête</li>'}</ul>
      <div class="block-title">Console</div><div>${st.console.length ? st.console.map((c: any) => `<div class="warn">${esc(c)}</div>`).join('') : '<span class="faint">aucune erreur</span>'}</div>
      <div class="block-title">Arbre d'accessibilité<span class="faint">hauteur ${st.pageHeight} px, trace ${esc(st.traceId)}</span></div><pre class="aria">${esc(st.aria.join('\n'))}</pre>
    </div>` : ''}
  </div>`;
}

function proposalCard(p: any) {
  const draft = state.drafts.get(p.id) || { reason: '' };
  const name = readName();
  const err = state.formErrors.get(p.id);
  const busy = state.busy.has(p.id);
  const stale = p.comparedTo && p.comparedTo.reference !== p.comparedTo.active;
  const canAct = !busy && name.trim() && draft.reason.trim();
  const selfName = name.trim() && name.trim() === p.proposedBy.trim();
  const vars = Object.entries(p.variables || {});
  return `<article class="proposal" id="proposal-${p.id}">
    <div class="proposal-head">${kindGlyph(journeyKind(p.project, p.journey))}<h3 class="mono">${esc(baseName(p.journey))}</h3>${p.account?.name ? accountTag(p.journey, p.account.name) : journeyAccount(p.project, p.journey)}${projTag(p.project)}<span class="faint">proposition ${p.id}</span>${tag(KINDP[p.kind] || p.kind)}
      <span class="muted">${agentHtml(p.proposedBy)} à ${time(p.createdAt)}</span>${p.run ? `<span class="muted">exécution ${p.run}</span>` : ''}</div>
    ${p.account?.name ? `<div class="proposal-section">${accountLine(p.account, p.journey)}</div>` : ''}
    <div class="proposal-section"><div class="block-title">Raison du proposant</div><div class="reason">${esc(p.reason)}</div>
      ${vars.length ? `<div class="block-title">Variables de l'exécution</div><div class="ignored">${vars.map(([k, v]) => `\${${esc(k)}} = ${esc(v)}`).join(', ')}</div>` : ''}
      ${p.comparedTo ? `<div class="block-title">Référence comparée</div><div>${stale ? `<span class="warn">référence ${p.comparedTo.reference}, remplacée depuis par la référence ${p.comparedTo.active}</span>` : `référence ${p.comparedTo.reference}, active`}</div>` : ''}
    </div>
    ${p.kind === 'replacement' ? `<div class="proposal-section"><div class="block-title">${plural(p.groups.length, "groupe d'écarts", "groupes d'écarts")}<span>${plural(p.groups.reduce((n: any, g: any) => n + g.ids.length, 0), 'écart', 'écarts')}</span></div>${p.groups.map((g: any) => groupHtml(g, g.explanation)).join('')}</div>` : ''}
    <div class="proposal-section"><div class="block-title">${p.kind === 'reference' ? 'Pas enregistrés' : 'Pas observés, futurs pas de référence'}<span>${plural(p.steps.length, 'pas', 'pas')}</span></div>
      <div class="steps">${p.steps.map((st: any) => stepHtml(p, st)).join('')}</div></div>
    <form class="form" data-proposal="${p.id}" autocomplete="off">
      <div class="field"><label for="by-${p.id}">Nom de celui qui décide</label><input id="by-${p.id}" name="by" data-name value="${esc(name)}" maxlength="120"></div>
      <div class="field"><label for="reason-${p.id}">Raison</label><textarea id="reason-${p.id}" name="reason" data-reason="${p.id}" maxlength="4000">${esc(draft.reason)}</textarea></div>
      <div class="actions">
        <button type="button" class="btn primary" data-decide="validated" data-id="${p.id}" ${canAct && !stale && !selfName ? '' : 'disabled'}>Valider</button>
        <button type="button" class="btn danger" data-decide="rejected" data-id="${p.id}" ${canAct && !selfName ? '' : 'disabled'}>Refuser</button>
        ${selfName ? `<span class="warn">nom du proposant</span>` : ''}
        ${err ? `<span class="form-error">${esc(err)}</span>` : ''}
      </div>
    </form>
  </article>`;
}

function viewPropositions(s: any) {
  const pending = s.pending || [];
  const decisions = s.decisions || [];
  const list = pending.length ? pending.map(proposalCard).join('') : empty('Aucune proposition en attente');
  const table = decisions.length
    ? `<div class="table-wrap"><table class="stack"><thead><tr><th class="tight">Date</th><th class="tight">Proposition</th><th class="tight">Parcours</th><th class="tight">Décision</th><th>Proposant</th><th>Par</th><th>Raison</th></tr></thead><tbody>
      ${decisions.map((d: any) => `<tr><td class="time lead">${time(d.at)}</td><td class="tight lead"><b class="num">Proposition ${d.proposal_id}</b> <span class="faint">${esc(KINDP[d.kind])}</span></td><td class="mono tight lead">${kindGlyph(journeyKind(d.project, d.journey_name))} ${esc(baseName(d.journey_name))} ${journeyAccount(d.project, d.journey_name)} ${projTag(d.project)}</td><td class="tight lead">${d.decision === 'validated' ? tag('validée', 'green') : tag('refusée')}</td><td class="mono" data-label="Proposant">${agentHtml(d.proposed_by)}</td><td data-label="Par">${agentHtml(d.validated_by)}</td><td class="full"><div class="clamp" data-tip="${esc(d.reason)}">${esc(d.reason)}</div></td></tr>`).join('')}
      </tbody></table></div>`
    : empty('Aucune décision', '');
  const flash = state.flash ? `<div class="decision flash"><span class="dot ok"></span><strong>${esc(state.flash)}</strong></div>` : '';
  return `${flash}${list}<h2>Décisions</h2>${table}`;
}

function readName() {
  try {
    return localStorage.getItem('ctb.decider') || '';
  } catch {
    return state.deciderName || '';
  }
}
function writeName(v: any) {
  state.deciderName = v;
  try {
    localStorage.setItem('ctb.decider', v);
  } catch {}
}

async function decide(id: any, decision: any) {
  const draft = state.drafts.get(id) || { reason: '' };
  const by = readName().trim();
  state.busy.add(id);
  state.formErrors.delete(id);
  render();
  try {
    const res = await fetch(`/api/proposal/${id}/decision`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ decision, by, reason: draft.reason.trim() }),
    });
    const body = await res.json();
    if (!res.ok) state.formErrors.set(id, res.status >= 500 ? 'Base du banc injoignable : décision non enregistrée.' : body.error || 'Décision refusée.');
    else {
      state.drafts.delete(id);
      state.flash = `Proposition ${id} ${decision === 'validated' ? 'validée' : 'refusée'}${body.reference ? `, référence ${body.reference}` : ''}`;
    }
  } catch {
    state.formErrors.set(id, 'Écran de suivi injoignable : décision non transmise.');
  } finally {
    state.busy.delete(id);
    render();
  }
}

/* Parcours */

const JSTATE: Record<string, any> = { référence: 'green', candidat: 'blue', remplacé: '', 'sans référence': 'red' };

const threads = new Map<string, { key: string; data?: any; error?: string }>();

/** Fil d'un parcours : sa dernière exécution close, relue quand une autre exécution ou proposition arrive ; null pendant le chargement. */
function threadData(j: any): { data?: any; error?: string } {
  const key = `${j.lastRun?.id ?? ''}|${j.pending.join(',')}|${j.references[0]?.id ?? ''}`;
  const t = threads.get(j.name);
  if (!t || t.key !== key) {
    threads.set(j.name, { key, ...(t?.data ? { data: t.data } : {}) });
    loadThread(j.name, key);
  }
  return threads.get(j.name)!;
}

/** Ligne Compte : compte, façon de connexion, adresse réduite, session obtenue ; vide sans compte. */
function accountLine(a: any, name: string, account?: string | null) {
  const label = accountTag(name, a?.name ?? account);
  if (!label) return '';
  const parts = [label];
  if (a?.label) parts.push(`<span>${esc(a.label)}</span>`);
  if (a?.address) parts.push(`<span class="mono">${esc(a.address)}</span>`);
  else if (a?.masked) parts.push('<span class="faint">adresse masquée</span>');
  if (a?.address && a.masked) parts.push('<span class="faint">paramètres masqués</span>');
  const ss = a?.session;
  if (ss) parts.push(`<span>session ${ss.kept ? `gardée depuis ${time(ss.at)}` : `obtenue à ${time(ss.at)}${ss.renewed ? ', renouvelée' : ''}`}</span>`);
  return `<div class="block-title">Compte</div><div class="jr-facts acct-line">${parts.join('')}</div>`;
}

/** Affichage de la dernière exécution d'un parcours de navigateur : défauts sur leur pas, image de la largeur fautive. */
function displaySection(j: any) {
  const d = threadData(j);
  if (d.error || !d.data?.display || d.data.source.kind !== 'run') return '';
  const steps = d.data.display;
  if (!steps.length) return `<div class="block-title">Affichage</div><div>${okMark('sans défaut')}</div>`;
  const merged = mergeSteps(steps);
  return `<div class="block-title">Affichage<span class="faint">exécution ${d.data.source.run}</span>${tag(plural(merged.length, 'défaut', 'défauts'), 'red')}</div>${defectsHtml(merged, { esc, tag })}`;
}

/** Fil du parcours HTTP : sa dernière exécution close, relue quand une autre exécution ou proposition arrive. */
function threadSection(j: any) {
  const d = threadData(j);
  if (d.error) return `<div class="warn">${esc(d.error)}</div>`;
  if (!d.data) return '<div class="loading">chargement</div>';
  const x = d.data;
  const src = x.source;
  const title =
    src.kind === 'run' ? (src.trigger === 'change' && src.change ? `Changement ${src.change}` : 'Rejeu demandé') : src.kind === 'reference' ? 'Référence' : 'Proposition';
  const bad = x.steps.reduce((n: number, s: ThreadStep) => n + s.http.diffs.length, 0);
  const head = `<div class="block-title th-line"><span>${esc(title)}</span>${accountTag(j.name, j.account)}<span>${plural(x.steps.length, 'pas', 'pas')}</span><span class="num">${esc(dur(x.durationMs))}</span>${
    src.kind === 'run' ? (bad ? tag(plural(bad, 'écart', 'écarts'), 'red') : outcomeTag(src.outcome)) : ''
  }${x.designated ? `<span class="mono">${esc(short(x.designated.file))}${x.designated.line ? ` · ligne ${x.designated.line}` : ''}</span>` : ''}</div>`;
  return `${head}${src.error ? `<div class="warn">${esc(clean(src.error))}</div>` : ''}${thread.html(`journey-${j.name}`, x.steps)}`;
}

async function loadThread(name: string, key: string) {
  try {
    const res = await fetch(`/api/journey/${encodeURIComponent(name)}/thread`);
    const body = await res.json();
    if (threads.get(name)?.key !== key) return;
    threads.set(name, res.ok ? { key, data: body } : { key, error: body.error || 'Fil illisible' });
  } catch {
    threads.set(name, { key, error: 'Écran de suivi injoignable' });
  } finally {
    render();
  }
}

/** Filtre de sorte en tête de Parcours et de Direct : toutes, puis chaque sorte présente, avec son nombre. */
function kindFilter(counts: Record<string, number>) {
  const cur = route().q.get('sorte') || '';
  const total = Object.values(counts).reduce((a, b) => a + b, 0);
  const kinds = [...KINDS.filter((k) => counts[k] !== undefined), ...Object.keys(counts).filter((k) => !KINDS.includes(k))];
  const btn = (k: string, label: string, n: number) => `<button type="button" data-sorte="${esc(k)}" aria-pressed="${cur === k}">${k ? kindGlyph(k) : ''}<span>${esc(label)}</span><span class="num faint">${n}</span></button>`;
  return `<span class="seg kinds" role="group" aria-label="Sorte">${btn('', 'Toutes sortes', total)}${kinds.map((k) => btn(k, kindName(k) === 'navigateur' ? 'Navigateur' : kindName(k), counts[k])).join('')}</span>`;
}

/** Parcours à surveiller : dernière issue en écart, sans référence, proposition en attente. */
const watched = (j: any) => deviant(j.lastRun?.outcome) || j.state !== 'référence' || j.pending.length > 0;
const VOIR: Record<string, [string, (j: any) => boolean]> = {
  ecart: ['en écart', (j) => deviant(j.lastRun?.outcome)],
  jamais: ['jamais rejoués', (j) => !j.lastRun],
};

/** Demande de rejeu faite depuis cette page : envoi en cours, tâche inscrite, refus de l'écran. */
type ReplayAsk = { busy: boolean; job?: number; error?: string };
const replayKey = (j: any) => `${j.project || ''}|${j.name}`;

/** Raison d'un refus du banc pour la dernière demande faite depuis cette page. */
function replayRefusal(j: any): string {
  const ask: ReplayAsk | undefined = state.replays.get(replayKey(j));
  if (!ask) return '';
  if (ask.error) return ask.error;
  const r = j.request;
  if (!r || r.job !== ask.job) return '';
  if (r.state === 'failed') return r.error || 'Rejeu refusé.';
  if (r.state === 'succeeded' && r.outcome === 'error' && r.runError) return `Rejeu ${r.run} en erreur : ${r.runError}`;
  return '';
}

function replayButton(j: any) {
  if (j.state === 'candidat') return '';
  const ask: ReplayAsk | undefined = state.replays.get(replayKey(j));
  const waiting = Boolean(ask?.busy || j.running || ['queued', 'running'].includes(j.request?.state));
  return `<button type="button" class="btn sm jr-replay" data-replay="${esc(j.name)}" data-project="${esc(j.project || '')}" ${waiting ? 'disabled' : ''}>${svg('rejouer')}<span>Rejouer</span></button>`;
}

async function requestReplay(project: string, name: string) {
  const key = `${project}|${name}`;
  state.replays.set(key, { busy: true });
  render();
  try {
    const res = await fetch(`/api/journey/${encodeURIComponent(name)}/replay`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ project }) });
    const body = await res.json();
    if (!res.ok) state.replays.set(key, { busy: false, error: res.status >= 500 ? 'Base du banc injoignable : rejeu non demandé.' : body.error || 'Rejeu refusé.' });
    else state.replays.set(key, { busy: false, job: body.job });
  } catch {
    state.replays.set(key, { busy: false, error: 'Écran de suivi injoignable : rejeu non demandé.' });
  } finally {
    render();
  }
}

function journeyRow(j: any, scope: string | null) {
  const open = route().view === 'parcours' && route().obj === j.name;
  const hist = j.history.slice(-20);
  const strip = `${hist.map((r: any, i: number) => `<i class="${r.outcome ?? 'running'} ${r.trigger === 'agent' ? 'agent' : ''}" tabindex="${i === hist.length - 1 ? 0 : -1}" data-card="run|${esc(j.project || '')}|${esc(j.name)}|${r.id}"></i>`).join('')}`;
  const marks = [];
  if (j.state !== 'référence') marks.push(tag(j.state, JSTATE[j.state]));
  if (j.pending.length) marks.push(tag(plural(j.pending.length, 'proposition', 'propositions'), 'blue'));
  if (j.running) marks.push(tag(`pas ${j.running.step}`, 'blue'));
  const last = j.lastRun ? `<span class="num faint">${time(j.lastRun.at)}</span>${outcomeTag(j.lastRun.outcome)}` : '<span class="faint">jamais rejoué</span>';
  let body = '';
  if (open) {
    const total = Object.entries(j.counts as Record<string, number>).filter(([, n]) => n);
    const totals = total.map(([o, n]) => `<span class="${deviant(o) ? 'warn' : ''}"><b class="num">${n}</b> ${esc(o === 'clean' ? (n > 1 ? 'propres' : 'propre') : o === 'deviations' ? 'en écart' : o === 'failed' ? 'pas impossible' : o === 'error' ? 'en erreur' : n > 1 ? 'interrompues' : 'interrompue')}</span>`);
    body += `<div class="jr-facts">${j.title ? `<span class="muted">${esc(j.title)}</span>` : ''}${j.steps ? `<span><b class="num">${j.steps}</b> pas</span>` : ''}${totals.join('')}${j.lastRun ? `<span class="faint">dernière exécution ${j.lastRun.id}</span>` : ''}</div>`;
    if (j.nature === 'nominal' && (j.labels || []).length) body += `<div class="block-title">Parcours nominal</div>${j.intent ? `<p class="jr-intent">${esc(j.intent)}</p>` : ''}<ol class="jr-walk">${j.labels.map((l: string | null) => `<li>${esc(l ?? '')}</li>`).join('')}</ol>`;
    if (j.pending.length) body += `<div class="block-title">Propositions en attente</div><div class="runs">${j.pending.map((id: number) => `<a class="tag blue" href="${esc(propHref(String(id), scope))}">proposition ${id}</a>`).join('')}</div>`;
    body += j.kind === 'http' ? threadSection(j) : accountLine(threadData(j).data?.account, j.name, j.account) + displaySection(j);
    body += `<div class="block-title">Historique des références</div>${j.references.length ? j.references.map((r: any) => `<div class="ref"><div>${r.state === 'référence' ? okMark('référence') : tag(r.state)}</div><div><b>Référence ${r.id}</b> <span class="muted">du ${time(r.since)}${r.until ? ` au ${time(r.until)}, remplacée par la référence ${r.replacedBy}` : ''}</span><br><span class="muted">proposition ${r.proposal} (${esc(KINDP[r.kind])}) par ${agentHtml(r.proposedBy)}, validée par ${agentHtml(r.validatedBy)}</span></div><div class="why ${state.open.has(`reason-${r.id}`) ? '' : 'one-line'}" role="button" tabindex="0" aria-expanded="${state.open.has(`reason-${r.id}`)}" data-toggle="reason-${r.id}" data-tip="${state.open.has(`reason-${r.id}`) ? '' : esc(r.reason)}">${esc(r.reason)}</div></div>`).join('') : '<div class="faint">aucune référence validée</div>'}`;
  }
  const refusal = replayRefusal(j);
  return `<div class="jr ${open ? 'open' : ''}" id="parcours-${esc(j.name)}">
    <div class="jr-headrow">
    <a class="jr-head" href="${esc(href('parcours', open ? '' : j.name, scope, route().q.toString()))}" aria-expanded="${open}">
      <span class="jr-kind">${kindGlyph(j.kind)}</span>
      <span class="jr-name"><span class="mono" data-card="parcours|${esc(j.project || '')}|${esc(j.name)}">${esc(baseName(j.name))}</span>${accountTag(j.name, j.account)}${j.nature === 'nominal' && j.intent ? `<span class="jr-title">${esc(j.intent)}</span>` : j.title ? `<span class="jr-title">${esc(j.title)}</span>` : ''}</span>
      <span class="jr-marks">${marks.join('')}</span>
      <span class="strip jr-strip" data-strip role="group" aria-label="20 dernières exécutions">${strip}</span>
      <span class="jr-last">${last}</span>
    </a>
    ${replayButton(j)}
    </div>
    ${refusal ? `<div class="jr-refusal" role="status">${esc(refusal)}</div>` : ''}
    ${open ? `<div class="jr-body">${body}</div>` : ''}
  </div>`;
}

type JourneyProduct = { name: string; label: string; projects: string[]; units: { id: number; label: string; ci: boolean }[] };

function viewParcours(s: any) {
  const products: JourneyProduct[] = s.products || [];
  const q = route().q;
  const requested = q.get('produit') ?? products.find((p) => p.projects.includes(chosen()))?.name ?? '';
  const selected = products.find((p) => p.name === requested);
  const selection = selected ? [selected] : products;
  const selector = products.length ? choice({
    id: 'journeys-product',
    label: 'Choix du produit',
    value: selected?.name ?? '',
    options: [{ value: '', label: 'Tous les produits' }, ...products.map((p) => ({ value: p.name, label: p.label }))],
    onPick: (value) => {
      const next = route().q;
      if (value) next.set('produit', value);
      else next.delete('produit');
      location.hash = href('parcours', '', '', next.toString());
    },
  }) : '';
  const items = (s.journeys || []).filter((j: any) =>
    selection.some((p) => p.projects.includes(j.project) && p.units.some((unit) => unit.id === j.unit)),
  );
  const sorte = q.get('sorte') || '';
  const voir = VOIR[q.get('voir') || ''] ? q.get('voir')! : '';
  const counts: Record<string, number> = {};
  for (const j of items) counts[j.kind] = (counts[j.kind] || 0) + 1;
  const shown = items.filter((j: any) => (!sorte || j.kind === sorte) && (!voir || VOIR[voir][1](j)));
  const order = (a: any, b: any) => Number(watched(b)) - Number(watched(a)) || a.name.localeCompare(b.name);
  const list = selection.map((product) => {
    const units = product.units.map((unit) => {
      const rows = shown.filter((j: any) => j.unit === unit.id).sort(order);
      if (!rows.length && (sorte || voir)) return '';
      const nominal = rows.filter((j: any) => j.nature === 'nominal');
      const other = rows.filter((j: any) => j.nature !== 'nominal');
      const part = (label: string, list: any[]) => (list.length ? `<div class="jr-nature">${esc(label)}<span class="faint num">${list.length}</span></div>${list.map((j: any) => journeyRow(j, null)).join('')}` : '');
      return `<div class="jr-group"><strong>${esc(unit.label)}</strong><span class="faint num">${rows.length}</span></div>${part('Parcours nominaux', nominal)}${part('Autres parcours', other)}`;
    }).join('');
    return units ? `${selected ? '' : `<h2 class="jr-group">${esc(product.label)}</h2>`}${units}` : '';
  }).join('');
  const chip = voir ? `<button type="button" class="tag filter-chip" data-voir="">${esc(VOIR[voir][0])}${svg('close')}</button>` : '';
  const legend = `<span class="legend"><span><i style="background:var(--green)"></i>propre</span><span><i style="background:var(--red)"></i>écart</span><span><i style="background:repeating-linear-gradient(135deg, var(--ink-2) 0 2px, transparent 2px 4px);box-shadow:inset 0 0 0 1px var(--ink-2)"></i>erreur</span><span><i style="background:var(--slate-mark);opacity:.55"></i>interrompu</span><span><i style="background:var(--blue)"></i>en cours</span><span><i style="background:var(--ink-3);height:7px"></i>demandé</span></span>`;
  return `<div class="view-head"><h1>Parcours</h1>${legend}</div><div class="filters">${selector}${kindFilter(counts)}${chip}</div>${list ? `<div class="jr-list">${list}</div>` : empty('Aucun parcours', '')}`;
}

/* Synthèse */

function viewSynthese(s: any) {
  const all = state.snap;
  const journeys = s.journeys || [];
  const ls = liveStatus();
  const line = (cls: string, n: any, label: string, link: string, detail = '', icon = 'parcours') =>
    `<a class="sy-line ${cls}" href="${esc(link)}"><span class="sy-ico">${svg(icon)}</span><span class="sy-n num">${n}</span><span class="sy-label">${esc(label)}</span>${detail ? `<span class="sy-detail mono">${esc(detail)}</span>` : ''}</a>`;

  /* Points ouverts */
  const points = [];
  const devJ = journeys.filter((j: any) => deviant(j.lastRun?.outcome));
  if (devJ.length) points.push(line('red', devJ.length, 'parcours en écart', href('parcours', '', null, 'voir=ecart'), devJ.map((j: any) => j.name).join(', ')));
  const down = projectsOf(s).filter((p) => {
    const st = probeState(ls.probes.apps?.[p.name]);
    return st && st !== 'en marche';
  });
  if (down.length) points.push(line('red', down.length, down.length > 1 ? 'instances arrêtées' : 'instance arrêtée', href('direct'), down.map((p) => p.name).join(', '), 'instance'));
  const unc = s.coverage?.uncovered || [];
  if (unc.length) points.push(line('red', unc.length, unc.length > 1 ? 'fonctions non exercées' : 'fonction non exercée', href('couverture'), [...new Set(unc.map((u: any) => u.function))].join(', '), 'couverture'));
  const never = journeys.filter((j: any) => !j.lastRun);
  if (never.length) points.push(line('', never.length, never.length > 1 ? 'parcours jamais rejoués' : 'parcours jamais rejoué', href('parcours', '', null, 'voir=jamais'), never.map((j: any) => j.name).join(', ')));
  const pending = s.pending || [];
  if (pending.length) points.push(line('blue', pending.length, pending.length > 1 ? 'propositions en attente' : 'proposition en attente', propHref(), pending.map((p: any) => p.journey).join(', '), 'propositions'));
  const fbOpen = (s.feedback || []).filter((f: any) => fbStatusOf(f) === 'ouvert').length;
  if (fbOpen) points.push(line('', fbOpen, fbOpen > 1 ? 'retours ouverts' : 'retour ouvert', href('retours'), '', 'retours'));
  const pointsHtml = points.length ? points.join('') : `<div class="sy-line green"><span class="dot ok"></span><span class="sy-label">Aucun point ouvert</span></div>`;

  /* Projets */
  const projects = projectsOf(s).map((p) => {
    const own = (all?.journeys || []).filter((j: any) => j.project === p.name);
    const st = probeState(ls.probes.apps?.[p.name]);
    const byKind = KINDS.filter((k) => own.some((j: any) => j.kind === k)).map((k) => `<span class="sy-kind">${kindGlyph(k)}<span class="num">${own.filter((j: any) => j.kind === k).length}</span></span>`).join('');
    const squares = [...own]
      .sort((a: any, b: any) => Number(watched(b)) - Number(watched(a)) || a.name.localeCompare(b.name))
      .map((j: any, i: number) => `<a class="${j.lastRun?.outcome ?? (j.running ? 'running' : 'none')}" tabindex="${i ? -1 : 0}" href="${esc(href('parcours', j.name, p.name))}" aria-label="${esc(j.name)}" data-card="parcours|${esc(p.name)}|${esc(j.name)}"></a>`)
      .join('');
    const share = all?.coverage?.byProject?.[p.name]?.exercisedShare;
    const med = median((all?.delays || []).filter((d: any) => d.project === p.name && !d.interrupted).map((d: any) => d.delayMs));
    const lc = all?.lastChanges?.[p.name];
    return `<div class="sy-project">
      <span class="dot ${st === 'en marche' ? 'ok' : st ? 'bad' : 'hollow'}" data-tip="${esc(`instance ${FEMININE[st] || st || 'inconnue'}`)}"></span>
      <a class="sy-pname mono" href="${esc(href('synthese', '', p.name))}">${esc(p.name)}</a>
      <span class="sy-kinds">${byKind}</span>
      <span class="sy-squares" data-strip role="group" aria-label="Parcours">${squares}</span>
      <span class="sy-fig" data-tip="part exercée"><span class="num">${share === undefined ? '—' : `${nf.format(share)} %`}</span><span class="faint">exercé</span></span>
      <span class="sy-fig" data-tip="réponse médiane"><span class="num">${med === null ? '—' : dur(med)}</span><span class="faint">médiane</span></span>
      ${lc ? `<a class="sy-fig" href="${esc(href('boucle', `changement-${lc.id}`, p.name))}"><span class="num">n° ${lc.id}</span><span class="faint num">${time(lc.at)}</span></a>` : '<span class="sy-fig faint">aucun changement</span>'}
    </div>`;
  });

  /* Rejeu en cours : vignette toujours présente ; au repos, la dernière exécution grisée. */
  const sum = live.summary();
  let runHtml = '';
  if (sum.linked && sum.running.length) runHtml = `<div class="sy-tiles ${sum.running.length > 1 ? 'many' : ''}"><div class="sy-rest"><span class="dot busy pulse"></span>${plural(sum.running.length, 'exécution en cours', 'exécutions en cours')}</div>${sum.running.slice(0, 4).map((e) => live.tile(e, false, href('direct', sum.key(e)))).join('')}</div>`;
  else if (!sum.linked && (s.activeRuns || []).length) {
    runHtml = `<div class="sy-tiles"><a class="lv-tile ghost" href="${esc(href('direct'))}"><div class="lv-tile-frame"></div><div class="lv-tile-text">${(s.activeRuns || []).map((r: any) => `<span class="lv-tile-title">${kindGlyph(journeyKind(r.project, r.journey))}<span class="mono">${esc(r.journey)}</span><span class="num faint">pas ${r.step}${r.steps ? `/${r.steps}` : ''}</span></span>`).join('')}</div></a></div>`;
  } else {
    const e = sum.last;
    runHtml = e
      ? `<div class="sy-tiles rest"><div class="sy-rest"><span class="dot"></span>au repos<span class="num faint">${time(e.finishedAt)}</span></div>${live.tile(e, false, href('direct', sum.key(e)))}</div>`
      : `<div class="sy-tiles rest"><div class="sy-rest"><span class="dot"></span>au repos</div><div class="lv-tile ghost"><div class="lv-tile-frame"></div><div class="lv-tile-text"><span class="faint">aucune exécution</span></div></div></div>`;
  }

  /* Agents actifs : une action dans l'heure, ou une session ouverte */
  const now = Date.now();
  const hour = 3600 * 1000;
  const timeline = all?.timeline || [];
  const active = (all?.agents || []).filter((a: any) => a.open.length || now - new Date(a.last).getTime() < hour);
  const agentsHtml = active.length
    ? active
        .slice(0, 6)
        .map((a: any) => {
          const mins = new Array(30).fill(0);
          for (const e of timeline) {
            if (e.agent !== a.agent) continue;
            const age = now - new Date(e.at).getTime();
            if (age >= 0 && age < hour) mins[29 - Math.floor(age / 120000)]++;
          }
          const bar = `<span class="sy-act" aria-label="activité de la dernière heure">${mins.map((n) => `<i class="${n ? 'on' : ''}"></i>`).join('')}</span>`;
          const sess = a.open.map((o: any) => `${`<span class="mono">${esc(o.journey)}</span>`}<span class="faint num">${plural(o.steps, 'pas', 'pas')}</span>`).join('');
          return `<a class="sy-agent" href="${esc(href('agents'))}">${agentHtml(a.agent)}<span class="sy-sess">${sess}</span>${bar}<span class="num faint">${time(a.last)}</span></a>`;
        })
        .join('')
    : `<div class="sy-line faint"><span class="dot"></span>aucun agent actif</div>`;

  /* Derniers changements */
  const changes = (s.loop || []).filter((x: any) => x.type === 'change').slice(0, 8);
  const changesHtml = changes.length
    ? changes
        .map((c: any) => {
          const rec = recovery(c);
          const devs = rec.all ? [] : c.runs.filter((r: any) => runBad(r.outcome) && !rec.journeys.has(r.journey));
          const state = !c.responded ? tag('rejeu en cours', 'blue') : c.interrupted ? tag('interrompu') : c.appDown && !rec.all ? tag('application en panne', 'red') : c.runs.length ? balance(c.runs, rec) : '<span class="faint">aucun rejeu</span>';
          return `<a class="sy-change" href="${esc(href('boucle', `changement-${c.id}`))}">
            <span class="num faint sy-ctime">${time(c.at)}</span>
            <span class="sy-ctitle" data-card="change|${c.id}">${svg('change')}<b>Changement ${c.id}</b></span>
            <span class="sy-cfile">${projTag(c.project)}<span class="mono">${esc(c.files[0] ? inProject(c.project, c.files[0].path) : '')}</span></span>
            <span class="sy-cstate">${state}</span>
            <span class="sy-cdevs">${devs.slice(0, 1).map((r: any) => `<span class="run-chip">${kindGlyph(journeyKind(c.project, r.journey))}<span class="mono">${esc(r.journey)}</span></span>`).join('')}${devs.length > 1 ? `<span class="faint num">+${devs.length - 1}</span>` : ''}</span>
            <span class="num faint sy-cdelay">${c.responded ? dur(c.delayMs) : ''}</span>
          </a>`;
        })
        .join('')
    : `<div class="sy-line faint">aucun changement</div>`;

  return `<div class="view-head"><h1>Synthèse</h1></div>
    <div class="sy">
      <div class="sy-col">
        <section class="sy-block sy-points"><h2>Points ouverts</h2><div class="sy-list">${pointsHtml}</div></section>
        <section class="sy-block sy-projects"><h2>Projets</h2><div class="sy-list">${projects.join('')}</div></section>
        <section class="sy-block sy-changes"><h2><a href="${esc(href('boucle'))}">Derniers changements</a></h2><div class="sy-list">${changesHtml}</div></section>
      </div>
      <div class="sy-col">
        <section class="sy-block sy-run"><h2><a href="${esc(href('direct'))}">Rejeu en cours</a></h2>${runHtml}</section>
        <section class="sy-block sy-agents"><h2><a href="${esc(href('agents'))}">Agents actifs</a></h2><div class="sy-list">${agentsHtml}</div></section>
      </div>
    </div>`;
}

/* Couverture */

function viewCouverture(s: any) {
  const c = s.coverage;
  if (!c) return `<div class="view-head"><h1>Couverture</h1></div>${empty('Couverture indisponible', '')}`;
  const figures = `<div class="figures">
    <div class="figure"><div class="figure-value num">${nf.format(c.exercisedShare)} %</div><div class="figure-name">part exercée ${info("Lignes significatives de la version courante des fichiers, en trois classes. Par un pas : exécutées par un pas des dernières exécutions propres des références actives. Au démarrage seulement : niveau module d'un script serveur que l'application observée a chargé à cette version. Sans exécution attestée : ni l'un ni l'autre. La part exercée compte les deux premières.")}</div></div>
    <div class="figure"><div class="figure-value num">${nf.format(c.exercised)} / ${nf.format(c.lines)}</div><div class="figure-name">lignes exercées</div></div>
    ${c.byStep === undefined ? '' : `<div class="figure"><div class="figure-value num">${nf.format(c.byStep)}</div><div class="figure-name"><i class="lg hit"></i>par un pas</div></div>
    <div class="figure"><div class="figure-value num">${nf.format(c.startupOnly ?? 0)}</div><div class="figure-name"><i class="lg boot"></i>au démarrage seulement</div></div>
    <div class="figure"><div class="figure-value num">${nf.format(c.notAttested ?? 0)}</div><div class="figure-name"><i class="lg miss"></i>sans exécution attestée</div></div>`}
    <div class="figure"><div class="figure-value num">${nf.format(c.functionsHit)} / ${nf.format(c.functions)}</div><div class="figure-name">fonctions exercées</div></div>
    <div class="figure"><div class="figure-value num">${c.journeys.length}</div><div class="figure-name">références actives</div></div>
    <div class="figure"><div class="figure-value num ${c.uncovered.length ? 'red' : 'green'}">${c.uncovered.length}</div><div class="figure-name">fonctions modifiées non exercées</div></div>
  </div>`;
  const unc = c.uncovered.length
    ? `<div class="table-wrap"><table><thead><tr><th class="sticky">Fichier</th><th>Fonction</th><th>Lignes modifiées</th><th class="tight">Changement</th></tr></thead><tbody>${c.uncovered.map((u: any) => `<tr class="click" data-source="${esc(u.file)}|${u.lines?.[0] || 1}" tabindex="0"><td class="mono sticky">${esc(short(u.file))}</td><td class="mono warn">${esc(u.function)}</td><td class="num">${esc(u.lines.join(', '))}</td><td class="tight num">${u.change} <span class="faint">${time(u.at)}</span></td></tr>`).join('')}</tbody></table></div>`
    : empty('Tout code modifié est exercé', '');
  return `<div class="view-head"><h1>Couverture</h1><span class="faint">références ${esc(c.journeys.join(', ') || 'aucune')}</span></div>${figures}
    ${sourcePanel(c)}
    <h2>Code modifié non exercé</h2>${unc}`;
}

/* Source et couverture dans l'éditeur */

const SRC_STORE = 'ctb.source';
const srcSaved = (() => {
  try {
    return JSON.parse(localStorage.getItem(SRC_STORE) || '{}');
  } catch {
    return {};
  }
})();
const src: { [k: string]: any } = {
  path: (route().view === 'couverture' && covPath(route())) || srcSaved.path || null,
  mode: 'courante',
  line: null,
  data: null,
  loading: null,
  key: '',
  error: null,
  exWidth: Math.min(560, Math.max(180, Number(srcSaved.exWidth) || 260)),
  exWide: srcSaved.exWide !== false,
  exNarrow: false,
  tree: null,
  treeKey: '',
  treeLoading: null,
  treeError: null,
};
function saveSrc() {
  try {
    localStorage.setItem(SRC_STORE, JSON.stringify({ path: src.path, exWidth: src.exWidth, exWide: src.exWide }));
  } catch {}
}

let explorer: Explorer | null = null;
function getExplorer() {
  if (explorer) return explorer;
  explorer = createExplorer({
    onOpen: (path, line, keyboard) => {
      if (sectionNarrow()) src.exNarrow = false;
      openSource(path, line, { scroll: false, fromExplorer: true });
      if (sectionNarrow()) setTimeout(() => document.querySelector<HTMLElement>('.src-main')?.scrollIntoView({ block: 'start' }), 60);
    },
  });
  return explorer;
}

const sectionNarrow = () => (byId('main')?.clientWidth || 1000) - 34 < 640;

async function loadTree(key: any) {
  if (src.treeLoading === key) return;
  src.treeLoading = key;
  try {
    const res = await fetch('/api/coverage/tree');
    if (!res.ok) throw new Error(String(res.status));
    const tree = await res.json();
    const first = !src.tree;
    src.tree = tree;
    src.treeKey = key;
    src.treeError = null;
    getExplorer().setTree(scopedTree(tree));
    let moved = false;
    if (!src.path || !scopedTree(tree).files.some((f: any) => f.p === src.path)) {
      src.path = defaultSource(scoped(state.snap)?.coverage, scopedTree(tree));
      src.data = null;
      saveSrc();
      moved = true;
    }
    if (first || moved) getExplorer().setOpen(src.path);
  } catch {
    src.treeError = 'Arborescence indisponible';
  } finally {
    if (src.treeLoading === key) src.treeLoading = null;
  }
  state.rendered = '';
  render();
}

function defaultSource(c: any, tree: any) {
  if (c?.uncovered?.[0]) return c.uncovered[0].file;
  const scripts = (tree?.files || []).filter((f: any) => f.l);
  scripts.sort((a: any, b: any) => a.e / a.l - b.e / b.l);
  return scripts[0]?.p || tree?.files?.[0]?.p || null;
}

function crumbs(path: string) {
  const parts = short(path).split('/');
  const prefix = path.slice(0, path.length - short(path).length);
  const dirs = parts.slice(0, -1).map((p, i) => ({ name: p, path: prefix + parts.slice(0, i + 1).join('/') }));
  const kept = dirs.length > 3 ? dirs.slice(-2) : dirs;
  const hidden = dirs.length > 3 ? dirs.slice(0, -2) : [];
  const button = (d: { name: string; path: string }, label = d.name) => `<button type="button" class="crumb" data-crumb="${esc(d.path)}" data-tip="${esc(d.path)}">${esc(label)}</button><span class="crumb-sep">/</span>`;
  return `${hidden.length ? button(hidden[hidden.length - 1], '…') : ''}${kept.map((d) => button(d)).join('')}<span class="crumb last" data-tip="${esc(path)}">${esc(parts[parts.length - 1])}</span>`;
}

function sourcePanel(c: any) {
  if (state.snap?.coverage?.key && src.treeKey !== c.key) loadTree(c.key);
  const narrow = sectionNarrow();
  const shown = narrow ? src.exNarrow : src.exWide;
  const d = src.path && src.data && src.data.path === src.path ? src.data : null;
  const cur = d?.current;
  const toggle = `<button type="button" class="btn sm ex-toggle" data-ex-toggle aria-expanded="${shown}" aria-controls="explorer-slot" data-tip="${shown ? 'Masquer les fichiers' : 'Afficher les fichiers'}">${svg(shown ? 'foldOpen' : 'fold')}<span>Fichiers</span></button>`;
  const modes = d?.seen ? ['courante', 'référence', 'différence'] : ['courante'];
  if (!modes.includes(src.mode)) src.mode = 'courante';
  const seg = d?.seen
    ? `<span class="seg" role="group" aria-label="Version">${modes.map((m) => `<button type="button" data-source-mode="${m}" aria-pressed="${m === src.mode}">${m}</button>`).join('')}</span>`
    : d
      ? `<span class="faint src-same">version de la référence identique ${info('La version du fichier enregistrée par les références actives est la version courante.')}</span>`
      : '';
  const changed = d?.unexercisedChanges || [];
  let legend = `<div class="src-legend"><span class="faint">${src.path ? 'chargement' : ''}</span></div>`;
  if (src.error || !src.path) legend = '<div class="src-legend"></div>';
  else if (cur) {
    const view = src.mode === 'référence' ? d.previous : cur;
    legend = `<div class="src-legend">
        ${src.mode === 'différence' ? `<span class="diff-nav"><span class="diff-sides"><b>référence</b><span class="faint">|</span><b>courante</b></span><button type="button" class="btn sm" data-diff-nav="-1">précédente</button><span id="diff-pos" class="num">${esc(diffPosText())}</span><button type="button" class="btn sm" data-diff-nav="1">suivante</button></span>` : ''}
        <span>lignes exercées <b class="num">${view.counts.exercised} / ${view.counts.lines}</b> <span class="num">${sharePercent(view.counts.exercised, view.counts.lines)} %</span></span>
        <span><i class="lg hit"></i>par un pas <b class="num">${view.counts.byStep ?? view.counts.exercised - (view.counts.startup ?? 0)}</b></span>
        <span><i class="lg boot"></i>au démarrage seulement <b class="num">${view.counts.startup ?? 0}</b></span>
        <span><i class="lg miss"></i>sans exécution attestée <b class="num">${view.counts.notAttested ?? view.counts.missed}</b></span>
        ${src.mode === 'référence' ? '' : `<span><i class="lg changed"></i>modifiées non exercées <b class="num">${changed.reduce((n: any, u: any) => n + u.lines.length, 0)}</b></span>`}
        <span class="src-journeys">${esc((src.mode === 'référence' ? d.seen.journeys : d.journeys).join(', ') || 'aucun parcours')}</span>
      </div>`;
  } else if (d && !d.script) {
    legend = `<div class="src-legend"><span>${d.loadedBy?.length ? `chargé par <b>${esc(d.loadedBy.join(', '))}</b>` : 'chargé par aucun parcours'}</span></div>`;
  }
  const slot = src.treeError && !src.tree ? `<div class="ex-fail">${empty(src.treeError, '')}</div>` : '';
  const editorEmpty = src.error ? `<div class="empty"><strong>${esc(src.error)}</strong></div>` : !src.path && src.tree ? '<div class="empty"><strong>Aucun fichier suivi</strong></div>' : '';
  return `<section class="source ${narrow ? 'narrow' : 'wide'} ${shown ? 'ex-shown' : 'ex-hidden'}" aria-label="Source" style="--ex-w:${src.exWidth}px">
    <div id="explorer-slot" class="explorer-slot">${slot}</div>
    <div class="ex-split" id="ex-split" role="separator" aria-orientation="vertical" aria-label="Largeur de l'explorateur" aria-valuenow="${src.exWidth}" aria-valuemin="180" aria-valuemax="560" tabindex="0"></div>
    <div class="src-main">
      <div class="src-bar">
        <div class="src-title">${toggle}<nav class="crumbs mono" aria-label="Emplacement">${src.path ? crumbs(src.path) : ''}</nav>${d ? tag(d.side === 'server' ? 'serveur' : 'navigateur') : ''}</div>
        ${seg}
      </div>
      ${legend}
      <div id="editor-slot" class="editor-slot">${editorEmpty}</div>
    </div>
  </section>`;
}

function mountExplorer() {
  const slot = byId('explorer-slot');
  if (!slot || !src.tree) return;
  const ex = getExplorer();
  if (ex.el.parentElement !== slot) {
    slot.textContent = '';
    slot.appendChild(ex.el);
    ex.attached();
  }
}

function initExplorerSplit() {
  document.addEventListener('pointerdown', (ev) => {
    const bar = (ev.target as HTMLElement).closest<HTMLElement>('#ex-split');
    if (!bar) return;
    ev.preventDefault();
    const section = bar.closest<HTMLElement>('.source')!;
    const left = section.getBoundingClientRect().left;
    bar.setPointerCapture(ev.pointerId);
    document.body.classList.add('resizing');
    const max = () => Math.min(560, section.clientWidth - 320);
    const move = (e: any) => {
      src.exWidth = Math.round(Math.min(max(), Math.max(180, e.clientX - left)));
      section.style.setProperty('--ex-w', `${src.exWidth}px`);
    };
    const up = () => {
      bar.removeEventListener('pointermove', move);
      bar.removeEventListener('pointerup', up);
      document.body.classList.remove('resizing');
      saveSrc();
      state.rendered = '';
      render();
    };
    bar.addEventListener('pointermove', move);
    bar.addEventListener('pointerup', up);
  });
  document.addEventListener('dblclick', (ev) => {
    if (!(ev.target as HTMLElement).closest<HTMLElement>('#ex-split')) return;
    src.exWidth = 260;
    saveSrc();
    state.rendered = '';
    render();
  });
  document.addEventListener('keydown', (ev) => {
    if (!(ev.target as HTMLElement).matches?.('#ex-split') || (ev.key !== 'ArrowLeft' && ev.key !== 'ArrowRight')) return;
    ev.preventDefault();
    src.exWidth = Math.min(560, Math.max(180, src.exWidth + (ev.key === 'ArrowRight' ? 16 : -16)));
    saveSrc();
    state.rendered = '';
    render();
    byId('ex-split')?.focus();
  });
}

let monacoReady: Promise<any> | null = null;
function loadMonaco() {
  if (monacoReady) return monacoReady;
  monacoReady = new Promise((resolve, reject) => {
    window.MonacoEnvironment = {
      getWorkerUrl: () =>
        URL.createObjectURL(
          new Blob([`self.MonacoEnvironment={baseUrl:'${location.origin}/monaco/'};importScripts('${location.origin}/monaco/vs/base/worker/workerMain.js');`], { type: 'text/javascript' }),
        ),
    };
    const script = document.createElement('script');
    script.src = '/monaco/vs/loader.js';
    script.onload = () => {
      window.require.config({ paths: { vs: '/monaco/vs' } });
      const main = () => window.require(['vs/editor/editor.main'], () => resolve(window.monaco), reject);
      window.require(['vs/nls.messages.fr'], main, main);
    };
    script.onerror = reject;
    document.head.appendChild(script);
  });
  monacoReady.catch(() => (monacoReady = null));
  return monacoReady;
}

const ed: { [k: string]: any } = { host: null, single: null, diff: null, models: new Map(), decos: new Map(), lens: null, theme: '', changes: [], diffIdx: -1, jump: false, fonts: false };

function diffPosText() {
  if (!ed.changes.length) return ed.diff ? 'aucune différence' : '';
  return `différence ${ed.diffIdx + 1} sur ${ed.changes.length}`;
}

function showDiff(i: any) {
  if (!ed.diff || !ed.changes.length) return;
  ed.diffIdx = (i + ed.changes.length) % ed.changes.length;
  const c = ed.changes[ed.diffIdx];
  const target = c.modifiedEndLineNumber ? ed.diff.getModifiedEditor() : ed.diff.getOriginalEditor();
  const line = c.modifiedEndLineNumber ? c.modifiedStartLineNumber : c.originalStartLineNumber;
  target.revealLineInCenter(line);
  target.setPosition({ lineNumber: line, column: 1 });
  const pos = byId('diff-pos');
  if (pos) pos.textContent = diffPosText();
}
const cssVar = (name: any) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();

/* Coloration du code : ardoise et bleu seulement ; le vert et le rouge restent à la couverture. */
const SYNTAX: Record<string, any> = {
  light: { text: '17212c', keyword: '2560c4', type: '1d3f78', string: '4f6687', number: '1b4fa3', regexp: '3a68b0', comment: '8794a3', punct: '6b7888', attr: '2f4a74', tag: '2560c4' },
  dark: { text: 'e3e9ef', keyword: '6699ee', type: 'b9cbe6', string: '9db2cf', number: '8fb4f5', regexp: '7fa6ea', comment: '6f7d8c', punct: '8a97a6', attr: 'c4d3e8', tag: '6699ee' },
};

function syntaxRules(c: any) {
  return [
    { token: '', foreground: c.text },
    { token: 'identifier', foreground: c.text },
    { token: 'variable', foreground: c.text },
    { token: 'variable.predefined', foreground: c.type },
    { token: 'keyword', foreground: c.keyword },
    { token: 'keyword.flow', foreground: c.keyword },
    { token: 'storage', foreground: c.keyword },
    { token: 'predefined', foreground: c.type },
    { token: 'type', foreground: c.type },
    { token: 'type.identifier', foreground: c.type },
    { token: 'string', foreground: c.string },
    { token: 'string.escape', foreground: c.regexp },
    { token: 'string.invalid', foreground: c.string, fontStyle: 'underline' },
    { token: 'string.sql', foreground: c.string },
    { token: 'regexp', foreground: c.regexp },
    { token: 'number', foreground: c.number },
    { token: 'number.hex', foreground: c.number },
    { token: 'number.float', foreground: c.number },
    { token: 'comment', foreground: c.comment, fontStyle: 'italic' },
    { token: 'comment.doc', foreground: c.comment, fontStyle: 'italic' },
    { token: 'delimiter', foreground: c.punct },
    { token: 'delimiter.bracket', foreground: c.punct },
    { token: 'delimiter.parenthesis', foreground: c.punct },
    { token: 'delimiter.square', foreground: c.punct },
    { token: 'delimiter.angle', foreground: c.punct },
    { token: 'delimiter.curly', foreground: c.punct },
    { token: 'operator', foreground: c.punct },
    { token: 'operator.sql', foreground: c.keyword },
    { token: 'tag', foreground: c.tag },
    { token: 'metatag', foreground: c.tag },
    { token: 'attribute.name', foreground: c.attr },
    { token: 'attribute.value', foreground: c.string },
    { token: 'attribute.value.number', foreground: c.number },
    { token: 'attribute.value.unit', foreground: c.number },
    { token: 'attribute.value.hex', foreground: c.number },
    { token: 'invalid', foreground: c.text },
  ];
}

const darkScheme = () => (matchMedia('(prefers-color-scheme: dark)').matches && document.documentElement.dataset.theme !== 'light') || document.documentElement.dataset.theme === 'dark';
const themeName = () => (darkScheme() ? 'ctb-dark' : 'ctb-light');

function applyTheme(monaco: any) {
  const dark = darkScheme();
  const name = themeName();
  if (ed.theme === name) return;
  const c = SYNTAX[dark ? 'dark' : 'light'];
  const bracket = `#${c.punct}`;
  monaco.editor.defineTheme(name, {
    base: dark ? 'vs-dark' : 'vs',
    inherit: false,
    rules: syntaxRules(c),
    colors: {
      'editor.foreground': `#${c.text}`,
      'editor.background': cssVar('--surface'),
      'editorGutter.background': cssVar('--surface'),
      'editorLineNumber.foreground': cssVar('--ink-3'),
      'editorLineNumber.activeForeground': cssVar('--ink'),
      'editor.lineHighlightBackground': dark ? '#ffffff08' : '#0f172a07',
      'editor.lineHighlightBorder': '#00000000',
      'editor.selectionBackground': dark ? '#6699ee40' : '#2560c430',
      'editor.inactiveSelectionBackground': dark ? '#6699ee26' : '#2560c41c',
      'editorCursor.foreground': cssVar('--blue'),
      'editorIndentGuide.background1': cssVar('--line'),
      'editorIndentGuide.activeBackground1': cssVar('--line-strong'),
      'editorWhitespace.foreground': cssVar('--line'),
      'editorCodeLens.foreground': cssVar('--ink-3'),
      'editorBracketMatch.background': dark ? '#6699ee26' : '#2560c41a',
      'editorBracketMatch.border': '#00000000',
      'editorBracketHighlight.foreground1': bracket,
      'editorBracketHighlight.foreground2': bracket,
      'editorBracketHighlight.foreground3': bracket,
      'editorBracketHighlight.foreground4': bracket,
      'editorBracketHighlight.foreground5': bracket,
      'editorBracketHighlight.foreground6': bracket,
      'editorBracketHighlight.unexpectedBracket.foreground': bracket,
      'minimap.background': cssVar('--surface-2'),
      'minimapSlider.background': dark ? '#ffffff14' : '#0f172a12',
      'editorOverviewRuler.border': '#00000000',
      'diffEditor.insertedTextBackground': dark ? '#6699ee38' : '#2560c426',
      'diffEditor.removedTextBackground': dark ? '#8a97a640' : '#6b788830',
      'diffEditor.insertedLineBackground': dark ? '#6699ee18' : '#2560c410',
      'diffEditor.removedLineBackground': dark ? '#8a97a61c' : '#6b788814',
      'diffEditorGutter.insertedLineBackground': dark ? '#6699ee30' : '#2560c420',
      'diffEditorGutter.removedLineBackground': dark ? '#8a97a630' : '#6b788826',
      'diffEditorOverview.insertedForeground': cssVar('--blue'),
      'diffEditorOverview.removedForeground': cssVar('--slate-mark'),
      'diffEditor.diagonalFill': cssVar('--line'),
      'editorHoverWidget.background': cssVar('--surface'),
      'editorHoverWidget.border': cssVar('--line-strong'),
      'editorHoverWidget.foreground': cssVar('--ink'),
      'editorStickyScroll.background': cssVar('--surface-2'),
      'editorStickyScrollHover.background': cssVar('--surface-2'),
      'editorWidget.background': cssVar('--surface'),
      'scrollbarSlider.background': dark ? '#ffffff1f' : '#0f172a1c',
      'scrollbarSlider.hoverBackground': dark ? '#ffffff2e' : '#0f172a2a',
      'textLink.foreground': cssVar('--blue'),
      'textCodeBlock.background': cssVar('--surface-2'),
    },
  });
  monaco.editor.setTheme(name);
  ed.theme = name;
}

const slotWidth = () => byId('editor-slot')?.clientWidth || 800;
const narrowEditor = () => slotWidth() < 620;

function editorOptions() {
  const n = narrowEditor();
  return {
    readOnly: true,
    domReadOnly: true,
    automaticLayout: true,
    fontFamily: "'IBM Plex Mono', ui-monospace, 'SF Mono', Menlo, monospace",
    fontSize: n ? 12 : 12.5,
    lineHeight: n ? 18 : 20,
    glyphMargin: !n,
    folding: !n,
    lineNumbersMinChars: 3,
    lineDecorationsWidth: 8,
    minimap: { enabled: slotWidth() >= 820, renderCharacters: false, showSlider: 'mouseover', scale: 1, maxColumn: 48 },
    bracketPairColorization: { enabled: false },
    guides: { bracketPairs: false, indentation: true },
    matchBrackets: 'near',
    'semanticHighlighting.enabled': false,
    occurrencesHighlight: 'off',
    selectionHighlight: false,
    scrollBeyondLastLine: false,
    renderLineHighlight: 'line',
    codeLens: !n,
    stickyScroll: { enabled: !n },
    hover: { delay: 150 },
    contextmenu: false,
    overviewRulerLanes: 2,
    padding: { top: 8, bottom: 8 },
    scrollbar: { verticalScrollbarSize: 10, horizontalScrollbarSize: 10, alwaysConsumeMouseWheel: false },
    wordWrap: n ? 'on' : 'off',
  };
}

/* En ligne, les numéros de la référence et de la version courante sont côte à côte : une colonne de quatre chiffres les sépare. */
function diffOptions() {
  const inline = narrowEditor();
  return { renderSideBySide: !inline, lineNumbersMinChars: inline ? 4 : 3 };
}

function modelFor(monaco: any, path: any, version: any, content: any, language: any) {
  const key = `${version}/${path}`;
  if (!ed.models.has(key)) ed.models.set(key, monaco.editor.createModel(content, language, monaco.Uri.parse(`file:///${version}/${path}`)));
  return ed.models.get(key);
}

const md = (t: any) => String(t).replace(/([\\`*_{}\[\]()#+\-.!|<>])/g, '\\$1');

function hitsHover(hits: any) {
  const byJourney = new Map();
  for (const h of hits) byJourney.set(h.journey, [...(byJourney.get(h.journey) || []), h]);
  return [...byJourney].map(([j, hs]) => `**${md(j)}**\n\n${hs.map((h: any) => `- pas ${h.step} : ${md(h.action)}`).join('\n')}`).join('\n\n');
}

function decorationsFor(monaco: any, analysis: any, changed: any) {
  if (!analysis) return [];
  const R = monaco.editor.OverviewRulerLane;
  const M = monaco.editor.MinimapPosition;
  const green = cssVar('--green');
  const red = cssVar('--red');
  const slate = cssVar('--slate-mark');
  const list = [];
  const changedLines = new Map();
  for (const u of changed || []) for (const l of u.lines) changedLines.set(l, u);
  const changedHover = (u: any) => ({ value: `**Modifiée, exercée par aucun parcours**${u.change ? `\n\nchangement ${u.change}` : ''}` });
  for (const [line, hits] of Object.entries(analysis.hits as Record<string, any[]>)) {
    const l = Number(line);
    const journeys = [...new Set(hits.map((h) => h.journey))];
    list.push({
      range: new monaco.Range(l, 1, l, 1),
      options: {
        isWholeLine: true,
        className: 'cov-hit-line',
        linesDecorationsClassName: 'cov-gutter cov-gutter-hit',
        overviewRuler: { color: green, position: R.Left },
        minimap: { color: green, position: M.Gutter },
        hoverMessage: { value: `**Par un pas** : ${plural(journeys.length, 'parcours', 'parcours')}, ${plural(hits.length, 'pas', 'pas')}\n\n${hitsHover(hits)}` },
      },
    });
  }
  for (const l of analysis.startup) {
    list.push({
      range: new monaco.Range(l, 1, l, 1),
      options: { isWholeLine: true, linesDecorationsClassName: 'cov-gutter cov-gutter-boot', overviewRuler: { color: slate, position: R.Left }, hoverMessage: { value: "**Au démarrage seulement** : niveau module chargé par l'application à cette version" } },
    });
  }
  for (const l of analysis.missed) {
    const u = changedLines.get(l);
    list.push({
      range: new monaco.Range(l, 1, l, 1),
      options: {
        isWholeLine: true,
        className: u ? 'cov-changed-line' : 'cov-miss-line',
        linesDecorationsClassName: `cov-gutter ${u ? 'cov-gutter-changed' : 'cov-gutter-miss'}`,
        glyphMarginClassName: u ? 'cov-glyph-changed' : undefined,
        overviewRuler: { color: red, position: u ? R.Full : R.Left },
        minimap: { color: red, position: M.Gutter },
        hoverMessage: u ? changedHover(u) : { value: '**Sans exécution attestée**' },
      },
    });
  }
  for (const [l, u] of changedLines) {
    if (analysis.missed.includes(l)) continue;
    list.push({ range: new monaco.Range(l, 1, l, 1), options: { isWholeLine: true, className: 'cov-changed-line', glyphMarginClassName: 'cov-glyph-changed', hoverMessage: changedHover(u) } });
  }
  return list;
}

function lensesFor(analysis: any) {
  return (analysis?.functions || [])
    .filter((f: any) => f.lines)
    .map((f: any) => ({ line: f.start, title: f.exercised ? `${f.exercised} / ${f.lines} lignes exécutées, ${f.journeys.join(', ')}` : `non exécutée, ${f.lines} lignes` }));
}

function setDecorations(editor: any, list: any) {
  const old = ed.decos.get(editor) || [];
  ed.decos.set(editor, editor.deltaDecorations(old, list));
}

async function mountEditor() {
  const slot = byId('editor-slot');
  if (!slot || src.error) return;
  if (!ed.host) {
    ed.host = document.createElement('div');
    ed.host.className = 'editor-host';
    ed.host.innerHTML = '<div class="ed-single"></div><div class="ed-diff"></div>';
  }
  if (ed.host.parentElement !== slot) slot.appendChild(ed.host);
  const d = src.data && src.data.path === src.path ? src.data : null;
  if (!d) {
    loadSource();
    return;
  }
  let monaco;
  try {
    monaco = await loadMonaco();
  } catch {
    src.error = 'Éditeur indisponible';
    state.rendered = '';
    render();
    return;
  }
  if (!ed.fonts) {
    ed.fonts = true;
    await Promise.all(["12.5px 'IBM Plex Mono'", "500 12.5px 'IBM Plex Mono'"].map((f) => document.fonts?.load(f).catch(() => {})));
    monaco.editor.remeasureFonts();
  }
  if (!ed.host.isConnected) return;
  applyTheme(monaco);
  if (!ed.lens) {
    ed.lens = {};
    for (const defaults of [monaco.languages.typescript?.javascriptDefaults, monaco.languages.typescript?.typescriptDefaults].filter(Boolean)) {
      defaults.setDiagnosticsOptions({ noSemanticValidation: true, noSyntaxValidation: true });
      defaults.setModeConfiguration({ ...defaults.modeConfiguration, hovers: false, completionItems: false, signatureHelp: false, codeActions: false, diagnostics: false, inlayHints: false, rename: false });
    }
    const emitter = new monaco.Emitter();
    ed.lensChanged = emitter;
    for (const lang of ['javascript', 'typescript']) {
      monaco.languages.registerCodeLensProvider(lang, {
        onDidChange: emitter.event,
        provideCodeLenses: (model: any) => ({
          lenses: (ed.lens[model.uri.toString()] || []).map((l: any, i: any) => ({ range: new monaco.Range(l.line, 1, l.line, 1), id: String(i), command: { id: '', title: l.title } })),
          dispose() {},
        }),
      });
    }
  }
  const singleEl = ed.host.querySelector('.ed-single');
  const diffEl = ed.host.querySelector('.ed-diff');
  if (!ed.single) {
    ed.single = monaco.editor.create(singleEl, editorOptions());
    ed.single.onDidChangeCursorPosition((e: any) => explorer?.setLine(e.position.lineNumber));
  }
  const head = modelFor(monaco, d.path, d.head.version, d.head.content, d.language);
  ed.lens[head.uri.toString()] = lensesFor(d.current);
  const seen = d.seen ? modelFor(monaco, d.path, d.seen.version, d.seen.content, d.language) : null;
  if (seen) ed.lens[seen.uri.toString()] = lensesFor(d.previous);
  ed.lensChanged.fire();
  const diffMode = src.mode === 'différence' && seen;
  singleEl.style.display = diffMode ? 'none' : 'block';
  diffEl.style.display = diffMode ? 'block' : 'none';
  ed.single.updateOptions(editorOptions());
  if (diffMode) {
    if (!ed.diff) {
      ed.diff = monaco.editor.createDiffEditor(diffEl, { ...editorOptions(), ...diffOptions(), originalEditable: false, ignoreTrimWhitespace: false, renderIndicators: true });
      ed.diff.onDidUpdateDiff(() => {
        ed.changes = ed.diff.getLineChanges() || [];
        if (ed.jump && ed.changes.length) {
          ed.jump = false;
          showDiff(0);
        } else {
          if (ed.diffIdx >= ed.changes.length) ed.diffIdx = ed.changes.length - 1;
          const pos = byId('diff-pos');
          if (pos) pos.textContent = diffPosText();
        }
      });
    }
    ed.diff.updateOptions({ ...editorOptions(), ...diffOptions() });
    const cur = ed.diff.getModel();
    if (!cur || cur.original !== seen || cur.modified !== head) {
      ed.changes = [];
      ed.diffIdx = -1;
      ed.jump = true;
      ed.diff.setModel({ original: seen, modified: head });
    } else if (ed.jump && ed.changes.length) {
      ed.jump = false;
      showDiff(0);
    }
    setDecorations(ed.diff.getOriginalEditor(), decorationsFor(monaco, d.previous, []));
    setDecorations(ed.diff.getModifiedEditor(), decorationsFor(monaco, d.current, d.unexercisedChanges));
    ed.diff.layout();
  } else {
    const model = src.mode === 'référence' && seen ? seen : head;
    if (ed.single.getModel() !== model) ed.single.setModel(model);
    setDecorations(ed.single, decorationsFor(monaco, model === head ? d.current : d.previous, model === head ? d.unexercisedChanges : []));
    ed.single.layout();
  }
  repaintWhenTokenized(monaco, diffMode ? [ed.diff.getOriginalEditor(), ed.diff.getModifiedEditor()] : [ed.single], d.language);
  if (src.line) {
    const target = diffMode ? ed.diff.getModifiedEditor() : ed.single;
    const line = src.line;
    src.line = null;
    target.revealLineInCenter(line);
    target.setPosition({ lineNumber: line, column: 1 });
    const flash = target.deltaDecorations([], [{ range: new monaco.Range(line, 1, line, 1), options: { isWholeLine: true, className: 'cov-target-line' } }]);
    setTimeout(() => target.deltaDecorations(flash, []), 1800);
  }
}

/* Le fichier rouvert au chargement peut s'afficher avant que le découpage de son langage soit prêt : il est redessiné une fois ce découpage chargé. */
function repaintWhenTokenized(monaco: any, editors: any[], language: string) {
  Promise.resolve(monaco.editor.colorize('', language, {}))
    .catch(() => {})
    .then(() => {
      for (const editor of editors) {
        const model = editor.getModel();
        if (!model || model.isDisposed()) continue;
        model.tokenization?.forceTokenization?.(model.getLineCount());
        editor.render(true);
      }
    });
}

async function loadSource(force = false) {
  const path = src.path;
  if (!path || (!force && src.loading === path)) return;
  src.loading = path;
  try {
    const res = await fetch(`/api/coverage/file?path=${encodeURIComponent(path)}`);
    if (src.path !== path) return;
    if (res.ok) {
      src.data = await res.json();
      src.error = null;
      explorer?.setOutline(path, src.data.current?.functions || [], src.data.unexercisedChanges || []);
    } else src.error = res.status >= 500 ? 'Base du banc injoignable' : 'Fichier absent des sources suivies';
  } catch {
    src.error = 'Écran de suivi injoignable';
  } finally {
    if (src.loading === path) src.loading = null;
  }
  state.rendered = '';
  render();
}

function openSource(path: any, line: any, { scroll = true, fromExplorer = false } = {}) {
  if (!path) return;
  if (src.path !== path) {
    src.path = path;
    src.data = null;
    src.error = null;
    src.mode = 'courante';
    saveSrc();
  }
  src.line = line ? Number(line) : null;
  if (explorer) explorer.setOpen(path, !fromExplorer);
  const target = covHref(path);
  if (currentView() !== 'couverture') location.hash = target;
  else {
    if (location.hash !== target) {
      if (fromExplorer) history.replaceState(null, '', target);
      else history.pushState(null, '', target);
    }
    state.rendered = '';
    render();
  }
  if (scroll) setTimeout(() => document.querySelector<HTMLElement>('.source')?.scrollIntoView({ block: 'start' }), 60);
}

function coverageKey(s: any) {
  const c = s?.coverage;
  return c ? `${c.key}|${c.uncovered.length}` : '';
}

/* Agents */

function viewAgents(s: any) {
  const agents = s.agents || [];
  const range = state.agentRange;
  const seg = `<span class="seg">${[1, 6, 24, 0].map((h) => `<button type="button" data-range="${h}" aria-pressed="${h === range}">${h === 0 ? 'tout' : `${h} h`}</button>`).join('')}</span>`;
  const now = Date.now();
  const first = Math.min(...(s.timeline || []).map((e: any) => new Date(e.at).getTime()), now - 3600 * 1000);
  const from = range ? now - range * 3600 * 1000 : first - Math.max(60000, (now - first) * 0.02);
  const events = (s.timeline || []).filter((e: any) => new Date(e.at).getTime() >= from);
  const activeOf = (a: any) => a.open.length || now - new Date(a.last).getTime() < 3600 * 1000;
  const active = agents.filter(activeOf);
  const idle = agents.filter((a: any) => !activeOf(a));
  const listed = state.agentsAll ? [...active, ...idle] : active;
  const lanes = [...new Set(listed.map((a: any) => a.agent))].filter((a) => events.some((e: any) => e.agent === a)) as string[];
  const width = Math.max(320, (byId('main').clientWidth || 900) - 26);
  const longest = Math.max(0, ...listed.map((a: any) => agentName(a.agent).length));
  const labelW = width < 560 ? 0 : Math.min(Math.round(width * 0.42), Math.max(140, Math.ceil(longest * 6.4) + 16));
  const laneH = width < 560 ? 38 : 26;
  const top = 8;
  const plotW = width - labelW - 8;
  const height = top + lanes.length * laneH + 24;
  const x = (t: any) => labelW + ((new Date(t).getTime() - from) / (now - from)) * plotW;
  let svg = '';
  const ticks = 6;
  for (let i = 0; i <= ticks; i++) {
    const t = from + ((now - from) * i) / ticks;
    const xx = labelW + (plotW * i) / ticks;
    svg += `<line class="grid" x1="${xx}" x2="${xx}" y1="${top}" y2="${height - 20}"/><text x="${xx}" y="${height - 6}" text-anchor="${i === 0 ? 'start' : i === ticks ? 'end' : 'middle'}">${esc(now - from > 24 * 3600 * 1000 ? new Date(t).toLocaleDateString('fr-FR', { day: 'numeric', month: 'short' }) : new Date(t).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' }))}</text>`;
  }
  lanes.forEach((a, i) => {
    const y = top + i * laneH;
    const mid = width < 560 ? y + 26 : y + laneH / 2;
    svg += `<line class="axis" x1="${labelW}" x2="${width - 8}" y1="${mid}" y2="${mid}"/>`;
    svg += width < 560 ? `<text data-card="agent|${esc(a)}" class="lane-name" x="0" y="${y + 11}">${esc(agentName(a))}</text>` : `<text data-card="agent|${esc(a)}" class="lane-name" x="0" y="${mid + 4}">${esc(agentName(a))}</text>`;
    for (const e of events.filter((e: any) => e.agent === a)) {
      const [label, color] = EVENT[e.kind] || [e.kind, 'var(--ink-3)'];
      const xx = x(e.at).toFixed(1);
      if (e.kind === 'replay-started') svg += `<rect data-tip="${esc(agentName(a))}, ${label}, ${time(e.at)}" x="${(x(e.at) - 1.5).toFixed(1)}" y="${mid - 8}" width="3" height="16" fill="${color}"></rect>`;
      else if (e.kind === 'proposal') svg += `<path data-tip="${esc(agentName(a))}, ${label}, ${time(e.at)}" d="M${xx} ${mid - 7} L${(x(e.at) + 7).toFixed(1)} ${mid} L${xx} ${mid + 7} L${(x(e.at) - 7).toFixed(1)} ${mid} Z" fill="${color}"></path>`;
      else if (e.kind === 'action') svg += `<rect data-tip="${esc(agentName(a))}, ${label}, ${time(e.at)}" x="${xx}" y="${mid - 4}" width="2" height="8" fill="${color}"></rect>`;
      else if (e.kind === 'feedback') svg += `<circle data-tip="${esc(agentName(a))}, ${label}, ${time(e.at)}" cx="${xx}" cy="${mid}" r="4" fill="var(--surface)" stroke="${color}" stroke-width="1.5"></circle>`;
      else svg += `<rect data-tip="${esc(agentName(a))}, ${label}, ${time(e.at)}" x="${(x(e.at) - 4).toFixed(1)}" y="${mid - 5}" width="8" height="10" rx="1" fill="${color}"></rect>`;
    }
  });
  const shape = (k: any, c: any) => (k === 'feedback' ? `border:1.5px solid ${c};background:var(--surface);border-radius:50%` : k === 'proposal' ? `background:${c};transform:rotate(45deg) scale(.8)` : k === 'replay-started' ? `background:${c};width:3px;height:12px` : k === 'action' ? `background:${c};width:2px;height:9px` : `background:${c}`);
  const legend = `<div class="legend">${Object.entries(EVENT).map(([k, [l, c]]) => `<span><i style="${shape(k, c)}"></i>${l}</span>`).join('')}</div>`;
  const chart = lanes.length ? `<div class="chart"><svg viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" role="img" aria-label="Activité des agents dans le temps">${svg}</svg>${legend}</div>` : empty('Aucune activité sur cette période', '');
  const fold = idle.length
    ? `<button type="button" class="btn fold-btn" data-agents-all aria-expanded="${state.agentsAll}"><svg viewBox="0 0 20 20" aria-hidden="true">${ICON[state.agentsAll ? 'foldOpen' : 'fold']}</svg><span>${plural(idle.length, 'agent inactif', 'agents inactifs')}</span></button>`
    : '';
  const table = agents.length
    ? `<div class="table-wrap"><table class="stack"><thead><tr><th>Agent</th><th>Projet</th><th>Session ouverte</th><th class="n">Sessions</th><th class="n">Actions</th><th class="n">Propositions</th><th class="n">Rejeux demandés</th><th class="n">Décisions</th><th class="n">Retours</th><th>Dernière activité</th></tr></thead><tbody>
      ${listed.map((a: any) => `<tr class="${activeOf(a) ? '' : 'idle'}"><td class="mono lead title">${agentHtml(a.agent)}</td><td class="lead" data-label="projet">${(a.projects || []).map((p: string) => `<span class="proj">${esc(p)}</span>`).join(' ') || '<span class="faint">aucun</span>'}</td><td class="lead" data-label="session ouverte">${a.open.length ? a.open.map((o: any) => `${`<span class="mono">${esc(o.journey)}</span>`} <span class="faint">${plural(o.steps, 'pas', 'pas')}, depuis ${time(o.startedAt)}</span>`).join('<br>') : '<span class="faint">aucune</span>'}</td><td class="n ${a.sessions ? '' : 'zero'}" data-label="sessions">${a.sessions}</td><td class="n ${a.actions ? '' : 'zero'}" data-label="actions">${a.actions}</td><td class="n ${a.proposals ? '' : 'zero'}" data-label="propositions">${a.proposals}</td><td class="n ${a.replays ? '' : 'zero'}" data-label="rejeux demandés">${a.replays}</td><td class="n ${a.decisions ? '' : 'zero'}" data-label="décisions">${a.decisions}</td><td class="n ${a.feedback ? '' : 'zero'}" data-label="retours">${a.feedback}</td><td class="time" data-label="dernière activité">${time(a.last)}</td></tr>`).join('')}
      </tbody></table></div>`
    : empty('Aucune activité d\'agent', '');
  return `<div class="view-head"><h1>Agents</h1></div><div class="filters">${seg}${fold}</div>${chart}<h2>Par agent<span class="faint num">${plural(active.length, 'actif', 'actifs')}</span></h2>${listed.length ? table : '<div class="faint">aucun agent actif</div>'}`;
}

/* Retours */

const FB_STATUS: Record<string, [string, string]> = { ouvert: ['ouvert', 'blue'], corrigé: ['corrigé', 'green'], 'non retenu': ['non retenu', ''] };
const FB_FILTERS: [string, string][] = [['ouvert', 'ouverts'], ['corrigé', 'corrigés'], ['non retenu', 'non retenus'], ['utile', 'utiles'], ['', 'tous']];
const fbStatusOf = (f: any) => (f.nature === 'utile' ? 'utile' : f.status || 'ouvert');

function feedbackChart(all: any[]) {
  const settled = all.filter((f) => f.nature !== 'utile');
  if (!settled.length) return '';
  const events: { t: number; open: number; fixed: number }[] = [];
  for (const f of settled) {
    events.push({ t: new Date(f.at).getTime(), open: 1, fixed: 0 });
    if (f.status === 'corrigé' && f.settled_at) events.push({ t: new Date(f.settled_at).getTime(), open: -1, fixed: 1 });
    else if (f.status === 'non retenu' && f.settled_at) events.push({ t: new Date(f.settled_at).getTime(), open: -1, fixed: 0 });
  }
  events.sort((a, b) => a.t - b.t);
  const now = Date.now();
  const t0 = events[0].t;
  const t1 = Math.max(now, t0 + 3600 * 1000);
  const width = Math.max(320, (byId('main').clientWidth || 900) - 26);
  const height = 190;
  const left = 34;
  const bottom = 22;
  const plotW = width - left - 8;
  const plotH = height - bottom - 10;
  let open = 0;
  let fixed = 0;
  const openPts: [number, number][] = [[t0, 0]];
  const fixedPts: [number, number][] = [[t0, 0]];
  let peak = 1;
  for (const e of events) {
    openPts.push([e.t, open]);
    fixedPts.push([e.t, fixed]);
    open += e.open;
    fixed += e.fixed;
    openPts.push([e.t, open]);
    fixedPts.push([e.t, fixed]);
    peak = Math.max(peak, open, fixed);
  }
  openPts.push([t1, open]);
  fixedPts.push([t1, fixed]);
  const top = Math.max(5, Math.ceil(peak / 5) * 5);
  const x = (t: number) => left + ((t - t0) / (t1 - t0)) * plotW;
  const y = (v: number) => 10 + plotH - (v / top) * plotH;
  let svg = '';
  for (let i = 0; i <= 5; i++) {
    const v = (top * i) / 5;
    svg += `<line class="grid" x1="${left}" x2="${width - 8}" y1="${y(v)}" y2="${y(v)}"/><text x="${left - 6}" y="${y(v) + 4}" text-anchor="end">${nf.format(v)}</text>`;
  }
  const days = t1 - t0 > 24 * 3600 * 1000;
  for (let i = 0; i <= 4; i++) {
    const t = t0 + ((t1 - t0) * i) / 4;
    const label = days ? new Date(t).toLocaleDateString('fr-FR', { day: 'numeric', month: 'short' }) : new Date(t).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' });
    svg += `<text x="${left + (plotW * i) / 4}" y="${height - 5}" text-anchor="${i === 0 ? 'start' : i === 4 ? 'end' : 'middle'}">${esc(label)}</text>`;
  }
  const path = (pts: [number, number][]) => pts.map(([t, v], i) => `${i ? 'L' : 'M'}${x(t).toFixed(1)} ${y(v).toFixed(1)}`).join(' ');
  svg += `<path d="${path(fixedPts)}" fill="none" stroke="var(--green)" stroke-width="2"/>`;
  svg += `<path d="${path(openPts)}" fill="none" stroke="var(--red)" stroke-width="2"/>`;
  svg += `<text x="${(width - 10).toFixed(1)}" y="${(y(open) - 6).toFixed(1)}" text-anchor="end" style="fill:var(--red)">${open}</text>`;
  svg += `<text x="${(width - 10).toFixed(1)}" y="${(y(fixed) - 6).toFixed(1)}" text-anchor="end" style="fill:var(--green)">${fixed}</text>`;
  const legend = `<div class="legend"><span><i style="background:var(--red)"></i>ouverts</span><span><i style="background:var(--green)"></i>corrigés, en cumul</span></div>`;
  return `<div class="chart"><svg viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" role="img" aria-label="Retours ouverts et corrigés dans le temps">${svg}</svg>${legend}</div>`;
}

function feedbackNewForm() {
  if (!state.open.has('fb-new')) return '';
  const d = state.fbNew;
  const name = readName();
  const busy = state.busy.has(-1);
  const err = state.formErrors.get(-1);
  const can = !busy && name.trim() && d.text.trim() && d.nature;
  return `<form class="form fb-form" autocomplete="off">
      <div class="field"><span class="field-label">Nature</span>${choice({ id: 'fb-new-nature', label: 'Nature', value: d.nature, options: [{ value: '', label: 'à choisir' }, ...NATURES.map((n) => ({ value: n, label: n }))], onPick: (v) => { state.fbNew.nature = v; refreshButtons(); } })}
        <label for="fb-new-by">Nom</label><input id="fb-new-by" name="by" data-name value="${esc(name)}" maxlength="120"></div>
      <div class="field"><label for="fb-new-text">Retour</label><textarea id="fb-new-text" data-fb-text maxlength="4000">${esc(d.text)}</textarea></div>
      <div class="actions"><button type="button" class="btn primary" data-fb-send ${can ? '' : 'disabled'}>Déposer</button>${err ? `<span class="form-error">${esc(err)}</span>` : ''}</div>
    </form>`;
}

function feedbackRow(f: any) {
  const status = fbStatusOf(f);
  const [label, color] = FB_STATUS[status] || [status, 'green'];
  const settle =
    status === 'corrigé'
      ? `<span class="mono" data-tip="${esc(f.fix_commit)}">${esc(String(f.fix_commit || '').slice(0, 7))}</span>`
      : '';
  const history = (f.history || []) as { at: string; by: string; status: string; commit: string | null; reason: string | null }[];
  const historyHtml = history.length
    ? `<div class="fb-history" aria-label="Suites">${history
        .map((h) => {
          const [l, c] = FB_STATUS[h.status] || [h.status, ''];
          return `<div class="fb-step"><span class="faint">suite</span>${tag(h.status === 'ouvert' ? 'rouvert' : l, h.status === 'ouvert' ? 'blue' : c)}${h.commit ? `<span class="mono" data-tip="${esc(h.commit)}">${esc(h.commit.slice(0, 7))}</span>` : ''}<span><span class="faint">consignée par</span> ${esc(h.by)}</span><span class="faint num">${time(h.at)}</span>${h.reason ? `<span class="fb-step-reason">${esc(h.reason)}</span>` : ''}</div>`;
        })
        .join('')}</div>`
    : '';
  const key = `fb-${f.id}`;
  const open = state.open.has(key) || (route().view === 'retours' && route().obj === String(f.id));
  let form = '';
  if (open && status !== 'utile') {
    const reason = state.fbReasons.get(f.id) || '';
    const name = readName();
    const busy = state.busy.has(f.id);
    const err = state.formErrors.get(f.id);
    form = `<form class="form fb-form fb-settle" autocomplete="off">
        <div class="field"><label for="fb-by-${f.id}">Nom</label><input id="fb-by-${f.id}" name="by" data-name value="${esc(name)}" maxlength="120"></div>
        ${status === 'ouvert' ? `<div class="field"><label for="fb-reason-${f.id}">Raison</label><textarea id="fb-reason-${f.id}" data-fb-reason="${f.id}" maxlength="4000">${esc(reason)}</textarea></div>` : '<div></div>'}
        <div class="actions">${
          status === 'ouvert'
            ? `<button type="button" class="btn" data-fb-settle="non retenu" data-id="${f.id}" ${!busy && name.trim() && reason.trim() ? '' : 'disabled'}>Non retenu</button>`
            : `<button type="button" class="btn" data-fb-settle="ouvert" data-id="${f.id}" ${!busy && name.trim() ? '' : 'disabled'}>Rouvrir</button>`
        }${err ? `<span class="form-error">${esc(err)}</span>` : ''}</div>
      </form>`;
  }
  return `<div class="feedback ${open ? 'open' : ''}" id="feedback-${f.id}"><div class="fb-head" role="button" tabindex="0" aria-expanded="${open}" data-go="${esc(href('retours', open ? '' : String(f.id)))}"><div class="row-time">${time(f.at)}</div>
    <div class="feedback-meta"><b class="num">Retour ${f.id}</b><span class="tag nature-${f.nature}">${esc(f.nature)}</span>${status === 'utile' ? '' : tag(label, color)}${settle}${projCol(f.project)}${agentHtml(f.agent)}${f.source === 'humain' ? tag('humain') : ''}${f.about ? `<span class="muted">${esc(f.about)}</span>` : ''}${f.delay_ms ? `<span class="faint num">${dur(f.delay_ms)}</span>` : ''}</div>
    <div class="feedback-text">${esc(f.text)}${historyHtml}</div></div>${form ? `<div class="fb-form-wrap">${form}</div>` : ''}</div>`;
}

function viewRetours(s: any) {
  const all = s.feedback || [];
  const count = (st: string) => all.filter((f: any) => fbStatusOf(f) === st).length;
  const counts: Record<string, number> = { ouvert: count('ouvert'), corrigé: count('corrigé'), 'non retenu': count('non retenu'), utile: count('utile'), '': all.length };
  const agents = [...new Set(all.map((f: any) => f.agent))].sort();
  const list = all.filter(
    (f: any) => (!state.feedbackStatus || fbStatusOf(f) === state.feedbackStatus) && (!state.feedbackNature || f.nature === state.feedbackNature) && (!state.feedbackAgent || f.agent === state.feedbackAgent),
  );
  const figures = `<div class="figures">
    <div class="figure"><div class="figure-value num ${counts.ouvert ? 'red' : 'green'}">${counts.ouvert}</div><div class="figure-name">ouverts</div></div>
    <div class="figure"><div class="figure-value num">${counts['corrigé']}</div><div class="figure-name">corrigés</div></div>
    <div class="figure"><div class="figure-value num">${counts['non retenu']}</div><div class="figure-name">non retenus</div></div>
    <div class="figure"><div class="figure-value num">${counts.utile}</div><div class="figure-name">utiles</div></div>
  </div>`;
  const byNature = `<div class="table-wrap"><table><thead><tr><th class="sticky">Nature</th><th class="n">ouverts</th><th class="n">corrigés</th><th class="n">non retenus</th><th class="n">total</th></tr></thead><tbody>
    ${NATURES.map((n) => {
      const of = all.filter((f: any) => f.nature === n);
      const k = (st: string) => of.filter((f: any) => fbStatusOf(f) === st).length;
      const cell = (v: number, cls = '') => `<td class="n ${v ? cls : 'zero'}">${n === 'utile' && cls !== 'total' ? '' : v}</td>`;
      return `<tr><td class="sticky"><span class="tag nature-${n}">${n}</span></td>${cell(k('ouvert'), 'red-text')}${cell(k('corrigé'))}${cell(k('non retenu'))}<td class="n"><b>${of.length}</b></td></tr>`;
    }).join('')}
    </tbody></table></div>`;
  const matrix = agents.length
    ? `<div class="table-wrap"><table><thead><tr><th class="sticky">Agent</th>${NATURES.map((n) => `<th class="n">${n}</th>`).join('')}<th class="n">ouverts</th><th class="n">total</th></tr></thead><tbody>
      ${agents.map((a) => `<tr><td class="mono sticky">${agentHtml(a)}</td>${NATURES.map((n) => {
        const k = all.filter((f: any) => f.agent === a && f.nature === n).length;
        return `<td class="n ${k ? '' : 'zero'}">${k}</td>`;
      }).join('')}<td class="n ${all.some((f: any) => f.agent === a && fbStatusOf(f) === 'ouvert') ? 'red-text' : 'zero'}">${all.filter((f: any) => f.agent === a && fbStatusOf(f) === 'ouvert').length}</td><td class="n"><b>${all.filter((f: any) => f.agent === a).length}</b></td></tr>`).join('')}
      </tbody></table></div>`
    : '';
  const statusSeg = `<span class="seg" role="group" aria-label="État">${FB_FILTERS.map(([v, l]) => `<button type="button" data-fb-status="${v}" aria-pressed="${state.feedbackStatus === v}">${l} ${counts[v]}</button>`).join('')}</span>`;
  const natureSel = choice({
    id: 'fb-nature',
    label: 'Nature',
    value: state.feedbackNature,
    options: [{ value: '', label: 'toutes natures', count: all.length }, ...NATURES.map((n) => ({ value: n, label: n, count: all.filter((f: any) => f.nature === n).length }))],
    onPick: (v) => {
      state.feedbackNature = v;
      render();
    },
  });
  const sel = choice({
    id: 'fb-agent',
    label: 'Auteur',
    value: state.feedbackAgent,
    options: [{ value: '', label: 'tous auteurs', count: all.length }, ...agents.map((a: any) => ({ value: a, label: agentName(a), count: all.filter((f: any) => f.agent === a).length }))],
    onPick: (v) => {
      state.feedbackAgent = v;
      render();
    },
  });
  const rows = list.map(feedbackRow).join('');
  const newOpen = state.open.has('fb-new');
  return `<div class="view-head"><h1>Retours</h1></div><div class="filters"><button type="button" class="btn" data-toggle="fb-new" aria-expanded="${newOpen}">Nouveau retour</button></div>
    ${feedbackNewForm() ? `<div class="list fb-new">${feedbackNewForm()}</div>` : ''}
    ${figures}
    <h2>Dans le temps</h2>${feedbackChart(all) || empty('Aucun retour à suivre', '')}
    <h2>Par nature</h2>${byNature}
    <h2>Retours</h2><div class="filters">${statusSeg}${natureSel}${sel}</div>${rows ? `<div class="list">${rows}</div>` : empty('Aucun retour', '')}
    ${matrix ? `<h2>Par auteur</h2>${matrix}` : ''}`;
}

async function sendFeedback() {
  const d = state.fbNew;
  state.busy.add(-1);
  state.formErrors.delete(-1);
  render();
  try {
    const res = await fetch('/api/feedback', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ nature: d.nature, text: d.text.trim(), by: readName().trim(), project: chosen() || undefined }) });
    const body = await res.json();
    if (!res.ok) state.formErrors.set(-1, res.status >= 500 ? 'Base du banc injoignable : retour non enregistré.' : body.error || 'Retour refusé.');
    else {
      state.fbNew = { nature: '', text: '' };
      state.open.delete('fb-new');
      state.feedbackStatus = d.nature === 'utile' ? 'utile' : 'ouvert';
    }
  } catch {
    state.formErrors.set(-1, 'Écran de suivi injoignable : retour non transmis.');
  } finally {
    state.busy.delete(-1);
    state.rendered = '';
    render();
  }
}

async function settleFeedback(id: number, status: string) {
  state.busy.add(id);
  state.formErrors.delete(id);
  render();
  try {
    const res = await fetch(`/api/feedback/${id}/follow-up`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ status, reason: (state.fbReasons.get(id) || '').trim(), by: readName().trim() }),
    });
    const body = await res.json();
    if (!res.ok) state.formErrors.set(id, res.status >= 500 ? 'Base du banc injoignable : suite non enregistrée.' : body.error || 'Suite refusée.');
    else {
      state.fbReasons.delete(id);
      state.open.delete(`fb-${id}`);
    }
  } catch {
    state.formErrors.set(id, 'Écran de suivi injoignable : suite non transmise.');
  } finally {
    state.busy.delete(id);
    state.rendered = '';
    render();
  }
}

/* Délais */

function median(xs: any) {
  const v = xs.filter((x: any) => x !== null && x !== undefined).sort((a: any, b: any) => a - b);
  if (!v.length) return null;
  const m = Math.floor(v.length / 2);
  return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2;
}
function quantile(xs: any, q: any) {
  const v = xs.filter((x: any) => x !== null && x !== undefined).sort((a: any, b: any) => a - b);
  if (!v.length) return null;
  return v[Math.min(v.length - 1, Math.ceil(q * v.length) - 1)];
}

/* Direct */

const thread = createThread({ esc, dur, tag, short, onChange: () => render() });
const live = createLive({
  esc,
  time,
  dur,
  tag,
  plural,
  thread,
  defects: (list: Defect[]) => defectsHtml(list, { esc, tag }),
  kindOf: (project, journey, http) => journeyKind(project, journey, http),
  agent: agentName,
  onChange: () => render(),
});

function viewDirect(s: any) {
  const ls = liveStatus();
  const bench = probeState(ls.probes.bench);
  const counts: Record<string, number> = {};
  for (const j of s.journeys || []) counts[j.kind] = (counts[j.kind] || 0) + 1;
  live.pin(route().obj);
  return live.html({
    benchDown: bench && bench !== 'en marche' ? `banc ${bench}` : null,
    project: chosen() || null,
    named: allProjects(),
    kind: route().q.get('sorte') || '',
    filter: `<div class="filters">${kindFilter(counts)}</div>`,
    link: (key) => href('direct', key, null, route().q.toString()),
  });
}

/* Recherche générale */

const dotOf = (o: any) => `<span class="dot ${o === 'clean' ? 'ok' : deviant(o) ? 'bad' : o === null || o === undefined ? 'busy' : ''}"></span>`;
const icon = (name: string) => `<svg class="sr-ico" viewBox="0 0 20 20" aria-hidden="true">${ICON[name]}</svg>`;
const FILE_ICON = '<path d="M5 2.5h6.5L15 6v11.5H5z"/><path d="M11.5 2.5V6H15"/>';
const FN_ICON = '<path d="M7.2 16.5c1.8 0 2.3-1.6 2.8-6s1-6.5 2.9-6.5"/><path d="M6.8 9h6.4"/>';
const raw = (paths: string) => `<svg class="sr-ico" viewBox="0 0 20 20" aria-hidden="true">${paths}</svg>`;
const projDetail = (p: any, all: boolean) => (all && projectsOf(state.snap).length > 1 && p ? `<span class="mono">${esc(p)}</span>` : '');

function searchItems(all: boolean): SearchItem[] {
  const snap = state.snap;
  if (!snap || snap.error) return [];
  const p = all ? '' : chosen();
  const mine = (x: any) => !p || x.project === p;
  const items: SearchItem[] = [];
  const journeys = (snap.journeys || []).filter(mine);
  for (const j of journeys)
    items.push({ group: 'Parcours', glyph: kindGlyph(j.kind), title: j.name, detail: `${projDetail(j.project, all)}${j.lastRun ? `${dotOf(j.lastRun.outcome)}${esc(issueText(j.lastRun.outcome))}` : 'jamais rejoué'}`, href: href('parcours', j.name, p ? null : j.project || null), text: `${j.name} ${j.title || ''}` });
  const seen = new Set<number>();
  const runs: any[] = [];
  for (const j of journeys) for (const h of [...j.history].reverse()) runs.push({ ...h, journey: j.name, project: j.project });
  runs.sort((a, b) => b.id - a.id);
  for (const r of runs) {
    if (seen.has(r.id)) continue;
    seen.add(r.id);
    const c = changeOfRun(r.id);
    const target = c ? href('boucle', `changement-${c.id}`, p ? null : c.project) : r.trigger === 'agent' ? href('boucle', `rejeu-${r.id}`, p ? null : r.project, 'type=rejeux') : href('parcours', r.journey, p ? null : r.project);
    items.push({ group: 'Exécutions', glyph: dotOf(r.outcome), title: `Exécution ${r.id}`, detail: `${kindGlyph(journeyKind(r.project, r.journey))}<span class="mono">${esc(r.journey)}</span>${projDetail(r.project, all)}<span>${time(r.at)}</span>`, num: c ? `changement ${c.id}` : '', href: target, text: `${r.id} exécution ${r.journey}` });
  }
  for (const c of (snap.loop || []).filter((x: any) => x.type === 'change' && mine(x)))
    items.push({ group: 'Changements', glyph: icon('change'), title: `Changement ${c.id}`, detail: `${projDetail(c.project, all)}<span class="mono">${esc(c.files.map((f: any) => inProject(c.project, f.path)).join(', '))}</span><span>${time(c.at)}</span>`, href: href('boucle', `changement-${c.id}`, p ? null : c.project), text: `${c.id} changement ${c.files.map((f: any) => f.path).join(' ')}` });
  const tree = src.tree ? (all ? src.tree : scopedTree(src.tree)) : null;
  if (tree) {
    for (const f of tree.files) {
      const proj = f.p.split('/')[0];
      items.push({ group: 'Fichiers', glyph: raw(FILE_ICON), title: f.p.slice(f.p.lastIndexOf('/') + 1), detail: `<span class="mono">${esc(f.p.slice(0, f.p.lastIndexOf('/')))}</span>`, num: f.l ? `${sharePercent(f.e, f.l)} %` : '', href: covHref(f.p, p ? null : proj), text: f.p });
    }
    for (const fn of tree.functions || []) {
      const f = tree.files[fn[0]];
      if (!f) continue;
      const proj = f.p.split('/')[0];
      items.push({ group: 'Fonctions', glyph: raw(FN_ICON), title: String(fn[1]), detail: `<span class="mono">${esc(f.p.slice(f.p.lastIndexOf('/') + 1))}:${fn[2]}</span>`, num: fn[3] ? `${fn[4]} / ${fn[3]}` : '', href: `${covHref(f.p, p ? null : proj)}:${fn[2]}`, text: `${fn[1]} ${f.p}` });
    }
  }
  for (const a of snap.agents || []) items.push({ group: 'Agents', glyph: icon('agents'), title: agentName(a.agent), detail: `<span>${time(a.last)}</span>`, href: href('agents'), text: a.agent });
  for (const f of (snap.feedback || []).filter((x: any) => !p || !x.project || x.project === p))
    items.push({ group: 'Retours', glyph: icon('retours'), title: `Retour ${f.id}`, detail: `<span>${esc(f.nature)}</span><span class="sr-clip">${esc(String(f.text).slice(0, 90))}</span>`, num: fbStatusOf(f), href: href('retours', String(f.id)), text: `${f.id} retour ${f.text} ${f.agent}` });
  for (const v of views) items.push({ group: 'Rubriques', glyph: icon(v.id), title: v.name, href: href(v.id), text: v.name });
  return items;
}

const RECENT = 'ctb.recent';
function recentItems(): SearchItem[] {
  try {
    return JSON.parse(localStorage.getItem(RECENT) || '[]');
  } catch {
    return [];
  }
}
/** Objet ouvert par l'adresse, retenu pour la recherche sans texte. */
function remember(r: Route) {
  let item: SearchItem | null = null;
  const h = location.hash;
  if (r.view === 'parcours') item = { group: 'Parcours', glyph: kindGlyph(journeyKind(r.project, r.obj)), title: r.obj, href: h, text: r.obj };
  else if (r.view === 'boucle' && r.obj.startsWith('changement-')) item = { group: 'Changements', glyph: icon('change'), title: `Changement ${r.obj.slice(11)}`, href: h, text: r.obj };
  else if (r.view === 'boucle' && r.obj.startsWith('rejeu-')) item = { group: 'Exécutions', glyph: icon('boucle'), title: `Exécution ${r.obj.slice(6)}`, href: h, text: r.obj };
  else if (r.view === 'direct') item = { group: 'Exécutions', glyph: icon('direct'), title: `Exécution ${r.obj}`, href: h, text: r.obj };
  else if (r.view === 'couverture') item = { group: 'Fichiers', glyph: raw(FILE_ICON), title: covPath(r).split('/').pop() || r.obj, detail: `<span class="mono">${esc(covPath(r))}</span>`, href: h, text: r.obj };
  else if (r.view === 'retours') item = { group: 'Retours', glyph: icon('retours'), title: `Retour ${r.obj}`, href: h, text: r.obj };
  if (!item) return;
  const list = [item, ...recentItems().filter((x) => x.href !== item!.href)].slice(0, 8);
  try {
    localStorage.setItem(RECENT, JSON.stringify(list));
  } catch {}
}

createSearch({
  items: searchItems,
  recent: recentItems,
  project: () => (route().banc ? '' : chosen()),
  prepare: async () => {
    if (src.tree || !state.snap?.coverage?.key) return;
    try {
      const res = await fetch('/api/coverage/tree');
      if (res.ok) {
        src.tree = await res.json();
        src.treeKey = state.snap.coverage.key;
        getExplorer().setTree(scopedTree(src.tree));
      }
    } catch {}
  },
});
{
  const keys = document.getElementById('search-keys');
  if (keys && /Mac|iPhone|iPad/.test(navigator.platform)) keys.textContent = '⌘K';
}

/* Fiches d'information : une seule forme, ancrée à l'objet (ui.ts) ; le contenu vient d'ici. */

const TRIGGER: Record<string, string> = { change: 'changement', agent: 'demandé', session: 'enregistrement', rehearsal: 'essai' };
const issueText = (o: any) => (o === null || o === undefined ? 'en cours' : OUTCOME[o]?.[0] || o);

function journeyOf(project: string, name: string) {
  return (state.snap?.journeys || []).find((j: any) => j.name === name && (!project || !j.project || j.project === project));
}

function changeOfRun(run: number) {
  return (state.snap?.loop || []).find((x: any) => x.type === 'change' && x.runs.some((r: any) => r.run === run));
}

/** Couverture d'un fichier lue pour une fiche de fonction, gardée tant que la couverture ne change pas. */
const coverageFiles = new Map<string, any>();
function coverageOf(path: string) {
  const k = `${state.snap?.coverage?.key || ''}|${path}`;
  if (coverageFiles.has(k)) return coverageFiles.get(k);
  coverageFiles.set(k, null);
  fetch(`/api/coverage/file?path=${encodeURIComponent(path)}`)
    .then((r) => (r.ok ? r.json() : { current: { functions: [] } }))
    .catch(() => ({ current: { functions: [] } }))
    .then((d) => {
      coverageFiles.set(k, d);
      refreshCard();
    });
  return null;
}

/** Dernier parcours touché par un agent : session ouverte, rejeu demandé ou décision, le plus récent. */
function lastJourneyOf(agent: string) {
  const snap = state.snap;
  const seen: { at: number; journey: string }[] = [];
  for (const o of (snap?.bench?.sessions || []).filter((x: any) => x.agent === agent)) seen.push({ at: Date.now(), journey: o.journey });
  for (const x of (snap?.loop || []).filter((x: any) => x.type === 'replay' && x.by === agent)) seen.push({ at: new Date(x.at).getTime(), journey: x.journey });
  for (const d of (snap?.decisions || []).filter((x: any) => x.validated_by === agent || x.proposed_by === agent)) seen.push({ at: new Date(d.at).getTime(), journey: d.journey_name });
  return seen.sort((a, b) => b.at - a.at)[0] ?? null;
}

function cardFor(kind: string, key: string): Card | null {
  const s = state.snap;
  if (!s) return null;
  const parts = key.split('|');
  if (kind === 'parcours') {
    const [project, name] = parts;
    const j = journeyOf(project, name);
    if (!j) return null;
    const ref = j.references.find((r: any) => r.state === 'référence');
    const totals = Object.entries(j.counts as Record<string, number>)
      .filter(([, n]) => n)
      .map(([o, n]) => `${n} ${o === 'clean' ? (n > 1 ? 'propres' : 'propre') : o === 'deviations' ? 'en écart' : o === 'error' ? 'en erreur' : o === 'interrupted' ? (n > 1 ? 'interrompues' : 'interrompue') : issueText(o)}`)
      .join(', ');
    return {
      glyph: kindGlyph(j.kind),
      title: j.name,
      status: j.lastRun ? outcomeTag(j.lastRun.outcome) : tag('jamais rejoué'),
      rows: [
        ['Titre', esc(j.title || '')],
        ['Projet', projectsOf(s).length > 1 ? esc(j.project) : ''],
        ['Sorte', `${esc(kindName(j.kind))}, ${plural(j.steps || 0, 'pas', 'pas')}`],
        ['Référence', ref ? `n° ${ref.id}, ${esc(agentName(ref.validatedBy))}, ${time(ref.since)}` : esc(j.state)],
        ['Exécutions', esc(totals)],
        ['Dix dernières', j.history.length ? `<span class="strip sm">${j.history.slice(-10).map((r: any) => `<i class="${r.outcome ?? 'running'}"></i>`).join('')}</span>` : ''],
        ['Dernière', j.lastRun ? `n° ${j.lastRun.id}, ${time(j.lastRun.at)}` : ''],
      ],
      href: href('parcours', j.name, j.project && chosen() ? j.project : null),
    };
  }
  if (kind === 'run') {
    const [project, journey, idText] = parts;
    const id = Number(idText);
    const j = journeyOf(project, journey);
    const h = j?.history.find((x: any) => x.id === id);
    const c = changeOfRun(id);
    const cr = c?.runs.find((r: any) => r.run === id);
    const d = state.runs.get(id);
    if (!d) loadRun(id);
    const outcome = h ? h.outcome : cr ? cr.outcome : d?.run?.outcome;
    const g = d && !d.error ? d.groups : [];
    return {
      glyph: kindGlyph(journeyKind(project, journey)),
      title: journey,
      status: outcomeTag(outcome),
      rows: [
        ['Exécution', `n° ${id}${h ? `, ${time(h.at)}` : ''}`],
        ['Déclencheur', c ? `changement ${c.id}` : h ? esc(TRIGGER[h.trigger] || h.trigger) : ''],
        ['Agent', d?.run?.by ? esc(agentName(d.run.by)) : ''],
        ['Pas', d?.run?.steps ? String(d.run.steps) : ''],
        ['Durée', d?.run?.finishedAt ? esc(dur(new Date(d.run.finishedAt).getTime() - new Date(d.run.startedAt).getTime())) : d ? '' : '…'],
        ['Écarts', g.length ? `${plural(g.reduce((n: number, x: any) => n + x.ids.length, 0), 'écart', 'écarts')}, ${plural(g.length, 'groupe', 'groupes')}` : ''],
        ['Première', g.length ? esc(`${MEASURE[g[0].measure] || g[0].measure} ${KIND[g[0].kind] || g[0].kind}, pas ${g[0].steps[0]}`) : ''],
        ['Erreur', d?.run?.error ? esc(clean(d.run.error)) : cr?.error ? esc(clean(cr.error)) : ''],
      ],
      href: c ? href('boucle', `changement-${c.id}`, c.project && chosen() ? c.project : null) : href('parcours', journey),
    };
  }
  if (kind === 'exec') {
    const x = live.info(key);
    if (!x) return null;
    return {
      glyph: kindGlyph(x.kind),
      title: x.e.journey,
      status: x.outcome,
      rows: [
        ['Projet', projectsOf(s).length > 1 ? esc(x.e.project || '') : ''],
        ['Déclencheur', esc(x.trigger)],
        ['Agent', x.e.by ? esc(agentName(x.e.by)) : ''],
        ['Pas', `${x.step}${x.total ? ` sur ${x.total}` : ''}`],
        ['Action', esc(x.action)],
        ['Durée', esc(x.elapsed)],
      ],
      href: href('direct', x.key),
    };
  }
  if (kind === 'change' || kind === 'point') {
    const id = Number(parts[0]);
    const c = (s.loop || []).find((x: any) => x.type === 'change' && x.id === id);
    const d = (s.delays || []).find((x: any) => x.change === id);
    if (!c && !d) return null;
    const rec = c ? recovery(c) : null;
    return {
      glyph: svg('change'),
      title: `Changement ${id}`,
      status: c ? (c.appDown && !rec!.all ? tag('application en panne', 'red') : !c.responded ? tag('rejeu en cours', 'blue') : balance(c.runs, rec!)) : d.deviations ? tag('écarts', 'red') : okMark('propre'),
      rows: [
        ['Heure', time(c?.at ?? d.at)],
        ['Projet', projectsOf(s).length > 1 ? esc(c?.project ?? d.project) : ''],
        ['Fichiers', c ? c.files.map((f: any) => `<span class="mono">${esc(inProject(c.project, f.path))}</span>`).join(', ') : ''],
        ['Fonctions', c ? esc([...new Set(c.files.flatMap((f: any) => f.functions || []))].join(', ')) : ''],
        ['Délai', d || c?.responded ? esc(dur(d?.delayMs ?? c.delayMs)) : ''],
        ['Rejoués', d ? `${d.replayed}${d.interrupted ? ', interrompu' : ''}` : c ? String(c.runs.length) : ''],
        ['En écart', c ? c.runs.filter((r: any) => runBad(r.outcome)).map((r: any) => `<span class="mono">${esc(r.journey)}</span>`).join(', ') : ''],
        ['Non rejoués', c?.notReplayed?.length ? esc(c.notReplayed.join(', ')) : ''],
        ['Non exercé', c?.uncovered?.length ? plural(c.uncovered.length, 'fonction', 'fonctions') : ''],
      ],
      href: href('boucle', `changement-${id}`, (c?.project ?? d?.project) && chosen() ? c?.project ?? d.project : null),
    };
  }
  if (kind === 'fn') {
    const [file, fn, line] = parts;
    const by = (s.loop || []).filter((x: any) => x.type === 'change' && x.runs.some((r: any) => r.functions.some((f: any) => f.file === file && f.function === fn)));
    const data = src.data && src.data.path === file ? src.data : coverageOf(file);
    const own = data ? (data.current?.functions || []).find((f: any) => f.name === fn) : null;
    return {
      title: fn,
      rows: [
        ['Fichier', `<span class="mono">${esc(short(file))}${line ? `:${esc(line)}` : ''}</span>`],
        ['Exercée', own ? `${own.exercised} / ${own.lines} lignes` : data ? 'non mesurée' : '…'],
        ['Parcours', own?.journeys?.length ? esc(own.journeys.join(', ')) : ''],
        ['Désignée', by.length ? by.slice(0, 4).map((x: any) => `changement ${x.id}`).join(', ') + (by.length > 4 ? ` +${by.length - 4}` : '') : ''],
      ],
      href: covHref(file),
    };
  }
  if (kind === 'agent') {
    const a = (s.agents || []).find((x: any) => x.agent === key);
    if (!a) return { title: agentName(key), text: key };
    const open = (s.feedback || []).filter((f: any) => f.agent === key && fbStatusOf(f) === 'ouvert').length;
    return {
      title: agentName(a.agent),
      status: a.open.length ? tag('session ouverte', 'blue') : '',
      rows: [
        ['Nom', `<span class="mono">${esc(a.agent)}</span>`],
        ['Projets', esc((a.projects || []).join(', '))],
        ['Session', a.open.map((o: any) => `${esc(o.journey)}, ${plural(o.steps, 'pas', 'pas')}`).join(' ; ')],
        ['Activité', `${plural(a.proposals, 'proposition', 'propositions')}, ${plural(a.replays, 'rejeu', 'rejeux')}, ${plural(a.decisions, 'décision', 'décisions')}`],
        ['Dernier parcours', (() => {
          const l = lastJourneyOf(a.agent);
          return l ? `<span class="mono">${esc(l.journey)}</span>` : '';
        })()],
        ['Retours ouverts', open ? String(open) : ''],
        ['Dernière action', time(a.last)],
      ],
      href: href('agents'),
    };
  }
  if (kind === 'projet') {
    const p = projectsOf(s).find((x) => x.name === key);
    if (!p) return null;
    const st = probeState(liveStatus().probes.apps?.[p.name]);
    const own = (s.journeys || []).filter((j: any) => j.project === p.name);
    const cov = s.coverage?.byProject?.[p.name];
    const med = median((s.delays || []).filter((d: any) => d.project === p.name && !d.interrupted).map((d: any) => d.delayMs));
    return {
      title: p.name,
      status: st === 'en marche' ? okMark('en marche') : tag(FEMININE[st] || st || 'inconnue', 'red'),
      rows: [
        ['Adresse', `<span class="mono">${esc(p.url)}</span>`],
        ['Processus', p.app?.pid ? String(p.app.pid) : ''],
        ['Joignable', p.app?.since ? `depuis ${time(p.app.since)}` : ''],
        ['Parcours', KINDS.filter((k) => own.some((j: any) => j.kind === k)).map((k) => `${own.filter((j: any) => j.kind === k).length} ${esc(kindName(k))}`).join(', ')],
        ['Exercé', cov ? `${nf.format(cov.exercised)} / ${nf.format(cov.lines)} lignes, ${cov.functionsHit} / ${cov.functions} fonctions` : ''],
        ['Médiane', med === null ? '' : esc(dur(med))],
      ],
      href: href('synthese', '', p.name),
    };
  }
  if (kind === 'regle') {
    const r = ruleCard(key);
    if (!r) return null;
    return {
      title: r.title,
      rows: [
        ['Règle', `<span class="mono">${esc(r.rule)}</span>`],
        ['Largeurs', [...r.widths].sort((a, b) => a - b).map((w) => `${w} px`).join(', ')],
        ['Attendu', esc([...r.expected].join(' ; '))],
        ['Éléments', [...r.elements].slice(0, 4).map(([el, steps]) => `<span class="mono">${esc(el)}</span>${steps.length ? ` pas ${steps.join(', ')}` : ''}`).join('<br>')],
      ],
    };
  }
  return null;
}

/* Cycle de rendu */

function render() {
  computeAgentPrefix(state.snap);
  if (currentView() === 'direct' || currentView() === 'synthese') live.connect();
  else live.disconnect();
  live.setScope(chosen() || null, allProjects());
  renderBand();
  renderNav();
  const main = byId('main');
  const s = scoped(state.snap);
  let html;
  if (!s) html = state.connected ? '<div class="loading">chargement</div>' : empty('Écran de suivi injoignable', '');
  else if (s.error && !Array.isArray(s.loop)) {
    const b = probeState(s.probes?.base) || 'injoignable';
    html = empty((BASE[b] || `base ${b}`).replace(/^./, (c: any) => c.toUpperCase()), '');
  }
  else {
    const v = currentView();
    const common = v === 'agents' || v === 'retours';
    html = ({ synthese: viewSynthese, boucle: viewBoucle, direct: viewDirect, parcours: viewParcours, couverture: viewCouverture, agents: viewAgents, retours: viewRetours } as Record<string, (s: any) => string>)[v](common ? state.snap : s);
  }
  if (html === state.rendered) {
    if (currentView() === 'couverture' && explorer && !explorer.el.isConnected) mountExplorer();
    if (currentView() === 'couverture' && ed.host && !ed.host.isConnected) mountEditor();
    return;
  }
  const active = document.activeElement as HTMLInputElement | null;
  const activeId = active && active.id;
  const sel = active && 'selectionStart' in active ? [active.selectionStart, active.selectionEnd] : null;
  const scroll = window.scrollY;
  main.innerHTML = html;
  state.rendered = html;
  live.paint();
  if (currentView() === 'couverture') {
    mountExplorer();
    mountEditor();
  }
  if (activeId) {
    const el = byId(activeId) as HTMLInputElement | null;
    if (el) {
      el.focus({ preventScroll: true });
      if (sel && el.setSelectionRange) {
        try {
          el.setSelectionRange(sel[0], sel[1]);
        } catch {}
      }
    }
  }
  window.scrollTo(0, scroll);
  refreshCard();
  if (state.revealPending && state.snap && route().obj && revealObject(route())) state.revealPending = false;
}

let pageSeen: string | null = null;
let reloadPending = false;
function checkPageVersion(version: any) {
  if (!version) return;
  if (!pageSeen) pageSeen = version;
  if (version === pageSeen) return;
  reloadPending = true;
  const typing =
    [...state.drafts.values()].some((d) => d.reason?.trim()) ||
    state.fbNew.text.trim() ||
    [...state.fbReasons.values()].some((r: string) => r.trim()) ||
    document.activeElement?.matches?.('input, textarea');
  if (!typing) location.reload();
}

/* États de panne simulés pour les contrôles visuels : ?panne=banc|base|instance|liaison|perimee, sans arrêter aucun service. */
const SIMULATED: Record<string, string> = { banc: 'banc arrêté', base: 'base injoignable', instance: 'instance qui ne répond pas', liaison: 'liaison perdue', perimee: 'donnée périmée' };
const simulated = (() => {
  const v = new URLSearchParams(location.search).get('panne') || '';
  return SIMULATED[v] ? v : '';
})();

/* Pour la base injoignable et la donnée périmée, la donnée affichée reste celle du premier état reçu, et c'est son heure qui est annoncée. */
let simFrozenAt: string | null = null;

function simulate(kind: 'pulse' | 'snapshot', data: any) {
  if (!simulated || !data) return data;
  const probes = { ...(data.probes || {}) };
  if (simulated === 'banc') probes.bench = { process: 'arrêté', state: 'arrêté', checkedAt: data.now };
  if (simulated === 'instance') probes.apps = Object.fromEntries(Object.keys(probes.apps || {}).map((name, i) => [name, i ? probes.apps[name] : { process: 'ne répond pas', state: 'ne répond pas', checkedAt: data.now }]));
  if (simulated !== 'base' && simulated !== 'perimee') return { ...data, probes };
  if (kind === 'snapshot' && !simFrozenAt) {
    simFrozenAt = data.dataAt || data.now;
    return data;
  }
  if (!simFrozenAt) return { ...data, probes };
  if (simulated === 'base') probes.base = { state: 'injoignable', since: simFrozenAt, checkedAt: data.now };
  const frozen = { ...data, probes, dataAt: simFrozenAt };
  if (kind === 'pulse') return frozen;
  return { error: simulated === 'base' ? 'base injoignable' : 'base du banc non relue', now: data.now, dataAt: simFrozenAt, probes };
}

let source: any = null;
function connect() {
  if (source) source.close();
  const es = new EventSource('/api/events');
  source = es;
  es.addEventListener('pulse', (ev) => {
    if (simulated === 'liaison' && state.pulseAt) return;
    state.pulse = simulate('pulse', JSON.parse(ev.data));
    checkPageVersion(state.pulse.page);
    state.pulseAt = Date.now();
    state.connected = true;
    renderBand();
  });
  es.addEventListener('snapshot', (ev) => {
    if (simulated === 'liaison' && state.receivedAt) return;
    const snap = simulate('snapshot', JSON.parse(ev.data));
    checkPageVersion(snap.page);
    state.connected = true;
    state.receivedAt = Date.now();
    if (snap.error && state.snap) {
      state.snap = { ...state.snap, error: snap.error, probes: snap.probes || state.snap.probes, dataAt: snap.dataAt ?? state.snap.dataAt };
    } else state.snap = snap;
    if (!snap.error) {
      const outcomes = new Map();
      for (const x of snap.loop || []) {
        if (x.type === 'change') for (const r of x.runs) outcomes.set(r.run, r.outcome);
        if (x.type === 'replay') outcomes.set(x.id, x.outcome);
      }
      for (const [id, d] of state.runs) if (!d.error && outcomes.has(id) && d.run.outcome !== outcomes.get(id)) state.runs.delete(id);
      for (const [id, d] of state.runs) if (d.error) state.runs.delete(id);
      const key = coverageKey(snap);
      if (key && key !== src.key) {
        const first = !src.key;
        src.key = key;
        if (!first && src.path && currentView() === 'couverture') loadSource(true);
        else if (!first) src.data = null;
      }
    }
    render();
  });
  es.onopen = () => {
    state.connected = true;
    renderBand();
  };
  es.onerror = () => {
    state.connected = false;
    renderBand();
  };
}

document.addEventListener('click', (ev) => {
  const target = ev.target as HTMLElement;
  if (thread.click(target)) return;
  const pick = target.closest<HTMLElement>('[data-live-pick]');
  if (pick && currentView() === 'direct') {
    location.hash = href('direct', live.pickTarget(pick.dataset.livePick || ''), null, route().q.toString());
    return;
  }
  if (currentView() === 'direct' && live.click(target)) return;
  const go = target.closest<Element>('[data-go]') as HTMLElement | null;
  if (go && !target.closest('a')) {
    location.hash = go.dataset.go || '';
    return;
  }
  const loopType = target.closest<HTMLElement>('[data-loop-type]');
  if (loopType) {
    state.loopLimit = 40;
    setQuery({ type: loopType.dataset.loopType === 'changements' ? '' : loopType.dataset.loopType || '' });
    return;
  }
  const sorte = target.closest<HTMLElement>('[data-sorte]');
  if (sorte) {
    setQuery({ sorte: sorte.dataset.sorte || '' });
    return;
  }
  const voir = target.closest<HTMLElement>('[data-voir]');
  if (voir) {
    setQuery({ voir: voir.dataset.voir || '' });
    return;
  }
  if (target.closest('[data-agents-all]')) {
    state.agentsAll = !state.agentsAll;
    render();
    return;
  }
  if (target.closest('#topbar-project')) {
    setDrawer(true);
    return;
  }
  const srcLink = (ev.target as HTMLElement).closest<HTMLElement>('[data-source]');
  if (srcLink) {
    ev.preventDefault();
    const [path, line] = (srcLink.dataset.source || '').split('|');
    openSource(path, line);
    return;
  }
  const diffNav = (ev.target as HTMLElement).closest<HTMLElement>('[data-diff-nav]');
  if (diffNav) {
    showDiff(ed.diffIdx + Number(diffNav.dataset.diffNav));
    return;
  }
  if ((ev.target as HTMLElement).closest<HTMLElement>('[data-ex-toggle]')) {
    if (sectionNarrow()) src.exNarrow = !src.exNarrow;
    else {
      src.exWide = !src.exWide;
      saveSrc();
    }
    state.rendered = '';
    render();
    return;
  }
  const crumb = (ev.target as HTMLElement).closest<HTMLElement>('[data-crumb]');
  if (crumb) {
    if (sectionNarrow()) src.exNarrow = true;
    else src.exWide = true;
    state.rendered = '';
    render();
    explorer?.revealDir(crumb.dataset.crumb || '');
    return;
  }
  const modeBtn = (ev.target as HTMLElement).closest<HTMLElement>('[data-source-mode]');
  if (modeBtn) {
    if (modeBtn.dataset.sourceMode === 'différence' && src.mode !== 'différence') ed.jump = true;
    src.mode = modeBtn.dataset.sourceMode;
    state.rendered = '';
    render();
    return;
  }
  const t = (ev.target as HTMLElement).closest<HTMLElement>('[data-replay],[data-toggle],[data-decide],[data-range],[data-nature],[data-more],[data-fb-status],[data-fb-send],[data-fb-settle]');
  if (!t || (ev.target as HTMLElement).closest<HTMLElement>('a')) return;
  if (t.dataset.replay !== undefined) {
    if (!(t as HTMLButtonElement).disabled) requestReplay(t.dataset.project || '', t.dataset.replay);
  } else if (t.dataset.more !== undefined) {
    state.loopLimit += 40;
    render();
  } else if (t.dataset.toggle) {
    const k = t.dataset.toggle;
    if (state.open.has(k)) state.open.delete(k);
    else state.open.add(k);
    render();
  } else if (t.dataset.decide) {
    if (!(t as HTMLButtonElement).disabled) decide(Number(t.dataset.id), t.dataset.decide);
  } else if (t.dataset.range) {
    state.agentRange = Number(t.dataset.range);
    render();
  } else if (t.dataset.nature !== undefined) {
    state.feedbackNature = t.dataset.nature;
    render();
  } else if (t.dataset.fbStatus !== undefined) {
    state.feedbackStatus = t.dataset.fbStatus;
    render();
  } else if (t.dataset.fbSend !== undefined) {
    if (!(t as HTMLButtonElement).disabled) sendFeedback();
  } else if (t.dataset.fbSettle) {
    if (!(t as HTMLButtonElement).disabled) settleFeedback(Number(t.dataset.id), t.dataset.fbSettle);
  }
});
document.addEventListener('keydown', (ev) => {
  if (currentView() === 'couverture' && explorer && src.tree) {
    const typing = (ev.target as HTMLElement).matches?.('input, textarea, select, [contenteditable]') || (ev.target as HTMLElement).closest?.('.monaco-editor');
    if ((ev.key === 'p' && (ev.metaKey || ev.ctrlKey) && !ev.shiftKey) || (ev.key === '/' && !typing && !ev.metaKey && !ev.ctrlKey)) {
      ev.preventDefault();
      if (sectionNarrow() && !src.exNarrow) {
        src.exNarrow = true;
        state.rendered = '';
        render();
      } else if (!sectionNarrow() && !src.exWide) {
        src.exWide = true;
        saveSrc();
        state.rendered = '';
        render();
      }
      explorer.focusSearch();
      return;
    }
  }
  if ((ev.key === 'Enter' || ev.key === ' ') && (ev.target as HTMLElement).matches('[data-toggle],[data-live-pick],[data-live-step],[data-go]')) {
    ev.preventDefault();
    (ev.target as HTMLElement).click();
  }
});
document.addEventListener('input', (ev) => {
  const t = ev.target as HTMLInputElement;
  if (t.matches('[data-name]')) {
    writeName(t.value);
    for (const el of document.querySelectorAll<HTMLInputElement>('[data-name]')) if (el !== t) el.value = t.value;
    refreshButtons();
  } else if (t.matches('[data-fb-text]')) {
    state.fbNew.text = t.value;
    state.formErrors.delete(-1);
    refreshButtons();
  } else if (t.matches('[data-fb-reason]')) {
    const id = Number(t.dataset.fbReason);
    state.fbReasons.set(id, t.value);
    state.formErrors.delete(id);
    refreshButtons();
  } else if (t.matches('[data-reason]')) {
    const id = Number(t.dataset.reason);
    state.drafts.set(id, { reason: t.value });
    state.formErrors.delete(id);
    refreshButtons();
  }
});

function refreshButtons() {
  state.rendered = '';
  render();
}

let lastRoute = route();
window.addEventListener('hashchange', () => {
  hideCard();
  canonical();
  const r = route();
  const before = lastRoute;
  lastRoute = r;
  if (r.project !== before.project) {
    if (!r.banc)
      try {
        localStorage.setItem('ctb.project', r.project);
      } catch {}
    if (src.tree) getExplorer().setTree(scopedTree(src.tree));
  }
  if (r.view !== before.view) state.flash = null;
  if (r.view === 'couverture' && r.obj && (covPath(r) !== src.path || covLine(r))) openSource(covPath(r), covLine(r), { scroll: false, fromExplorer: true });
  if (r.obj) remember(r);
  state.rendered = '';
  render();
  if (r.view !== before.view || r.project !== before.project) {
    window.scrollTo(0, 0);
    if (r.q.has('ecart') && !revealObject(r)) state.revealPending = true;
  } else if (r.obj && !revealObject(r)) state.revealPending = true;
});

/** Objet ouvert par l'adresse, amené dans la vue : parcours, ligne de Boucle, carte de proposition. */
function revealObject(r: Route) {
  const named = r.view === 'boucle' ? Number(r.q.get('ecart')) || 0 : 0;
  const deviation = named ? document.getElementById(`ecart-${named}`) : null;
  if (deviation) {
    deviation.scrollIntoView({ block: 'center' });
    return true;
  }
  const id = r.view === 'parcours' ? `parcours-${r.obj}` : r.view === 'retours' ? `feedback-${r.obj}` : r.view === 'boucle' ? (r.obj.startsWith('carte-') ? `proposal-${r.obj.slice(6)}` : r.obj) : '';
  const el = id ? document.getElementById(id) : null;
  if (!el) return false;
  const top = el.getBoundingClientRect().top;
  if (top < 60 || top > window.innerHeight - 80) el.scrollIntoView({ block: 'start' });
  return !named || !el.querySelector('.loading');
}
let resizeTimer: ReturnType<typeof setTimeout> | undefined;
window.addEventListener('resize', () => {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => {
    state.rendered = '';
    render();
  }, 150);
});
setInterval(() => {
  followTheme();
  if (reloadPending) checkPageVersion(state.pulse?.page);
  renderBand();
  if (currentView() === 'direct' && live.running()) render();
  const heard = Math.max(state.pulseAt, state.receivedAt);
  if (source && (source.readyState === 2 || (heard && Date.now() - heard > 10000 && Date.now() - state.connectAt > 10000))) {
    state.connected = false;
    state.connectAt = Date.now();
    connect();
  }
}, 1000);

function followTheme() {
  if (!window.monaco || !ed.theme || ed.theme === themeName()) return;
  applyTheme(window.monaco);
  state.rendered = '';
  render();
}
matchMedia('(prefers-color-scheme: dark)').addEventListener('change', followTheme);
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && window.monaco) for (const editor of window.monaco.editor.getEditors()) editor.render(true);
});

initUi(cardFor);
canonical();
if (!route().banc)
  try {
    localStorage.setItem('ctb.project', route().project);
  } catch {}
initMenu();
initExplorerSplit();
render();
state.connectAt = Date.now();
connect();
window.ctbStarted = true;
try {
  sessionStorage.removeItem('ctb.retry');
} catch {}
