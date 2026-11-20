export type V8Range = { startOffset: number; endOffset: number; count: number };
export type V8Function = { functionName: string; ranges: V8Range[]; isBlockCoverage?: boolean };
export type V8Script = { scriptId?: string; url: string; functions: V8Function[] };

export type FileCoverage = {
  hash: string;
  side: 'server' | 'browser';
  lines: number[];
  functions: { name: string; start: number; end: number }[];
  /** Plages de caractères [début, fin) non exécutées dans le pas : une ligne exécutée peut porter une branche qui ne l'est pas. */
  unexecuted?: [number, number][];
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
): { lines: number[]; functions: { name: string; start: number; end: number }[]; unexecuted: [number, number][] } {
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
  const unexecuted: [number, number][] = [];
  for (let i = 0; i < source.length; i++) {
    if (state[i] === 1 && source.charCodeAt(i) > 32) lines.add(lineOf(starts, i));
    if (state[i] === 0) {
      const last = unexecuted.at(-1);
      if (last && last[1] === i) last[1] = i + 1;
      else unexecuted.push([i, i + 1]);
    }
  }
  return { lines: [...lines].sort((a, b) => a - b), functions: dedupe(executed), unexecuted };
}

function dedupe(fns: { name: string; start: number; end: number }[]) {
  const seen = new Map<string, { name: string; start: number; end: number }>();
  for (const fn of fns) seen.set(`${fn.name}:${fn.start}:${fn.end}`, fn);
  return [...seen.values()].sort((a, b) => a.start - b.start);
}
