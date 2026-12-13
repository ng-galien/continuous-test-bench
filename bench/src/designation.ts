import fs from 'node:fs';
import path from 'node:path';
import { fileOf, root, type Contract } from './config.ts';
import type { StepCoverage } from './coverage.ts';
import { all, one } from './db.ts';
import { changedLines, functionIndex, hashOf, innermostFunction, ownName, significantLines, sourceDirOf } from './sources.ts';
import { isScript, servedPath, type ChangedFile } from './common.ts';
import type { Project } from './project.ts';

const anonymous = (name: string) => name.startsWith('(anonyme');

/**
 * Fonction qui contient une ligne : la plus intérieure ; quand elle est anonyme (un rappel), précédée de la fonction
 * nommée qui l'englobe, « shelfTags › (anonyme, ligne 35) ».
 */
export function functionName(index: ReturnType<typeof functionIndex>, line: number): string {
  const inner = innermostFunction(index, line);
  if (!inner) return '(niveau module)';
  if (!anonymous(inner.name)) return inner.name;
  const named = index.filter((f) => f.start <= line && line <= f.end && !anonymous(f.name)).sort((a, b) => a.end - a.start - (b.end - b.start))[0];
  return named ? `${named.name} › ${inner.name}` : inner.name;
}

export { ownName } from './sources.ts';

export type Designation = { file: string; function: string; lines: number[]; pageErrors?: string[]; change?: number };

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
  const push = (f: ChangedFile, d: Designation) => out.push(f.change ? { ...d, change: f.change } : d);
  const requested = (url: string | null) => url !== null && network.some((n) => n.path.split('?')[0] === url);
  const pageErrors = consoleErrors.filter((m) => m.startsWith('pageerror:'));
  for (const f of files) {
    const url = servedPath(contract, f.path);
    if (f.standing && f.toHash && (!isScript(f.path) || f.side !== 'browser')) continue;
    if (!f.toHash) {
      if (requested(url)) push(f, { file: f.path, function: deletedRequestedLabel, lines: [] });
      else if (coverage[f.path] === undefined && url === null) push(f, { file: f.path, function: deletedLabel, lines: [] });
      continue;
    }
    if (!isScript(f.path)) {
      if (requested(url)) push(f, { file: f.path, function: '(fichier chargé dans ce pas)', lines: f.newChanged });
      continue;
    }
    const c = coverage[f.path];
    if (!c && f.side === 'browser' && requested(url) && pageErrors.length) {
      push(f, { file: f.path, function: notExecutedLabel, lines: f.newChanged, pageErrors });
      continue;
    }
    if (!c || c.hash !== f.toHash || f.standing) continue;
    const hit = f.newChanged.filter((l) => c.lines.includes(l));
    if (!hit.length) continue;
    const index = functionIndex(contentOf(f), f.path);
    const byFn = new Map<string, number[]>();
    for (const l of hit) {
      const name = functionName(index, l);
      byFn.set(name, [...(byFn.get(name) || []), l]);
    }
    for (const [fn, lines] of byFn) push(f, { file: f.path, function: fn, lines });
  }
  return out;
}

export function hoistCommonDesignations<G extends { changedFunctions: any[] }>(groupsByRun: G[][]) {
  const groups = groupsByRun.flat();
  if (groups.length < 2) return { inEveryGroup: [] as Designation[], groupsByRun };
  const key = (f: any) => `${f.file}\u0000${f.function}\u0000${f.inEarlierStep ? 'earlier' : 'step'}\u0000${f.change ?? ''}`;
  const common = groups[0].changedFunctions.filter((f) => !f.inEarlierStep && groups.every((g) => g.changedFunctions.some((x) => key(x) === key(f))));
  if (!common.length) return { inEveryGroup: [] as Designation[], groupsByRun };
  const keys = new Set(common.map(key));
  if (groups.some((g) => g.changedFunctions.every((f) => keys.has(key(f))))) return { inEveryGroup: [] as Designation[], groupsByRun };
  const inEveryGroup = common.map(({ inEarlierStep, step, ...f }: any) => f as Designation);
  return { inEveryGroup, groupsByRun: groupsByRun.map((gs) => gs.map((g) => ({ ...g, changedFunctions: g.changedFunctions.filter((f) => !keys.has(key(f))) }))) };
}

export function changedFunctionsIn(b: Project, coverage: StepCoverage, files: ChangedFile[], network: { path: string }[] = [], consoleErrors: string[] = []) {
  return changedFunctionsInStep(b.contract, coverage, files, network, consoleErrors, (f) => b.blobContent.get(f.toHash!) ?? fs.readFileSync(fileOf(b.contract, f.path), 'utf8'));
}

/** Code modifié non exercé : une fonction que la référence exerçait n'est pas signalée quand une cause établie dans la même exécution l'explique. */
export async function withoutCauseEffects(b: Project, uncovered: { file: string; function: string; lines: number[] }[], runs: { journey: string; notExecuted: string[]; deviations: any[] }[]) {
  const affected = runs.filter((r) => r.notExecuted.length || r.deviations.some((d) => (d.changedFunctions || []).some((f: any) => causeFacts[f.function]))).map((r) => r.journey);
  if (!uncovered.length || !affected.length) return uncovered;
  const rows = await all<{ path: string; fn: string }>(
    b.pool,
    `select distinct f.key as path, fn->>'name' as fn from journey j join reference r on r.journey_id = j.id and r.replaced_at is null
       join capture_step s on s.capture_id = r.selection_capture_id and s.ordinal > 0, jsonb_each(s.coverage) f, jsonb_array_elements(f.value->'functions') fn
      where j.name = any($1) and j.project_id = $2`,
    [affected, b.id],
  );
  const exercised = new Set(rows.map((r) => `${r.path}\u0000${r.fn}`));
  return uncovered.filter((u) => !exercised.has(`${u.file}\u0000${ownName(u.function)}`));
}

/**
 * Code modifié non exercé. Le niveau module d'un script serveur compte comme exercé quand une exécution l'a chargé ou
 * quand le processus observé l'a chargé (loadedServer : chemins des scripts que l'inspecteur a vus analysés).
 */
export function uncovered(
  files: ChangedFile[],
  executed: StepCoverage[],
  notExecuted: string[] = [],
  loadedServer: Set<string> = new Set(),
  read: (rel: string) => string = (rel) => fs.readFileSync(path.join(root, rel), 'utf8'),
) {
  const out: { file: string; function: string; lines: number[] }[] = [];
  for (const f of files) {
    if (!f.toHash || !isScript(f.path) || notExecuted.includes(f.path)) continue;
    const content = read(f.path);
    if (hashOf(content) !== f.toHash) continue;
    const hit = new Set<number>();
    for (const cov of executed) if (cov[f.path]?.hash === f.toHash) cov[f.path].lines.forEach((l) => hit.add(l));
    const index = functionIndex(content, f.path);
    const loaded = executed.some((cov) => cov[f.path]?.hash === f.toHash) || loadedServer.has(f.path);
    const missing = significantLines(content, f.newChanged, f.path).filter((l) => !hit.has(l) && !(f.side === 'server' && loaded && !innermostFunction(index, l)));
    const byFn = new Map<string, number[]>();
    for (const l of missing) {
      const name = functionName(index, l);
      byFn.set(name, [...(byFn.get(name) || []), l]);
    }
    for (const [fn, lines] of byFn) out.push({ file: f.path, function: fn, lines });
  }
  return out;
}

/**
 * Fichiers changés par des changements antérieurs depuis la version vue par la référence du parcours (son dernier
 * passage propre), hors des fichiers du changement courant : leurs lignes sont rapportées à cette version, et chaque
 * désignation qui en vient nomme le changement qui a porté le fichier à sa version courante.
 */
export async function sinceReference(b: Project, journey: string, current: ChangedFile[]): Promise<ChangedFile[]> {
  const rows = await all<{ id: number; files: ChangedFile[] }>(
    b.pool,
    `select c.id, c.files from code_change c
      where c.project_id = $2
        and c.detected_at >= (select cap.started_at from journey j join reference r on r.journey_id = j.id and r.replaced_at is null
                               join capture cap on cap.id = r.selection_capture_id where j.name = $1 and j.project_id = $2)
      order by c.id`,
    [journey, b.id],
  );
  return changedFilesOf(b, rows, current);
}

/** Fichiers changés depuis un enregistrement (début de la capture), hors ceux du changement courant ; pour un rejeu d'essai. */
export async function sinceCapture(b: Project, captureId: number, current: ChangedFile[] = []): Promise<ChangedFile[]> {
  const rows = await all<{ id: number; files: ChangedFile[] }>(
    b.pool,
    `select c.id, c.files from code_change c
      where c.project_id = $2 and c.detected_at >= (select started_at from capture where id = $1)
      order by c.id`,
    [captureId, b.id],
  );
  return changedFilesOf(b, rows, current);
}

async function changedFilesOf(b: Project, rows: { id: number; files: ChangedFile[] }[], current: ChangedFile[]): Promise<ChangedFile[]> {
  const inChange = new Set(current.map((f) => f.path));
  const seen = new Map<string, { from: string | null; change: number }>();
  for (const row of rows) {
    for (const f of row.files) {
      if (inChange.has(f.path) || f.standing) continue;
      const known = seen.get(f.path);
      seen.set(f.path, { from: known ? known.from : f.fromHash, change: row.id });
    }
  }
  const out: ChangedFile[] = [];
  const content = async (hash: string | null) => {
    if (!hash) return '';
    if (!b.blobContent.has(hash)) b.blobContent.set(hash, (await one<{ content: string }>(b.pool, 'select content from source_blob where hash = $1', [hash]))?.content ?? '');
    return b.blobContent.get(hash)!;
  };
  for (const [file, { from, change }] of seen) {
    const dir = sourceDirOf(b.contract, file);
    if (!dir) continue;
    const head = (await one<{ hash: string }>(b.pool, 'select hash from source_head where path = $1', [file]))?.hash ?? null;
    if (head === from) continue;
    const after = await content(head);
    const lines = changedLines(await content(from), after).newChanged;
    const index = isScript(file) ? functionIndex(after, file) : [];
    out.push({ path: file, side: dir.side, fromHash: from, toHash: head, newChanged: lines, functions: isScript(file) ? [...new Set(lines.map((l) => functionName(index, l)))] : [], change });
  }
  return out.sort((x, y) => x.path.localeCompare(y.path));
}

type SettledDeviation = { id?: number; step: number; measure: string; class: string; kind: string; reference: unknown; observed: unknown; changedFunctions: any[] };

/**
 * Désignations d'une exécution, achevées : une requête disparue vers un fichier servi supprimé désigne ce fichier ; un
 * écart identique à un écart d'un pas précédent garde les désignations de sa première apparition, car une fonction
 * exécutée après le premier pas en écart n'en est pas la cause. Rend les écarts dont les désignations ont changé.
 */
export function settleDesignations(contract: Contract, deviations: SettledDeviation[], files: ChangedFile[]): SettledDeviation[] {
  const changed = new Set<SettledDeviation>();
  const deleted = new Map<string, ChangedFile>();
  for (const f of files) {
    const url = f.toHash ? null : servedPath(contract, f.path);
    if (url) deleted.set(url, f);
  }
  const gone = new Map<string, { file: ChangedFile; step: number }>();
  for (const d of deviations) {
    if (d.measure !== 'network' || d.kind !== 'removed' || typeof d.reference !== 'string') continue;
    const m = /^\S+ (\S+)/.exec(d.reference);
    const f = m ? deleted.get(m[1].split('?')[0]) : undefined;
    if (f && (!gone.has(f.path) || gone.get(f.path)!.step > d.step)) gone.set(f.path, { file: f, step: d.step });
  }
  for (const d of deviations) {
    for (const { file: f, step } of gone.values()) {
      if (d.step < step || d.changedFunctions.some((x) => x.file === f.path && causeFacts[x.function])) continue;
      const cause = { file: f.path, function: deletedLabel, lines: [], ...(f.change ? { change: f.change } : {}), ...(d.step > step ? { inEarlierStep: step } : {}) };
      d.changedFunctions = [cause, ...d.changedFunctions];
      changed.add(d);
    }
  }
  const first = new Map<string, SettledDeviation>();
  for (const d of [...deviations].sort((x, y) => x.step - y.step)) {
    const key = JSON.stringify([d.measure, d.class, d.kind, d.reference, d.observed]);
    const earlier = first.get(key);
    if (!earlier) {
      first.set(key, d);
      continue;
    }
    if (earlier.step === d.step) continue;
    const kept = earlier.changedFunctions.map(({ inEarlierStep, ...f }: any) => ({ ...f, inEarlierStep: inEarlierStep ?? earlier.step }));
    if (JSON.stringify(kept) !== JSON.stringify(d.changedFunctions)) {
      d.changedFunctions = kept;
      changed.add(d);
    }
  }
  return [...changed];
}

export async function settleRunDesignations(b: Project, runs: { deviations: any[]; files: ChangedFile[] }[]) {
  for (const run of runs) {
    for (const d of settleDesignations(b.contract, run.deviations, run.files)) {
      if (d.id) await b.pool.query('update deviation set changed_functions = $2 where id = $1', [d.id, JSON.stringify(d.changedFunctions)]);
    }
  }
}

type StepTrace = { url?: string; network?: { type?: string }[]; coverage: StepCoverage };

/**
 * Pages quittées pendant un pas : un document chargé au pas k remplace la page des pas précédents ; quand ses scripts
 * ont agi pendant ce pas (une requête de script avant le document), ce qu'ils ont exécuté n'est plus mesurable. Rend,
 * par script du navigateur, les pas où sa page a été quittée ainsi.
 */
export function leftPages(journey: string, steps: StepTrace[]): Map<string, { journey: string; step: number }[]> {
  const out = new Map<string, { journey: string; step: number }[]>();
  let live = new Set<string>();
  steps.forEach((s, i) => {
    const network = s.network || [];
    const doc = network.findIndex((n) => n.type === 'document');
    if (i > 0 && doc >= 0) {
      if (network.slice(0, doc).some((n) => n.type === 'fetch' || n.type === 'xhr')) {
        for (const file of live) out.set(file, [...(out.get(file) || []), { journey, step: i + 1 }]);
      }
      live = new Set();
    }
    for (const [file, c] of Object.entries(s.coverage || {})) if (c.side === 'browser') live.add(file);
  });
  return out;
}

/** Code modifié non exercé d'un script dont la page a été quittée pendant un pas : marqué pageLeft, il a pu s'exécuter sans mesure. */
export async function markLeftPages(b: Project, uncovered: { file: string; function: string; lines: number[] }[], runIds: number[]) {
  const browser = uncovered.filter((u) => sourceDirOf(b.contract, u.file)?.side === 'browser');
  if (!browser.length || !runIds.length) return uncovered;
  const rows = await all<{ run: number; journey: string; measures: any; coverage: StepCoverage }>(
    b.pool,
    `select r.id as run, j.name as journey, s.measures, s.coverage from run r join journey j on j.id = r.journey_id
       join capture_step s on s.capture_id = r.capture_id and s.ordinal > 0 where r.id = any($1) order by r.id, s.ordinal`,
    [runIds],
  );
  const left = new Map<string, { journey: string; step: number }[]>();
  for (const run of [...new Set(rows.map((r) => r.run))]) {
    const steps = rows.filter((r) => r.run === run);
    for (const [file, at] of leftPages(steps[0].journey, steps.map((s) => ({ url: s.measures?.url, network: s.measures?.network, coverage: s.coverage })))) {
      left.set(file, [...(left.get(file) || []), ...at]);
    }
  }
  return uncovered.map((u) => (left.has(u.file) ? { ...u, pageLeft: left.get(u.file)! } : u));
}
