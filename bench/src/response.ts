import { one } from './db.ts';
import { BenchError, type ChangedFile } from './common.ts';
import * as designation from './designation.ts';
import type { Bench } from './engine.ts';

type ReplayResult = Awaited<ReturnType<Bench['replay']>>;

/** Changement traité, tel que sa réponse le rapporte. */
export type ChangeOutcome = {
  changeId: number;
  detectedAt: Date;
  origin: 'watch' | 'startup';
  carriedChanges: number[];
  files: ChangedFile[];
  journeys: string[];
  runs: ReplayResult[];
  readyAt: Date;
  delayMs: number;
};

type RunDeviation = { id?: number; step: number; action: string; measure: string; class: string; kind: string; reference: unknown; observed: unknown; traceId: string; changedFunctions: unknown[] };

export function groupDeviations(deviations: RunDeviation[]) {
  const groups: any[] = [];
  for (const d of deviations) {
    const key = JSON.stringify([d.measure, d.class, d.kind, d.reference, d.observed]);
    const g = groups.find((x) => x.key === key);
    if (g) {
      g.ids.push(d.id);
      g.steps.push(d.step);
      g.traceIds.push(d.traceId);
      for (const f of d.changedFunctions as any[]) if (!g.changedFunctions.some((x: any) => x.file === f.file && x.function === f.function)) g.changedFunctions.push(f);
    } else {
      groups.push({ key, ids: [d.id], steps: [d.step], firstAction: d.action, measure: d.measure, class: d.class, kind: d.kind, reference: d.reference, observed: d.observed, traceIds: [d.traceId], changedFunctions: [...(d.changedFunctions as any[])] });
    }
  }
  return groups.map(({ key, ...g }) => g);
}

export async function recordInterruptedResponse(b: Bench, c: ChangeOutcome, interruption: string) {
  const { changeId, detectedAt, origin, carriedChanges, files, journeys, runs, readyAt, delayMs } = c;
  const body = {
    change: { id: changeId, detectedAt, origin, includes: carriedChanges, files: files.map((f) => ({ path: f.path, functions: f.functions, lines: f.newChanged })) },
    interrupted: interruption,
    replayed: [],
    notReplayed: journeys,
    runs: runs.map((r) => ({ journey: r.journey, run: r.run, outcome: r.outcome, error: (r as any).error, deviations: [], volatileIgnored: [] })),
    uncovered: [],
    unlinked: [],
    note: 'Changement repris avec le suivant : la réponse au changement suivant porte aussi ces fichiers.',
  };
  await b.pool.query('insert into response (change_id, ready_at, delay_ms, body) values ($1, $2, $3, $4)', [changeId, readyAt, delayMs, body]);
  await b.event('response', { change: changeId, detail: { delayMs, interrupted: interruption } });
  console.log(`changement ${changeId} : interrompu (${interruption}), repris au suivant`);
}

export async function recordResponse(
  b: Bench,
  c: ChangeOutcome,
  appDown: { message: string; cause: string | null; during?: string } | null,
  uncovered: { file: string; function: string; lines: number[] }[],
  unlinked: { file: string; reason: string }[],
) {
  const { changeId, detectedAt, origin, carriedChanges, files, journeys, runs, readyAt, delayMs } = c;
  const body = {
    change: { id: changeId, detectedAt, origin, includes: carriedChanges, files: files.map((f) => ({ path: f.path, functions: f.functions, lines: f.newChanged })) },
    ...(appDown ? { appDown } : {}),
    replayed: appDown && !appDown.during ? [] : runs.map((r) => r.journey),
    notReplayed: appDown && !appDown.during ? [] : journeys.filter((j) => !runs.some((r) => r.journey === j)),
    runs: runs.map((r) => ({
      journey: r.journey,
      run: r.run,
      outcome: r.outcome,
      ...((r as any).error ? { error: (r as any).error } : {}),
      deviations: r.deviations,
      volatileIgnored: r.volatileIgnored.map((v) => ({ step: v.step, measure: v.measure, rules: v.rules, reference: v.reference, observed: v.observed })),
    })),
    uncovered,
    unlinked,
  };
  await b.pool.query('insert into response (change_id, ready_at, delay_ms, body) values ($1, $2, $3, $4)', [changeId, readyAt, delayMs, body]);
  await b.event('response', {
    change: changeId,
    detail: { delayMs, replayed: body.replayed, deviations: runs.reduce((n, r) => n + r.deviations.length, 0), uncovered: uncovered.length, unlinked: unlinked.length },
  });
  const waiters = b.responseWaiters.splice(0);
  waiters.forEach((w) => w());
  console.log(`changement ${changeId} : ${body.replayed.length ? 'rejoué ' + body.replayed.join(', ') : 'aucun parcours rejoué'}, réponse en ${delayMs} ms`);
}

/** Condition SQL : la réponse porte un fichier désigné par un des chemins ($n), en préfixe depuis la racine ou à partir d'un dossier. */
export const touchesPaths = (n: number) =>
  `exists (select 1 from jsonb_array_elements(body->'change'->'files') f, unnest($${n}::text[]) p
            where starts_with(f->>'path', p) or position('/' || ltrim(p, '/') in f->>'path') > 0)`;

export async function awaitResponse(b: Bench, after: number | undefined, timeoutMs: number, change?: number, paths?: string[]) {
  if (paths?.length && change !== undefined) throw new BenchError('change_response : paths et change s\'excluent ; paths choisit le premier changement qui porte un de ces fichiers.');
  const wanted = paths?.map((p) => p.trim()).filter(Boolean) ?? [];
  if (change !== undefined && after !== undefined) throw new BenchError('change_response : after et change s\'excluent ; change lit la réponse d\'un changement donné, after attend le premier changement suivant.');
  if (change !== undefined && !(await one(b.pool, 'select 1 from code_change where id = $1', [change]))) {
    const last = await one<{ id: number }>(b.pool, 'select max(id) as id from code_change');
    throw new BenchError(`Aucun changement ${change} : le dernier changement enregistré est le ${last?.id ?? 'aucun'}.`);
  }
  const deadline = Date.now() + Math.min(Math.max(timeoutMs, 0), 120000);
  for (;;) {
    const byPath = wanted.length ? ` and ${touchesPaths(after === undefined ? 1 : 2)}` : '';
    const row = await one<any>(
      b.pool,
      change !== undefined
        ? `select * from response where change_id = $1 order by id desc limit 1`
        : after === undefined
          ? `select * from response where not (body ? 'interrupted')${byPath} order by id desc limit 1`
          : `select * from response where change_id > $1 and not (body ? 'interrupted')${byPath} order by change_id asc limit 1`,
      change !== undefined ? [change] : [...(after === undefined ? [] : [after]), ...(wanted.length ? [wanted] : [])],
    );
    if (row) {
      const body = row.body;
      const { causes, perRun } = designation.summarizeFromCauses(body.runs.map((r: any) => ({ journey: r.journey, groups: groupDeviations(r.deviations ?? []) })));
      const { inEveryGroup, groupsByRun } = designation.hoistCommonDesignations(perRun.map((r) => r.groups));
      return {
        changeId: row.change_id,
        readyAt: row.ready_at,
        delayMs: row.delay_ms,
        ...body,
        ...(causes.length ? { causes } : {}),
        ...(inEveryGroup.length ? { changedFunctionsInEveryGroup: inEveryGroup } : {}),
        runs: body.runs.map((r: any, i: number) => ({
          journey: r.journey,
          run: r.run,
          outcome: r.outcome,
          ...(r.error ? { error: r.error } : {}),
          deviationCount: (r.deviations ?? []).length,
          ...(perRun[i].fromCause ? { fromCause: perRun[i].fromCause } : {}),
          deviations: groupsByRun[i],
          volatileIgnored: r.volatileIgnored,
        })),
        note:
          (body.interrupted && body.note ? `${body.note} ` : '') +
          'Écarts identiques regroupés : ids et steps listent chaque écart du groupe ; deviation_read donne le détail d\'un id.' +
          (causes.length ? ' causes : fichier supprimé ou script qui ne s\'exécute plus, dit une fois ; fromCause résume par exécution les écarts qui en découlent (ids pour deviation_read) au lieu de les lister.' : '') +
          (inEveryGroup.length ? ' changedFunctionsInEveryGroup : désignations communes à tous les groupes, retirées de chaque groupe.' : ''),
      };
    }
    if (Date.now() >= deadline) {
      if (!wanted.length) return { pending: true, state: b.state() };
      const last = await one<{ id: number }>(b.pool, `select max(change_id) as id from response`);
      return { pending: true, paths: wanted, lastChange: last?.id ?? null, note: `Aucune réponse à un changement qui porte ${wanted.join(', ')}${after !== undefined ? ` après le changement ${after}` : ''} pendant l'attente.`, state: b.state() };
    }
    await new Promise<void>((resolve) => {
      const t = setTimeout(resolve, Math.max(0, deadline - Date.now()));
      b.responseWaiters.push(() => {
        clearTimeout(t);
        resolve();
      });
    });
  }
}
