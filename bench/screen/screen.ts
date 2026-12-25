import { applyTheme, loadedMonaco, themeApplied, themeName } from './code-editor.ts';
import './theme.ts';
import './copy.ts';
import { initUi, refreshCard, hideCard } from './ui.ts';
import { createSearch } from './search.ts';
import { viewSynthese } from './view-synthese.ts';
import { viewDirect } from './view-direct.ts';
import { viewBoucle, decide } from './view-boucle.ts';
import { viewParcours, requestReplay } from './view-parcours.ts';
import { getExplorer, viewCouverture, explorer, mountExplorer, ed, mountEditor, coverageKey, loadSource, openSource, showDiff, jumpMiss, sectionNarrow, initExplorerSplit } from './view-couverture.ts';
import { viewJugements } from './view-jugements.ts';
import { viewTrace, mountTrace } from './view-trace.ts';
import { viewAgents } from './view-agents.ts';
import { viewRetours, sendFeedback, settleFeedback } from './view-retours.ts';
import { searchItems, recentItems, remember } from './search-items.ts';
import { cardFor } from './cards.ts';
import { renderNav, setDrawer, initMenu } from './menu.ts';
import { renderBand } from './band.ts';
import { state, render, writeName, refreshButtons, setRender } from './state.ts';
import { byId, empty } from './format.ts';
import { route, currentView, href, setQuery, canonical, covPath, covLine, type Route } from './links.ts';
import { chosen, scopedTree, computeAgentPrefix, allProjects, scoped, probeState, BASE } from './scope.ts';
import { src, saveSrc } from './source.ts';
import { simulated, simulate } from './outage.ts';
import { live, thread } from './components.ts';

declare global {
  interface Window {
    monaco: any;
    require: any;
    ctbStarted: boolean;
  }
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

/* Cycle de rendu */

function renderScreen() {
  computeAgentPrefix(state.snap);
  live.connect();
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
    html = ({ synthese: viewSynthese, boucle: viewBoucle, direct: viewDirect, parcours: viewParcours, jugements: viewJugements, couverture: viewCouverture, agents: viewAgents, retours: viewRetours, trace: viewTrace } as Record<string, (s: any) => string>)[v](common ? state.snap : s);
  }
  if (html === state.rendered) {
    if (currentView() === 'couverture' && explorer && !explorer.el.isConnected) mountExplorer();
    if (currentView() === 'couverture' && ed.host && !ed.host.isConnected) mountEditor();
    if (currentView() === 'trace') mountTrace();
    return;
  }
  const active = document.activeElement as HTMLInputElement | null;
  const activeId = active && active.id;
  const sel = active && 'selectionStart' in active ? [active.selectionStart, active.selectionEnd] : null;
  const scroll = window.scrollY;
  const SCROLL_SELS = ['.lv-steps .steps', '.lv-filmstrip', '.lv-drawer-list', '.jr-vsteps', '.jr-filmstrip', '.lv-traces', '.lv-thread'];
  const savedScrolls: [string, number, number][] = [];
  for (const sSel of SCROLL_SELS) {
    const box = main.querySelector<HTMLElement>(sSel);
    if (box && (box.scrollTop || box.scrollLeft)) savedScrolls.push([sSel, box.scrollTop, box.scrollLeft]);
  }
  main.innerHTML = html;
  state.rendered = html;
  for (const [sSel, top, left] of savedScrolls) {
    const box = main.querySelector<HTMLElement>(sSel);
    if (box) {
      box.scrollTop = top;
      box.scrollLeft = left;
    }
  }
  live.paint();
  if (currentView() === 'couverture') {
    mountExplorer();
    mountEditor();
  }
  if (currentView() === 'trace') mountTrace();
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
setRender(renderScreen);

let pageSeen: string | null = null;
let reloadPending = false;
function checkPageVersion(version: any) {
  if (!version || (import.meta as any).hot) return;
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
    live.setDrawer(false);
    location.hash = href('direct', live.pickTarget(pick.dataset.livePick || ''), null, route().q.toString());
    return;
  }
  if (currentView() === 'direct' && live.click(target)) return;
  const go = target.closest<Element>('[data-go]') as HTMLElement | null;
  if (go && !target.closest('a,button,[data-toggle]')) {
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
  const missNav = (ev.target as HTMLElement).closest<HTMLElement>('[data-miss-nav]');
  if (missNav) {
    jumpMiss(Number(missNav.dataset.missNav));
    return;
  }
  if ((ev.target as HTMLElement).closest<HTMLElement>('[data-miss-only]')) {
    src.missOnly = !src.missOnly;
    state.rendered = '';
    render();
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
  const scrollTo = target.closest<HTMLElement>('[data-scroll-to]');
  if (scrollTo) {
    const el = document.getElementById(scrollTo.dataset.scrollTo || '');
    el?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    return;
  }
  const vstep = target.closest<HTMLElement>('[data-vstep]');
  if (vstep) {
    const [journey, step] = (vstep.dataset.vstep || '').split('|');
    if (journey && step) {
      state.vsteps.set(journey, Number(step));
      render();
    }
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
  if ((ev.key === 'Enter' || ev.key === ' ') && (ev.target as HTMLElement).matches('[data-toggle],[data-live-pick],[data-live-step],[data-thread-step],[data-go]')) {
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

let lastRoute = route();
/** Position de défilement de chaque adresse quittée : le bouton Retour y ramène. */
const scrollOf = new Map<string, number>();
let lastHash = location.hash;
window.addEventListener('hashchange', () => {
  hideCard();
  canonical();
  const r = route();
  const before = lastRoute;
  lastRoute = r;
  scrollOf.set(lastHash.split('?')[0], window.scrollY);
  lastHash = location.hash;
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
    window.scrollTo(0, scrollOf.get(location.hash.split('?')[0]) ?? 0);
    if (r.q.has('ecart') && !revealObject(r)) state.revealPending = true;
  } else if (r.obj && !revealObject(r)) state.revealPending = true;
});

/** Objet ouvert par l'adresse, amené dans la vue : parcours, ligne de Boucle, carte de proposition. */
function revealObject(r: Route) {
  if (r.view === 'trace') return true;
  const named = r.view === 'boucle' ? Number(r.q.get('ecart')) || 0 : 0;
  const deviation = named ? document.getElementById(`ecart-${named}`) : null;
  if (deviation) {
    deviation.scrollIntoView({ block: 'center' });
    return true;
  }
  const id = r.view === 'parcours' ? `parcours-${r.obj}` : r.view === 'retours' ? `feedback-${r.obj}` : r.view === 'jugements' ? `jugement-${r.obj}` : r.view === 'boucle' ? (r.obj.startsWith('carte-') ? `proposal-${r.obj.slice(6)}` : r.obj) : '';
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
  if ((currentView() === 'direct' || currentView() === 'parcours') && live.running()) render();
  const heard = Math.max(state.pulseAt, state.receivedAt);
  if (source && (source.readyState === 2 || (heard && Date.now() - heard > 10000 && Date.now() - state.connectAt > 10000))) {
    state.connected = false;
    state.connectAt = Date.now();
    connect();
  }
}, 1000);

function followTheme() {
  const monaco = loadedMonaco();
  if (!monaco || !themeApplied() || themeApplied() === themeName()) return;
  applyTheme(monaco);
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
