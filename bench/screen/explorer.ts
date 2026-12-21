
/* Explorateur de code de la rubrique Couverture : arborescence virtualisée avec la part exercée, recherche par nom,
 filtres, fonctions du fichier ouvert. L'élément est créé une fois et garde sa position d'un rendu à l'autre. */

import { choice } from './ui.ts';

const ROW = 24;
const STORE = 'ctb.explorer';
const esc = (v: unknown) => String(v ?? '').replace(/[&<>"']/g, (c) => (({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }) as Record<string, string>)[c]);
const nf = new Intl.NumberFormat('fr-FR');
const ICON: Record<string, string> = {
  fold: '<path d="M2.5 5.5v10h15V7.5H9.5L8 5.5z"/>',
  foldOpen: '<path d="M2.5 15.5v-10H8l1.5 2h6v2"/><path d="M2.5 15.5 5 9.5h13l-2.5 6z"/>',
  file: '<path d="M5 2.5h6.5L15 6v11.5H5z"/><path d="M11.5 2.5V6H15"/>',
  fn: '<path d="M7.2 16.5c1.8 0 2.3-1.6 2.8-6s1-6.5 2.9-6.5"/><path d="M6.8 9h6.4"/>',
  search: '<circle cx="8.5" cy="8.5" r="5"/><path d="m12.3 12.3 4.2 4.2"/>',
  collapse: '<path d="M2.5 6.5v9h11V8.5H8L6.8 6.5z"/><path d="M6.5 4.5V3.5h4.2l1.2 2h5.6v8h-2.5"/>',
  clear: '<path d="m6 6 8 8M14 6l-8 8"/>',
  target: '<circle cx="10" cy="10" r="5.5"/><circle cx="10" cy="10" r="1.6"/><path d="M10 2v2.5M10 15.5V18M2 10h2.5M15.5 10H18"/>',
};
const svg = (name: string, cls = '') => `<svg class="${cls}" viewBox="0 0 20 20" aria-hidden="true">${ICON[name]}</svg>`;
/** Part exercée en pour cent entier, arrondie au plus proche ; 100 seulement quand tout est exercé, 0 seulement quand rien ne l'est. */
export const sharePercent = (e: number, l: number) => (l ? (e >= l ? 100 : e <= 0 ? 0 : Math.min(99, Math.max(1, Math.round((e / l) * 100)))) : 0);
const pct = sharePercent;

function load() {
  try {
    return JSON.parse(localStorage.getItem(STORE) || '{}');
  } catch {
    return {};
  }
}

/* Correspondance approchée : les lettres de la recherche dans l'ordre, avec un bonus pour les suites, les débuts de
   mot et le nom du fichier. */
function match(text: string, q: string): { score: number; pos: number[] } | null {
  const t = text.toLowerCase();
  let ti = 0;
  let score = 0;
  let run = 0;
  const pos = [];
  for (let qi = 0; qi < q.length; qi++) {
    const c = q[qi];
    const found = t.indexOf(c, ti);
    if (found < 0) return null;
    const prev = text[found - 1];
    const boundary = found === 0 || '/-_. '.includes(prev) || (text[found] !== t[found] && prev === t[found - 1]);
    run = found === ti && qi ? run + 1 : 0;
    score += 1 + run * 3 + (boundary ? 4 : 0) - Math.min(3, (found - ti) * 0.2);
    pos.push(found);
    ti = found + 1;
  }
  return { score: score - text.length * 0.01, pos };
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

/** Fichier de l'arbre servi par /api/coverage/tree (voir TreeFile côté serveur). */
export type TreeFile = { p: string; s: 'server' | 'browser'; l: number | null; e: number; fh: number; fn: number; m: 0 | 1; u: number; j: number[] };
/** Fonction à plat : [indice du fichier, nom, première ligne, lignes, lignes exercées]. */
export type TreeFunction = [number, string, number, number, number];
export type CoverageTree = { key: string; files: TreeFile[]; functions: TreeFunction[]; journeys: string[] };
export type OutlineFunction = { name: string; start: number; end: number; lines: number; exercised: number; journeys: string[] };
export type ExplorerOptions = { onOpen: (path: string, line: number | null, keyboard: boolean) => void; onFilter?: () => void; onMeasure?: (what: string) => void };
export type Explorer = ReturnType<typeof createExplorer>;

type DirNode = { dir: true; name: string; path: string; children: Map<string, TreeNode>; kids: TreeNode[]; l: number; e: number; files: number; code: number; m: number; u: number; parent?: DirNode; merged?: boolean };
type FileNode = { dir: false; name: string; path: string; f: TreeFile; idx: number; parent: DirNode };
type TreeNode = DirNode | FileNode;
type Row = { kind?: undefined; node: TreeNode; depth: number; open: boolean; match: number | null; flat?: boolean };
type Result = { kind: 'file'; node: FileNode; score: number; pos: number[] } | { kind: 'fn'; fn: TreeFunction; file: TreeFile; score: number; pos: number[] };
type Item = Row | Result;

export function createExplorer(opts: ExplorerOptions) {
  const saved = load();
  const st: {
    tree: CoverageTree | null;
    root: DirNode | null;
    byPath: Map<string, TreeNode>;
    expanded: Set<string>;
    closed: Set<string>;
    filter: string;
    maxPct: number;
    sort: 'weak' | 'missed' | 'tree';
    journey: string;
    query: string;
    rows: Row[];
    results: Result[] | null;
    resultTotal: number;
    active: number;
    openPath: string | null;
    line: number | null;
    outline: { functions: OutlineFunction[]; changed: { function: string }[] } | null;
    outlineActive: number;
    scrollTop: number;
    changed: Map<string, number>;
    total: number;
    shown: number;
  } = {
    tree: null,
    root: null,
    byPath: new Map(),
    expanded: new Set<string>(saved.expanded || []),
    closed: new Set(),
    filter: ['tout', 'non exercé', 'modifié'].includes(saved.filter) ? saved.filter : 'tout',
    maxPct: typeof saved.maxPct === 'number' && saved.maxPct >= 0 && saved.maxPct <= 100 ? saved.maxPct : 100,
    sort: saved.sort === 'weak' || saved.sort === 'missed' || saved.sort === 'tree' ? saved.sort : 'weak',
    journey: saved.journey || '',
    query: '',
    rows: [],
    results: null,
    resultTotal: 0,
    active: -1,
    openPath: null,
    line: null,
    outline: null,
    outlineActive: -1,
    scrollTop: 0,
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
  const spacer = q('.ex-spacer');
  const rowsEl = q('.ex-rows');
  const emptyEl = q('.ex-empty');
  const countEl = q('#ex-count');
  const journeySlot = q('.ex-journey');
  const clearBtn = q<HTMLButtonElement>('[data-ex-clear]');
  const maxInput = q<HTMLInputElement>('#ex-max');
  const maxValEl = q('#ex-max-val');
  const outlineEl = q('.ex-outline-list');
  const outlineCount = q('#ex-outline-count');

  function save() {
    try {
      localStorage.setItem(STORE, JSON.stringify({ expanded: [...st.expanded].slice(-600), filter: st.filter, maxPct: st.maxPct, sort: st.sort, journey: st.journey }));
    } catch {}
  }

  /* Modèle : dossiers agrégés, chaînes de dossiers à enfant unique réunies. */
  function build(tree: CoverageTree) {
    const dirNode = (name: string, path: string, parent?: DirNode): DirNode => ({ dir: true, name, path, children: new Map(), kids: [], l: 0, e: 0, files: 0, code: 0, m: 0, u: 0, parent });
    const root = dirNode('', '');
    const byPath = new Map<string, TreeNode>();
    tree.files.forEach((f, idx) => {
      const parts = f.p.split('/');
      let node: DirNode = root;
      for (let i = 0; i < parts.length - 1; i++) {
        const path = parts.slice(0, i + 1).join('/');
        let next = node.children.get(parts[i]) as DirNode | undefined;
        if (!next) {
          next = dirNode(parts[i], path, node);
          node.children.set(parts[i], next);
        }
        node = next;
      }
      const leaf: FileNode = { dir: false, name: parts[parts.length - 1], path: f.p, f, idx, parent: node };
      node.children.set(leaf.name, leaf);
      byPath.set(f.p, leaf);
    });
    const finish = (n: DirNode) => {
      const kids = [...n.children.values()];
      for (const k of kids) {
        if (k.dir) {
          finish(k);
          n.l += k.l;
          n.e += k.e;
          n.files += k.files;
          n.code += k.code;
          n.m += k.m;
          n.u += k.u;
        } else {
          n.files++;
          if (k.f.l !== null) {
            n.code++;
            n.l += k.f.l;
            n.e += k.f.e;
          }
          n.m += k.f.m;
          n.u += k.f.u ? 1 : 0;
        }
      }
      n.kids = kids.sort((a, b) => (a.dir === b.dir ? a.name.localeCompare(b.name) : a.dir ? -1 : 1));
      while (n !== root && n.kids.length === 1 && n.kids[0].dir) {
        const only = n.kids[0] as DirNode;
        n.name = `${n.name}/${only.name}`;
        n.path = only.path;
        n.kids = only.kids;
        for (const k of n.kids) k.parent = n;
        n.merged = true;
      }
      byPath.set('dir:' + n.path, n);
    };
    finish(root);
    return { root, byPath };
  }

  function passes(f: TreeFile) {
    if (st.filter === 'non exercé' && !(f.l !== null && f.e < f.l)) return false;
    if (st.filter === 'modifié' && !f.m && !f.u) return false;
    if (st.maxPct < 100 || st.sort !== 'tree') {
      if (f.l === null || f.l <= 0) return false;
      if (st.maxPct < 100 && pct(f.e, f.l) > st.maxPct) return false;
    }
    if (st.journey) {
      const j = st.tree!.journeys.indexOf(st.journey);
      if (j < 0 || !f.j.includes(j)) return false;
    }
    return true;
  }
  const filtering = () => st.filter !== 'tout' || st.maxPct < 100 || Boolean(st.journey);
  const flatMode = () => st.sort !== 'tree' || st.maxPct < 100;

  function visibleRows() {
    const rows: Row[] = [];
    if (!st.root) return rows;
    if (flatMode()) {
      const files: FileNode[] = [];
      let totalCode = 0;
      for (const node of st.byPath.values()) {
        if (node.dir) continue;
        if (node.f.l !== null && node.f.l > 0) totalCode++;
        if (passes(node.f)) files.push(node);
      }
      files.sort((a, b) => {
        const al = a.f.l || 1;
        const bl = b.f.l || 1;
        const aMiss = Math.max(0, al - a.f.e);
        const bMiss = Math.max(0, bl - b.f.e);
        if (st.sort === 'missed') {
          return bMiss - aMiss || a.f.e / al - b.f.e / bl || a.path.localeCompare(b.path);
        }
        return a.f.e / al - b.f.e / bl || bMiss - aMiss || a.path.localeCompare(b.path);
      });
      for (const node of files) rows.push({ node, depth: 0, open: false, match: null, flat: true });
      st.total = totalCode || st.root.files;
      st.shown = files.length;
      return rows;
    }
    let shown = 0;
    const counts = new Map<TreeNode, number>();
    const count = (n: TreeNode): number => {
      if (!n.dir) return passes(n.f) ? 1 : 0;
      let c = 0;
      for (const k of n.kids) c += count(k);
      counts.set(n, c);
      return c;
    };
    if (filtering()) shown = count(st.root);
    else shown = st.root.files;
    const walk = (n: DirNode, depth: number) => {
      for (const k of n.kids) {
        if (filtering() && (k.dir ? !counts.get(k) : !passes(k.f))) continue;
        const open = k.dir && (st.expanded.has(k.path) || (filtering() && shown <= 300 && !st.closed.has(k.path)));
        rows.push({ node: k, depth, open, match: k.dir ? (counts.get(k) ?? null) : null });
        if (open && k.dir) walk(k, depth + 1);
      }
    };
    walk(st.root, 0);
    st.total = st.root.files;
    st.shown = shown;
    return rows;
  }

  function search() {
    const q = st.query.trim().toLowerCase().replace(/\s+/g, '');
    const out: Result[] = [];
    if (!q || !st.tree) return out;
    const files = st.tree.files;
    for (const node of st.byPath.values()) {
      if (node.dir || !passes(node.f)) continue;
      const base = node.name;
      let m = q.includes('/') ? null : match(base, q);
      if (m) {
        m.score += 6;
        m.pos = m.pos.map((p) => p + node.path.length - base.length);
      } else m = match(node.path, q);
      if (m) out.push({ kind: 'file', node, score: m.score, pos: m.pos });
    }
    if (!q.includes('/')) {
      for (const fn of st.tree.functions) {
        const f = files[fn[0]];
        if (!passes(f)) continue;
        if (st.filter === 'non exercé' && fn[4] >= fn[3]) continue;
        const m = match(fn[1], q);
        if (m) out.push({ kind: 'fn', fn, file: f, score: m.score + 2, pos: m.pos });
      }
    }
    out.sort((a, b) => (a.kind === b.kind ? b.score - a.score : a.kind === 'file' ? -1 : 1));
    return out;
  }

  const RESULT_LIMIT = 400;
  function refresh(keepActive = true) {
    if (!st.tree) return;
    const activePath = keepActive ? keyOf(currentItems()[st.active]) : null;
    if (st.query.trim()) {
      const all = search();
      st.results = all.slice(0, RESULT_LIMIT);
      st.resultTotal = all.length;
    } else {
      st.results = null;
      st.rows = visibleRows();
    }
    const items = currentItems();
    let idx = activePath ? items.findIndex((x) => keyOf(x) === activePath) : -1;
    if (idx < 0 && st.results) idx = st.results.length ? 0 : -1;
    if (idx < 0 && !st.results && st.openPath) idx = items.findIndex((x) => x.kind !== 'fn' && !x.node.dir && x.node.path === st.openPath);
    st.active = idx;
    input.setAttribute('aria-expanded', String(Boolean(st.results)));
    el.classList.toggle('searching', Boolean(st.results));
    list.setAttribute('role', st.results ? 'listbox' : 'tree');
    spacer.style.height = `${items.length * ROW}px`;
    paintControls();
    paint();
  }

  const currentItems = (): Item[] => st.results || st.rows;
  const keyOf = (x: Item | undefined): string | null => (!x ? null : x.kind === 'fn' ? `fn:${x.fn[0]}:${x.fn[2]}` : x.node.dir ? 'dir:' + x.node.path : x.node.path);

  function paintControls() {
    for (const b of el.querySelectorAll<HTMLElement>('[data-ex-filter]')) b.setAttribute('aria-pressed', String(b.dataset.exFilter === st.filter));
    for (const b of el.querySelectorAll<HTMLElement>('[data-ex-sort]')) b.setAttribute('aria-pressed', String(b.dataset.exSort === st.sort));
    for (const b of el.querySelectorAll<HTMLElement>('[data-ex-max]')) b.setAttribute('aria-pressed', String(Number(b.dataset.exMax) === st.maxPct));
    if (maxInput.value !== String(st.maxPct)) maxInput.value = String(st.maxPct);
    maxValEl.textContent = st.maxPct >= 100 ? 'Tous (≤ 100 %)' : st.maxPct === 99 ? '< 100 %' : `≤ ${st.maxPct} %`;
    const html = choice({
      id: 'ex-journey',
      label: 'Parcours',
      value: st.journey,
      options: [{ value: '', label: 'tous les parcours' }, ...(st.tree?.journeys || []).slice().sort().map((j) => ({ value: j, label: j }))],
      onPick: (v) => {
        st.journey = v;
        st.closed.clear();
        save();
        list.scrollTop = 0;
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
    else if (st.maxPct < 100) text = `${nf.format(st.shown)} / ${nf.format(st.total)} fichiers ${st.maxPct === 99 ? '< 100 %' : `≤ ${st.maxPct} %`}`;
    else if (filtering() || flatMode()) text = `${nf.format(st.shown)} fichiers instrumentés`;
    else text = `${nf.format(st.total)} fichiers`;
    countEl.textContent = text;
    const items = currentItems();
    emptyEl.innerHTML = items.length ? '' : `<strong>${st.results ? 'Aucun résultat' : 'Aucun fichier sous ce seuil'}</strong>`;
  }

  function rowHtml(x: Item, i: number) {
    const active = i === st.active ? ' active' : '';
    const top = `style="top:${i * ROW}px"`;
    if (x.kind === 'fn') {
      const [, name, line, lines, exercised] = x.fn;
      const f = x.file;
      const fileName = f.p.slice(f.p.lastIndexOf('/') + 1);
      return `<div class="ex-row res${active}" role="option" id="ex-r-${i}" aria-selected="${Boolean(active)}" data-i="${i}" ${top} data-tip="${esc(f.p)}:${line}">
        ${svg('fn', 'ex-ico fn')}<span class="ex-name">${mark(name, x.pos)}</span><span class="ex-dir">${esc(fileName)}:${line}</span>${shareHtml(exercised, lines)}</div>`;
    }
    if (x.kind === 'file') {
      const n = x.node;
      const dir = n.path.slice(0, n.path.length - n.name.length - 1);
      const off = n.path.length - n.name.length;
      return `<div class="ex-row res${active}${n.path === st.openPath ? ' on' : ''}${n.f.l === null ? ' nocode' : ''}" role="option" id="ex-r-${i}" aria-selected="${Boolean(active)}" data-i="${i}" ${top} data-tip="${esc(n.path)}">
        ${svg('file', 'ex-ico')}<span class="ex-name">${mark(n.name, x.pos.filter((p) => p >= off).map((p) => p - off))}</span><span class="ex-dir">${mark(dir, x.pos.filter((p) => p < off))}</span>${marks(n.f.m, n.f.u)}${shareHtml(n.f.e, n.f.l)}</div>`;
    }
    const n = x.node;
    if (x.flat && !n.dir) {
      const dir = n.path.slice(0, Math.max(0, n.path.length - n.name.length - 1));
      const shortDir = dir.split('/').slice(-2).join('/');
      const missed = n.f.l ? Math.max(0, n.f.l - n.f.e) : 0;
      const cls = `ex-row res${n.path === st.openPath ? ' on' : ''}${active}`;
      const title = `${n.path} · ${n.f.e}/${n.f.l ?? 0} lignes (${missed} non couvertes)`;
      return `<div class="${cls}" role="option" id="ex-r-${i}" aria-selected="${n.path === st.openPath}" data-i="${i}" ${top} data-tip="${esc(title)}">
        ${svg('file', 'ex-ico')}<span class="ex-name">${esc(n.name)}</span>${shortDir ? `<span class="ex-dir">${esc(shortDir)}</span>` : ''}${missed ? `<span class="ex-flat-miss num" title="${missed} lignes non couvertes">−${missed}</span>` : ''}${marks(n.f.m, n.f.u)}${shareHtml(n.f.e, n.f.l)}</div>`;
    }
    const changed = st.changed.get(n.dir ? 'dir:' + n.path : n.path);
    const cls = `ex-row${n.dir ? ' dir' : ''}${!n.dir && n.path === st.openPath ? ' on' : ''}${!n.dir && n.f.l === null ? ' nocode' : ''}${active}${changed && Date.now() - changed < 1600 ? ' changed' : ''}`;
    const aria = `role="treeitem" id="ex-r-${i}" aria-level="${x.depth + 1}" aria-selected="${!n.dir && n.path === st.openPath}"${n.dir ? ` aria-expanded="${x.open}"` : ''}`;
    const indent = `<span class="ex-indent" style="width:${x.depth * 12}px"></span>`;
    const icon = n.dir ? svg(x.open ? 'foldOpen' : 'fold', 'ex-ico') : svg('file', 'ex-ico');
    const title = n.dir ? `${n.path}, ${nf.format(n.files)} fichiers${n.l ? `, ${n.e} / ${n.l} lignes exercées` : ''}` : n.path;
    const count = x.match !== null && filtering() ? `<span class="ex-match num">${nf.format(x.match)}</span>` : '';
    const share = n.dir ? (n.code ? shareHtml(n.e, n.l) : shareHtml(0, null)) : shareHtml(n.f.e, n.f.l);
    return `<div class="${cls}" ${aria} data-i="${i}" ${top} data-tip="${esc(title)}">${indent}${icon}<span class="ex-name">${esc(n.name)}</span>${count}${n.dir ? marks(n.m ? 1 : 0, n.u) : marks(n.f.m, n.f.u)}${share}</div>`;
  }

  function marks(m: number, u: number) {
    return `<span class="ex-marks">${m ? '<i class="ex-m" data-tip="version modifiée depuis la référence"></i>' : ''}${u ? '<i class="ex-u" data-tip="lignes modifiées non exercées"></i>' : ''}</span>`;
  }

  let painted = '';
  function paint() {
    const items = currentItems();
    const h = list.clientHeight || 400;
    const first = Math.max(0, Math.floor(list.scrollTop / ROW) - 8);
    const last = Math.min(items.length, Math.ceil((list.scrollTop + h) / ROW) + 8);
    let html = '';
    for (let i = first; i < last; i++) html += rowHtml(items[i], i);
    if (html !== painted) {
      rowsEl.innerHTML = html;
      painted = html;
    }
    const activeRow = st.active >= first && st.active < last ? `ex-r-${st.active}` : '';
    if (activeRow) list.setAttribute('aria-activedescendant', activeRow);
    else list.removeAttribute('aria-activedescendant');
    if (st.results && activeRow) input.setAttribute('aria-activedescendant', activeRow);
    else input.removeAttribute('aria-activedescendant');
  }

  let frame = 0;
  list.addEventListener('scroll', () => {
    st.scrollTop = list.scrollTop;
    if (!frame)
      frame = requestAnimationFrame(() => {
        frame = 0;
        paint();
      });
  });

  function scrollTo(i: number, center = false) {
    if (i < 0) return;
    const h = list.clientHeight;
    const top = i * ROW;
    if (center && (top < list.scrollTop || top + ROW > list.scrollTop + h)) list.scrollTop = Math.max(0, top - h / 2 + ROW / 2);
    else if (top < list.scrollTop) list.scrollTop = top;
    else if (top + ROW > list.scrollTop + h) list.scrollTop = top + ROW - h;
    st.scrollTop = list.scrollTop;
  }

  function setActive(i: number, center = false) {
    const items = currentItems();
    if (!items.length) return;
    st.active = Math.max(0, Math.min(items.length - 1, i));
    scrollTo(st.active, center);
    paint();
  }

  function toggle(node: TreeNode | undefined | null, open?: boolean) {
    if (!node?.dir) return;
    const row = st.rows.find((x) => x.node === node);
    const now = open ?? !(row ? row.open : st.expanded.has(node.path));
    if (now) {
      st.expanded.add(node.path);
      st.closed.delete(node.path);
    } else {
      st.expanded.delete(node.path);
      st.closed.add(node.path);
    }
    save();
    refresh();
  }

  function activate(i: number, keyboard = false) {
    const x = currentItems()[i];
    if (!x) return;
    st.active = i;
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
    if (!path || !st.root) return;
    const leaf = st.byPath.get(path);
    if (!leaf || leaf.dir) return;
    for (let n: DirNode | undefined = leaf.parent; n && n !== st.root; n = n.parent) {
      st.expanded.add(n.path);
      st.closed.delete(n.path);
    }
    save();
    if (filtering() && !passes(leaf.f)) {
      st.filter = 'tout';
      st.maxPct = 100;
      st.journey = '';
      save();
    }
    refresh(false);
    const i = st.rows.findIndex((x) => x.node === leaf);
    if (i >= 0) setActive(i, center);
  }

  function revealDir(path: string) {
    const node = st.byPath.get('dir:' + path) || [...st.byPath.values()].find((n) => n.dir && (n.path === path || n.path.startsWith(path + '/')) && path.length >= n.path.length - n.name.length);
    if (!node || !node.dir) return;
    for (let n: DirNode | undefined = node; n && n !== st.root; n = n.parent) st.expanded.add(n.path);
    save();
    refresh(false);
    const i = st.rows.findIndex((x) => x.node === node);
    if (i >= 0) setActive(i, true);
    list.focus({ preventScroll: true });
  }

  /* Clavier de l'arbre */
  list.addEventListener('keydown', (ev) => {
    const items = currentItems();
    const item = items[st.active];
    const x = item && item.kind === undefined ? item : null;
    const page = Math.max(1, Math.floor(list.clientHeight / ROW) - 1);
    const k = ev.key;
    if (k === 'ArrowDown') setActive(st.active < 0 ? 0 : st.active + 1);
    else if (k === 'ArrowUp') setActive(st.active < 0 ? 0 : st.active - 1);
    else if (k === 'PageDown') setActive(st.active + page);
    else if (k === 'PageUp') setActive(st.active - page);
    else if (k === 'Home') setActive(0);
    else if (k === 'End') setActive(items.length - 1);
    else if (k === 'ArrowRight' && x?.node?.dir) {
      if (!x.open) toggle(x.node, true);
      else setActive(st.active + 1);
    } else if (k === 'ArrowLeft' && x?.node) {
      if (x.node.dir && x.open) toggle(x.node, false);
      else {
        const parent = x.node.parent;
        const i = items.findIndex((y) => y.kind !== 'fn' && y.node === parent);
        if (i >= 0) setActive(i);
      }
    } else if (k === 'Enter' || k === ' ') activate(st.active, true);
    else if (k === '*' && x?.node) {
      for (const s of (x.node.parent || st.root!).kids) if (s.dir) st.expanded.add(s.path);
      save();
      refresh();
    } else if (k.length === 1 && !ev.metaKey && !ev.ctrlKey && !ev.altKey && k !== '/') {
      input.focus();
      return;
    } else if (k === '/') {
      input.focus();
    } else return;
    ev.preventDefault();
  });
  list.addEventListener('focus', () => {
    if (st.active < 0 && currentItems().length) setActive(0);
  });
  list.addEventListener('click', (ev) => {
    const row = (ev.target as HTMLElement).closest<HTMLElement>('.ex-row');
    if (!row) return;
    activate(Number(row.dataset.i));
    list.focus({ preventScroll: true });
  });

  /* Recherche */
  let qFrame = 0;
  input.addEventListener('input', () => {
    st.query = input.value;
    if (!qFrame)
      qFrame = requestAnimationFrame(() => {
        qFrame = 0;
        list.scrollTop = 0;
        refresh(false);
        opts.onMeasure?.('recherche');
      });
  });
  input.addEventListener('keydown', (ev) => {
    const items = currentItems();
    if (ev.key === 'ArrowDown') {
      if (st.results) setActive(st.active + 1);
      else {
        list.focus();
        if (st.active < 0) setActive(0);
      }
    } else if (ev.key === 'ArrowUp' && st.results) setActive(st.active - 1);
    else if (ev.key === 'Enter' && st.results && items[st.active]) activate(st.active, true);
    else if (ev.key === 'Escape') {
      if (st.query) clearQuery();
      else list.focus();
    } else return;
    ev.preventDefault();
  });

  maxInput.addEventListener('input', () => {
    st.maxPct = Math.max(0, Math.min(100, Number(maxInput.value)));
    if (st.maxPct < 100 && st.sort === 'tree') st.sort = 'weak';
    save();
    list.scrollTop = 0;
    refresh();
    opts.onFilter?.();
  });

  /* Filtres et outils */
  el.addEventListener('click', (ev) => {
    const mBtn = (ev.target as HTMLElement).closest<HTMLElement>('[data-ex-max]');
    if (mBtn) {
      st.maxPct = Number(mBtn.dataset.exMax ?? 100);
      if (st.maxPct < 100 && st.sort === 'tree') st.sort = 'weak';
      save();
      list.scrollTop = 0;
      refresh();
      opts.onFilter?.();
      return;
    }
    const sBtn = (ev.target as HTMLElement).closest<HTMLElement>('[data-ex-sort]');
    if (sBtn) {
      const next = sBtn.dataset.exSort as 'weak' | 'missed' | 'tree';
      st.sort = next;
      if (next === 'tree' && st.maxPct < 100) st.maxPct = 100;
      save();
      list.scrollTop = 0;
      refresh();
      opts.onFilter?.();
      return;
    }
    const f = (ev.target as HTMLElement).closest<HTMLElement>('[data-ex-filter]');
    if (f) {
      st.filter = f.dataset.exFilter || 'tout';
      st.closed.clear();
      save();
      list.scrollTop = 0;
      refresh();
      opts.onFilter?.();
      return;
    }
    if ((ev.target as HTMLElement).closest<HTMLElement>('[data-ex-collapse]')) {
      st.expanded.clear();
      for (const n of st.byPath.values()) if (n.dir) st.closed.add(n.path);
      save();
      list.scrollTop = 0;
      refresh(false);
      return;
    }
    if ((ev.target as HTMLElement).closest<HTMLElement>('[data-ex-reveal]')) {
      clearQuery();
      reveal(st.openPath, true);
      list.focus({ preventScroll: true });
      return;
    }
    const o = (ev.target as HTMLElement).closest<HTMLElement>('.ex-fn');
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
      if (st.filter === 'non exercé' && !(f.lines && f.exercised < f.lines)) return false;
      if (st.journey && !f.journeys.includes(st.journey)) return false;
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

  return {
    el,
    /** Nouvel arbre : l'état de l'arbre (dossiers dépliés, position, fichier ouvert) est gardé. */
    setTree(tree: CoverageTree) {
      const before = new Map();
      if (st.byPath.size) for (const [k, n] of st.byPath) before.set(k, n.dir ? `${n.e}/${n.l}/${n.m}/${n.u}` : `${n.f.e}/${n.f.l}/${n.f.m}/${n.f.u}`);
      st.tree = tree;
      const built = build(tree);
      st.root = built.root;
      st.byPath = built.byPath;
      if (before.size) {
        const now = Date.now();
        for (const [k, n] of st.byPath) {
          const v = n.dir ? `${n.e}/${n.l}/${n.m}/${n.u}` : `${n.f.e}/${n.f.l}/${n.f.m}/${n.f.u}`;
          if (before.has(k) && before.get(k) !== v) st.changed.set(k, now);
        }
        setTimeout(() => paint(), 1700);
      }
      if (st.journey && !tree.journeys.includes(st.journey)) st.journey = '';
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
      if (revealIt && st.root && !st.results) reveal(path, true);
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
      list.scrollTop = st.scrollTop;
      paint();
    },
    focusSearch() {
      input.focus();
      input.select();
    },
    get filter() {
      return st.filter;
    },
    get tree() {
      return st.tree;
    },
    fileOf(path: string) {
      const n = st.byPath.get(path);
      return n && !n.dir ? n.f : null;
    },
    paint,
  };
}
