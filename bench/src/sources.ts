import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import * as acorn from 'acorn';
import * as walk from 'acorn-walk';
import { diffArrays } from 'diff';
import { fileOf, relOf, type Contract, type SourceDir } from './config.ts';

export const hashOf = (content: string) => crypto.createHash('sha256').update(content).digest('hex').slice(0, 16);

/** Fichier temporaire d'un éditeur : écriture atomique (store.js.tmp.1234.abcd), sauvegarde (~), échange (.swp). */
export const editorTemporary = (name: string) => /\.tmp(\.[^/]*)?$|~$|\.sw[a-p]$|^#.*#$|\.crswap$/.test(name);

export function sourceDirOf(contract: Contract, relPath: string): SourceDir | undefined {
  const name = path.posix.basename(relPath);
  if (relPath.split('/').some((part) => part.startsWith('.') || part === 'node_modules') || editorTemporary(name)) return undefined;
  const matches = contract.sources.filter((s) => {
    if (!relPath.startsWith(s.dir + '/')) return false;
    const rest = relPath.slice(s.dir.length + 1);
    if ((s.exclude || []).some((e) => rest === e || rest.startsWith(e + '/'))) return false;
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

export function functionIndex(source: string): FunctionSpan[] {
  let ast: acorn.Node;
  try {
    ast = acorn.parse(source, { ecmaVersion: 'latest', sourceType: 'module', locations: true, allowHashBang: true });
  } catch {
    try {
      ast = acorn.parse(source, { ecmaVersion: 'latest', sourceType: 'script', locations: true, allowHashBang: true });
    } catch {
      return [];
    }
  }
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

export function innermostFunction(index: FunctionSpan[], line: number): FunctionSpan | undefined {
  return index
    .filter((f) => f.start <= line && line <= f.end)
    .sort((a, b) => a.end - a.start - (b.end - b.start))[0];
}

/**
 * Lignes portant du code hors de tout corps de fonction : exécutées au chargement du module, leurs valeurs (routes,
 * liens, scripts déclarés) sont lues par d'autres fonctions que celles du fichier.
 */
export function moduleLevelLines(source: string, lines: number[]): number[] {
  let ast: acorn.Node;
  try {
    ast = acorn.parse(source, { ecmaVersion: 'latest', sourceType: 'script', allowHashBang: true, allowReturnOutsideFunction: true });
  } catch {
    try {
      ast = acorn.parse(source, { ecmaVersion: 'latest', sourceType: 'module', allowHashBang: true });
    } catch {
      return significantLines(source, lines);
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
  return significantLines(source, lines).filter((l) => {
    const from = starts[l - 1];
    const to = l < starts.length ? starts[l] : source.length;
    for (let i = from; i < to; i++) if (!inside[i] && !/[\s,;()[\]{}]/.test(source[i])) return true;
    return false;
  });
}

const insignificant =/^\s*(\}|\}\)|\}\);|\);|\]|\];|\/\/.*|\/\*.*|\*.*|)\s*$/;

export function significantLines(source: string, lines: number[]): number[] {
  const all = source.split('\n');
  return lines.filter((l) => l >= 1 && l <= all.length && !insignificant.test(all[l - 1]));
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
