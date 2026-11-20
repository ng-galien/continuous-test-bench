import fs from 'node:fs';
import path from 'node:path';
import { root, type Contract } from './config.ts';
import type { StepCoverage } from './coverage.ts';
import { all } from './db.ts';
import { functionIndex, hashOf, innermostFunction, significantLines } from './sources.ts';
import { isScript, servedPath, type ChangedFile } from './common.ts';
import type { Bench } from './engine.ts';

export function functionName(index: ReturnType<typeof functionIndex>, line: number): string {
  return innermostFunction(index, line)?.name || '(niveau module)';
}

export type Designation = { file: string; function: string; lines: number[]; pageErrors?: string[] };

export const notExecutedLabel = '(fichier chargé dans ce pas, non exécuté)';
export const deletedRequestedLabel = '(fichier supprimé, demandé dans ce pas)';
export const deletedLabel = '(fichier supprimé)';

export const causeFacts: Record<string, string> = {
  [notExecutedLabel]: 'script chargé par la page sans s\'exécuter',
  [deletedRequestedLabel]: 'fichier supprimé, demandé par la page',
  [deletedLabel]: 'fichier supprimé',
};

export function summarizeFromCauses<G extends { ids: number[]; steps: number[]; firstAction: string; measure: string; kind: string; reference: unknown; observed: unknown; changedFunctions: any[] }>(
  runs: { journey: string; groups: G[] }[],
) {
  const causes = new Map<string, { file: string; fact: string; lines: number[]; pageErrors?: string[]; journeys: string[] }>();
  const perRun = runs.map(({ journey, groups }) => {
    const derived: G[] = [];
    const rest: G[] = [];
    for (const g of groups) {
      const found = g.changedFunctions.filter((f) => causeFacts[f.function]);
      if (!found.length) {
        rest.push(g);
        continue;
      }
      derived.push(g);
      for (const f of found) {
        const c = causes.get(f.file) || { file: f.file, fact: causeFacts[f.function], lines: f.lines, ...(f.pageErrors ? { pageErrors: f.pageErrors } : {}), journeys: [] as string[] };
        if (!c.journeys.includes(journey)) c.journeys.push(journey);
        causes.set(f.file, c);
      }
    }
    if (!derived.length) return { groups: rest };
    const ids = derived.flatMap((g) => g.ids).sort((a, b) => a - b);
    const byMeasure: Record<string, number> = {};
    for (const g of derived) byMeasure[g.measure] = (byMeasure[g.measure] || 0) + g.ids.length;
    const first = [...derived].sort((a, b) => Math.min(...a.steps) - Math.min(...b.steps) || a.ids[0] - b.ids[0])[0];
    const files = [...new Set(derived.flatMap((g) => g.changedFunctions.filter((f) => causeFacts[f.function]).map((f) => f.file)))];
    return {
      groups: rest,
      fromCause: {
        files,
        deviationCount: ids.length,
        steps: [...new Set(derived.flatMap((g) => g.steps))].sort((a, b) => a - b),
        byMeasure,
        first: { step: Math.min(...first.steps), action: first.firstAction, measure: first.measure, kind: first.kind, reference: first.reference, observed: first.observed },
        ids,
      },
    };
  });
  const causeFiles = new Set(causes.keys());
  return {
    causes: [...causes.values()],
    perRun: perRun.map((r) => ({ ...r, groups: r.groups.map((g) => ({ ...g, changedFunctions: g.changedFunctions.filter((f) => !(causeFacts[f.function] && causeFiles.has(f.file))) })) })),
  };
}

export function changedFunctionsInStep(
  contract: Contract,
  coverage: StepCoverage,
  files: ChangedFile[],
  network: { path: string }[],
  consoleErrors: string[],
  contentOf: (f: ChangedFile) => string,
): Designation[] {
  const out: Designation[] = [];
  const requested = (url: string | null) => url !== null && network.some((n) => n.path.split('?')[0] === url);
  const pageErrors = consoleErrors.filter((m) => m.startsWith('pageerror:'));
  for (const f of files) {
    const url = servedPath(contract, f.path);
    if (f.standing && f.toHash && (!isScript(f.path) || f.side !== 'browser')) continue;
    if (!f.toHash) {
      if (requested(url)) out.push({ file: f.path, function: deletedRequestedLabel, lines: [] });
      else if (coverage[f.path] === undefined && url === null) out.push({ file: f.path, function: deletedLabel, lines: [] });
      continue;
    }
    if (!isScript(f.path)) {
      if (requested(url)) out.push({ file: f.path, function: '(fichier chargé dans ce pas)', lines: f.newChanged });
      continue;
    }
    const c = coverage[f.path];
    if (!c && f.side === 'browser' && requested(url) && pageErrors.length) {
      out.push({ file: f.path, function: notExecutedLabel, lines: f.newChanged, pageErrors });
      continue;
    }
    if (!c || c.hash !== f.toHash || f.standing) continue;
    const hit = f.newChanged.filter((l) => c.lines.includes(l));
    if (!hit.length) continue;
    const index = functionIndex(contentOf(f));
    const byFn = new Map<string, number[]>();
    for (const l of hit) {
      const name = functionName(index, l);
      byFn.set(name, [...(byFn.get(name) || []), l]);
    }
    for (const [fn, lines] of byFn) out.push({ file: f.path, function: fn, lines });
  }
  return out;
}

export function hoistCommonDesignations<G extends { changedFunctions: any[] }>(groupsByRun: G[][]) {
  const groups = groupsByRun.flat();
  if (groups.length < 2) return { inEveryGroup: [] as Designation[], groupsByRun };
  const key = (f: any) => `${f.file}\u0000${f.function}`;
  const common = groups[0].changedFunctions.filter((f) => groups.every((g) => g.changedFunctions.some((x) => key(x) === key(f))));
  if (!common.length) return { inEveryGroup: [] as Designation[], groupsByRun };
  const keys = new Set(common.map(key));
  const inEveryGroup = common.map(({ inEarlierStep, step, ...f }: any) => f as Designation);
  return { inEveryGroup, groupsByRun: groupsByRun.map((gs) => gs.map((g) => ({ ...g, changedFunctions: g.changedFunctions.filter((f) => !keys.has(key(f))) }))) };
}

export function changedFunctionsIn(b: Bench, coverage: StepCoverage, files: ChangedFile[], network: { path: string }[] = [], consoleErrors: string[] = []) {
  return changedFunctionsInStep(b.contract, coverage, files, network, consoleErrors, (f) => b.blobContent.get(f.toHash!) ?? fs.readFileSync(path.join(root, f.path), 'utf8'));
}

/** Code modifié non exercé : une fonction que la référence exerçait n'est pas signalée quand une cause établie dans la même exécution l'explique. */
export async function withoutCauseEffects(b: Bench, uncovered: { file: string; function: string; lines: number[] }[], runs: { journey: string; notExecuted: string[]; deviations: any[] }[]) {
  const affected = runs.filter((r) => r.notExecuted.length || r.deviations.some((d) => (d.changedFunctions || []).some((f: any) => causeFacts[f.function]))).map((r) => r.journey);
  if (!uncovered.length || !affected.length) return uncovered;
  const rows = await all<{ path: string; fn: string }>(
    b.pool,
    `select distinct f.key as path, fn->>'name' as fn from journey j join reference r on r.journey_id = j.id and r.replaced_at is null
       join capture_step s on s.capture_id = r.selection_capture_id and s.ordinal > 0, jsonb_each(s.coverage) f, jsonb_array_elements(f.value->'functions') fn
      where j.name = any($1)`,
    [affected],
  );
  const exercised = new Set(rows.map((r) => `${r.path}\u0000${r.fn}`));
  return uncovered.filter((u) => !exercised.has(`${u.file}\u0000${u.function}`));
}

export function uncovered(files: ChangedFile[], executed: StepCoverage[], notExecuted: string[] = []) {
  const out: { file: string; function: string; lines: number[] }[] = [];
  for (const f of files) {
    if (!f.toHash || !isScript(f.path) || notExecuted.includes(f.path)) continue;
    const content = fs.readFileSync(path.join(root, f.path), 'utf8');
    if (hashOf(content) !== f.toHash) continue;
    const hit = new Set<number>();
    for (const cov of executed) if (cov[f.path]?.hash === f.toHash) cov[f.path].lines.forEach((l) => hit.add(l));
    const index = functionIndex(content);
    const loaded = executed.some((cov) => cov[f.path]?.hash === f.toHash);
    const missing = significantLines(content, f.newChanged).filter((l) => !hit.has(l) && !(f.side === 'server' && loaded && !innermostFunction(index, l)));
    const byFn = new Map<string, number[]>();
    for (const l of missing) {
      const name = functionName(index, l);
      byFn.set(name, [...(byFn.get(name) || []), l]);
    }
    for (const [fn, lines] of byFn) out.push({ file: f.path, function: fn, lines });
  }
  return out;
}
