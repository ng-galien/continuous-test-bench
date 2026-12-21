import crypto from 'node:crypto';
import fs from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import path from 'node:path';
import * as acorn from 'acorn';
import * as walk from 'acorn-walk';
import { diffArrays } from 'diff';
import { fileOf, initScriptPaths, relOf, type Contract, type SourceDir } from './config.ts';

export const hashOf = (content: string) => crypto.createHash('sha256').update(content).digest('hex').slice(0, 16);

/** Fichier temporaire d'un éditeur : écriture atomique (store.js.tmp.1234.abcd), sauvegarde (~), échange (.swp). */
export const editorTemporary = (name: string) => /\.tmp(\.[^/]*)?$|~$|\.sw[a-p]$|^#.*#$|\.crswap$/.test(name);

/** Vrai lorsqu'une entrée `exclude` est un motif (`*`, `?`, `[`) plutôt qu'un chemin exact ou un préfixe de dossier. */
export const isExcludePattern = (entry: string) => /[*?[]/.test(entry);

/**
 * Vrai lorsqu'un chemin relatif au dossier d'une source est écarté par une entrée `exclude` : chemin exact ou préfixe de
 * dossier, ou motif glob (`**` à toute profondeur, `*` dans un segment) qui désigne le fichier ou l'un de ses dossiers.
 */
export function excludedBy(rest: string, entry: string): boolean {
  if (!isExcludePattern(entry)) return rest === entry || rest.startsWith(entry + '/');
  const parts = rest.split('/');
  for (let i = parts.length; i > 0; i--) if (path.posix.matchesGlob(parts.slice(0, i).join('/'), entry)) return true;
  return false;
}

/** Vrai pour un script initial du navigateur déclaré par le contrat : jamais une source mesurée. */
export const isInitScript = (contract: Pick<Contract, 'name' | 'browser'>, relPath: string) => initScriptPaths(contract).includes(relPath);

export function sourceDirOf(contract: Contract, relPath: string): SourceDir | undefined {
  const name = path.posix.basename(relPath);
  if (relPath.split('/').some((part) => part.startsWith('.') || part === 'node_modules') || editorTemporary(name)) return undefined;
  if (isInitScript(contract, relPath)) return undefined;
  const matches = contract.sources.filter((s) => {
    if (!relPath.startsWith(s.dir + '/')) return false;
    const rest = relPath.slice(s.dir.length + 1);
    if ((s.exclude || []).some((e) => excludedBy(rest, e))) return false;
    return !s.extensions?.length || s.extensions.some((ext) => relPath.endsWith(ext));
  });
  return matches.sort((a, b) => b.dir.length - a.dir.length)[0];
}

function sourcesUnder(contract: Contract, dir: string, files: string[], at: (rel: string) => string): void {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(at(dir), { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
    const rel = `${dir}/${entry.name}`;
    if (entry.isDirectory()) sourcesUnder(contract, rel, files, at);
    else if (sourceDirOf(contract, rel)) files.push(rel);
  }
}

export function listSources(contract: Contract): string[] {
  const files: string[] = [];
  const at = (rel: string) => fileOf(contract, rel);
  for (const s of contract.sources) if (fs.existsSync(at(s.dir))) sourcesUnder(contract, s.dir, files, at);
  return [...new Set(files)].sort();
}

/**
 * Chemins signalés par la surveillance, ramenés à des fichiers sources : un dossier créé ou déplacé donne les fichiers
 * qu'il contient, un dossier disparu donne les fichiers connus qu'il contenait.
 */
export function expandSourcePaths(contract: Contract, paths: string[], known: string[], base?: string): string[] {
  const at = (rel: string) => (base ? path.join(base, rel) : fileOf(contract, rel));
  const out: string[] = [];
  for (const rel of paths) {
    const abs = at(rel);
    let stat: fs.Stats | undefined;
    try {
      stat = fs.statSync(abs);
    } catch {
      stat = undefined;
    }
    if (stat?.isDirectory()) {
      sourcesUnder(contract, rel, out, at);
      continue;
    }
    const under = stat ? [] : known.filter((k) => k.startsWith(rel + '/'));
    if (under.length) out.push(...under);
    else if (sourceDirOf(contract, rel)) out.push(rel);
  }
  return [...new Set(out)].sort();
}

export function urlToSource(contract: Contract, url: string): { path: string; side: 'server' | 'browser' } | undefined {
  if (url.startsWith('file://')) {
    const rel = relOf(contract, new URL(url).pathname);
    const dir = rel ? sourceDirOf(contract, rel) : undefined;
    return rel && dir && dir.side === 'server' ? { path: rel, side: 'server' } : undefined;
  }
  try {
    const u = new URL(url);
    if (u.origin !== new URL(contract.baseUrl).origin) return undefined;
    for (const s of contract.sources) {
      if (s.side === 'browser' && s.urlPrefix && u.pathname.startsWith(s.urlPrefix)) {
        const rel = `${s.dir}/${u.pathname.slice(s.urlPrefix.length)}`;
        return sourceDirOf(contract, rel) ? { path: rel, side: 'browser' } : undefined;
      }
    }
  } catch {
    return undefined;
  }
  return undefined;
}

/** Nom propre de la fonction désignée, sans sa fonction englobante : celui que porte la couverture. */
export const ownName = (label: string) => label.split(' › ').pop()!;

export type LineChange = {
  oldChanged: number[];
  oldInsertions: number[];
  newChanged: number[];
};

export function changedLines(oldText: string, newText: string): LineChange {
  const oldLines = oldText.split('\n');
  const newLines = newText.split('\n');
  const parts = diffArrays(oldLines, newLines);
  const oldChanged: number[] = [];
  const oldInsertions: number[] = [];
  const newChanged: number[] = [];
  let o = 0;
  let n = 0;
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    const count = part.value.length;
    if (part.removed) {
      for (let k = 1; k <= count; k++) oldChanged.push(o + k);
      o += count;
    } else if (part.added) {
      const replacing = i > 0 && parts[i - 1].removed;
      if (!replacing) oldInsertions.push(o);
      for (let k = 1; k <= count; k++) newChanged.push(n + k);
      n += count;
    } else {
      o += count;
      n += count;
    }
  }
  return { oldChanged, oldInsertions, newChanged };
}

export type FunctionSpan = { name: string; start: number; end: number };

const braceLanguageExt = /\.(?:java|kt|dart)$/i;
const nonMethodKeywords = new Set([
  'if', 'else', 'for', 'while', 'do', 'switch', 'case', 'default', 'try', 'catch', 'finally',
  'synchronized', 'class', 'interface', 'enum', 'record', 'extends', 'implements', 'throws',
  'return', 'new', 'throw', 'assert', 'when', 'super', 'this',
]);

/** Remplace les chaînes et commentaires par des espaces en préservant les retours à la ligne (1-to-1). */
function stripBraceCommentsAndStrings(source: string): string {
  const chars = [...source];
  const n = chars.length;
  let i = 0;
  while (i < n) {
    const ch = chars[i];
    const next = chars[i + 1];
    if (ch === '/' && next === '/') {
      while (i < n && chars[i] !== '\n') chars[i++] = ' ';
    } else if (ch === '/' && next === '*') {
      chars[i++] = ' ';
      chars[i++] = ' ';
      while (i < n && !(chars[i] === '*' && chars[i + 1] === '/')) {
        if (chars[i] !== '\n') chars[i] = ' ';
        i++;
      }
      if (i < n) chars[i++] = ' ';
      if (i < n) chars[i++] = ' ';
    } else if (ch === '"' || ch === "'") {
      const quote = ch;
      // Triple-quoted string (Java text blocks / Dart / Kotlin)
      if (chars[i + 1] === quote && chars[i + 2] === quote) {
        chars[i++] = ' ';
        chars[i++] = ' ';
        chars[i++] = ' ';
        while (i < n && !(chars[i] === quote && chars[i + 1] === quote && chars[i + 2] === quote)) {
          if (chars[i] !== '\n') chars[i] = ' ';
          i++;
        }
        for (let k = 0; k < 3 && i < n; k++) chars[i++] = ' ';
      } else {
        chars[i++] = ' ';
        while (i < n && chars[i] !== quote && chars[i] !== '\n') {
          if (chars[i] === '\\' && i + 1 < n) {
            chars[i++] = ' ';
            if (chars[i] !== '\n') chars[i++] = ' ';
          } else {
            chars[i++] = ' ';
          }
        }
        if (i < n && chars[i] === quote) chars[i++] = ' ';
      }
    } else {
      i++;
    }
  }
  return chars.join('');
}

/** Index des méthodes et constructeurs d'un fichier Java, Kotlin ou Dart par suivi d'accolades. */
function braceLanguageFunctionIndex(source: string): FunctionSpan[] {
  const cleaned = stripBraceCommentsAndStrings(source);
  const starts = [0];
  for (let i = 0; i < cleaned.length; i++) if (cleaned.charCodeAt(i) === 10) starts.push(i + 1);
  const lineAt = (pos: number): number => {
    let lo = 0;
    let hi = starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (starts[mid] <= pos) lo = mid;
      else hi = mid - 1;
    }
    return lo + 1;
  };
  const spans: FunctionSpan[] = [];
  const stack: { kind: 'type' | 'method' | 'block'; name?: string; start?: number }[] = [];
  const typeKeyword = /\b(?:class|interface|enum|record)\s+([A-Za-z_$][A-Za-z0-9_$]*)/g;
  const methodSig = /\b([A-Za-z_$][A-Za-z0-9_$]*)\s*\([^()]*\)\s*(?:throws\s+[A-Za-z0-9_.,\s<>]+)?(?:async\*?|sync\*)?\s*$/;

  for (let i = 0; i < cleaned.length; i++) {
    const ch = cleaned[i];
    if (ch === '{') {
      const prevBreak = Math.max(cleaned.lastIndexOf(';', i - 1), cleaned.lastIndexOf('{', i - 1), cleaned.lastIndexOf('}', i - 1));
      const header = cleaned.slice(prevBreak + 1, i).replace(/\s+/g, ' ').trim();
      const parentKind = stack[stack.length - 1]?.kind;
      const insideType = parentKind === 'type' || stack.length === 0;
      const isType = /\b(?:class|interface|enum|record)\b/.test(header);
      if (isType) {
        typeKeyword.lastIndex = 0;
        const m = typeKeyword.exec(header);
        stack.push({ kind: 'type', name: m?.[1] });
      } else if (insideType && !/\s=\s/.test(header) && !header.includes('->')) {
        const m = methodSig.exec(header);
        const name = m?.[1];
        if (name && !nonMethodKeywords.has(name)) {
          const declOffset = cleaned.indexOf(name, prevBreak + 1);
          stack.push({ kind: 'method', name, start: lineAt(declOffset >= 0 ? declOffset : i) });
        } else {
          stack.push({ kind: 'block' });
        }
      } else {
        stack.push({ kind: 'block' });
      }
    } else if (ch === '}') {
      const top = stack.pop();
      if (top?.kind === 'method' && top.name && top.start) {
        spans.push({ name: top.name, start: top.start, end: lineAt(i) });
      }
    }
  }
  return spans.sort((a, b) => a.start - b.start);
}

/** Arbre d'un source JavaScript ou TypeScript (types effacés, positions conservées) ; null s'il ne se lit pas. */
function parseFunctions(source: string, filePath?: string): acorn.Node | null {
  const untyped = filePath && typeScriptExt.test(filePath) ? linesWithoutTypes(source) : null;
  const text = untyped ? untyped.join('\n') : source;
  for (const sourceType of ['module', 'script'] as const) {
    try {
      return acorn.parse(text, { ecmaVersion: 'latest', sourceType, locations: true, allowHashBang: true });
    } catch {
      /* essai suivant */
    }
  }
  return null;
}

export function functionIndex(source: string, filePath?: string): FunctionSpan[] {
  if (filePath && braceLanguageExt.test(filePath)) return braceLanguageFunctionIndex(source);
  const ast = parseFunctions(source, filePath);
  if (!ast) return [];
  const spans: FunctionSpan[] = [];
  const nameOf = (node: any, ancestors: any[]): string => {
    if (node.id?.name) return node.id.name;
    const parent = ancestors[ancestors.length - 2];
    if (parent?.type === 'VariableDeclarator' && parent.id?.name) return parent.id.name;
    if (parent?.type === 'Property' && parent.key) return parent.key.name || parent.key.value;
    if (parent?.type === 'MethodDefinition' && parent.key) return parent.key.name;
    return `(anonyme, ligne ${node.loc.start.line})`;
  };
  walk.ancestor(ast, {
    Function(node: any, _state: unknown, ancestors: any[]) {
      spans.push({ name: nameOf(node, ancestors), start: node.loc.start.line, end: node.loc.end.line });
    },
  });
  return spans.sort((a, b) => a.start - b.start);
}

/** Signature d'une fonction : de sa première ligne (nom de méthode compris) à la ligne où commence son corps. */
export type FunctionSignature = { start: number; body: number; end: number };

/** Signatures des fonctions d'un source JavaScript ou TypeScript ; aucune pour Java, Kotlin, Dart ou un source illisible. */
export function functionSignatures(source: string, filePath?: string): FunctionSignature[] {
  if (filePath && braceLanguageExt.test(filePath)) return [];
  const ast = parseFunctions(source, filePath);
  if (!ast) return [];
  const out: FunctionSignature[] = [];
  walk.ancestor(ast, {
    Function(node: any, _state: unknown, ancestors: any[]) {
      const parent = ancestors[ancestors.length - 2];
      const named = parent && (parent.type === 'MethodDefinition' || (parent.type === 'Property' && (parent.method || parent.kind !== 'init'))) ? parent : node;
      out.push({ start: Math.min(named.loc.start.line, node.loc.start.line), body: node.body.loc.start.line, end: node.loc.end.line });
    },
  });
  return out.sort((a, b) => a.start - b.start);
}

const statementListCache = new Map<string, Map<number, number>>();

/**
 * Fins d'instruction d'un source JavaScript, ou TypeScript aux types effacés à positions égales : fin d'une instruction
 * → fin de la dernière instruction de son bloc. Vide pour un source illisible.
 */
export function statementListEnds(source: string): Map<number, number> {
  const key = hashOf(source);
  const cached = statementListCache.get(key);
  if (cached) return cached;
  const parse = (text: string): acorn.Node | null => {
    for (const sourceType of ['module', 'script'] as const) {
      try {
        return acorn.parse(text, { ecmaVersion: 'latest', sourceType, allowHashBang: true, allowReturnOutsideFunction: sourceType === 'script' });
      } catch {
        /* essai suivant */
      }
    }
    return null;
  };
  let ast = parse(source);
  if (!ast) {
    const untyped = linesWithoutTypes(source)?.join('\n');
    if (untyped && untyped.length === source.length) ast = parse(untyped);
  }
  const ends = new Map<number, number>();
  if (ast) {
    walk.full(ast, (node: any) => {
      const list: any[] | undefined = node.type === 'SwitchCase' ? node.consequent : node.type !== 'ClassBody' && Array.isArray(node.body) ? node.body : undefined;
      if (!list?.length) return;
      const last = list[list.length - 1].end;
      for (const s of list.slice(0, -1)) ends.set(s.end, Math.max(ends.get(s.end) ?? 0, last));
    });
  }
  if (statementListCache.size > 64) statementListCache.delete(statementListCache.keys().next().value!);
  statementListCache.set(key, ends);
  return ends;
}

export function innermostFunction(index: FunctionSpan[], line: number): FunctionSpan | undefined {
  return index
    .filter((f) => f.start <= line && line <= f.end)
    .sort((a, b) => a.end - a.start - (b.end - b.start))[0];
}

/**
 * Lignes portant du code hors de tout corps de fonction : exécutées au chargement du module, leurs valeurs (routes,
 * liens, scripts déclarés) sont lues par d'autres fonctions que celles du fichier.
 */
export function moduleLevelLines(source: string, lines: number[], filePath?: string): number[] {
  if (filePath && braceLanguageExt.test(filePath)) return [];
  let ast: acorn.Node;
  try {
    ast = acorn.parse(source, { ecmaVersion: 'latest', sourceType: 'script', allowHashBang: true, allowReturnOutsideFunction: true });
  } catch {
    try {
      ast = acorn.parse(source, { ecmaVersion: 'latest', sourceType: 'module', allowHashBang: true });
    } catch {
      return significantLines(source, lines, filePath);
    }
  }
  const inside = new Uint8Array(source.length);
  walk.full(ast, (node: any) => {
    if (node.type === 'FunctionDeclaration' || node.type === 'FunctionExpression' || node.type === 'ArrowFunctionExpression') inside.fill(1, node.start, node.end);
  });
  const comments: [number, number][] = [];
  try {
    acorn.parse(source, { ecmaVersion: 'latest', sourceType: 'script', allowHashBang: true, allowReturnOutsideFunction: true, onComment: (_b, _t, s, e) => comments.push([s, e]) });
  } catch {
    /* commentaires inconnus : chaque caractère compte */
  }
  for (const [s, e] of comments) inside.fill(1, s, e);
  const starts = [0];
  for (let i = 0; i < source.length; i++) if (source.charCodeAt(i) === 10) starts.push(i + 1);
  return significantLines(source, lines, filePath).filter((l) => {
    const from = starts[l - 1];
    const to = l < starts.length ? starts[l] : source.length;
    for (let i = from; i < to; i++) if (!inside[i] && !/[\s,;()[\]{}]/.test(source[i])) return true;
    return false;
  });
}

const insignificant = /^\s*(\{|\}|\}\)|\}\);|\);|\]|\];|\/\/.*|\/\*.*|\*.*|)\s*$/;
const braceInsignificant =
  /^\s*(?:package\s+[\w.]+;|import\s+[^;]+;|@[A-Za-z_][\w.]*(?:\([^)]*\))?|\{|\}|\};|\);|\]|\];|\/\/.*|\/\*.*|\*.*|)\s*$/;
const braceTypeHeader = /^\s*(?:(?:public|private|protected|abstract|final|sealed|non-sealed|static)\s+)*(?:class|interface|enum)\s+[A-Za-z_][\w<>,\s]*\{\s*$/;
const braceMethodHeader =
  /^\s*(?:(?:public|private|protected|abstract|final|static|synchronized|native|default|override)\s+)*(?:<[^>]+>\s+)?(?:[A-Za-z_][\w$.<>,?[\]\s]*\s+)?[A-Za-z_][\w$]*\s*\([^)]*\)\s*(?:throws\s+[A-Za-z0-9_.,\s<>]+)?\{\s*$/;

/** Lignes non exécutables propres aux langages à accolades (Java/Kotlin/Dart) : text blocks `"""`, commentaires blocs, signatures de classe/méthode. */
function braceNonExecutableLines(all: string[]): Set<number> {
  const skip = new Set<number>();
  let inBlockComment = false;
  let inTextBlock = false;
  for (let i = 0; i < all.length; i++) {
    const lineNo = i + 1;
    const raw = all[i];
    const trimmed = raw.trim();

    if (inTextBlock) {
      if (raw.includes('"""')) {
        inTextBlock = false;
        // La ligne de fermeture d'un text block portant `.formatted(...)` ou `);` reste exécutable ; seule une ligne `"""` seule est ignorée.
        if (/^"""\s*[;,)]*$/.test(trimmed)) skip.add(lineNo);
      } else {
        skip.add(lineNo);
      }
      continue;
    }

    if (inBlockComment) {
      skip.add(lineNo);
      if (raw.includes('*/')) inBlockComment = false;
      continue;
    }

    if (trimmed.startsWith('/*')) {
      skip.add(lineNo);
      if (!trimmed.includes('*/')) inBlockComment = true;
      continue;
    }

    // Détection d'ouverture de text block Java `"""` non fermé sur la même ligne
    const firstTriple = raw.indexOf('"""');
    if (firstTriple >= 0 && raw.indexOf('"""', firstTriple + 3) < 0) {
      inTextBlock = true;
    }

    if (braceInsignificant.test(raw) || braceTypeHeader.test(raw) || braceMethodHeader.test(raw)) {
      // Ne pas exclure les `if/for/while/switch/catch/try/synchronized` qui ressemblent à une signature
      if (!/^\s*(?:if|for|while|switch|catch|try|else|do|finally|synchronized)\b/.test(raw)) {
        skip.add(lineNo);
      }
    }
  }
  return skip;
}

const typeScriptExt = /\.(?:ts|tsx|mts|cts)$/i;

/** Lignes d'un source TypeScript une fois les types effacés, numéros conservés ; null si le retrait échoue (enum, namespace, JSX, source invalide). */
function linesWithoutTypes(source: string): string[] | null {
  const emit = process.emitWarning;
  process.emitWarning = ((warning: string | Error, ...rest: unknown[]) => {
    const type = typeof rest[0] === 'string' ? rest[0] : (rest[0] as { type?: string } | undefined)?.type;
    if (type !== 'ExperimentalWarning') emit.call(process, warning, ...(rest as []));
  }) as typeof process.emitWarning;
  try {
    return stripTypeScriptTypes(source).split('\n');
  } catch {
    return null;
  } finally {
    process.emitWarning = emit;
  }
}

export function significantLines(source: string, lines: number[], filePath?: string): number[] {
  const all = source.split('\n');
  if (filePath && braceLanguageExt.test(filePath)) {
    const skip = braceNonExecutableLines(all);
    return lines.filter((l) => l >= 1 && l <= all.length && !skip.has(l));
  }
  const kept = lines.filter((l) => l >= 1 && l <= all.length && !insignificant.test(all[l - 1]));
  const untyped = filePath && typeScriptExt.test(filePath) ? linesWithoutTypes(source) : null;
  if (!untyped || untyped.length !== all.length) return kept;
  return kept.filter((l) => !/^[\s,;]*$/.test(untyped[l - 1]));
}

/** Lignes inchangées d'une version à l'autre : numéro dans l'ancienne version → numéro dans la nouvelle. */
export function unchangedLineMap(oldText: string, newText: string): Map<number, number> {
  const out = new Map<number, number>();
  let i = 1;
  let j = 1;
  for (const part of diffArrays(oldText.split('\n'), newText.split('\n'))) {
    const n = part.value.length;
    if (part.added) j += n;
    else if (part.removed) i += n;
    else {
      for (let k = 0; k < n; k++) out.set(i + k, j + k);
      i += n;
      j += n;
    }
  }
  return out;
}
