import { functionIndex, innermostFunction, significantLines } from './sources.ts';

export type V8Range = { startOffset: number; endOffset: number; count: number };
export type V8Function = { functionName: string; ranges: V8Range[]; isBlockCoverage?: boolean };
export type V8Script = { scriptId?: string; url: string; functions: V8Function[] };

export type FileCoverage = {
  hash: string;
  side: 'server' | 'browser';
  lines: number[];
  functions: { name: string; start: number; end: number }[];
};

export type StepCoverage = Record<string, FileCoverage>;

export function lineStarts(source: string): number[] {
  const starts = [0];
  for (let i = 0; i < source.length; i++) if (source.charCodeAt(i) === 10) starts.push(i + 1);
  return starts;
}

export function lineOf(starts: number[], offset: number): number {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (starts[mid] <= offset) lo = mid;
    else hi = mid - 1;
  }
  return lo + 1;
}

function isModuleFunction(fn: V8Function): boolean {
  return fn.functionName === '' && fn.ranges[0]?.startOffset === 0;
}

export function executedLines(
  source: string,
  functions: V8Function[],
): { lines: number[]; functions: { name: string; start: number; end: number }[] } {
  const starts = lineStarts(source);
  const state = new Int8Array(source.length).fill(-1);
  const ranges: V8Range[] = [];
  const executed: { name: string; start: number; end: number }[] = [];
  for (const fn of functions) {
    const head = fn.ranges[0];
    if (!head) continue;
    ranges.push(...fn.ranges);
    if (head.count > 0 && !isModuleFunction(fn)) {
      const start = lineOf(starts, head.startOffset);
      executed.push({
        name: fn.functionName || `(anonyme, ligne ${start})`,
        start,
        end: lineOf(starts, Math.max(head.startOffset, Math.min(head.endOffset, source.length) - 1)),
      });
    }
  }
  ranges.sort((a, b) => a.startOffset - b.startOffset || b.endOffset - a.endOffset);
  for (const r of ranges) state.fill(r.count > 0 ? 1 : 0, r.startOffset, Math.min(r.endOffset, source.length));
  const lines = new Set<number>();
  for (let i = 0; i < source.length; i++) {
    if (state[i] === 1 && source.charCodeAt(i) > 32) lines.add(lineOf(starts, i));
  }
  return { lines: [...lines].sort((a, b) => a - b), functions: dedupe(executed) };
}

function dedupe(fns: { name: string; start: number; end: number }[]) {
  const seen = new Map<string, { name: string; start: number; end: number }>();
  for (const fn of fns) seen.set(`${fn.name}:${fn.start}:${fn.end}`, fn);
  return [...seen.values()].sort((a, b) => a.start - b.start);
}

/**
 * Scripts serveur chargés par le processus observé, attestés par leur source dans l'inspecteur : chemin → empreinte.
 * startup : lignes exécutées au chargement, par chemin, quand le banc s'est joint avant le premier code du processus.
 */
export type ServerLoaded = { generation: number; pid: number | null; scripts: Record<string, string>; startup?: Record<string, number[]> };

/**
 * Classes des lignes significatives d'un script : exécutées par un pas (byStep) ; attestées au démarrage seulement
 * (startupOnly) ; non attestées (notAttested : ni l'un ni l'autre). Au démarrage seulement : lignes exécutées au
 * chargement quand il a été mesuré, corps des fonctions d'amorçage compris ; sinon niveau module d'un script serveur
 * chargé à cette version.
 */
export type LineClasses = { lines: number[]; byStep: number[]; startupOnly: number[]; notAttested: number[] };

/** Chargement d'un script : non chargé (false), chargé sans mesure (true), ou chargé avec ses lignes exécutées au chargement. */
export type Loaded = boolean | { startup: number[] };

/** Le processus observé a chargé ce script à cette version ; avec les lignes du chargement quand il a été mesuré. */
export function loadedAt(loaded: ServerLoaded | null | undefined, path: string, version: string | null | undefined): Loaded {
  if (!version || loaded?.scripts?.[path] !== version) return false;
  const startup = loaded.startup?.[path];
  return Array.isArray(startup) ? { startup } : true;
}

/** Classe les lignes significatives d'un contenu à partir des lignes exécutées par les pas. */
export function classifyContent(content: string, side: 'server' | 'browser' | string, executed: Iterable<number>, loaded: Loaded, filePath?: string): LineClasses {
  const lines = significantLines(content, content.split('\n').map((_, i) => i + 1), filePath);
  const index = functionIndex(content, filePath);
  const hit = new Set(executed);
  const measured = typeof loaded === 'object' && loaded ? new Set(loaded.startup) : null;
  const out: LineClasses = { lines, byStep: [], startupOnly: [], notAttested: [] };
  for (const l of lines) {
    if (hit.has(l)) out.byStep.push(l);
    else if (side === 'server' && loaded && (measured ? measured.has(l) : !innermostFunction(index, l))) out.startupOnly.push(l);
    else out.notAttested.push(l);
  }
  return out;
}

/** Classe les lignes d'un fichier à sa version : couvertures des pas (seules comptent celles de cette version) et scripts chargés. */
export function classifyLines(
  file: { path: string; side: 'server' | 'browser'; version: string; content: string },
  steps: StepCoverage[],
  loaded: ServerLoaded | null | undefined,
): LineClasses {
  const executed = new Set<number>();
  for (const s of steps) if (s[file.path]?.hash === file.version) s[file.path].lines.forEach((l) => executed.add(l));
  return classifyContent(file.content, file.side, executed, loadedAt(loaded, file.path, file.version), file.path);
}
