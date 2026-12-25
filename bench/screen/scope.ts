// Projet choisi et lectures de l'instantané : projets, parcours, agents, instances.
import { accountTag } from './kind.ts';
import { state } from './state.ts';
import { esc, severityTone, runBad, tag, reprise, okMark, deviant } from './format.ts';
import { route } from './links.ts';

export const projectsOf = (s: any): { name: string; label?: string; url: string; home?: string; app: any }[] => s?.projects || [];
/** Libellé d'un projet : celui que son contrat déclare, sinon son nom. */
export const projectLabel = (name: string): string => projectsOf(state.snap).find((p) => p.name === name)?.label || name;

/** Projet choisi, s'il est inscrit ; '' : tous. */
export const chosen = () => {
  const p = route().project;
  return projectsOf(state.snap).some((x) => x.name === p) ? p : '';
};
/** Projet dont les chemins s'écrivent sans son nom : le projet choisi, ou le seul inscrit. */
const scopeName = () => chosen() || (projectsOf(state.snap).length === 1 ? projectsOf(state.snap)[0].name : '');
/** Vue de tous les projets, quand il y en a plusieurs : chaque ligne nomme son projet. */
export const allProjects = () => !chosen() && projectsOf(state.snap).length > 1;
export const projTag = (name: any) => (allProjects() && name ? `<span class="proj">${esc(name)}</span>` : '');
/** Colonne projet des rubriques communes aux projets. */
export const projCol = (name: any) => (projectsOf(state.snap).length > 1 ? `<span class="proj">${esc(name || 'banc')}</span>` : '');
export const short = (p: any) => {
  const n = scopeName();
  return n && String(p).startsWith(n + '/') ? String(p).slice(n.length + 1) : String(p);
};
/** Chemin sans le nom de son projet, quand la ligne nomme déjà le projet. */
export const inProject = (project: any, p: any) => (project && String(p).startsWith(project + '/') ? String(p).slice(project.length + 1) : short(p));

/** Préfixe le plus partagé des noms d'agents (« continuous-test-bench- »), retiré à l'affichage ; le nom entier reste au survol. */
let agentPrefix = '';
export function computeAgentPrefix(s: any) {
  const counts = new Map<string, number>();
  for (const name of new Set<string>((s?.agents || []).map((a: any) => a.agent)))
    for (let i = name.indexOf('-'); i > 0 && i < name.length - 1; i = name.indexOf('-', i + 1)) counts.set(name.slice(0, i + 1), (counts.get(name.slice(0, i + 1)) || 0) + 1);
  const top = Math.max(0, ...counts.values());
  agentPrefix = top >= 2 ? [...counts].filter(([, n]) => n === top).map(([p]) => p).sort((a, b) => b.length - a.length)[0] : '';
}
export const agentName = (n: any) => {
  const name = String(n ?? '');
  return agentPrefix && name.startsWith(agentPrefix) && name.length > agentPrefix.length ? name.slice(agentPrefix.length) : name;
};
export const agentHtml = (n: any) => `<span class="agent" data-card="agent|${esc(n)}">${esc(agentName(n))}</span>`;

/** Sorte d'un parcours inscrit ; celle de ses pas pour un parcours inconnu. */
export function journeyKind(project: string | null, name: string, http = false) {
  return journeyOf(project ?? '', name)?.kind || (http ? 'http' : 'browser');
}
/** Étiquette du compte d'un parcours nommé : colonne account du parcours, sinon le nom. */
export const journeyAccount = (project: string | null | undefined, name: string) => accountTag(name, journeyOf(project ?? '', name)?.account);

/** Instantané réduit au projet choisi ; tel quel pour tous. */
export function scoped(s: any) {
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
    judgments: (s.judgments || []).filter(own),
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

/** Arbre de couverture réduit aux fichiers du projet choisi. */
export function scopedTree(tree: any) {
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

export const BASE: Record<string, any> = { injoignable: 'base injoignable', 'lecture trop lente': 'lecture de la base trop lente', 'lecture en erreur': 'lecture de la base en erreur' };
export const FEMININE: Record<string, any> = { 'en marche': 'en marche', 'ne répond pas': 'ne répond pas', arrêté: 'arrêtée' };
export const probeState = (p: any) => p?.state || p?.process || null;

export function liveStatus() {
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

/** Décompte unifié des anomalies d'un projet (ou de tous) : vrais échecs vs écarts à vérifier. */
export function projectIssues(project: string) {
  const list = (state.snap?.journeys || []).filter((j: any) => !project || j.project === project);
  const hard = list.filter((j: any) => j.lastRun?.outcome === 'failed' || j.lastRun?.outcome === 'error').length;
  const devs = list.filter((j: any) => j.lastRun?.outcome === 'deviations').length;
  return { hard, devs, total: hard + devs, tone: severityTone(hard, devs) };
}

/** Écarts d'un changement repris depuis : la dernière exécution de chacun de ses parcours en écart est propre et plus récente.
 « by » nomme le premier changement après lequel tous sont propres, ou un rejeu demandé. */
export function recovery(c: any): { all: boolean; journeys: Set<string>; label: string } {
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

/** Bilan d'un changement : « 13 propres » ou « 3 en écart sur 12 » ; gris quand ses écarts sont repris. */
export function balance(runs: any[], rec?: { all: boolean; label: string }) {
  const done = runs.filter((r) => r.outcome && r.outcome !== 'interrupted');
  const devs = done.filter((r) => r.outcome === 'deviations').length;
  const broken = done.filter((r) => r.outcome === 'failed' || r.outcome === 'error').length;
  const bad = devs + broken;
  if (!runs.length) return '';
  if (!done.length) return tag(runs.some((r) => !r.outcome) ? 'rejeu en cours' : 'interrompu', runs.some((r) => !r.outcome) ? 'blue' : '');
  if (bad && rec?.all) return reprise(rec.label);
  if (broken) return tag(`${broken} en échec${devs ? ` · ${devs} écart${devs > 1 ? 's' : ''}` : ''} sur ${done.length}`, 'red');
  if (devs) return tag(`${devs} en écart sur ${done.length}`, 'gap');
  return okMark(`${done.length} ${done.length > 1 ? 'conformes' : 'conforme'}`);
}

/** Parcours à surveiller : dernière issue en écart, sans référence, proposition en attente. */
export const watched = (j: any) => deviant(j.lastRun?.outcome) || j.state !== 'référence' || j.pending.length > 0;
export const fbStatusOf = (f: any) => (f.nature === 'utile' ? 'utile' : f.status || 'ouvert');

export function journeyOf(project: string, name: string) {
  return (state.snap?.journeys || []).find((j: any) => j.name === name && (!project || !j.project || j.project === project));
}

export function changeOfRun(run: number) {
  return (state.snap?.loop || []).find((x: any) => x.type === 'change' && x.runs.some((r: any) => r.run === run));
}
