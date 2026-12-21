// Rubrique Couverture du code : explorateur des fichiers, source et couverture dans l'éditeur.
import { createExplorer, sharePercent, type Explorer } from './explorer.ts';
import { applyTheme, coverageDecorations, coverageLenses, diffOptions, editorOptions, flashLine, fontsReady, loadedMonaco, loadMonaco, modelFor, quietLanguages, repaintWhenTokenized, setDecorations, setLenses, uncoveredBlocks } from './code-editor.ts';
import { state, render } from './state.ts';
import { empty, nf, info, esc, time, plural, byId, svg, briefNames, tag } from './format.ts';
import { href, covHref, currentView } from './links.ts';
import { short, scopedTree, scoped } from './scope.ts';
import { src, saveSrc } from './source.ts';

export function viewCouverture(s: any) {
  const c = s.coverage;
  if (!c) return `<div class="view-head"><h1>Couverture du code</h1></div>${empty('Couverture indisponible', '')}`;
  const notCovered = c.notAttested ?? Math.max(0, (c.lines ?? 0) - (c.exercised ?? 0));
  const figures = `<div class="figures">
    <div class="figure"><div class="figure-value num">${nf.format(c.exercisedShare)} %</div><div class="figure-name">Couverture globale ${info("Part des lignes de code exécutées par les parcours ou au démarrage du serveur. Utilisez les compteurs ci-contre pour distinguer ce qui est réellement testé de ce qui n'est jamais exécuté.")}</div></div>
    ${c.byStep === undefined ? `<div class="figure"><div class="figure-value num">${nf.format(c.exercised)} / ${nf.format(c.lines)}</div><div class="figure-name">Lignes couvertes</div></div>` : `<div class="figure"><div class="figure-value num">${nf.format(c.byStep)}</div><div class="figure-name"><i class="lg hit"></i>Testé par les parcours</div></div>
    <div class="figure"><div class="figure-value num">${nf.format(c.startupOnly ?? 0)}</div><div class="figure-name"><i class="lg boot"></i>Chargé au démarrage</div></div>
    <div class="figure"><div class="figure-value num ${notCovered ? '' : 'green'}">${nf.format(notCovered)}</div><div class="figure-name"><i class="lg miss"></i>Non couvert</div></div>`}
    <div class="figure"><div class="figure-value num ${c.uncovered.length ? 'red' : 'green'}">${c.uncovered.length}</div><div class="figure-name">Modifiées non couvertes</div></div>
  </div>`;
  const unc = c.uncovered.length
    ? `<div class="table-wrap"><table><thead><tr><th class="sticky">Fichier</th><th>Fonction</th><th>Lignes modifiées</th><th class="tight">Changement</th></tr></thead><tbody>${c.uncovered.map((u: any) => `<tr class="click" data-source="${esc(u.file)}|${u.lines?.[0] || 1}" tabindex="0"><td class="mono sticky">${esc(short(u.file))}</td><td class="mono warn">${esc(u.function)}</td><td class="num">${esc(u.lines.join(', '))}</td><td class="tight num">${u.change} <span class="faint">${time(u.at)}</span></td></tr>`).join('')}</tbody></table></div>`
    : empty('Tout le code modifié est couvert', '');
  const basis = c.journeys.length
    ? `<a class="faint cov-basis" href="${esc(href('parcours'))}">Mesurée sur ${plural(c.journeys.length, 'parcours', 'parcours')}</a>`
    : '<span class="faint">Aucun parcours mesuré</span>';
  return `<div class="view-head"><h1>Couverture du code</h1>${basis}</div>${figures}
    ${sourcePanel(c)}
    <h2>Code modifié non couvert</h2>${unc}`;
}

export let explorer: Explorer | null = null;
export function getExplorer() {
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

export const sectionNarrow = () => (byId('main')?.clientWidth || 1000) - 34 < 640;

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
    const missBlocks = uncoveredBlocks(view);
    const missCtrl = missBlocks.length && src.mode !== 'différence'
      ? `<span class="miss-nav"><button type="button" class="btn sm" data-miss-nav="-1" title="Bloc non couvert précédent">▲</button><button type="button" class="btn sm" data-miss-nav="1" title="Aller au prochain bloc non couvert">▼ Bloc non couvert <span id="miss-pos" class="num">${src.missIdx >= 0 && src.missIdx < missBlocks.length ? `${src.missIdx + 1} / ${missBlocks.length}` : `${missBlocks.length}`}</span></button><button type="button" class="btn sm" data-miss-only aria-pressed="${src.missOnly}" title="Afficher uniquement le contexte autour des lignes non couvertes">Contexte non couvert</button></span>`
      : '';
    legend = `<div class="src-legend">
        ${src.mode === 'différence' ? `<span class="diff-nav"><span class="diff-sides"><b>référence</b><span class="faint">|</span><b>courante</b></span><button type="button" class="btn sm" data-diff-nav="-1">précédente</button><span id="diff-pos" class="num">${esc(diffPosText())}</span><button type="button" class="btn sm" data-diff-nav="1">suivante</button></span>` : ''}
        ${missCtrl}
        <span>Couverture <b class="num">${view.counts.exercised} / ${view.counts.lines}</b> <span class="num">${sharePercent(view.counts.exercised, view.counts.lines)} %</span></span>
        <span><i class="lg hit"></i>Testé par les parcours <b class="num">${view.counts.byStep ?? view.counts.exercised - (view.counts.startup ?? 0)}</b></span>
        <span><i class="lg boot"></i>Chargé au démarrage <b class="num">${view.counts.startup ?? 0}</b></span>
        <span><i class="lg miss"></i>Non couvert <b class="num">${view.counts.notAttested ?? view.counts.missed}</b></span>
        ${src.mode === 'référence' ? '' : `<span><i class="lg changed"></i>Modifiées non couvertes <b class="num">${changed.reduce((n: any, u: any) => n + u.lines.length, 0)}</b></span>`}
        <span class="src-journeys" title="${esc((src.mode === 'référence' ? d.seen.journeys : d.journeys).join(', '))}">${esc(briefNames(src.mode === 'référence' ? d.seen.journeys : d.journeys, 3) || 'aucun parcours')}</span>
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

export function mountExplorer() {
  const slot = byId('explorer-slot');
  if (!slot || !src.tree) return;
  const ex = getExplorer();
  if (ex.el.parentElement !== slot) {
    slot.textContent = '';
    slot.appendChild(ex.el);
    ex.attached();
  }
}

export function initExplorerSplit() {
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

export const ed: { [k: string]: any } = { host: null, single: null, diff: null, changes: [], diffIdx: -1, jump: false };

function diffPosText() {
  if (!ed.changes.length) return ed.diff ? 'aucune différence' : '';
  return `différence ${ed.diffIdx + 1} sur ${ed.changes.length}`;
}

export function showDiff(i: any) {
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
const slotWidth = () => byId('editor-slot')?.clientWidth || 800;

export function jumpMiss(delta: number) {
  const d = src.data && src.data.path === src.path ? src.data : null;
  const view = src.mode === 'référence' ? d?.previous : d?.current;
  const blocks = uncoveredBlocks(view);
  if (!blocks.length || !ed.single) return;
  const next = src.missIdx < 0
    ? (delta < 0 ? blocks.length - 1 : 0)
    : (src.missIdx + delta + blocks.length) % blocks.length;
  src.missIdx = next;
  const b = blocks[next];
  const posEl = byId('miss-pos');
  if (posEl) posEl.textContent = `${next + 1} / ${blocks.length} · L.${b.start}`;
  ed.single.revealLineInCenter(b.start);
  ed.single.setPosition({ lineNumber: b.start, column: 1 });
  ed.single.focus();
  const monaco = loadedMonaco();
  if (monaco) {
    const flash = ed.single.deltaDecorations([], [{ range: new monaco.Range(b.start, 1, b.end, 1), options: { isWholeLine: true, className: 'cov-target-line' } }]);
    setTimeout(() => ed.single?.deltaDecorations(flash, []), 1600);
  }
}

function applyMissOnly(monaco: any, editor: any, analysis: any) {
  if (!editor?.setHiddenAreas) return;
  try {
    const model = editor.getModel();
    if (!src.missOnly || !model || !analysis?.missed?.length) {
      editor.setHiddenAreas([]);
      return;
    }
    const total = model.getLineCount();
    const keep: { start: number; end: number }[] = [];
    for (const b of uncoveredBlocks(analysis)) {
      const s = Math.max(1, b.start - 4);
      const e = Math.min(total, b.end + 4);
      const prev = keep[keep.length - 1];
      if (prev && s <= prev.end + 1) prev.end = Math.max(prev.end, e);
      else keep.push({ start: s, end: e });
    }
    const hide: any[] = [];
    let cur = 1;
    for (const k of keep) {
      if (k.start > cur) hide.push(new monaco.Range(cur, 1, k.start - 1, 1));
      cur = k.end + 1;
    }
    if (cur <= total) hide.push(new monaco.Range(cur, 1, total, 1));
    editor.setHiddenAreas(hide);
  } catch {}
}

export async function mountEditor() {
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
  await fontsReady(monaco);
  if (!ed.host.isConnected) return;
  applyTheme(monaco);
  quietLanguages(monaco);
  const singleEl = ed.host.querySelector('.ed-single');
  const diffEl = ed.host.querySelector('.ed-diff');
  if (!ed.single) {
    ed.single = monaco.editor.create(singleEl, editorOptions(slotWidth()));
    ed.single.onDidChangeCursorPosition((e: any) => explorer?.setLine(e.position.lineNumber));
  }
  const head = modelFor(monaco, d.path, d.head.version, d.head.content, d.language);
  setLenses(head, coverageLenses(d.current));
  const seen = d.seen ? modelFor(monaco, d.path, d.seen.version, d.seen.content, d.language) : null;
  if (seen) setLenses(seen, coverageLenses(d.previous));
  const diffMode = src.mode === 'différence' && seen;
  singleEl.style.display = diffMode ? 'none' : 'block';
  diffEl.style.display = diffMode ? 'block' : 'none';
  ed.single.updateOptions(editorOptions(slotWidth()));
  if (diffMode) {
    if (!ed.diff) {
      ed.diff = monaco.editor.createDiffEditor(diffEl, { ...editorOptions(slotWidth()), ...diffOptions(slotWidth()), originalEditable: false, ignoreTrimWhitespace: false, renderIndicators: true });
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
    ed.diff.updateOptions({ ...editorOptions(slotWidth()), ...diffOptions(slotWidth()) });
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
    setDecorations(ed.diff.getOriginalEditor(), coverageDecorations(monaco, d.previous, []));
    setDecorations(ed.diff.getModifiedEditor(), coverageDecorations(monaco, d.current, d.unexercisedChanges));
    ed.diff.layout();
  } else {
    const model = src.mode === 'référence' && seen ? seen : head;
    const activeAnalysis = model === head ? d.current : d.previous;
    if (ed.single.getModel() !== model) {
      ed.single.setModel(model);
      src.missIdx = -1;
    }
    setDecorations(ed.single, coverageDecorations(monaco, activeAnalysis, model === head ? d.unexercisedChanges : []));
    applyMissOnly(monaco, ed.single, activeAnalysis);
    ed.single.layout();
  }
  repaintWhenTokenized(monaco, diffMode ? [ed.diff.getOriginalEditor(), ed.diff.getModifiedEditor()] : [ed.single], d.language);
  if (src.line) {
    const target = diffMode ? ed.diff.getModifiedEditor() : ed.single;
    const line = src.line;
    src.line = null;
    flashLine(monaco, target, line);
  }
}

export async function loadSource(force = false) {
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

export function openSource(path: any, line: any, { scroll = true, fromExplorer = false } = {}) {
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

export function coverageKey(s: any) {
  const c = s?.coverage;
  return c ? `${c.key}|${c.uncovered.length}` : '';
}
