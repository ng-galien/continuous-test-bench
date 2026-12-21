/* Vue Trace d'un rejeu : arbre du rejeu entier (pas → requête → service → SQL, branche après la réponse), barres sur la
 chronologie de chaque pas, et panneau posé par-dessus à droite au choix d'une ligne : requête SQL, échange HTTP,
 attributs, code exécuté par le pas dans l'arbre des sources et l'éditeur. L'élément est créé une fois. */

import type { TraceNode } from '../src/run-trace.ts';
import type { ShownFile, ShownStep, TraceView } from '../src/trace-view.ts';
import { applyTheme, cssVar, editorOptions, executedDecorations, flashLine, fontsReady, loadMonaco, modelFor, quietLanguages, repaintWhenTokenized, setDecorations, setLenses, type CodeEditor, type Monaco } from './code-editor.ts';
import { buildModel, parentRow, visibleRows, type Model, type Row, type TreeFile, type TreeSettings } from './source-tree.ts';
import { arrivalOf, barOf, declaredPath, defaultClosed, languageOfPath, formatSql, httpStatusOf, msText, NATURE_LABEL, natureOf, nodeFailed, statementOf, stepKey, stepRange, traceRows, type Nature, type Arrival, type TraceRow } from './trace-model.ts';
import { createTreeView, ICON, svg } from './tree-view.ts';
import { themedFileIcon, themedFolderIcon } from './file-icons.ts';
import { choice } from './ui.ts';

const ROW = 28;
const FILE_ROW = 24;
const esc = (v: unknown) => String(v ?? '').replace(/[&<>"']/g, (c) => (({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }) as Record<string, string>)[c]);
const plural = (n: number, one: string, many: string) => `${n} ${n > 1 ? many : one}`;

/** Ce que la vue reçoit de l'écran : adresses, issue d'un rejeu, heure. */
export type TraceHost = {
  /** Adresse de la vue Trace pour un objet (numéro de rejeu ou parcours/<nom>) et des réglages. */
  link: (obj: string, query?: string) => string;
  /** Fil d'en-tête cliquable : projet, parcours, rejeu, Trace. */
  crumbs: (run: TraceView['run']) => string;
  outcome: (o: string | null) => string;
  time: (t: string) => string;
};

/** Objet de l'adresse : un rejeu, ou le dernier rejeu d'un parcours. */
export type TraceTarget = { obj: string; project: string; q: URLSearchParams };

type Section = 'sql' | 'http' | 'attrs' | 'code';
const SECTIONS: Record<Section, { icon: string; label: string }> = {
  sql: { icon: 'sql', label: 'Requête SQL' },
  http: { icon: 'exchange', label: 'Échange HTTP' },
  attrs: { icon: 'attrs', label: 'Attributs' },
  code: { icon: 'code', label: 'Code du pas' },
};
const isSection = (s: string | null | undefined): s is Section => s === 'sql' || s === 'http' || s === 'attrs' || s === 'code';

const shortPath = (p: string) => p.split('/').slice(-2).join('/');
const statusClass = (s: number | null) => (s === null ? '' : s >= 500 ? 's5xx' : s >= 400 ? 's4xx' : s >= 300 ? 's3xx' : 's2xx');

/** Icône d'une ligne dépliable : une pile quand elle est fermée, l'icône seule quand elle est ouverte ; elle porte le clic. */
function twisty(name: string, open: boolean, expandable: boolean, i: number, label: string) {
  const paths = ICON[name] ?? ICON.file;
  const body = expandable && !open ? `<g class="tr-pile" transform="translate(1.6 1.6)">${paths}</g><g class="tr-front">${paths}</g>` : paths;
  const svgHtml = `<svg class="tr-ico" viewBox="-1 -1 23 23" aria-hidden="true">${body}</svg>`;
  return expandable
    ? `<span class="tr-twist" data-twist="${i}" role="button" tabindex="-1" aria-label="${open ? 'Replier' : 'Déplier'} ${esc(label)}">${svgHtml}</span>`
    : `<span class="tr-twist">${svgHtml}</span>`;
}

export function createTrace(h: TraceHost) {
  const st = {
    target: '',
    loadedFor: '',
    view: null as TraceView | null,
    error: '',
    loading: false,
    closed: new Set<string>(),
    rows: [] as TraceRow[],
    selected: '',
    section: '' as Section | '',
    q: new URLSearchParams(),
    project: '',
    timer: 0 as ReturnType<typeof setTimeout> | 0,
    file: null as ShownFile | null,
    /** Endroit où arrive le code de la ligne choisie, et la clé de cette ligne. */
    arrival: null as Arrival<ShownFile> | null,
    arrivalFor: '',
    fileText: new Map<string, string>(),
    filesFor: '',
    fileModel: null as Model | null,
    fileRows: [] as Row[],
    fileSettings: { filter: 'tout', maxPct: 100, sort: 'tree', journey: '', expanded: new Set<string>(), closed: new Set<string>() } as TreeSettings,
  };

  const el = document.createElement('div');
  el.className = 'tr';
  el.innerHTML = `
    <div class="tr-top"></div>
    <div class="tr-cols" aria-hidden="true"><span>Appel</span><span class="tr-col-bar">Chronologie du pas</span><span class="tr-col-dur">Durée</span></div>
    <div class="tr-tree" role="tree" tabindex="0" aria-label="Trace du rejeu"><div class="tr-spacer"></div><div class="tr-rows"></div></div>
    <div class="tr-empty"></div>
    <aside class="tr-panel" role="dialog" aria-labelledby="tr-ptitle" hidden>
      <header class="tr-ph"></header>
      <div class="tr-pbody"><nav class="tr-pnav" aria-label="Sections"></nav><div class="tr-pmain"></div></div>
    </aside>`;
  const q = (sel: string) => el.querySelector<HTMLElement>(sel)!;
  const top = q('.tr-top');
  const cols = q('.tr-cols');
  const list = q('.tr-tree');
  const emptyEl = q('.tr-empty');
  const panel = q('.tr-panel');
  const ph = q('.tr-ph');
  const pnav = q('.tr-pnav');
  const pmain = q('.tr-pmain');

  /**
   * Fichier déclaré par un span hors des fichiers exécutés du pas : ouvert à la version que le banc en a relevée au rejeu,
   * sinon (rejeu antérieur au relevé) à sa version actuelle (version vide).
   */
  const declaredFile = (step: ShownStep) => (path: string): ShownFile => {
    const tail = `/${path.replace(/^\.?\//, '')}`;
    const kept = step.declared?.find((d) => d.path.endsWith(tail));
    const full = kept?.path ?? declaredPath(step.files, path, st.view?.run.project ?? '');
    return { path: full, version: kept?.version ?? '', side: 'server', lines: [], ranges: '', kind: 'other', language: languageOfPath(full) };
  };
  const arrivalFor = (r: TraceRow) => arrivalOf(r.step, r.t === 'node' ? r.key : null, declaredFile(r.step));

  const view = createTreeView({
    list,
    spacer: q('.tr-spacer'),
    rows: q('.tr-rows'),
    rowHeight: ROW,
    idPrefix: 'tr-r',
    count: () => st.rows.length,
    row: (i, active, at) => rowHtml(st.rows[i], i, active, at),
    shape: (i) => {
      const r = st.rows[i];
      return r ? { expandable: r.expandable, open: r.open, parent: r.parent } : null;
    },
    onActivate: (i) => select(i),
    onToggle: (i, open) => toggle(i, open),
  });

  /* Données */

  const isFinished = () => Boolean(st.view?.run.finishedAt);
  async function load() {
    const target = st.target;
    if (!target) return;
    st.loading = true;
    const journey = /^parcours\/(.+)$/.exec(target);
    const url = journey
      ? `/api/journey/${encodeURIComponent(journey[1])}/trace${st.project ? `?project=${encodeURIComponent(st.project)}` : ''}`
      : `/api/run/${encodeURIComponent(target)}/trace`;
    try {
      const res = await fetch(url);
      const body: unknown = await res.json();
      if (st.target !== target) return;
      if (!res.ok) {
        st.error = res.status >= 500 ? 'Base du banc injoignable' : (body as { error?: string }).error || 'Trace illisible';
        st.view = null;
      } else {
        const next = body as TraceView;
        const first = st.loadedFor !== target || st.view?.run.id !== next.run.id;
        st.view = next;
        st.error = '';
        if (first) {
          st.closed = defaultClosed(next.trace);
          st.loadedFor = target;
          st.filesFor = '';
        }
      }
    } catch {
      if (st.target !== target) return;
      st.error = 'Écran de suivi injoignable';
    } finally {
      st.loading = false;
    }
    paintAll();
    if (st.timer) clearTimeout(st.timer);
    st.timer = 0;
    if (st.view && !isFinished() && el.isConnected)
      st.timer = setTimeout(() => {
        st.timer = 0;
        if (el.isConnected) void load();
      }, 2500);
  }

  /* Arbre */

  const ranges = new Map<number, number>();
  const rangeOf = (s: ShownStep) => {
    let r = ranges.get(s.step);
    if (r === undefined) ranges.set(s.step, (r = stepRange(s)));
    return r;
  };
  /** Le service n'est écrit que lorsqu'il change par rapport à la ligne parente. */
  const serviceChanges = (i: number) => {
    const r = st.rows[i];
    if (r.t !== 'node') return false;
    const p = st.rows[r.parent];
    return p?.t === 'node' ? p.node.service !== r.node.service : r.node.source === 'server';
  };

  function rowHtml(r: TraceRow, i: number, active: boolean, at: string) {
    const on = r.key === st.selected ? ' on' : '';
    const act = active ? ' active' : '';
    const pad = `style="padding-left:${6 + r.depth * 18}px"`;
    const aria = `role="treeitem" aria-level="${r.depth + 1}" aria-selected="${r.key === st.selected}"${r.expandable ? ` aria-expanded="${r.open}"` : ''}`;
    const range = rangeOf(r.step);
    const bar = (offset: number, dur: number, cls: string) => {
      const b = barOf(offset, dur, range);
      return `<span class="tr-bar"><i class="${cls}" style="left:${b.left}%;width:${b.width}%"></i></span>`;
    };
    if (r.t === 'step') {
      const s = r.step;
      const bad = s.outcome === 'failed';
      return `<div class="tr-row tr-step${bad ? ' bad' : ''}${on}${act}" ${aria} ${at}><span class="tr-lab" ${pad}>${twisty(r.open ? 'stepOpen' : 'step', r.open, r.expandable, i, `pas ${s.step}`)}<span class="tr-num num">${s.step}</span><b class="tr-name">${esc(s.action)}</b>${bad ? '<span class="tr-badge bad">échec</span>' : ''}<span class="tr-sub">${plural(s.spans, 'appel', 'appels')}${s.omittedSpans ? ` · ${s.omittedSpans} omis` : ''}</span>${s.error ? `<span class="tr-err">${esc(s.error)}</span>` : ''}</span>${bar(0, s.durationMs, 'k-step')}<span class="tr-dur num">${msText(s.durationMs)}</span></div>`;
    }
    if (r.t === 'after') {
      return `<div class="tr-row tr-after${on}${act}" ${aria} ${at}><span class="tr-lab" ${pad}>${twisty('after', r.open, true, i, 'après la réponse')}<span class="tr-name">après la réponse</span><span class="tr-sub">${plural(r.step.after.length, 'appel', 'appels')}</span></span><span class="tr-bar"></span><span class="tr-dur"></span></div>`;
    }
    if (r.t === 'net') {
      const bad = Boolean(r.failure) || r.status >= 500;
      return `<div class="tr-row k-browser${bad ? ' bad' : ''}${on}${act}" ${aria} ${at}><span class="tr-lab" ${pad}>${twisty('browser', false, false, i, '')}<b class="tr-name">${esc(r.method)} ${esc(r.path)}</b><span class="tr-badge ${bad ? 'bad' : statusClass(r.status)}">${esc(r.failure ?? r.status)}</span><span class="tr-sub">sans span</span></span><span class="tr-bar"></span><span class="tr-dur num">${msText(r.durationMs)}</span></div>`;
    }
    const n = r.node;
    const nat = natureOf(n);
    const bad = nodeFailed(n);
    const status = httpStatusOf(n);
    const sql = statementOf(n);
    const err = n.error ?? n.exceptions[0];
    const badge = n.http?.response.failure
      ? `<span class="tr-badge bad">${esc(n.http.response.failure)}</span>`
      : status !== null
        ? `<span class="tr-badge ${statusClass(status)}">${status}</span>`
        : bad
          ? '<span class="tr-badge bad">erreur</span>'
          : '';
    const svc = serviceChanges(i) ? `<span class="tr-svc">${esc(n.service)}</span>` : '';
    const linked = n.linked ? '<span class="tr-sub">lié</span>' : '';
    const later = n.afterMs !== undefined ? `<span class="tr-sub num">+${msText(n.afterMs)}</span>` : '';
    return `<div class="tr-row k-${nat}${bad ? ' bad' : ''}${on}${act}" ${aria} ${at}><span class="tr-lab" ${pad}>${twisty(nat, r.open, r.expandable, i, n.name)}<b class="tr-name">${esc(n.name)}</b>${badge}${svc}${later}${linked}${sql ? `<span class="tr-sql mono">${esc(sql)}</span>` : ''}${bad && err ? `<span class="tr-err">${esc(err.type ? `${err.type} : ${err.message}` : err.message)}</span>` : ''}</span>${bar(n.offsetMs, n.durationMs, `k-${nat}`)}<span class="tr-dur num">${msText(n.durationMs)}</span></div>`;
  }

  function rebuild() {
    st.rows = st.view ? traceRows(st.view.trace, st.closed) : [];
    ranges.clear();
  }

  function toggle(i: number, open?: boolean) {
    const r = st.rows[i];
    if (!r?.expandable) return;
    const now = open ?? !r.open;
    if (now) st.closed.delete(r.key);
    else st.closed.add(r.key);
    rebuild();
    view.active = st.rows.findIndex((x) => x.key === r.key);
    view.paint();
  }

  /* Sélection et panneau */

  /** Ligne d'une clé, même cachée sous une ligne fermée. */
  function findRow(key: string): TraceRow | undefined {
    if (!key || !st.view) return undefined;
    return st.rows.find((r) => r.key === key) ?? traceRows(st.view.trace, new Set()).find((r) => r.key === key);
  }

  function sectionsOf(r: TraceRow): Section[] {
    if (r.t === 'node') return [...(statementOf(r.node) ? (['sql'] as Section[]) : []), ...(r.node.http ? (['http'] as Section[]) : []), 'attrs', 'code'];
    if (r.t === 'step') return ['code', 'attrs'];
    return ['attrs', 'code'];
  }

  function urlState() {
    const qs = new URLSearchParams(st.q);
    qs.delete('noeud');
    qs.delete('pas');
    qs.delete('vue');
    const r = findRow(st.selected);
    if (r) {
      qs.set('pas', String(r.step.step));
      if (r.t !== 'step') qs.set('noeud', r.key);
      else qs.set('noeud', r.key);
      if (st.section && st.section !== sectionsOf(r)[0]) qs.set('vue', st.section);
    }
    st.q = qs;
    applied = appliedKey();
    const want = h.link(st.target, qs.toString());
    if (location.hash !== want) history.replaceState(null, '', want);
  }

  function select(i: number) {
    const r = st.rows[i];
    if (!r) return;
    st.selected = r.key;
    const secs = sectionsOf(r);
    if (!isSection(st.section) || !secs.includes(st.section)) st.section = secs[0];
    view.paint();
    paintPanel();
    urlState();
  }

  function closePanel() {
    st.selected = '';
    st.section = '';
    panel.hidden = true;
    el.classList.remove('panel-open');
    view.paint();
    urlState();
    list.focus({ preventScroll: true });
  }

  function panelHead(r: TraceRow) {
    let icon = 'step';
    let title = '';
    const meta: string[] = [];
    if (r.t === 'step') {
      title = `Pas ${r.step.step} · ${r.step.action}`;
      meta.push(msText(r.step.durationMs), plural(r.step.spans, 'appel', 'appels'));
    } else if (r.t === 'node') {
      icon = natureOf(r.node);
      title = r.node.name;
      meta.push(r.node.service, msText(r.node.durationMs), `pas ${r.step.step}`);
      const a = arrivalFor(r);
      if (a && a.source !== 'estimate') meta.push(`${a.fn ? `${a.fn} · ` : ''}${shortPath(a.file.path)}:${a.line}${a.source === 'ancestor' ? ' (appel parent)' : ''}${a.executed ? '' : ' (non exécuté)'}`);
    } else if (r.t === 'after') {
      icon = 'after';
      title = 'Après la réponse';
      meta.push(`pas ${r.step.step}`);
    } else {
      icon = 'browser';
      title = `${r.method} ${r.path}`;
      meta.push(`pas ${r.step.step}`);
    }
    ph.innerHTML = `<span class="tr-ph-ico k-${icon}">${svg(icon)}</span><div class="tr-ph-text"><h2 id="tr-ptitle" title="${esc(title)}">${esc(title)}</h2><span class="tr-ph-meta">${meta.map(esc).join(' · ')}</span></div><button type="button" class="icon-btn tr-close" data-tr-close aria-label="Fermer" data-tip="Fermer">${svg('close')}</button>`;
  }

  function paintPanel() {
    const r = findRow(st.selected);
    if (!r) {
      panel.hidden = true;
      el.classList.remove('panel-open');
      return;
    }
    const secs = sectionsOf(r);
    if (!isSection(st.section) || !secs.includes(st.section)) st.section = secs[0];
    panel.hidden = false;
    el.classList.add('panel-open');
    panelHead(r);
    pnav.innerHTML = secs
      .map((s) => `<button type="button" class="tr-pn" data-tr-section="${s}" aria-current="${s === st.section}" data-tip="${SECTIONS[s].label}">${svg(SECTIONS[s].icon)}<span>${SECTIONS[s].label}</span></button>`)
      .join('');
    paintSection(r);
  }

  const dl = (entries: [string, string][]) => `<dl class="tr-dl">${entries.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${v}</dd>`).join('')}</dl>`;
  const valueHtml = (v: unknown) => `<span class="mono">${esc(typeof v === 'object' ? JSON.stringify(v) : v)}</span>`;

  function paintSection(r: TraceRow) {
    const sec = st.section;
    if (sec === 'sql' && r.t === 'node') {
      const text = formatSql(statementOf(r.node) ?? '');
      const a = r.node.attributes;
      const facts = [a['db.system'] ?? a['db.system.name'], a['db.namespace'] ?? a['db.name'], a['db.operation.name'] ?? a['db.operation']].filter((x): x is string => typeof x === 'string' && x !== '');
      pmain.innerHTML = `${facts.length ? `<div class="tr-pfacts">${facts.map((x) => `<span class="tag">${esc(x)}</span>`).join('')}</div>` : ''}<div class="tr-edit" data-editor></div>`;
      void showText(`trace-sql/${r.node.traceId}/${r.node.spanId}`, text, 'sql');
      return;
    }
    if (sec === 'http' && r.t === 'node' && r.node.http) {
      const x = r.node.http;
      const res = x.response;
      const status = res.failure ? `<span class="tr-badge bad">${esc(res.failure)}</span>` : `<span class="tr-badge ${statusClass(res.status)}">${res.status}</span>`;
      const headers = Object.entries(res.headers ?? {});
      const body: unknown = res.body;
      const bodyText = body === undefined || body === null ? '' : typeof body === 'string' ? body : JSON.stringify(body, null, 2);
      pmain.innerHTML = `<div class="tr-req"><span class="http-meth">${esc(x.request.method)}</span><span class="mono tr-req-path">${esc(x.request.path)}</span>${status}${res.durationMs !== undefined ? `<span class="num faint">${msText(res.durationMs)}</span>` : ''}</div>${headers.length ? `<div class="tr-ptitle">En-têtes de réponse</div>${dl(headers.map(([k, v]) => [k, valueHtml(v)]))}` : ''}${bodyText ? `<div class="tr-ptitle">Corps de réponse</div><div class="tr-edit short" data-editor></div>` : ''}`;
      if (bodyText) void showText(`trace-body/${r.node.traceId}/${r.node.spanId}`, bodyText, typeof body === 'string' ? 'plaintext' : 'json');
      return;
    }
    if (sec === 'code') {
      paintCode(r);
      return;
    }
    if (r.t === 'step') {
      const s = r.step;
      pmain.innerHTML = `${s.error ? `<div class="tr-perr">${esc(s.error)}</div>` : ''}${dl([
        ['action', esc(s.action)],
        ['issue', s.outcome === 'failed' ? '<span class="tr-badge bad">échec</span>' : 'fait'],
        ['durée', msText(s.durationMs)],
        ['appels', String(s.spans)],
        ['services', esc(s.services.join(', '))],
        ...(s.traceId ? ([['trace', valueHtml(s.traceId)]] as [string, string][]) : []),
        ['fichiers exécutés', String(s.files.length)],
      ])}`;
      return;
    }
    if (r.t === 'node') {
      const n = r.node;
      const errs = [...(n.error ? [n.error] : []), ...n.exceptions.filter((e) => !n.error || e.message !== n.error.message)];
      pmain.innerHTML = `${errs.map((e) => `<div class="tr-perr">${e.type ? `<b>${esc(e.type)}</b> ` : ''}${esc(e.message)}</div>`).join('')}${dl([
        ['nature', NATURE_LABEL[natureOf(n)]],
        ['service', esc(n.service)],
        ['début', `+${msText(n.offsetMs)}`],
        ['durée', msText(n.durationMs)],
        ['état', n.status === 'error' ? '<span class="tr-badge bad">erreur</span>' : n.status === 'ok' ? 'ok' : 'non renseigné'],
        ...(n.afterMs !== undefined ? ([['après la réponse', `+${msText(n.afterMs)}`]] as [string, string][]) : []),
        ...Object.entries(n.attributes)
          .filter(([k]) => k !== 'db.query.text' && k !== 'db.statement')
          .map(([k, v]) => [k, valueHtml(v)] as [string, string]),
      ])}`;
      return;
    }
    if (r.t === 'net') {
      pmain.innerHTML = dl([
        ['requête', `${esc(r.method)} <span class="mono">${esc(r.path)}</span>`],
        ['réponse', esc(r.failure ?? r.status)],
        ['durée', msText(r.durationMs)],
      ]);
      return;
    }
    pmain.innerHTML = dl([
      ['appels', String(r.step.after.length)],
      ['pas', String(r.step.step)],
    ]);
  }

  /* Éditeur du panneau : un seul, déplacé d'une section à l'autre. */

  const edHost = document.createElement('div');
  edHost.className = 'tr-editor-host';
  let editor: CodeEditor | null = null;
  let shown = '';

  async function editorReady(): Promise<{ monaco: Monaco; editor: CodeEditor } | null> {
    const slot = pmain.querySelector<HTMLElement>('[data-editor]');
    if (!slot) return null;
    if (edHost.parentElement !== slot) slot.appendChild(edHost);
    let monaco: Monaco;
    try {
      monaco = await loadMonaco();
    } catch {
      slot.innerHTML = '<div class="empty">Éditeur indisponible</div>';
      return null;
    }
    await fontsReady(monaco);
    applyTheme(monaco);
    quietLanguages(monaco);
    editor ??= monaco.editor.create(edHost, { ...editorOptions(Math.max(320, panel.clientWidth - 140)), minimap: { enabled: false }, codeLens: false, stickyScroll: { enabled: false } });
    if (!edHost.isConnected) return null;
    return { monaco, editor };
  }

  async function showText(key: string, text: string, language: string) {
    shown = key;
    const ready = await editorReady();
    if (!ready || shown !== key) return;
    const model = modelFor(ready.monaco, key, language, text, language);
    if (ready.editor.getModel() !== model) ready.editor.setModel(model);
    setDecorations(ready.editor, []);
    ready.editor.updateOptions({ wordWrap: language === 'sql' ? 'on' : 'off' });
    ready.editor.layout();
    repaintWhenTokenized(ready.monaco, [ready.editor], language);
  }

  /* Code du pas : fichiers exécutés dans l'arbre des sources, le fichier choisi dans l'éditeur. */

  const filesEl = document.createElement('div');
  filesEl.className = 'tr-files';
  filesEl.setAttribute('role', 'tree');
  filesEl.setAttribute('tabindex', '0');
  filesEl.setAttribute('aria-label', 'Fichiers exécutés par le pas');
  filesEl.innerHTML = '<div class="tr-fspacer"></div><div class="tr-frows"></div>';
  const stepFiles = new Map<string, ShownFile>();
  const fileView = createTreeView({
    list: filesEl,
    spacer: filesEl.querySelector<HTMLElement>('.tr-fspacer')!,
    rows: filesEl.querySelector<HTMLElement>('.tr-frows')!,
    rowHeight: FILE_ROW,
    idPrefix: 'tr-f',
    count: () => st.fileRows.length,
    row: (i, active, at) => fileRowHtml(i, active, at),
    shape: (i) => {
      const r = st.fileRows[i];
      return r ? { expandable: r.node.dir, open: r.open, parent: parentRow(st.fileRows, i) } : null;
    },
    onActivate: (i) => {
      const r = st.fileRows[i];
      if (!r) return;
      if (r.node.dir) fileToggle(i);
      else openFile(r.node.path);
    },
    onToggle: (i, open) => fileToggle(i, open),
  });

  function fileRowHtml(i: number, active: boolean, at: string) {
    const r = st.fileRows[i];
    const n = r.node;
    const cur = !n.dir && n.path === st.file?.path;
    const cls = `ex-row${n.dir ? ' dir' : ''}${cur ? ' on' : ''}${active ? ' active' : ''}`;
    const aria = `role="treeitem" aria-level="${r.depth + 1}" aria-selected="${cur}"${n.dir ? ` aria-expanded="${r.open}"` : ''}`;
    const indent = `<span class="ex-indent" style="width:${r.depth * 12}px"></span>`;
    if (n.dir) return `<div class="${cls}" ${aria} ${at} data-tip="${esc(n.path)}">${indent}${themedFolderIcon(n.path, r.open, 'ex-fi')}<span class="ex-name">${esc(n.name)}</span><span class="tr-fl num">${n.files}</span></div>`;
    const f = stepFiles.get(n.path);
    return `<div class="${cls}" ${aria} ${at} data-tip="${esc(`${n.path} · lignes ${f?.ranges ?? ''}`)}">${indent}${themedFileIcon(n.path, 'ex-fi')}<span class="ex-name">${esc(n.name)}</span><span class="tr-side">${f?.side === 'browser' ? 'navigateur' : 'serveur'}</span><span class="tr-fl num">${plural(n.f.e, 'ligne', 'lignes')}</span></div>`;
  }

  function fileRefresh() {
    st.fileRows = visibleRows(st.fileModel, st.fileSettings, []).rows;
    fileView.paint();
  }

  function fileToggle(i: number, open?: boolean) {
    const r = st.fileRows[i];
    if (!r?.node.dir) return;
    const now = open ?? !r.open;
    if (now) st.fileSettings.expanded.add(r.node.path);
    else st.fileSettings.expanded.delete(r.node.path);
    fileRefresh();
  }

  const fileBar = (f: ShownFile) => `${themedFileIcon(f.path, 'ex-fi')}<span class="mono tr-fpath" title="${esc(f.path)}">${esc(f.path)}</span><span class="faint mono">${f.version ? esc(f.version.slice(0, 10)) : 'version actuelle'}</span>`;

  /** Arrivée nommée : fonction, fichier et ligne, et d'où vient l'endroit. */
  function arrivalHtml(a: Arrival<ShownFile>) {
    const where = `<span class="mono">${esc(shortPath(a.file.path))}:${a.line}</span>`;
    const fn = a.fn ? `<b class="mono">${esc(a.fn)}</b>` : '';
    const from = !a.executed ? 'déclaré par le span, non exécuté dans ce pas · version actuelle' : a.source === 'span' ? 'arrivée du span' : a.source === 'ancestor' ? `arrivée de l'appel parent <span class="mono">${esc(a.via ?? '')}</span>` : 'estimée : première ligne exécutée';
    return `<div class="tr-arrive ${a.source}${a.executed ? '' : ' unexecuted'}">${svg('target')}${fn}${where}<span class="faint">${from}</span></div>`;
  }

  function paintCode(r: TraceRow) {
    const step = r.step;
    const files = step.files;
    if (!files.length) {
      pmain.innerHTML = '<div class="empty">Aucun fichier exécuté</div>';
      return;
    }
    const key = `${st.view?.run.id}|${step.step}`;
    if (st.filesFor !== key) {
      st.filesFor = key;
      stepFiles.clear();
      for (const f of files) stepFiles.set(f.path, f);
      const tree: TreeFile[] = files.map((f) => ({ p: f.path, k: f.kind, s: f.side, l: f.lines.length, e: f.lines.length, fh: 0, fn: 0, m: 0, u: 0, j: [] }));
      st.fileModel = buildModel(tree);
      st.fileSettings.expanded = new Set([...st.fileModel.byPath.values()].filter((n) => n.dir).map((n) => n.path));
      st.file = (st.file && stepFiles.get(st.file.path)) || files.find((f) => f.side === 'server') || files[0];
      fileView.top();
    }
    if (st.arrivalFor !== r.key) {
      st.arrivalFor = r.key;
      st.arrival = arrivalFor(r);
      if (st.arrival) st.file = st.arrival.file;
    }
    const f = st.file;
    const a = st.arrival;
    pmain.innerHTML = `<div class="tr-code"><div class="tr-fslot"></div><div class="tr-fbar">${f ? fileBar(f) : ''}</div>${a ? arrivalHtml(a) : ''}<div class="tr-edit" data-editor></div></div>`;
    pmain.querySelector('.tr-fslot')!.appendChild(filesEl);
    fileRefresh();
    fileView.restore();
    if (f) void showFile(f);
  }

  function openFile(path: string) {
    const f = stepFiles.get(path);
    if (!f) return;
    st.file = f;
    fileView.paint();
    const bar = pmain.querySelector('.tr-fbar');
    if (bar) bar.innerHTML = fileBar(f);
    void showFile(f);
  }

  async function showFile(f: ShownFile) {
    const key = `file/${f.version}/${f.path}`;
    shown = key;
    let text = st.fileText.get(key);
    if (text === undefined) {
      try {
        const res = await fetch(`/api/source?path=${encodeURIComponent(f.path)}${f.version ? `&version=${encodeURIComponent(f.version)}` : ''}`);
        const body = (await res.json()) as { content?: string; error?: string };
        if (!res.ok || typeof body.content !== 'string') throw new Error(body.error || 'Source inconnue');
        text = body.content;
        st.fileText.set(key, text);
      } catch {
        if (shown !== key) return;
        const slot = pmain.querySelector<HTMLElement>('[data-editor]');
        if (slot) slot.innerHTML = '<div class="empty">Version du fichier absente</div>';
        return;
      }
    }
    const ready = await editorReady();
    if (!ready || shown !== key) return;
    const model = modelFor(ready.monaco, f.path, f.version, text, f.language);
    if (ready.editor.getModel() !== model) ready.editor.setModel(model);
    setLenses(model, []);
    ready.editor.updateOptions({ wordWrap: 'off' });
    // Une ligne déclarée au-delà de la fin du fichier ouvert n'est pas marquée.
    const a = st.arrival && st.arrival.file.path === f.path && st.arrival.line <= model.getLineCount() ? st.arrival : null;
    const monaco = ready.monaco;
    const arrive = a
      ? [
          {
            range: new monaco.Range(a.line, 1, a.line, 1),
            options: {
              isWholeLine: true,
              className: `tr-arrive-line ${a.source}`,
              glyphMarginClassName: 'tr-arrive-glyph',
              overviewRuler: { color: cssVar('--blue'), position: monaco.editor.OverviewRulerLane.Full },
              after: { content: `  ◂ ${a.fn ? `${a.fn} · ` : ''}${a.source === 'estimate' ? 'arrivée estimée' : 'arrivée'}`, inlineClassName: 'tr-arrive-after' },
            },
          },
        ]
      : [];
    setDecorations(ready.editor, [...executedDecorations(monaco, f.lines.filter((l) => l !== a?.line)), ...arrive]);
    ready.editor.updateOptions({ glyphMargin: true });
    ready.editor.layout();
    repaintWhenTokenized(monaco, [ready.editor], f.language);
    if (a) {
      ready.editor.revealLineInCenter(a.line);
      ready.editor.setPosition({ lineNumber: a.line, column: 1 });
    } else if (f.lines.length) flashLine(monaco, ready.editor, f.lines[0]);
  }

  /* En-tête */

  function paintTop() {
    const v = st.view;
    if (!v) {
      top.innerHTML = '<div class="view-head"><h1>Trace</h1></div>';
      return;
    }
    const t = v.trace;
    const r = v.run;
    const latest = st.target.startsWith('parcours/');
    const idx = v.history.findIndex((x) => x.id === r.id);
    const older = idx >= 0 ? v.history[idx + 1] : undefined;
    const newer = idx > 0 ? v.history[idx - 1] : undefined;
    const pick = choice({
      id: 'tr-run',
      label: 'Rejeu',
      value: String(r.id),
      options: v.history.map((x) => ({ value: String(x.id), label: `#${x.id} · ${h.time(x.at)}`, glyph: `<span class="dot ${x.outcome === 'clean' ? 'ok' : x.outcome === null ? 'busy' : x.outcome === 'interrupted' ? '' : 'bad'}"></span>` })),
      onPick: (value) => {
        location.hash = h.link(value);
      },
    });
    const arrow = (to: { id: number } | undefined, dir: 'prev' | 'next') => {
      const label = dir === 'prev' ? 'Rejeu précédent' : 'Rejeu suivant';
      return `<a class="icon-btn sm tr-nav${to ? '' : ' off'}" ${to ? `href="${esc(h.link(String(to.id)))}"` : 'aria-disabled="true"'} aria-label="${label}" data-tip="${label}"><svg viewBox="0 0 20 20" aria-hidden="true"><path d="${dir === 'prev' ? 'M12.5 4.5 7 10l5.5 5.5' : 'M7.5 4.5 13 10l-5.5 5.5'}"/></svg></a>`;
    };
    const natures = new Set<Nature>();
    const visit = (n: TraceNode) => {
      natures.add(natureOf(n));
      n.children.forEach(visit);
    };
    for (const s of t.steps) {
      s.tree.forEach(visit);
      s.after.forEach(visit);
      if (s.network.length) natures.add('browser');
    }
    const legend = (['bench', 'browser', 'server', 'sql'] as Nature[])
      .filter((n) => natures.has(n))
      .map((n) => `<span class="tr-leg k-${n}">${svg(n, 'tr-leg-ico')}<span>${NATURE_LABEL[n]}</span></span>`)
      .join('');
    top.innerHTML = `${h.crumbs(r)}<div class="view-head tr-vh"><h1>Trace</h1><div class="tr-runnav">${latest ? '<span class="tag blue">dernier rejeu</span>' : ''}${arrow(older, 'prev')}${pick}${arrow(newer, 'next')}</div></div><div class="tr-summary"><strong class="mono tr-journey">${esc(r.journey)}</strong>${r.project ? `<span class="proj">${esc(r.project)}</span>` : ''}${h.outcome(r.finishedAt ? r.outcome : null)}<span class="faint num">${esc(h.time(r.startedAt))}</span><span class="tr-facts num">${plural(t.steps.length, 'pas', 'pas')} · ${plural(t.spans, 'appel', 'appels')} · ${plural(t.services.length, 'service', 'services')}${t.errors ? ` · <span class="tr-bad">${plural(t.errors, 'erreur', 'erreurs')}</span>` : ''}</span><span class="tr-legend">${legend}</span></div>`;
  }

  function paintAll() {
    paintTop();
    rebuild();
    emptyEl.innerHTML = st.error ? `<div class="empty"><strong>${esc(st.error)}</strong></div>` : !st.view ? '<div class="loading">chargement</div>' : !st.rows.length ? '<div class="empty"><strong>Aucun pas enregistré</strong></div>' : '';
    list.hidden = !st.rows.length;
    cols.hidden = !st.rows.length;
    sizeTree();
    applyQuery();
    view.paint();
    // Relecture d'un rejeu en cours : le panneau reste tel quel, sauf si sa ligne a disparu.
    if (st.selected && !findRow(st.selected)) closePanel();
    else if (st.selected && panel.hidden) paintPanel();
  }

  /** Pas et nœud désignés par l'adresse : la ligne est amenée dans la vue et le panneau ouvert. */
  let applied = '';
  const appliedKey = () => `${st.view?.run.id ?? ''}|${st.q.get('pas') ?? ''}|${st.q.get('noeud') ?? ''}|${st.q.get('vue') ?? ''}`;
  function applyQuery() {
    if (!st.view) return;
    const key = appliedKey();
    if (applied === key) return;
    applied = key;
    const node = st.q.get('noeud');
    const step = Number(st.q.get('pas')) || 0;
    const want = node || (step ? `pas:${step}` : '');
    if (!want) return;
    const target = findRow(want);
    if (!target) return;
    st.closed.delete(stepKey(target.step));
    if (target.t === 'node' && target.after) st.closed.delete(`apres:${target.step.step}`);
    rebuild();
    let i = st.rows.findIndex((r) => r.key === want);
    if (i < 0) {
      // Ancêtres fermés : tout le pas est ouvert.
      for (const r of traceRows(st.view.trace, new Set())) if (r.step === target.step) st.closed.delete(r.key);
      rebuild();
      i = st.rows.findIndex((r) => r.key === want);
    }
    if (i < 0) return;
    view.setActive(i, true);
    if (node) {
      st.selected = want;
      const sec = st.q.get('vue');
      st.section = isSection(sec) ? sec : '';
      paintPanel();
    }
  }

  function sizeTree() {
    if (!el.isConnected) return;
    // Hauteur prise sur la position dans la page, pas dans la fenêtre : la page entière tient dans la fenêtre, sans défilement.
    const main = el.closest<HTMLElement>('.main');
    const below = main ? parseFloat(getComputedStyle(main).paddingBottom) || 0 : 0;
    const topInPage = list.getBoundingClientRect().top + window.scrollY;
    list.style.height = `${Math.max(320, window.innerHeight - topInPage - below - 4)}px`;
  }

  /* Gestes */

  list.addEventListener(
    'click',
    (ev) => {
      const tw = (ev.target as HTMLElement).closest<HTMLElement>('[data-twist]');
      if (!tw) return;
      ev.stopPropagation();
      const i = Number(tw.dataset.twist);
      view.active = i;
      toggle(i);
      list.focus({ preventScroll: true });
    },
    true,
  );
  panel.addEventListener('click', (ev) => {
    const target = ev.target as HTMLElement;
    if (target.closest('[data-tr-close]')) return closePanel();
    const s = target.closest<HTMLElement>('[data-tr-section]')?.dataset.trSection;
    if (isSection(s)) {
      st.section = s;
      paintPanel();
      urlState();
    }
  });
  pnav.addEventListener('keydown', (ev) => {
    if (ev.key !== 'ArrowDown' && ev.key !== 'ArrowUp') return;
    const items = [...pnav.querySelectorAll<HTMLElement>('[data-tr-section]')];
    const at = items.indexOf(document.activeElement as HTMLElement);
    items[(at + (ev.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length]?.focus();
    ev.preventDefault();
  });
  document.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape' && !panel.hidden && el.isConnected && !document.querySelector('.ch-pop')) {
      ev.preventDefault();
      closePanel();
    }
  });
  window.addEventListener('resize', () => {
    if (!el.isConnected) return;
    sizeTree();
    view.paint();
    editor?.layout();
  });

  return {
    el,
    /** Objet de l'adresse : la trace est relue quand il change ; le nœud désigné est ouvert. */
    show(t: TraceTarget) {
      st.project = t.project;
      st.q = new URLSearchParams(t.q);
      if (t.obj !== st.target) {
        if (st.timer) clearTimeout(st.timer);
        st.timer = 0;
        st.target = t.obj;
        st.view = null;
        st.error = '';
        st.selected = '';
        st.section = '';
        st.filesFor = '';
        applied = '';
        panel.hidden = true;
        el.classList.remove('panel-open');
        view.top();
        paintAll();
        void load();
      } else if (st.view) {
        applyQuery();
        view.paint();
      }
    },
    /** Rattachement après un rendu de la rubrique : taille et position rendues, relecture si le rejeu court encore. */
    attached() {
      sizeTree();
      view.restore();
      if (st.view && !isFinished() && !st.timer && !st.loading) void load();
    },
  };
}
