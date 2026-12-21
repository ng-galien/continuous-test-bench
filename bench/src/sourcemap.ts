import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileOf, relOf, type Contract } from './config.ts';
import { attestingRanges, coarselyExecuted, lineOf, lineStarts, type ExecutedFunction, type V8Function } from './coverage.ts';
import { functionIndex, innermostFunction, listSources, significantLines, sourceDirOf } from './sources.ts';

/**
 * Décodeur Source Map v3 (VLQ Base64) sans dépendance externe, optimisé et mis en cache par empreinte.
 * Projette les plages V8 exécutées d'un bundle navigateur (`main.dart.js` Flutter Web, Vite, Webpack, etc.)
 * vers les fichiers et lignes d'origine déclarés dans `contract.sources` (`.dart`, `.ts`, `.tsx`, `.js`, etc.).
 */

const vlqTable = new Int8Array(128).fill(-1);
const base64Chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
for (let i = 0; i < base64Chars.length; i++) vlqTable[base64Chars.charCodeAt(i)] = i;

type RawSourceMap = {
  version: number;
  file?: string;
  sourceRoot?: string;
  sources?: (string | null)[];
  mappings?: string;
  sections?: { offset: { line: number; column: number }; map: RawSourceMap }[];
};

/** Segment décodé sur une ligne générée (colonnes et lignes en base 0). */
type Segment = {
  genLine: number;
  genCol: number;
  sourceIdx: number;
  origLine: number;
};

type DecodedMap = {
  sources: (string | null)[];
  sourceRoot: string;
  segmentsByLine: Segment[][];
};

const decodedCache = new Map<string, DecodedMap | null>();

function decodeMappingsInto(
  mappings: string,
  lineOffset: number,
  colOffset: number,
  sourceOffset: number,
  segmentsByLine: Segment[][],
): void {
  let genLine = lineOffset;
  let genCol = colOffset;
  let sourceIdx = 0;
  let origLine = 0;
  let origCol = 0;
  let i = 0;
  const len = mappings.length;

  const readVlq = (): number => {
    let result = 0;
    let shift = 0;
    while (i < len) {
      const code = mappings.charCodeAt(i++);
      const digit = code < 128 ? vlqTable[code]! : -1;
      if (digit < 0) return 0;
      result |= (digit & 31) << shift;
      shift += 5;
      if ((digit & 32) === 0) break;
    }
    const neg = (result & 1) === 1;
    const val = result >>> 1;
    return neg ? -val : val;
  };

  while (i < len) {
    const ch = mappings.charCodeAt(i);
    if (ch === 59) { // ';'
      genLine++;
      genCol = 0;
      i++;
      continue;
    }
    if (ch === 44) { // ','
      i++;
      continue;
    }
    genCol += readVlq();
    if (i < len && mappings.charCodeAt(i) !== 44 && mappings.charCodeAt(i) !== 59) {
      sourceIdx += readVlq();
      origLine += readVlq();
      origCol += readVlq();
      if (i < len && mappings.charCodeAt(i) !== 44 && mappings.charCodeAt(i) !== 59) {
        readVlq(); // nameIdx (non utilisé)
      }
      let bucket = segmentsByLine[genLine];
      if (!bucket) {
        bucket = [];
        segmentsByLine[genLine] = bucket;
      }
      bucket.push({
        genLine,
        genCol,
        sourceIdx: sourceIdx + sourceOffset,
        origLine,
      });
    }
    if (i < len && mappings.charCodeAt(i) === 44) i++;
  }
}

export function decodeSourceMap(rawJson: string): DecodedMap | null {
  const key = crypto.createHash('sha256').update(rawJson).digest('hex');
  if (decodedCache.has(key)) return decodedCache.get(key)!;
  let parsed: RawSourceMap;
  try {
    parsed = JSON.parse(rawJson) as RawSourceMap;
  } catch {
    decodedCache.set(key, null);
    return null;
  }
  if (!parsed || parsed.version !== 3) {
    decodedCache.set(key, null);
    return null;
  }

  const sources: (string | null)[] = [];
  const segmentsByLine: Segment[][] = [];
  const sourceRoot = parsed.sourceRoot ?? '';

  if (Array.isArray(parsed.sections)) {
    for (const sec of parsed.sections) {
      if (!sec?.map || sec.map.version !== 3) continue;
      const offset = sources.length;
      const secRoot = sec.map.sourceRoot ?? sourceRoot;
      for (const s of sec.map.sources ?? []) {
        sources.push(s && secRoot && !s.includes('://') && !s.startsWith('/') ? `${secRoot.replace(/\/+$/, '')}/${s.replace(/^\/+/, '')}` : s);
      }
      if (sec.map.mappings) {
        decodeMappingsInto(sec.map.mappings, sec.offset?.line ?? 0, sec.offset?.column ?? 0, offset, segmentsByLine);
      }
    }
  } else {
    for (const s of parsed.sources ?? []) sources.push(s);
    if (parsed.mappings) {
      decodeMappingsInto(parsed.mappings, 0, 0, 0, segmentsByLine);
    }
  }

  const decoded: DecodedMap = { sources, sourceRoot, segmentsByLine };
  if (decodedCache.size > 32) decodedCache.clear();
  decodedCache.set(key, decoded);
  return decoded;
}

/**
 * Résout une entrée `sources[i]` d'un Source Map v3 vers un chemin enregistré du contrat (`<projet>/lib/main.dart`, etc.).
 * Rejette automatiquement les bibliothèques tierces (`dart:*`, `package:flutter/*`, `node_modules/*`, etc.).
 */
export function resolveSourceMapPath(
  contract: Contract,
  rawSource: string | null | undefined,
  sourceRoot: string,
  knownFiles: readonly string[],
  side: 'server' | 'browser' = 'browser',
  scriptUrl?: string,
): string | null {
  if (!rawSource) return null;
  let candidate = rawSource.trim().replaceAll('\\', '/');
  if (!candidate) return null;
  // Carte d'un module serveur : une source relative se lit depuis l'adresse file:// du module.
  if (scriptUrl?.startsWith('file://') && !candidate.includes('://')) {
    try {
      const fromScript = relOf(contract, new URL(sourceRoot ? `${sourceRoot.replace(/\/+$/, '')}/${candidate}` : candidate, scriptUrl).pathname);
      if (fromScript && sourceDirOf(contract, fromScript)?.side === side) return fromScript;
    } catch {}
  }
  if (sourceRoot && !candidate.includes('://') && !candidate.startsWith('/')) {
    candidate = `${sourceRoot.replaceAll('\\', '/').replace(/\/+$/, '')}/${candidate.replace(/^\/+/, '')}`;
  }
  // Exclusions rapides (SDK Dart, Flutter, dépendances externes)
  if (/^(dart:|org-dartlang-sdk:|node:|internal\/)/.test(candidate)) return null;
  if (candidate.includes('/node_modules/') || candidate.startsWith('node_modules/')) return null;

  // Schémas de bundlers / compilateurs : org-dartlang-app:///lib/..., webpack:///src/..., file:///...
  let normalized = candidate;
  if (normalized.startsWith('file://')) {
    try {
      const fromAbs = relOf(contract, new URL(normalized).pathname);
      if (fromAbs && sourceDirOf(contract, fromAbs)?.side === side) return fromAbs;
    } catch {}
    normalized = normalized.replace(/^file:\/\//, '');
  } else if (/^package:[^/]+\//.test(normalized)) {
    // Ex. package:budget_mobile/budget.dart -> lib/budget.dart (si présent dans le projet)
    const afterPkg = normalized.replace(/^package:[^/]+\//, '');
    const asLib = `${contract.name}/lib/${afterPkg}`;
    if (sourceDirOf(contract, asLib)?.side === side && fs.existsSync(fileOf(contract, asLib))) {
      return asLib;
    }
    return null;
  } else {
    normalized = normalized
      .replace(/^org-dartlang-app:\/\/\/?/, '')
      .replace(/^webpack:\/\/[^/]*\/?/, '')
      .replace(/^vite:\/\/\/?/, '')
      .replace(/^\.\//, '');
  }

  // Enlève les préfixes relatifs `../../` générés par dart2js (`../../lib/main.dart` depuis `build/web/`)
  const stripped = normalized.replace(/^(?:\.\.\/)+/, '').replace(/^\/+/, '');
  const direct = `${contract.name}/${stripped}`;
  if (sourceDirOf(contract, direct)?.side === side && fs.existsSync(fileOf(contract, direct))) {
    return direct;
  }

  // Correspondance par suffixe exact sur les fichiers browser connus du projet (ex. `/src/lib/main.dart` -> `<projet>/lib/main.dart`)
  for (const known of knownFiles) {
    const projectRel = known.slice(contract.name.length + 1);
    if (stripped === projectRel || stripped.endsWith('/' + projectRel)) {
      if (sourceDirOf(contract, known)?.side === side) return known;
    }
  }
  return null;
}

/**
 * Dernière directive `//# sourceMappingURL=...` d'un script JS, cherchée sur tout le texte : une carte en ligne
 * (tsx, esbuild) embarque le source d'origine et dépasse vite la fin du script.
 */
/**
 * Carte de sources en ligne (`data:…;base64,…`) décodée ; plusieurs paramètres peuvent précéder `;base64,`
 * (`data:application/json;charset=utf-8;base64,…`, forme écrite par Vite). Null pour une autre adresse.
 */
export function inlineSourceMap(url: string): string | null {
  const match = /^data:[^,]*;base64,(.+)$/i.exec(url);
  return match ? Buffer.from(match[1]!, 'base64').toString('utf8') : null;
}

export function extractSourceMapUrl(scriptSource: string): string | null {
  let at = scriptSource.length;
  while (at > 0) {
    const i = scriptSource.lastIndexOf('sourceMappingURL=', at - 1);
    if (i < 0) return null;
    const lineStart = scriptSource.lastIndexOf('\n', i) + 1;
    const nl = scriptSource.indexOf('\n', i);
    const m = /^\s*\/\/[#@]\s*sourceMappingURL=(\S+)\s*$/.exec(scriptSource.slice(lineStart, nl < 0 ? scriptSource.length : nl));
    if (m) return m[1]!;
    at = i;
  }
  return null;
}

/** Carte de sources d'un module serveur : en ligne (data:) ou fichier voisin de son adresse file:// ; null sans carte lisible. */
export function serverSourceMap(scriptSource: string, scriptUrl: string): string | null {
  const url = extractSourceMapUrl(scriptSource);
  if (!url) return null;
  const inline = /^data:application\/json(?:;[^;,]+)*?(;base64)?,(.*)$/i.exec(url);
  if (inline) {
    try {
      return inline[1] ? Buffer.from(inline[2], 'base64').toString('utf8') : decodeURIComponent(inline[2]);
    } catch {
      return null;
    }
  }
  try {
    const file = new URL(url, scriptUrl);
    return file.protocol === 'file:' && fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
  } catch {
    return null;
  }
}

/**
 * Raison pour laquelle un module serveur exécuté, dont le texte diffère du fichier sur disque, ne se rattache pas aux
 * lignes de `relPath` ; null quand sa carte de sources l'y rattache, qu'il n'a pas de carte (version du fichier lui-même)
 * ou qu'il n'a que des types.
 */
export function unmappedServerReason(
  contract: Contract,
  relPath: string,
  scriptSource: string,
  scriptUrl: string,
  serverFiles?: readonly string[],
): string | null {
  const url = extractSourceMapUrl(scriptSource);
  // Sans carte, le texte exécuté est une version du fichier lui-même (chargée avant un changement) : attestée à sa version.
  if (!url) return null;
  const raw = serverSourceMap(scriptSource, scriptUrl);
  if (raw === null) return `carte de sources illisible (${url.startsWith('data:') ? 'en ligne' : url})`;
  const decoded = decodeSourceMap(raw);
  if (!decoded) return 'carte de sources non conforme à la version 3';
  // Module de types seulement : le transpileur rend un texte vide et une carte sans source ; rien à rattacher.
  if (!decoded.sources.length && !scriptSource.replace(/^\s*\/\/[#@]\s*source(?:Mapping)?URL=\S*\s*$/gm, '').trim()) {
    const file = fileOf(contract, relPath);
    const content = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
    if (content !== null && !significantLines(content, content.split('\n').map((_, i) => i + 1), relPath).length) return null;
  }
  const known = serverFiles ?? listSources(contract).filter((p) => sourceDirOf(contract, p)?.side === 'server');
  if (decoded.sources.some((s) => resolveSourceMapPath(contract, s, decoded.sourceRoot, known, 'server', scriptUrl) === relPath)) return null;
  return `carte de sources sans ce fichier (sources : ${decoded.sources.filter(Boolean).slice(0, 3).join(', ') || 'aucune'})`;
}

/**
 * Projette les plages V8 exécutées d'un script transpilé (bundle navigateur, module serveur chargé par un transpileur)
 * sur les fichiers sources d'origine du côté donné, via son Source Map v3.
 */
export function executedLinesViaSourceMap(
  scriptSource: string,
  functions: V8Function[],
  rawSourceMap: string,
  contract: Contract,
  side: 'server' | 'browser' = 'browser',
  scriptUrl?: string,
): Map<string, { content: string; lines: number[]; functions: ExecutedFunction[] }> {
  const out = new Map<string, { content: string; lines: number[]; functions: ExecutedFunction[] }>();
  const decoded = decodeSourceMap(rawSourceMap);
  if (!decoded || !decoded.sources.length) return out;

  const knownFiles = listSources(contract).filter((p) => sourceDirOf(contract, p)?.side === side);
  if (!knownFiles.length) return out;

  const resolvedByIdx = new Map<number, string>();
  for (let idx = 0; idx < decoded.sources.length; idx++) {
    const resolved = resolveSourceMapPath(contract, decoded.sources[idx], decoded.sourceRoot, knownFiles, side, scriptUrl);
    if (resolved) resolvedByIdx.set(idx, resolved);
  }
  if (!resolvedByIdx.size) return out;

  // Construit le masque d'octets exécutés (même algorithme V8 nested-range que `executedLines`).
  const state = new Int8Array(scriptSource.length).fill(-1);
  const ranges = attestingRanges(functions.filter((fn) => fn.ranges?.length), scriptSource);
  ranges.sort((a, b) => a.startOffset - b.startOffset || b.endOffset - a.endOffset);
  for (const r of ranges) {
    const end = Math.min(r.endOffset, scriptSource.length);
    if (r.startOffset < end) state.fill(r.count > 0 ? 1 : 0, r.startOffset, end);
  }

  const starts = lineStarts(scriptSource);
  const linesByFile = new Map<string, Set<number>>();
  /** Fichier et ligne d'origine (base 1) d'une position du bundle, par le dernier segment qui la précède sur sa ligne. */
  const originOf = (offset: number): { file: string; line: number } | null => {
    const genLine = lineOf(starts, offset) - 1;
    const col = offset - starts[genLine]!;
    const seg = (decoded.segmentsByLine[genLine] ?? []).filter((x) => x.genCol <= col).at(-1);
    const file = seg ? resolvedByIdx.get(seg.sourceIdx) : undefined;
    return seg && file ? { file, line: seg.origLine + 1 } : null;
  };
  const coarseByFile = new Map<string, number[]>();
  for (const fn of functions) {
    if (!fn.ranges?.length || !coarselyExecuted(fn)) continue;
    const at = originOf(fn.ranges[0].startOffset);
    if (at) coarseByFile.set(at.file, [...(coarseByFile.get(at.file) ?? []), at.line]);
  }

  for (let genLine = 0; genLine < decoded.segmentsByLine.length; genLine++) {
    const segs = decoded.segmentsByLine[genLine];
    if (!segs?.length) continue;
    const lineStart = starts[genLine];
    if (lineStart === undefined) continue;
    const lineEnd = genLine + 1 < starts.length ? starts[genLine + 1]! : scriptSource.length;

    for (let s = 0; s < segs.length; s++) {
      const seg = segs[s]!;
      const relPath = resolvedByIdx.get(seg.sourceIdx);
      if (!relPath) continue;
      const segStart = lineStart + seg.genCol;
      if (segStart >= scriptSource.length) continue;
      const nextSeg = segs[s + 1];
      const segEnd = nextSeg ? Math.min(lineStart + nextSeg.genCol, lineEnd) : lineEnd;
      let hit = state[segStart] === 1 && scriptSource.charCodeAt(segStart) > 32;
      if (!hit && segEnd > segStart) {
        const probeLimit = Math.min(segEnd, segStart + 64);
        for (let off = segStart; off < probeLimit; off++) {
          if (state[off] === 1 && scriptSource.charCodeAt(off) > 32) {
            hit = true;
            break;
          }
        }
      }
      if (hit) {
        let set = linesByFile.get(relPath);
        if (!set) {
          set = new Set<number>();
          linesByFile.set(relPath, set);
        }
        set.add(seg.origLine + 1);
      }
    }
  }

  for (const relPath of new Set([...linesByFile.keys(), ...coarseByFile.keys()])) {
    const abs = fileOf(contract, relPath);
    if (!fs.existsSync(abs)) continue;
    const content = fs.readFileSync(abs, 'utf8');
    const maxLine = content.split('\n').length;
    const lines = [...(linesByFile.get(relPath) ?? [])].filter((l) => l >= 1 && l <= maxLine).sort((a, b) => a - b);
    const coarse = coarseByFile.get(relPath) ?? [];
    if (!lines.length && !coarse.length) continue;
    const index = functionIndex(content, relPath);
    const fnMap = new Map<string, ExecutedFunction>();
    for (const l of lines) {
      const fn = innermostFunction(index, l);
      if (fn) fnMap.set(`${fn.name}:${fn.start}:${fn.end}`, fn);
    }
    for (const l of coarse) {
      const fn = innermostFunction(index, l);
      if (fn) fnMap.set(`${fn.name}:${fn.start}:${fn.end}`, { ...fn, coarse: true });
    }
    const fns = [...fnMap.values()].sort((a, b) => a.start - b.start);
    out.set(relPath, { content, lines, functions: fns });
  }

  return out;
}
