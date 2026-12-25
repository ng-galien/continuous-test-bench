// Menu latéral : rubriques, projets, mode étendu ou gouttière, largeur réglable, tiroir aux petites largeurs.
import { state, render } from './state.ts';
import { byId, svg, severityTone, plural, esc, initials } from './format.ts';
import { route, traceOrigin, href, projectHref, views } from './links.ts';
import { scoped, projectsOf, chosen, projectIssues, probeState, liveStatus, projectLabel } from './scope.ts';
import { familiesOf, fixedText, openSummary } from './judged.ts';
import { live, currentRuns } from './components.ts';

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

export function setDrawer(open: any) {
  document.body.classList.toggle('drawer-open', open);
  renderMenuToggle();
}

export function initMenu() {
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
    if (ev.key === 'Escape') {
      setDrawer(false);
      live.setDrawer(false);
    }
  });
}

/** Rubriques d'un projet jugé sur critères : ses jugements et ses parcours d'abord, la couverture du code en dernier. */
const JUDGED_ORDER = ['synthese', 'jugements', 'parcours', 'direct', 'boucle', 'couverture'];

/** Projets sans groupe d'abord ; puis, pour chaque produit qui en regroupe plusieurs, ses projets à la suite, son libellé en tête du premier. */
function byProduct<P extends { name: string }>(list: P[]): { project: P; product: string }[] {
  const groups: { label: string; members: string[] }[] = (state.snap?.products || [])
    .map((p: { label: string; projects: string[] }) => ({ label: p.label, members: p.projects.filter((name) => list.some((x) => x.name === name)) }))
    .filter((g: { members: string[] }) => g.members.length > 1);
  const groupOf = (name: string) => groups.find((g) => g.members.includes(name));
  const placed = new Set<string>();
  const out: { project: P; product: string }[] = [];
  for (const project of [...list.filter((p) => !groupOf(p.name)), ...list.filter((p) => groupOf(p.name))]) {
    if (placed.has(project.name)) continue;
    const group = groupOf(project.name);
    const members = group ? list.filter((x) => group.members.includes(x.name)) : [project];
    members.forEach((member, i) => {
      placed.add(member.name);
      out.push({ project: member, product: group && i === 0 ? group.label : '' });
    });
  }
  return out;
}

export function renderNav() {
  const r = route();
  const current = r.view === 'trace' ? traceOrigin(r) : r.view;
  const s = scoped(state.snap);
  const pending = s?.pending?.length || 0;
  const uncovered = s?.coverage?.uncovered?.length || 0;
  const runningNow = currentRuns(s).length + (s?.bench?.sessions?.length || 0);
  const hardFails = (s?.journeys || []).filter((j: any) => j.lastRun?.outcome === 'failed' || j.lastRun?.outcome === 'error').length;
  const softDevs = (s?.journeys || []).filter((j: any) => j.lastRun?.outcome === 'deviations').length;
  const issueTotal = hardFails + softDevs;
  const issueTone = severityTone(hardFails, softDevs);
  const issueTip = [
    hardFails ? plural(hardFails, 'échec ou erreur', 'échecs ou erreurs') : '',
    softDevs ? plural(softDevs, 'écart à vérifier', 'écarts à vérifier') : '',
  ].filter(Boolean).join(' · ');
  const judged = openSummary(chosen() || null);
  const counts: Record<string, string> = {
    jugements: judged.open
      ? `<span class="count ${judged.worst?.severity === 'mineur' ? '' : 'red'}" data-tip="${esc(`${judged.text}, le plus grave : ${judged.worst?.severity || ''}${judged.fixed ? ` · ${fixedText(judged.fixed)}` : ''}`)}">${judged.open}</span>`
      : judged.fixed ? `<span class="count blue" data-tip="${esc(fixedText(judged.fixed))}">${judged.fixed}</span>` : '',
    direct: runningNow ? `<span class="count blue">${runningNow}</span>` : '',
    boucle: pending ? `<span class="count blue" data-tip="${plural(pending, 'proposition en attente', 'propositions en attente')}">${pending}</span>` : '',
    parcours: issueTotal ? `<span class="count ${issueTone}" data-tip="${esc(issueTip)}">${issueTotal}</span>` : '',
    couverture: uncovered ? `<span class="count red" data-tip="${plural(uncovered, 'fonction modifiée non couverte', 'fonctions modifiées non couvertes')}">${uncovered}</span>` : '',
  };
  const gutter = menu.mode === 'gouttière';
  const link = (v: any) => `<a href="${esc(href(v.id))}" ${v.id === current ? 'aria-current="page"' : ''} ${gutter ? `data-tip="${v.name}"` : ''}>${svg(v.id)}<span>${v.name}</span>${counts[v.id] || ''}</a>`;
  const list = projectsOf(state.snap);
  const pick = r.banc ? null : chosen();
  const grouped = byProduct(list).map(({ project, product }) => ({ name: project.name, label: project.label || project.name, named: Boolean(project.label), product }));
  const projectEntries = list.length > 1 ? [{ name: '', label: 'Vue multi-projets', named: true, product: '' }, ...grouped] : grouped;
  const projects =
    projectEntries.length
      ? `<div class="nav-projects" aria-label="Espace / Projet"><div class="nav-title">Espace / Projet</div>${projectEntries
          .map((p) => {
            const active = p.name === pick || (list.length === 1 && !r.banc);
            const iss = projectIssues(p.name);
            const tip = [
              iss.hard ? plural(iss.hard, 'échec ou erreur', 'échecs ou erreurs') : '',
              iss.devs ? plural(iss.devs, 'écart à vérifier', 'écarts à vérifier') : '',
            ].filter(Boolean).join(' · ');
            const st = p.name ? probeState(liveStatus().probes.apps?.[p.name]) : null;
            const dot = p.name ? `<span class="dot ${st === 'en marche' ? 'ok' : st ? 'bad' : 'hollow'}"></span>` : '';
            const ico = p.name ? `<span class="np-ico"><span class="np-init">${esc(initials(p.name))}</span>${dot}</span>` : `<span class="np-ico">${svg('tous')}</span>`;
            const right = `${iss.total ? `<span class="count ${iss.tone}" data-tip="${esc(tip)}">${iss.total}</span>` : ''}${active ? '<span class="np-check" aria-hidden="true">✓</span>' : ''}`;
            return `${p.product ? `<div class="np-group">${esc(p.product)}</div>` : ''}<a class="np" href="${esc(projectHref(p.name))}" ${active ? 'aria-current="true"' : ''} ${p.name ? `data-card="projet|${esc(p.name)}"` : 'data-tip="Vue multi-projets"'}>${ico}<span class="np-name ${p.named ? '' : 'mono'}">${esc(p.label)}</span><span class="np-right">${right}</span></a>`;
          })
          .join('')}</div>`
      : '';
  const activeScope = pick || (list.length === 1 ? list[0].name : '');
  const scopeTitle = activeScope ? `Suivi — ${projectLabel(activeScope)}` : 'Suivi global';
  const own = views.filter((v) => v.group === 'projet');
  const ordered = activeScope && familiesOf(activeScope).length ? [...own].sort((a, b) => JUDGED_ORDER.indexOf(a.id) - JUDGED_ORDER.indexOf(b.id)) : own;
  const html = `${projects}<div class="nav-group views"><div class="nav-title">${esc(scopeTitle)}</div>${ordered.map(link).join('')}</div><div class="nav-group banc"><div class="nav-title">Supervision du banc</div>${views.filter((v) => v.group === 'banc').map(link).join('')}</div>`;
  const nav = byId('nav');
  if (nav.innerHTML !== html) nav.innerHTML = html;
  const name = views.find((v) => v.id === r.view)!.name;
  const title = byId('topbar-title');
  if (title.textContent !== name) title.textContent = name;
  const pb = byId('topbar-project');
  const pt = list.length < 2 ? '' : r.banc ? '<span>Supervision</span>' : pick ? `<span class="np-init">${esc(initials(pick))}</span><span class="${projectLabel(pick) === pick ? 'mono' : ''}">${esc(projectLabel(pick))}</span>` : '<span>Vue multi-projets</span>';
  pb.hidden = !pt;
  if (pb.innerHTML !== pt) pb.innerHTML = pt;
}
