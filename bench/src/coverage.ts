import { functionIndex, functionSignatures, innermostFunction, significantLines, statementListEnds } from './sources.ts';

export type V8Range = { startOffset: number; endOffset: number; count: number };
export type V8Function = { functionName: string; ranges: V8Range[]; isBlockCoverage?: boolean };
export type V8Script = { scriptId?: string; url: string; functions: V8Function[] };

/**
 * Fonction exécutée. `coarse` : V8 n'en donne que l'appel, sans ses blocs (fonction compilée avant le début de la
 * couverture précise) ; ses lignes ne sont pas attestées.
 */
export type ExecutedFunction = { name: string; start: number; end: number; coarse?: true };

export type FileCoverage = {
  hash: string;
  side: 'server' | 'browser';
  lines: number[];
  functions: ExecutedFunction[];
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

/**
 * Plages V8 qui attestent des lignes : celles d'une fonction couverte par blocs. Une fonction couverte seulement par
 * appel (isBlockCoverage false) n'atteste aucune de ses lignes : sa plage compte comme non exécutée.
 *
 * Avec le source, une plage de bloc qui commence à la fin d'une instruction est le compte de la suite de son bloc
 * (après un return, un throw, une boucle) : V8 l'arrête au début de la plage voisine suivante, et le code entre deux
 * plages reprendrait le compte de la fonction. Elle est prolongée jusqu'à la fin du bloc ; les plages qu'elle contient
 * gardent leur compte.
 */
export function attestingRanges(functions: V8Function[], source?: string): V8Range[] {
  const ends = source === undefined ? null : statementListEnds(source);
  return functions.flatMap((fn) => {
    if (fn.isBlockCoverage === false) return fn.ranges.slice(0, 1).map((r) => ({ ...r, count: 0 }));
    if (!ends?.size) return fn.ranges;
    const head = fn.ranges[0];
    return fn.ranges.map((r, i) => {
      const end = i > 0 ? ends.get(r.startOffset) : undefined;
      return end !== undefined && end > r.endOffset && head && end <= head.endOffset ? { ...r, endOffset: end } : r;
    });
  });
}

/** Fonction exécutée connue seulement par son appel. */
export const coarselyExecuted = (fn: V8Function) => fn.isBlockCoverage === false && (fn.ranges[0]?.count ?? 0) > 0 && !isModuleFunction(fn);

/** État de la mesure quand le banc s'est joint à une application déjà démarrée. */
export const lateJoinNote = 'mesure sans détail, application à redémarrer';

/** Mesure du navigateur sans détail : un script a tourné avant que le banc mesure son document. */
export const browserUndetailedNote =
  'mesure du navigateur sans détail : script compilé hors mesure (cache de code de Chromium, coupé depuis par le banc, ou cadre rattaché après son chargement) ; un nouveau rejeu propre la remplace';

/** Note d'une mesure sans détail de blocs, selon le côté des fichiers concernés. */
export function undetailedNote(coverages: (StepCoverage | null | undefined)[]): string | null {
  const sides = new Set(coverages.flatMap((c) => Object.values(c ?? {}).filter((f) => f.functions?.some((fn) => fn.coarse)).map((f) => f.side)));
  const notes = [...(sides.has('server') ? [lateJoinNote] : []), ...(sides.has('browser') ? [browserUndetailedNote] : [])];
  return notes.length ? notes.join(' ; ') : null;
}

/** Couverture d'un pas sans détail de blocs : une fonction n'y est connue que par son appel (banc joint en retard). */
export const withoutDetail = (coverage: StepCoverage | null | undefined) =>
  Object.values(coverage ?? {}).some((file) => file.functions?.some((fn) => fn.coarse));

export function executedLines(source: string, functions: V8Function[]): { lines: number[]; functions: ExecutedFunction[] } {
  const starts = lineStarts(source);
  const state = new Int8Array(source.length).fill(-1);
  const executed: ExecutedFunction[] = [];
  for (const fn of functions) {
    const head = fn.ranges[0];
    if (!head) continue;
    if (head.count > 0 && !isModuleFunction(fn)) {
      const start = lineOf(starts, head.startOffset);
      executed.push({
        name: fn.functionName || `(anonyme, ligne ${start})`,
        start,
        end: lineOf(starts, Math.max(head.startOffset, Math.min(head.endOffset, source.length) - 1)),
        ...(coarselyExecuted(fn) ? { coarse: true as const } : {}),
      });
    }
  }
  const ranges = attestingRanges(functions, source);
  ranges.sort((a, b) => a.startOffset - b.startOffset || b.endOffset - a.endOffset);
  for (const r of ranges) state.fill(r.count > 0 ? 1 : 0, r.startOffset, Math.min(r.endOffset, source.length));
  const lines = new Set<number>();
  for (let i = 0; i < source.length; i++) {
    if (state[i] === 1 && source.charCodeAt(i) > 32) lines.add(lineOf(starts, i));
  }
  return { lines: [...lines].sort((a, b) => a - b), functions: dedupe(executed) };
}

function dedupe(fns: ExecutedFunction[]) {
  const seen = new Map<string, ExecutedFunction>();
  for (const fn of fns) {
    const key = `${fn.name}:${fn.start}:${fn.end}`;
    const kept = seen.get(key);
    seen.set(key, kept?.coarse ? kept : fn);
  }
  return [...seen.values()].sort((a, b) => a.start - b.start);
}

/**
 * Scripts serveur chargés par le processus observé, attestés par leur source dans l'inspecteur : chemin → empreinte.
 * startup : lignes exécutées au chargement, par chemin, quand le banc s'est joint avant le premier code du processus.
 * unmapped : scripts exécutés que le banc ne rattache pas aux lignes de leur fichier, par chemin, avec la raison.
 */
export type ServerLoaded = {
  generation: number;
  pid: number | null;
  scripts: Record<string, string>;
  startup?: Record<string, number[]>;
  unmapped?: Record<string, string>;
};

/** Raison pour laquelle le script serveur chargé de ce fichier n'est pas rattaché à ses lignes ; null s'il l'est ou n'est pas chargé. */
export function unmappedReason(loaded: ServerLoaded | null | undefined, path: string): string | null {
  return loaded?.unmapped?.[path] ?? null;
}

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
  const classOf = new Map<number, keyof Omit<LineClasses, 'lines'>>();
  for (const l of lines) {
    if (hit.has(l)) classOf.set(l, 'byStep');
    else if (side === 'server' && loaded && (measured ? measured.has(l) : !innermostFunction(index, l))) classOf.set(l, 'startupOnly');
    else classOf.set(l, 'notAttested');
  }
  // Les lignes de signature d'une fonction suivent le sort de son corps : celles de ses lignes hors fonctions imbriquées.
  const signatures = functionSignatures(content, filePath);
  const significant = new Set(lines);
  for (const sig of signatures) {
    const nested = signatures.filter((x) => x !== sig && x.start >= sig.start && x.end <= sig.end && x.start > sig.body);
    const own = lines.filter((l) => l > sig.body && l <= sig.end && !nested.some((x) => x.start <= l && l <= x.end)).map((l) => classOf.get(l));
    const fate = own.includes('byStep') ? 'byStep' : own.includes('startupOnly') ? 'startupOnly' : null;
    if (!fate) continue;
    for (let l = sig.start; l <= sig.body; l++) if (significant.has(l) && classOf.get(l) === 'notAttested') classOf.set(l, fate);
  }
  for (const l of lines) out[classOf.get(l)!].push(l);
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
