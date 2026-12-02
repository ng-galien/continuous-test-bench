import type pg from 'pg';
import type { Contract } from '../config.ts';
import { classifyContent, loadedAt, type StepCoverage } from '../coverage.ts';
import { isScript } from '../common.ts';
import { serverLoadedOf } from '../readings.ts';
import { BenchSourceProvider } from '../source-provider.ts';
import { functionIndex, innermostFunction, sourceDirOf, unchangedLineMap } from '../sources.ts';
import { fileLink } from './links.ts';
import { coverageNote, type CoverageFile, type ReportCoverage } from './model.ts';

/** Accès d'un rapport : pool en lecture, adresse publique de l'écran, contrat de chaque projet par son nom. */
export type ReportContext = {
  pool: pg.Pool;
  publicUrl: string;
  contractOf: (project: string) => Contract | undefined;
};

export const share = (n: number, total: number) => (total ? Math.round((n / total) * 1000) / 10 : 0);

/**
 * Couverture cumulée d'un ensemble de captures, ramenée à la version courante des sources de leurs projets. Chaque script
 * déclaré compte, chargé ou non ; une ligne vue sur une autre version compte par sa place dans la version courante quand
 * elle y est inchangée.
 */
export async function cumulatedCoverage(ctx: ReportContext, captureIds: number[]): Promise<ReportCoverage> {
  const ids = [...new Set(captureIds)].sort((a, b) => a - b);
  const { rows: captures } = await ctx.pool.query<{ id: number; project: string }>(
    'select c.id, x.name as project from capture c join project x on x.id = c.project_id where c.id = any($1::int[])',
    [ids],
  );
  const { rows: steps } = await ctx.pool.query<{ capture: number; journey: string; coverage: StepCoverage }>(
    'select s.capture_id as capture, c.journey_name as journey, s.coverage from capture_step s join capture c on c.id = s.capture_id where s.capture_id = any($1::int[]) and s.ordinal > 0 order by s.capture_id, s.ordinal',
    [ids],
  );
  const files: CoverageFile[] = [];
  const otherFiles: ReportCoverage['otherFiles'] = [];
  for (const project of [...new Set(captures.map((c) => c.project))].sort()) {
    const contract = ctx.contractOf(project);
    if (!contract) continue;
    const own = new Set(captures.filter((c) => c.project === project).map((c) => c.id));
    const sources = new BenchSourceProvider(ctx.pool, contract);
    const list = await sources.list();
    const heads = new Map(list.map((f) => [f.path, f.version]));
    const maps = new Map<string, Map<number, number>>();
    const lineMapTo = async (file: string, hash: string, head: string) => {
      const key = `${hash}>${head}`;
      if (!maps.has(key)) {
        const [seen, current] = await Promise.all([sources.read(file, hash), sources.read(file, head)]);
        maps.set(key, seen && current ? unchangedLineMap(seen.content, current.content) : new Map());
      }
      return maps.get(key)!;
    };
    const executed = new Map<string, Set<number>>();
    const journeysOf = new Map<string, Map<string, Set<string>>>();
    for (const s of steps) {
      if (!own.has(s.capture)) continue;
      for (const [file, c] of Object.entries(s.coverage || {})) {
        const byFn = journeysOf.get(file) ?? new Map<string, Set<string>>();
        for (const fn of c.functions || []) byFn.set(fn.name, (byFn.get(fn.name) ?? new Set()).add(s.journey));
        journeysOf.set(file, byFn);
        const head = heads.get(file);
        if (!head) continue;
        const set = executed.get(file) ?? new Set<number>();
        if (head === c.hash) c.lines.forEach((l) => set.add(l));
        else {
          const map = await lineMapTo(file, c.hash, head);
          for (const l of c.lines) if (map.has(l)) set.add(map.get(l)!);
        }
        executed.set(file, set);
      }
    }
    const loaded = await serverLoadedOf(ctx.pool, { name: project });
    const headFiles = await sources.readHeads(list.filter((f) => isScript(f.path)).map((f) => f.path));
    for (const { path: rel } of list) {
      const side = sourceDirOf(contract, rel)?.side === 'server' ? 'server' : 'browser';
      if (!isScript(rel)) {
        otherFiles.push({ project, file: rel, side, link: fileLink(ctx.publicUrl, project, rel) });
        continue;
      }
      const head = headFiles.get(rel);
      if (!head) continue;
      const classes = classifyContent(head.content, side, executed.get(rel) ?? [], loadedAt(loaded, rel, head.version));
      const hit = new Set([...classes.byStep, ...classes.startupOnly]);
      const index = functionIndex(head.content);
      const owner = new Map(classes.lines.map((l) => [l, innermostFunction(index, l)]));
      files.push({
        project,
        file: rel,
        side,
        version: head.version,
        lines: classes.lines.length,
        byStep: classes.byStep.length,
        startupOnly: classes.startupOnly.length,
        notAttested: classes.notAttested.length,
        exercised: hit.size,
        classes: { byStep: classes.byStep, startupOnly: classes.startupOnly, notAttested: classes.notAttested },
        functions: index.map((fn) => {
          const lines = classes.lines.filter((l) => owner.get(l) === fn);
          return {
            name: fn.name,
            start: fn.start,
            end: fn.end,
            lines: lines.length,
            exercised: lines.filter((l) => hit.has(l)).length,
            journeys: [...(journeysOf.get(rel)?.get(fn.name) ?? [])].sort(),
          };
        }),
        link: fileLink(ctx.publicUrl, project, rel),
      });
    }
  }
  const sum = (k: 'lines' | 'byStep' | 'startupOnly' | 'notAttested' | 'exercised') => files.reduce((n, f) => n + f[k], 0);
  return {
    captures: ids,
    totals: {
      lines: sum('lines'),
      byStep: sum('byStep'),
      startupOnly: sum('startupOnly'),
      notAttested: sum('notAttested'),
      exercised: sum('exercised'),
      exercisedShare: share(sum('exercised'), sum('lines')),
      byStepShare: share(sum('byStep'), sum('lines')),
    },
    files,
    otherFiles,
    note: coverageNote,
  };
}
