/* Éditeur de code de l'écran : Monaco chargé une fois, thème ardoise et bleu, options selon la largeur, modèles par
 version de fichier, décorations des lignes (couverture des références, lignes exécutées par un pas), lentilles.
 Sert à la rubrique Couverture et au panneau de la trace. */

import type * as M from 'monaco-editor';

export type Monaco = typeof M;
export type CodeEditor = M.editor.IStandaloneCodeEditor;
export type Decoration = M.editor.IModelDeltaDecoration;

type MonacoWindow = {
  monaco?: Monaco;
  require?: { config: (c: { paths: Record<string, string> }) => void } & ((deps: string[], ok: () => void, fail?: (e: unknown) => void) => void);
};
const win = () => window as unknown as MonacoWindow;

/** Monaco déjà chargé, sinon undefined. */
export const loadedMonaco = (): Monaco | undefined => win().monaco;

let monacoReady: Promise<Monaco> | null = null;
export function loadMonaco(): Promise<Monaco> {
  if (monacoReady) return monacoReady;
  monacoReady = new Promise<Monaco>((resolve, reject) => {
    window.MonacoEnvironment = {
      getWorkerUrl: () =>
        URL.createObjectURL(
          new Blob([`self.MonacoEnvironment={baseUrl:'${location.origin}/monaco/'};importScripts('${location.origin}/monaco/vs/base/worker/workerMain.js');`], { type: 'text/javascript' }),
        ),
    };
    const script = document.createElement('script');
    script.src = '/monaco/vs/loader.js';
    script.onload = () => {
      const req = win().require;
      if (!req) return reject(new Error('chargeur absent'));
      req.config({ paths: { vs: '/monaco/vs' } });
      const main = () =>
        req(['vs/editor/editor.main'], () => {
          const m = win().monaco;
          if (m) resolve(m);
          else reject(new Error('Monaco absent'));
        }, reject);
      req(['vs/nls.messages.fr'], main, main);
    };
    script.onerror = reject;
    document.head.appendChild(script);
  });
  monacoReady.catch(() => (monacoReady = null));
  return monacoReady;
}

let fontsLoaded: Promise<void> | null = null;
/** Polices du code chargées puis mesurées par Monaco, une fois. */
export function fontsReady(monaco: Monaco): Promise<void> {
  fontsLoaded ??= Promise.all(["12.5px 'IBM Plex Mono'", "500 12.5px 'IBM Plex Mono'"].map((f) => document.fonts?.load(f).catch(() => []))).then(() => monaco.editor.remeasureFonts());
  return fontsLoaded;
}

export const cssVar = (name: string) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();

/* Coloration du code : ardoise et bleu seulement ; le vert et le rouge restent à la couverture. */
type Syntax = { text: string; keyword: string; type: string; string: string; number: string; regexp: string; comment: string; punct: string; attr: string; tag: string };
const SYNTAX: Record<'light' | 'dark', Syntax> = {
  light: { text: '17212c', keyword: '2560c4', type: '1d3f78', string: '4f6687', number: '1b4fa3', regexp: '3a68b0', comment: '8794a3', punct: '6b7888', attr: '2f4a74', tag: '2560c4' },
  dark: { text: 'e3e9ef', keyword: '6699ee', type: 'b9cbe6', string: '9db2cf', number: '8fb4f5', regexp: '7fa6ea', comment: '6f7d8c', punct: '8a97a6', attr: 'c4d3e8', tag: '6699ee' },
};

function syntaxRules(c: Syntax): M.editor.ITokenThemeRule[] {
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
    { token: 'predefined.sql', foreground: c.type },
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
export const themeName = () => (darkScheme() ? 'ctb-dark' : 'ctb-light');
let theme = '';
/** Thème posé ; '' avant le premier éditeur. */
export const themeApplied = () => theme;

export function applyTheme(monaco: Monaco) {
  const dark = darkScheme();
  const name = themeName();
  if (theme === name) return;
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
  theme = name;
}

/** Options d'un éditeur en lecture seule selon la largeur de sa place. */
export function editorOptions(width: number): M.editor.IStandaloneEditorConstructionOptions {
  const n = width < 620;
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
    minimap: { enabled: width >= 820, renderCharacters: false, showSlider: 'mouseover', scale: 1, maxColumn: 48 },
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
export function diffOptions(width: number) {
  const inline = width < 620;
  return { renderSideBySide: !inline, lineNumbersMinChars: inline ? 4 : 3 };
}

const models = new Map<string, M.editor.ITextModel>();
/** Modèle d'une version de fichier, créé une fois. */
export function modelFor(monaco: Monaco, path: string, version: string, content: string, language: string) {
  const key = `${version}/${path}`;
  let model = models.get(key);
  if (!model || model.isDisposed()) {
    model = monaco.editor.createModel(content, language, monaco.Uri.parse(`file:///${version}/${path}`));
    models.set(key, model);
  }
  return model;
}

/* Lentilles : une ligne de texte au-dessus d'une fonction, par modèle. */
type Lens = { line: number; title: string };
const lenses = new Map<string, Lens[]>();
let lensChanged: M.Emitter<void> | null = null;

/** Langages du code en lecture : ni diagnostic ni complétion ; fournisseur de lentilles posé une fois. */
export function quietLanguages(monaco: Monaco) {
  if (lensChanged) return;
  const ts = monaco.languages.typescript;
  for (const defaults of [ts?.javascriptDefaults, ts?.typescriptDefaults]) {
    if (!defaults) continue;
    defaults.setDiagnosticsOptions({ noSemanticValidation: true, noSyntaxValidation: true });
    defaults.setModeConfiguration({ ...defaults.modeConfiguration, hovers: false, completionItems: false, signatureHelp: false, codeActions: false, diagnostics: false, inlayHints: false, rename: false });
  }
  const emitter = new monaco.Emitter<void>();
  lensChanged = emitter;
  for (const lang of ['javascript', 'typescript']) {
    monaco.languages.registerCodeLensProvider(lang, {
      onDidChange: (listener) => emitter.event(() => listener(undefined as never)),
      provideCodeLenses: (model) => ({
        lenses: (lenses.get(model.uri.toString()) || []).map((l, i) => ({ range: new monaco.Range(l.line, 1, l.line, 1), id: String(i), command: { id: '', title: l.title } })),
        dispose() {},
      }),
    });
  }
}

/** Lentilles d'un modèle ; la liste vide les retire. */
export function setLenses(model: M.editor.ITextModel, list: Lens[]) {
  lenses.set(model.uri.toString(), list);
  lensChanged?.fire();
}

const decos = new WeakMap<CodeEditor, string[]>();
export function setDecorations(editor: CodeEditor, list: Decoration[]) {
  decos.set(editor, editor.deltaDecorations(decos.get(editor) || [], list));
}

/* Couverture des références actives portée sur les lignes. */
export type Hit = { journey: string; step: number; action: string };
export type LineAnalysis = {
  hits: Record<string, Hit[]>;
  startup: number[];
  missed: number[];
  functions?: { name: string; start: number; end: number; lines: number; exercised: number; journeys: string[] }[];
  counts?: Record<string, number>;
};
export type ChangedLines = { function?: string; lines: number[]; change?: number };

const md = (t: unknown) => String(t).replace(/([\\`*_{}\[\]()#+\-.!|<>])/g, '\\$1');
const plural = (n: number, one: string, many: string) => `${n} ${n > 1 ? many : one}`;

function hitsHover(hits: Hit[]) {
  const byJourney = new Map<string, Hit[]>();
  for (const h of hits) byJourney.set(h.journey, [...(byJourney.get(h.journey) || []), h]);
  return [...byJourney].map(([j, hs]) => `**${md(j)}**\n\n${hs.map((h) => `- pas ${h.step} : ${md(h.action)}`).join('\n')}`).join('\n\n');
}

/** Blocs de lignes non couvertes contiguës. */
export function uncoveredBlocks(analysis: Pick<LineAnalysis, 'missed'> | null | undefined): { start: number; end: number }[] {
  const lines = [...new Set<number>((analysis?.missed || []).map(Number))].filter((n) => n > 0).sort((a, b) => a - b);
  const blocks: { start: number; end: number }[] = [];
  for (const l of lines) {
    const last = blocks[blocks.length - 1];
    if (last && l <= last.end + 1) last.end = l;
    else blocks.push({ start: l, end: l });
  }
  return blocks;
}

/** Décorations de couverture : testé par les parcours, chargé au démarrage, non couvert, modifié non exercé. */
export function coverageDecorations(monaco: Monaco, analysis: LineAnalysis | null | undefined, changed: ChangedLines[] | null | undefined): Decoration[] {
  if (!analysis) return [];
  const R = monaco.editor.OverviewRulerLane;
  const Mp = monaco.editor.MinimapPosition;
  const green = cssVar('--green');
  const red = cssVar('--red');
  const slate = cssVar('--slate-mark');
  const list: Decoration[] = [];
  const changedLines = new Map<number, ChangedLines>();
  for (const u of changed || []) for (const l of u.lines) changedLines.set(l, u);
  const changedHover = (u: ChangedLines) => ({ value: `**Modifiée, exercée par aucun parcours**${u.change ? `\n\nchangement ${u.change}` : ''}` });
  for (const [line, hits] of Object.entries(analysis.hits)) {
    const l = Number(line);
    const journeys = [...new Set(hits.map((h) => h.journey))];
    list.push({
      range: new monaco.Range(l, 1, l, 1),
      options: {
        isWholeLine: true,
        className: 'cov-hit-line',
        linesDecorationsClassName: 'cov-gutter cov-gutter-hit',
        overviewRuler: { color: green, position: R.Left },
        minimap: { color: green, position: Mp.Gutter },
        hoverMessage: { value: `**Testé par les parcours** : ${plural(journeys.length, 'parcours', 'parcours')}, ${plural(hits.length, 'pas', 'pas')}\n\n${hitsHover(hits)}` },
      },
    });
  }
  for (const l of analysis.startup) {
    list.push({
      range: new monaco.Range(l, 1, l, 1),
      options: { isWholeLine: true, linesDecorationsClassName: 'cov-gutter cov-gutter-boot', overviewRuler: { color: slate, position: R.Left }, hoverMessage: { value: "**Chargé au démarrage** : niveau module exécuté au lancement de l'application" } },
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
        minimap: { color: red, position: Mp.Gutter },
        hoverMessage: u ? changedHover(u) : { value: '**Non couvert** (jamais exécuté)' },
      },
    });
  }
  for (const [l, u] of changedLines) {
    if (analysis.missed.includes(l)) continue;
    list.push({ range: new monaco.Range(l, 1, l, 1), options: { isWholeLine: true, className: 'cov-changed-line', glyphMarginClassName: 'cov-glyph-changed', hoverMessage: changedHover(u) } });
  }
  return list;
}

/** Lentilles des fonctions : lignes exécutées et parcours, ou non exécutée. */
export function coverageLenses(analysis: LineAnalysis | null | undefined): Lens[] {
  return (analysis?.functions || [])
    .filter((f) => f.lines)
    .map((f) => ({ line: f.start, title: f.exercised ? `${f.exercised} / ${f.lines} lignes exécutées, ${f.journeys.join(', ')}` : `non exécutée, ${f.lines} lignes` }));
}

/** Lignes exécutées par un pas : marque de gouttière et fond, repère dans la règle. */
export function executedDecorations(monaco: Monaco, lines: number[]): Decoration[] {
  const green = cssVar('--green');
  return lines.map((l) => ({
    range: new monaco.Range(l, 1, l, 1),
    options: { isWholeLine: true, className: 'cov-hit-line', linesDecorationsClassName: 'cov-gutter cov-gutter-hit', overviewRuler: { color: green, position: monaco.editor.OverviewRulerLane.Left }, minimap: { color: green, position: monaco.editor.MinimapPosition.Gutter } },
  }));
}

/** Le fichier ouvert au chargement peut s'afficher avant que le découpage de son langage soit prêt : il est redessiné une fois ce découpage chargé. */
export function repaintWhenTokenized(monaco: Monaco, editors: CodeEditor[], language: string) {
  Promise.resolve(monaco.editor.colorize('', language, {}))
    .catch(() => '')
    .then(() => {
      for (const editor of editors) {
        const model = editor.getModel();
        if (!model || model.isDisposed()) continue;
        (model as unknown as { tokenization?: { forceTokenization?: (line: number) => void } }).tokenization?.forceTokenization?.(model.getLineCount());
        editor.render(true);
      }
    });
}

/** Ligne amenée au centre et marquée un instant. */
export function flashLine(monaco: Monaco, editor: CodeEditor, start: number, end = start) {
  editor.revealLineInCenter(start);
  editor.setPosition({ lineNumber: start, column: 1 });
  const flash = editor.deltaDecorations([], [{ range: new monaco.Range(start, 1, end, 1), options: { isWholeLine: true, className: 'cov-target-line' } }]);
  setTimeout(() => editor.deltaDecorations(flash, []), 1800);
}
