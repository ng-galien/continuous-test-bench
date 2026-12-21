/* Explorateur de code de la rubrique Couverture : réglages (recherche, filtres, seuil, tri, parcours) et fonctions du
 fichier ouvert, autour de l'arbre des sources (modèle : source-tree.ts, dessin : tree-view.ts). L'élément est créé une fois
 et garde sa position d'un rendu à l'autre. */

import { choice } from './ui.ts';
import { buildModel, filtering, flatMode, parentRow, passes as passesWith, search as searchWith, sharePercent, visibleRows, type CoverageTree, type DirNode, type Item, type Model, type Result, type Row, type TreeFile, type TreeNode, type TreeSettings } from './source-tree.ts';
import { createTreeView, svg } from './tree-view.ts';
import { themedFileIcon, themedFolderIcon } from './file-icons.ts';

export { sharePercent } from './source-tree.ts';
export type { CoverageTree, TreeFile, TreeFunction } from './source-tree.ts';

const ROW = 24;
const STORE = 'ctb.explorer';
const esc = (v: unknown) => String(v ?? '').replace(/[&<>"']/g, (c) => (({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }) as Record<string, string>)[c]);
const nf = new Intl.NumberFormat('fr-FR');
const pct = sharePercent;

type Saved = { expanded?: string[]; filter?: string; maxPct?: number; sort?: string; journey?: string };
function load(): Saved {
  try {
    return JSON.parse(localStorage.getItem(STORE) || '{}') as Saved;
  } catch {
    return {};
  }
}

function mark(text: string, pos: number[] | undefined, offset = 0) {
  if (!pos?.length) return esc(text);
  const set = new Set(pos.map((p) => p - offset));
  let out = '';
  let open = false;
  for (let i = 0; i < text.length; i++) {
    const on = set.has(i);
    if (on !== open) {
      out += on ? '<b>' : '</b>';
      open = on;
    }
    out += esc(text[i]);
  }
  return out + (open ? '</b>' : '');
}

function shareHtml(e: number, l: number | null | undefined) {
  if (l === null || l === undefined) return '<span class="ex-share"></span>';
  const p = pct(e, l);
  const tone = p < 50 ? 'low' : p < 85 ? 'mid' : '';
  const missed = Math.max(0, l - e);
  return `<span class="ex-share" data-tip="${e} / ${l} lignes couvertes (${missed} non couvertes)"><i class="ex-bar ${tone}"><b style="width:${p}%"></b></i><span class="num">${p}%</span></span>`;
}

export type OutlineFunction = { name: string; start: number; end: number; lines: number; exercised: number; journeys: string[] };
export type ExplorerOptions = { onOpen: (path: string, line: number | null, keyboard: boolean) => void; onFilter?: () => void; onMeasure?: (what: string) => void };
export type Explorer = ReturnType<typeof createExplorer>;

export function createExplorer(opts: ExplorerOptions) {
  const saved = load();
  const settings: TreeSettings = {
    expanded: new Set<string>(saved.expanded || []),
    closed: new Set(),
    filter: saved.filter && ['tout', 'non exercé', 'modifié'].includes(saved.filter) ? saved.filter : 'tout',
    maxPct: typeof saved.maxPct === 'number' && saved.maxPct >= 0 && saved.maxPct <= 100 ? saved.maxPct : 100,
    sort: saved.sort === 'weak' || saved.sort === 'missed' || saved.sort === 'tree' ? saved.sort : 'weak',
    journey: saved.journey || '',
  };
  const st: {
    tree: CoverageTree | null;
    model: Model | null;
    query: string;
    rows: Row[];
    results: Result[] | null;
    resultTotal: number;
    openPath: string | null;
    line: number | null;
    outline: { functions: OutlineFunction[]; changed: { function: string }[] } | null;
    outlineActive: number;
    changed: Map<string, number>;
    total: number;
    shown: number;
  } = {
    tree: null,
    model: null,
    query: '',
    rows: [],
    results: null,
    resultTotal: 0,
    openPath: null,
    line: null,
    outline: null,
    outlineActive: -1,
    changed: new Map(),
    total: 0,
    shown: 0,
  };

  const el = document.createElement('div');
  el.className = 'ex';
  el.innerHTML = `
    <div class="ex-head">
      <div class="ex-search">${svg('search')}<input type="text" id="ex-q" class="field-input" placeholder="Fichier ou fonction" autocomplete="off" spellcheck="false"
        role="combobox" aria-autocomplete="list" aria-expanded="false" aria-controls="ex-list" aria-label="Fichier ou fonction"><kbd>/</kbd><button type="button" class="ex-clear" data-ex-clear aria-label="Effacer" hidden>${svg('clear')}</button></div>
      <div class="ex-filters">
        <span class="seg ex-seg" role="group" aria-label="Filtre">${['tout', 'non exercé', 'modifié'].map((f) => `<button type="button" data-ex-filter="${f}">${f}</button>`).join('')}</span>
        <span class="ex-journey"></span>
      </div>
      <div class="ex-cov-ctrl">
        <div class="ex-cov-head">
          <label for="ex-max">Couverture max</label>
          <span class="ex-cov-val num" id="ex-max-val">≤ 100 %</span>
        </div>
        <input type="range" id="ex-max" class="ex-range" min="0" max="100" step="1" value="100" aria-label="Seuil maximal de couverture">
        <div class="ex-presets" role="group" aria-label="Seuils rapides">
          <button type="button" data-ex-max="100">Tous</button>
          <button type="button" data-ex-max="99">&lt; 100 %</button>
          <button type="button" data-ex-max="75">≤ 75 %</button>
          <button type="button" data-ex-max="50">≤ 50 %</button>
        </div>
        <div class="ex-sort-row">
          <span class="seg ex-sort-seg" role="group" aria-label="Tri des fichiers">
            <button type="button" data-ex-sort="weak" title="Du moins couvert au plus couvert">Points faibles (% ↑)</button>
            <button type="button" data-ex-sort="missed" title="Par nombre de lignes non couvertes">Lignes (↓)</button>
            <button type="button" data-ex-sort="tree" title="Arborescence des dossiers">Arbre</button>
          </span>
        </div>
      </div>
    </div>
    <div class="ex-tools">
      <span class="ex-count num" id="ex-count"></span>
      <button type="button" class="icon-btn sm" data-ex-reveal data-tip="Fichier ouvert" aria-label="Fichier ouvert">${svg('target')}</button>
      <button type="button" class="icon-btn sm" data-ex-collapse data-tip="Replier les dossiers" aria-label="Replier les dossiers">${svg('collapse')}</button>
    </div>
    <div class="ex-tree" id="ex-list" tabindex="0" role="tree" aria-label="Arborescence"><div class="ex-spacer"></div><div class="ex-rows"></div><div class="ex-empty"></div></div>
    <div class="ex-outline">
      <div class="ex-outline-head"><span>Fonctions</span><span class="num faint" id="ex-outline-count"></span></div>
      <div class="ex-outline-list" tabindex="0" role="listbox" aria-label="Fonctions du fichier ouvert"></div>
    </div>`;
  const q = <E extends Element = HTMLElement>(sel: string) => el.querySelector<E>(sel)!;
  const input = q<HTMLInputElement>('#ex-q');
  const list = q('.ex-tree');
  const emptyEl = q('.ex-empty');
  const countEl = q('#ex-count');
  const journeySlot = q('.ex-journey');
  const clearBtn = q<HTMLButtonElement>('[data-ex-clear]');
  const maxInput = q<HTMLInputElement>('#ex-max');
  const maxValEl = q('#ex-max-val');
  const outlineEl = q('.ex-outline-list');
  const outlineCount = q('#ex-outline-count');

  const journeys = () => st.tree?.journeys ?? [];
  const passes = (f: TreeFile) => passesWith(settings, journeys(), f);
  const currentItems = (): Item[] => st.results || st.rows;
  const keyOf = (x: Item | undefined): string | null => (!x ? null : x.kind === 'fn' ? `fn:${x.fn[0]}:${x.fn[2]}` : x.node.dir ? 'dir:' + x.node.path : x.node.path);

  const view = createTreeView({
    list,
    spacer: q('.ex-spacer'),
    rows: q('.ex-rows'),
    rowHeight: ROW,
    idPrefix: 'ex-r',
    count: () => currentItems().length,
    row: (i, active, at) => rowHtml(currentItems()[i], active, at),
    shape: (i) => {
      const x = currentItems()[i];
      if (!x || x.kind !== undefined) return null;
      return { expandable: x.node.dir, open: x.open, parent: parentRow(st.rows, i) };
    },
    onActivate: (i, keyboard) => activate(i, keyboard),
    onToggle: (i, open) => {
      const x = currentItems()[i];
      if (x && x.kind === undefined) toggle(x.node, open);
    },
    onKey: (ev, active) => {
      const x = currentItems()[active];
      const k = ev.key;
      if (k === '*' && x && x.kind === undefined && st.model) {
        for (const s of (x.node.parent || st.model.root).kids) if (s.dir) settings.expanded.add(s.path);
        save();
        refresh();
      } else if (k === '/') input.focus();
      else if (k.length === 1 && k !== ' ' && !ev.metaKey && !ev.ctrlKey && !ev.altKey) {
        input.focus();
        return true;
      } else return false;
      ev.preventDefault();
      return true;
    },
    onPaint: (active) => {
      const id = list.getAttribute('aria-activedescendant');
      if (st.results && id && active >= 0) input.setAttribute('aria-activedescendant', id);
      else input.removeAttribute('aria-activedescendant');
    },
  });
  const paint = () => view.paint();

  function save() {
    try {
      localStorage.setItem(STORE, JSON.stringify({ expanded: [...settings.expanded].slice(-600), filter: settings.filter, maxPct: settings.maxPct, sort: settings.sort, journey: settings.journey }));
    } catch {}
  }

  const RESULT_LIMIT = 400;
  function refresh(keepActive = true) {
    if (!st.tree) return;
    const activePath = keepActive ? keyOf(currentItems()[view.active]) : null;
    if (st.query.trim()) {
      const all = searchWith(st.model, st.tree, settings, st.query);
      st.results = all.slice(0, RESULT_LIMIT);
      st.resultTotal = all.length;
    } else {
      st.results = null;
      const v = visibleRows(st.model, settings, journeys());
      st.rows = v.rows;
      st.total = v.total;
      st.shown = v.shown;
    }
    const items = currentItems();
    let idx = activePath ? items.findIndex((x) => keyOf(x) === activePath) : -1;
    if (idx < 0 && st.results) idx = st.results.length ? 0 : -1;
    if (idx < 0 && !st.results && st.openPath) idx = items.findIndex((x) => x.kind !== 'fn' && !x.node.dir && x.node.path === st.openPath);
    view.active = idx;
    input.setAttribute('aria-expanded', String(Boolean(st.results)));
    el.classList.toggle('searching', Boolean(st.results));
    list.setAttribute('role', st.results ? 'listbox' : 'tree');
    paintControls();
    paint();
  }

  function paintControls() {
    for (const b of el.querySelectorAll<HTMLElement>('[data-ex-filter]')) b.setAttribute('aria-pressed', String(b.dataset.exFilter === settings.filter));
    for (const b of el.querySelectorAll<HTMLElement>('[data-ex-sort]')) b.setAttribute('aria-pressed', String(b.dataset.exSort === settings.sort));
    for (const b of el.querySelectorAll<HTMLElement>('[data-ex-max]')) b.setAttribute('aria-pressed', String(Number(b.dataset.exMax) === settings.maxPct));
    if (maxInput.value !== String(settings.maxPct)) maxInput.value = String(settings.maxPct);
    maxValEl.textContent = settings.maxPct >= 100 ? 'Tous (≤ 100 %)' : settings.maxPct === 99 ? '< 100 %' : `≤ ${settings.maxPct} %`;
    const html = choice({
      id: 'ex-journey',
      label: 'Parcours',
      value: settings.journey,
      options: [{ value: '', label: 'tous les parcours' }, ...journeys().slice().sort().map((j) => ({ value: j, label: j }))],
      onPick: (v) => {
        settings.journey = v;
        settings.closed.clear();
        save();
        view.top();
        refresh();
        opts.onFilter?.();
      },
    });
    if (journeySlot.dataset.html !== html) {
      journeySlot.innerHTML = html;
      journeySlot.dataset.html = html;
    }
    clearBtn.hidden = !st.query;
    let text;
    if (st.results) text = st.resultTotal > st.results.length ? `${nf.format(st.results.length)} sur ${nf.format(st.resultTotal)} résultats` : `${nf.format(st.resultTotal)} résultat${st.resultTotal > 1 ? 's' : ''}`;
    else if (settings.maxPct < 100) text = `${nf.format(st.shown)} / ${nf.format(st.total)} fichiers ${settings.maxPct === 99 ? '< 100 %' : `≤ ${settings.maxPct} %`}`;
    else if (filtering(settings) || flatMode(settings)) text = `${nf.format(st.shown)} fichiers instrumentés`;
    else text = `${nf.format(st.total)} fichiers`;
    countEl.textContent = text;
    const items = currentItems();
    emptyEl.innerHTML = items.length ? '' : `<strong>${st.results ? 'Aucun résultat' : 'Aucun fichier sous ce seuil'}</strong>`;
  }

  function rowHtml(x: Item, isActive: boolean, at: string) {
    const active = isActive ? ' active' : '';
    if (x.kind === 'fn') {
      const [, name, line, lines, exercised] = x.fn;
      const f = x.file;
      const fileName = f.p.slice(f.p.lastIndexOf('/') + 1);
      return `<div class="ex-row res${active}" role="option" aria-selected="${isActive}" ${at} data-tip="${esc(f.p)}:${line}">
        ${svg('fn', 'ex-ico fn')}<span class="ex-name">${mark(name, x.pos)}</span><span class="ex-dir">${esc(fileName)}:${line}</span>${shareHtml(exercised, lines)}</div>`;
    }
    if (x.kind === 'file') {
      const n = x.node;
      const dir = n.path.slice(0, n.path.length - n.name.length - 1);
      const off = n.path.length - n.name.length;
      return `<div class="ex-row res${active}${n.path === st.openPath ? ' on' : ''}${n.f.l === null ? ' nocode' : ''}" role="option" aria-selected="${isActive}" ${at} data-tip="${esc(n.path)}">
        ${themedFileIcon(n.path, 'ex-fi')}<span class="ex-name">${mark(n.name, x.pos.filter((p) => p >= off).map((p) => p - off))}</span><span class="ex-dir">${mark(dir, x.pos.filter((p) => p < off))}</span>${marks(n.f.m, n.f.u)}${shareHtml(n.f.e, n.f.l)}</div>`;
    }
    const n = x.node;
    if (x.flat && !n.dir) {
      const dir = n.path.slice(0, Math.max(0, n.path.length - n.name.length - 1));
      const shortDir = dir.split('/').slice(-2).join('/');
      const missed = n.f.l ? Math.max(0, n.f.l - n.f.e) : 0;
      const cls = `ex-row res${n.path === st.openPath ? ' on' : ''}${active}`;
      const title = `${n.path} · ${n.f.e}/${n.f.l ?? 0} lignes (${missed} non couvertes)`;
      return `<div class="${cls}" role="option" aria-selected="${n.path === st.openPath}" ${at} data-tip="${esc(title)}">
        ${themedFileIcon(n.path, 'ex-fi')}<span class="ex-name">${esc(n.name)}</span>${shortDir ? `<span class="ex-dir">${esc(shortDir)}</span>` : ''}${missed ? `<span class="ex-flat-miss num" title="${missed} lignes non couvertes">−${missed}</span>` : ''}${marks(n.f.m, n.f.u)}${shareHtml(n.f.e, n.f.l)}</div>`;
    }
    const changed = st.changed.get(n.dir ? 'dir:' + n.path : n.path);
    const cls = `ex-row${n.dir ? ' dir' : ''}${!n.dir && n.path === st.openPath ? ' on' : ''}${!n.dir && n.f.l === null ? ' nocode' : ''}${active}${changed && Date.now() - changed < 1600 ? ' changed' : ''}`;
    const aria = `role="treeitem" aria-level="${x.depth + 1}" aria-selected="${!n.dir && n.path === st.openPath}"${n.dir ? ` aria-expanded="${x.open}"` : ''}`;
    const indent = `<span class="ex-indent" style="width:${x.depth * 12}px"></span>`;
    const icon = n.dir ? themedFolderIcon(n.path, x.open, 'ex-fi') : themedFileIcon(n.path, 'ex-fi');
    const title = n.dir ? `${n.path}, ${nf.format(n.files)} fichiers${n.l ? `, ${n.e} / ${n.l} lignes exercées` : ''}` : n.path;
    const count = x.match !== null && filtering(settings) ? `<span class="ex-match num">${nf.format(x.match)}</span>` : '';
    const share = n.dir ? (n.code ? shareHtml(n.e, n.l) : shareHtml(0, null)) : shareHtml(n.f.e, n.f.l);
    return `<div class="${cls}" ${aria} ${at} data-tip="${esc(title)}">${indent}${icon}<span class="ex-name">${esc(n.name)}</span>${count}${n.dir ? marks(n.m ? 1 : 0, n.u) : marks(n.f.m, n.f.u)}${share}</div>`;
  }

  function marks(m: number, u: number) {
    return `<span class="ex-marks">${m ? '<i class="ex-m" data-tip="version modifiée depuis la référence"></i>' : ''}${u ? '<i class="ex-u" data-tip="lignes modifiées non exercées"></i>' : ''}</span>`;
  }

  function toggle(node: TreeNode | undefined | null, open?: boolean) {
    if (!node?.dir) return;
    const row = st.rows.find((x) => x.node === node);
    const now = open ?? !(row ? row.open : settings.expanded.has(node.path));
    if (now) {
      settings.expanded.add(node.path);
      settings.closed.delete(node.path);
    } else {
      settings.expanded.delete(node.path);
      settings.closed.add(node.path);
    }
    save();
    refresh();
  }

  function activate(i: number, keyboard = false) {
    const x = currentItems()[i];
    if (!x) return;
    view.active = i;
    if (x.kind === 'fn') {
      opts.onOpen(x.file.p, x.fn[2], keyboard);
      clearQuery();
      return;
    }
    if (x.node.dir) {
      toggle(x.node);
      return;
    }
    opts.onOpen(x.node.path, null, keyboard);
    if (st.results) clearQuery();
    else paint();
  }

  function clearQuery() {
    if (!st.query) return;
    st.query = '';
    input.value = '';
    refresh(false);
    reveal(st.openPath, true);
  }

  function reveal(path: string | null, center = true) {
    const model = st.model;
    if (!path || !model) return;
    const leaf = model.byPath.get(path);
    if (!leaf || leaf.dir) return;
    for (let n: DirNode | undefined = leaf.parent; n && n !== model.root; n = n.parent) {
      settings.expanded.add(n.path);
      settings.closed.delete(n.path);
    }
    save();
    if (filtering(settings) && !passes(leaf.f)) {
      settings.filter = 'tout';
      settings.maxPct = 100;
      settings.journey = '';
      save();
    }
    refresh(false);
    const i = st.rows.findIndex((x) => x.node === leaf);
    if (i >= 0) view.setActive(i, center);
  }

  function revealDir(path: string) {
    const model = st.model;
    if (!model) return;
    const node = model.byPath.get('dir:' + path) || [...model.byPath.values()].find((n) => n.dir && (n.path === path || n.path.startsWith(path + '/')) && path.length >= n.path.length - n.name.length);
    if (!node || !node.dir) return;
    for (let n: DirNode | undefined = node; n && n !== model.root; n = n.parent) settings.expanded.add(n.path);
    save();
    refresh(false);
    const i = st.rows.findIndex((x) => x.node === node);
    if (i >= 0) view.setActive(i, true);
    list.focus({ preventScroll: true });
  }

  /* Recherche */
  let qFrame = 0;
  input.addEventListener('input', () => {
    st.query = input.value;
    if (!qFrame)
      qFrame = requestAnimationFrame(() => {
        qFrame = 0;
        view.top();
        refresh(false);
        opts.onMeasure?.('recherche');
      });
  });
  input.addEventListener('keydown', (ev) => {
    const items = currentItems();
    if (ev.key === 'ArrowDown') {
      if (st.results) view.setActive(view.active + 1);
      else {
        list.focus();
        if (view.active < 0) view.setActive(0);
      }
    } else if (ev.key === 'ArrowUp' && st.results) view.setActive(view.active - 1);
    else if (ev.key === 'Enter' && st.results && items[view.active]) activate(view.active, true);
    else if (ev.key === 'Escape') {
      if (st.query) clearQuery();
      else list.focus();
    } else return;
    ev.preventDefault();
  });

  maxInput.addEventListener('input', () => {
    settings.maxPct = Math.max(0, Math.min(100, Number(maxInput.value)));
    if (settings.maxPct < 100 && settings.sort === 'tree') settings.sort = 'weak';
    save();
    view.top();
    refresh();
    opts.onFilter?.();
  });

  /* Filtres et outils */
  el.addEventListener('click', (ev) => {
    const target = ev.target as HTMLElement;
    const mBtn = target.closest<HTMLElement>('[data-ex-max]');
    if (mBtn) {
      settings.maxPct = Number(mBtn.dataset.exMax ?? 100);
      if (settings.maxPct < 100 && settings.sort === 'tree') settings.sort = 'weak';
      save();
      view.top();
      refresh();
      opts.onFilter?.();
      return;
    }
    const sBtn = target.closest<HTMLElement>('[data-ex-sort]');
    if (sBtn) {
      const next = sBtn.dataset.exSort;
      if (next !== 'weak' && next !== 'missed' && next !== 'tree') return;
      settings.sort = next;
      if (next === 'tree' && settings.maxPct < 100) settings.maxPct = 100;
      save();
      view.top();
      refresh();
      opts.onFilter?.();
      return;
    }
    const f = target.closest<HTMLElement>('[data-ex-filter]');
    if (f) {
      settings.filter = f.dataset.exFilter || 'tout';
      settings.closed.clear();
      save();
      view.top();
      refresh();
      opts.onFilter?.();
      return;
    }
    if (target.closest<HTMLElement>('[data-ex-collapse]')) {
      settings.expanded.clear();
      for (const n of st.model?.byPath.values() ?? []) if (n.dir) settings.closed.add(n.path);
      save();
      view.top();
      refresh(false);
      return;
    }
    if (target.closest<HTMLElement>('[data-ex-reveal]')) {
      clearQuery();
      reveal(st.openPath, true);
      list.focus({ preventScroll: true });
      return;
    }
    const o = target.closest<HTMLElement>('.ex-fn');
    if (o) {
      const i = Number(o.dataset.o);
      st.outlineActive = i;
      const fn = outlineItems()[i];
      if (fn && st.openPath) opts.onOpen(st.openPath, fn.start, false);
      paintOutline();
    }
  });
  clearBtn.addEventListener('click', () => {
    clearQuery();
    input.focus();
  });

  /* Fonctions du fichier ouvert */
  function outlineItems() {
    const fns = st.outline?.functions || [];
    return fns.filter((f) => {
      if (settings.filter === 'non exercé' && !(f.lines && f.exercised < f.lines)) return false;
      if (settings.journey && !f.journeys.includes(settings.journey)) return false;
      return true;
    });
  }
  function paintOutline() {
    const all = st.outline?.functions || [];
    const items = outlineItems();
    const changed = new Set((st.outline?.changed || []).map((u) => u.function));
    const line = st.line;
    const cur = line ? items.filter((f) => f.start <= line && line <= f.end).sort((a, b) => a.end - a.start - (b.end - b.start))[0] : null;
    outlineCount.textContent = st.outline ? (items.length === all.length ? `${all.filter((f) => f.exercised).length} / ${all.length} exercées` : `${items.length} sur ${all.length}`) : '';
    const html = !st.outline
      ? ''
      : !all.length
        ? '<div class="ex-outline-empty">aucune fonction</div>'
        : !items.length
          ? '<div class="ex-outline-empty">aucune fonction retenue</div>'
          : items
              .map(
                (f, i) => `<div class="ex-fn${f === cur ? ' cur' : ''}${i === st.outlineActive ? ' active' : ''}" role="option" id="ex-o-${i}" aria-selected="${f === cur}" data-o="${i}" data-tip="lignes ${f.start} à ${f.end}${f.journeys.length ? `, ${f.journeys.join(', ')}` : ''}">
                <span class="ex-fn-state ${!f.lines ? '' : f.exercised === 0 ? 'bad' : f.exercised < f.lines ? 'part' : 'ok'}"></span>
                <span class="ex-fn-name">${esc(f.name)}</span>${changed.has(f.name) ? '<i class="ex-u" data-tip="lignes modifiées non exercées"></i>' : ''}
                <span class="ex-fn-lines num">${f.exercised} / ${f.lines}</span>
                <span class="ex-fn-j">${esc(f.journeys.join(', '))}</span></div>`,
              )
              .join('');
    if (outlineEl.innerHTML !== html) outlineEl.innerHTML = html;
    if (st.outlineActive >= 0) outlineEl.setAttribute('aria-activedescendant', `ex-o-${st.outlineActive}`);
    if (cur && document.activeElement !== outlineEl) outlineEl.querySelector('.ex-fn.cur')?.scrollIntoView({ block: 'nearest' });
  }
  outlineEl.addEventListener('keydown', (ev) => {
    const items = outlineItems();
    if (!items.length) return;
    if (ev.key === 'ArrowDown') st.outlineActive = Math.min(items.length - 1, st.outlineActive + 1);
    else if (ev.key === 'ArrowUp') st.outlineActive = Math.max(0, st.outlineActive - 1);
    else if (ev.key === 'Home') st.outlineActive = 0;
    else if (ev.key === 'End') st.outlineActive = items.length - 1;
    else if (ev.key === 'Enter' || ev.key === ' ') {
      if (items[st.outlineActive] && st.openPath) opts.onOpen(st.openPath, items[st.outlineActive].start, true);
    } else return;
    ev.preventDefault();
    paintOutline();
    outlineEl.querySelector('.ex-fn.active')?.scrollIntoView({ block: 'nearest' });
  });
  outlineEl.addEventListener('focus', () => {
    if (st.outlineActive < 0 && outlineItems().length) {
      st.outlineActive = 0;
      paintOutline();
    }
  });

  const digest = (n: TreeNode) => (n.dir ? `${n.e}/${n.l}/${n.m}/${n.u}` : `${n.f.e}/${n.f.l}/${n.f.m}/${n.f.u}`);

  return {
    el,
    /** Nouvel arbre : l'état de l'arbre (dossiers dépliés, position, fichier ouvert) est gardé. */
    setTree(tree: CoverageTree) {
      const before = new Map<string, string>();
      for (const [k, n] of st.model?.byPath ?? []) before.set(k, digest(n));
      st.tree = tree;
      st.model = buildModel(tree.files);
      if (before.size) {
        const now = Date.now();
        for (const [k, n] of st.model.byPath) if (before.has(k) && before.get(k) !== digest(n)) st.changed.set(k, now);
        setTimeout(() => paint(), 1700);
      }
      if (settings.journey && !tree.journeys.includes(settings.journey)) settings.journey = '';
      refresh();
    },
    /** Fichier ouvert : l'arbre se déplie sur lui. */
    setOpen(path: string | null, revealIt = true) {
      const changed = path !== st.openPath;
      st.openPath = path;
      if (changed) {
        st.outline = null;
        st.outlineActive = -1;
        st.line = null;
        paintOutline();
      }
      if (revealIt && st.model && !st.results) reveal(path, true);
      else paint();
    },
    setOutline(path: string, functions: OutlineFunction[], changed: { function: string }[]) {
      if (path !== st.openPath) return;
      st.outline = { functions: functions || [], changed: changed || [] };
      paintOutline();
    },
    setLine(line: number) {
      if (st.line === line) return;
      st.line = line;
      paintOutline();
    },
    revealDir,
    /** Rattachement après un rendu de la rubrique : la position de défilement est rendue. */
    attached() {
      view.restore();
    },
    focusSearch() {
      input.focus();
      input.select();
    },
    get filter() {
      return settings.filter;
    },
    get tree() {
      return st.tree;
    },
    fileOf(path: string) {
      const n = st.model?.byPath.get(path);
      return n && !n.dir ? n.f : null;
    },
    paint,
  };
}
