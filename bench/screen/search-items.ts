// Recherche générale : objets proposés par la page, objets ouverts récemment.
import { judgmentsOf } from './judged.ts';
import { sharePercent } from './explorer.ts';
import { kindGlyph } from './kind.ts';
import { type SearchItem } from './search.ts';
import { state } from './state.ts';
import { deviant, esc, issueText, time, icon } from './format.ts';
import { href, covHref, views, covPath, type Route } from './links.ts';
import { projectsOf, chosen, changeOfRun, journeyKind, inProject, scopedTree, agentName, fbStatusOf } from './scope.ts';
import { src } from './source.ts';

const dotOf = (o: any) => `<span class="dot ${o === 'clean' ? 'ok' : deviant(o) ? 'bad' : o === null || o === undefined ? 'busy' : ''}"></span>`;
const FILE_ICON = '<path d="M5 2.5h6.5L15 6v11.5H5z"/><path d="M11.5 2.5V6H15"/>';
const FN_ICON = '<path d="M7.2 16.5c1.8 0 2.3-1.6 2.8-6s1-6.5 2.9-6.5"/><path d="M6.8 9h6.4"/>';
const raw = (paths: string) => `<svg class="sr-ico" viewBox="0 0 20 20" aria-hidden="true">${paths}</svg>`;
const projDetail = (p: any, all: boolean) => (all && projectsOf(state.snap).length > 1 && p ? `<span class="mono">${esc(p)}</span>` : '');

export function searchItems(all: boolean): SearchItem[] {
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
  for (const g of judgmentsOf(p || null))
    items.push({ group: 'Jugements', glyph: icon('jugements'), title: `Jugement ${g.id}`, detail: `<span>${esc(g.status || g.verdict)}</span><span class="sr-clip">${esc(g.observation.slice(0, 90))}</span>`, href: href('jugements', String(g.id), g.project), text: `${g.id} ${g.observation}` });
  for (const v of views.filter((x) => x.group !== 'objet')) items.push({ group: 'Rubriques', glyph: icon(v.id), title: v.name, href: href(v.id), text: v.name });
  return items;
}

const RECENT = 'ctb.recent';
export function recentItems(): SearchItem[] {
  try {
    return JSON.parse(localStorage.getItem(RECENT) || '[]');
  } catch {
    return [];
  }
}
/** Objet ouvert par l'adresse, retenu pour la recherche sans texte. */
export function remember(r: Route) {
  let item: SearchItem | null = null;
  const h = location.hash;
  if (r.view === 'parcours') item = { group: 'Parcours', glyph: kindGlyph(journeyKind(r.project, r.obj)), title: r.obj, href: h, text: r.obj };
  else if (r.view === 'boucle' && r.obj.startsWith('changement-')) item = { group: 'Changements', glyph: icon('change'), title: `Changement ${r.obj.slice(11)}`, href: h, text: r.obj };
  else if (r.view === 'boucle' && r.obj.startsWith('rejeu-')) item = { group: 'Exécutions', glyph: icon('boucle'), title: `Exécution ${r.obj.slice(6)}`, href: h, text: r.obj };
  else if (r.view === 'direct') item = { group: 'Exécutions', glyph: icon('direct'), title: `Exécution ${r.obj}`, href: h, text: r.obj };
  else if (r.view === 'couverture') item = { group: 'Fichiers', glyph: raw(FILE_ICON), title: covPath(r).split('/').pop() || r.obj, detail: `<span class="mono">${esc(covPath(r))}</span>`, href: h, text: r.obj };
  else if (r.view === 'retours') item = { group: 'Retours', glyph: icon('retours'), title: `Retour ${r.obj}`, href: h, text: r.obj };
  else if (r.view === 'trace') item = { group: 'Exécutions', glyph: icon('trace'), title: r.obj.startsWith('parcours/') ? `Trace de ${r.obj.slice(9)}` : `Trace du rejeu ${r.obj}`, href: h.split('?')[0], text: r.obj };
  if (!item) return;
  const list = [item, ...recentItems().filter((x) => x.href !== item!.href)].slice(0, 8);
  try {
    localStorage.setItem(RECENT, JSON.stringify(list));
  } catch {}
}
