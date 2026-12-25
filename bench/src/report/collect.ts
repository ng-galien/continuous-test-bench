import { readings } from '../journey-description.ts';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { groupDeviations } from '../compare.ts';
import type { Rules } from '../config.ts';
import { BenchError } from '../common.ts';
import { summarizeFromCauses } from '../designation.ts';
import { describeAction, type Action } from '../driver.ts';
import { BenchSourceProvider } from '../source-provider.ts';
import { repositoryView } from '../states.ts';
import { cumulatedCoverage, type ReportContext } from './coverage.ts';
import { listJudgments, pendingStates } from '../judgment.ts';
import { changeLink, deviationLink, journeyLink, judgmentLink, productLink, runLink } from './links.ts';
import {
  reportFormat,
  type Cause,
  type DeviationGroup,
  type JourneyOutcome,
  type Report,
  type ReportBaseline,
  type ReportChange,
  type ReportCoverage,
  type ReportIdentity,
  type ReportRepository,
  type ReportJourney,
  type ReportJudgment,
  type ReportSubject,
  type ReportSummary,
} from './model.ts';

export type { ReportContext } from './coverage.ts';

const outcomes: JourneyOutcome[] = ['clean', 'deviations', 'failed', 'interrupted', 'error', 'notReplayed'];

const iso = (value: unknown) => (value instanceof Date ? value.toISOString() : value == null ? null : String(value));

export function benchPackage(): { name: string; version: string } {
  const pkg = JSON.parse(fs.readFileSync(new URL('../../../package.json', import.meta.url), 'utf8'));
  return { name: String(pkg.name), version: String(pkg.version) };
}

/** Une valeur d'écart en une ligne courte. */
function brief(value: unknown): string {
  const text = typeof value === 'string' ? value : JSON.stringify(value) ?? 'rien';
  return text.length > 120 ? `${text.slice(0, 117)}…` : text;
}

export function deviationSummary(g: Pick<DeviationGroup, 'steps' | 'measure' | 'class' | 'kind' | 'reference' | 'observed' | 'ids'>): string {
  const steps = [...new Set(g.steps)].sort((a, b) => a - b);
  return `${g.ids.length > 1 ? `${g.ids.length} écarts` : '1 écart'} · pas ${steps.join(', ')} · ${g.measure} · ${g.class} · ${g.kind} : ${brief(g.reference)} → ${brief(g.observed)}`;
}

type JourneyRow = {
  project: string;
  name: string;
  title: string;
  unit_name: string | null;
  unit_label: string | null;
  unit_ci: boolean | null;
};

type RunRow = JourneyRow & {
  id: number;
  trigger: string;
  requested_by: string | null;
  change_id: number | null;
  reference_id: number;
  capture_id: number;
  outcome: string | null;
  error: string | null;
  started_at: Date;
  finished_at: Date | null;
};

const runSelect = `select r.id, r.trigger, r.requested_by, r.change_id, r.reference_id, r.capture_id, r.outcome, r.error, r.started_at, r.finished_at,
       j.name, j.title, x.name as project, u.name as unit_name, u.label as unit_label, u.ci as unit_ci
  from run r join journey j on j.id = r.journey_id join project x on x.id = coalesce(r.project_id, j.project_id)
  left join product_unit u on u.id = j.unit_id`;

type StepRow = { ordinal: number; action: unknown; outcome: string; error: string | null; duration_ms: number; volatile_ignored: any[]; display_defects: number | string };

function stepOut(s: StepRow) {
  return {
    ordinal: s.ordinal as number,
    action: describeAction(s.action as Action),
    outcome: s.outcome as 'done' | 'failed',
    durationMs: s.duration_ms as number,
    error: (s.error as string | null) ?? null,
    volatileIgnored: (s.volatile_ignored as any[]).map((v) => ({ measure: v.measure, rules: v.rules ?? [], reference: v.reference, observed: v.observed })),
    ...(Number(s.display_defects) > 0 ? { displayDefects: Number(s.display_defects) } : {}),
  };
}

/** Pas de plusieurs captures, chacune avec les pas comparés de son exécution (nulle : aucune), d'une seule requête. */
async function stepsOfMany(ctx: ReportContext, pairs: { capture: number; run: number | null }[]) {
  const out: ReturnType<typeof stepOut>[][] = pairs.map(() => []);
  if (!pairs.length) return out;
  const { rows } = await ctx.pool.query<StepRow & { i: string }>(
    `select p.i, s.ordinal, s.action, s.outcome, s.error, s.duration_ms, coalesce(x.volatile_ignored, '[]') as volatile_ignored,
            case when jsonb_typeof(s.display->'defects') = 'array'
                 then (select count(*) from jsonb_array_elements(s.display->'defects') d where coalesce(d->>'severity', 'error') <> 'indicator')::int
                 else 0 end as display_defects
       from unnest($1::int[], $2::int[]) with ordinality as p(capture, run, i)
       join capture_step s on s.capture_id = p.capture
       left join run_step x on x.run_id = p.run and x.ordinal = s.ordinal
      where s.ordinal > 0 order by p.i, s.ordinal`,
    [pairs.map((p) => p.capture), pairs.map((p) => p.run)],
  );
  for (const r of rows) out[Number(r.i) - 1].push(stepOut(r));
  return out;
}

/** Groupes d'écarts de plusieurs exécutions, chacune avec les règles de sa capture ; trois requêtes en tout. */
async function deviationGroupsOf(ctx: ReportContext, runs: RunRow[]) {
  if (!runs.length) return [];
  const [{ rows }, { rows: rules }] = await Promise.all([
    ctx.pool.query(
      `select d.run_id, d.id, d.ordinal as step, d.measure, d.class, d.kind, d.reference, d.observed, d.trace_id, d.changed_functions, s.action
         from deviation d join run r on r.id = d.run_id left join capture_step s on s.capture_id = r.capture_id and s.ordinal = d.ordinal
        where d.run_id = any($1::int[]) order by d.id`,
      [runs.map((r) => r.id)],
    ),
    ctx.pool.query<{ id: number; content: Rules }>('select c.id, g.content from capture c join ruleset g on g.hash = c.rules_hash where c.id = any($1::int[])', [
      runs.map((r) => r.capture_id),
    ]),
  ]);
  const ruleOf = new Map(rules.map((r) => [r.id, r.content]));
  const byRun = new Map<number, any[]>();
  for (const r of rows) {
    const list = byRun.get(r.run_id) ?? [];
    list.push({
      id: r.id,
      step: r.step,
      action: r.action ? describeAction(r.action as Action) : '',
      measure: r.measure,
      class: r.class,
      kind: r.kind,
      reference: r.reference,
      observed: r.observed,
      traceId: r.trace_id,
      changedFunctions: r.changed_functions ?? [],
    });
    byRun.set(r.run_id, list);
  }
  return runs.map((run) => groupDeviations(byRun.get(run.id) ?? [], ruleOf.get(run.capture_id) ?? undefined));
}

const unitOf = (r: JourneyRow) => (r.unit_name ? { name: r.unit_name, label: r.unit_label ?? r.unit_name, ci: Boolean(r.unit_ci) } : null);

/** Parcours du rapport tirés d'exécutions closes : pas, écarts groupés, affichage ; lus par lot. */
async function journeysFromRuns(ctx: ReportContext, runs: RunRow[]): Promise<{ journey: ReportJourney; groups: any[] }[]> {
  const [stepsByRun, groupsByRun] = await Promise.all([stepsOfMany(ctx, runs.map((r) => ({ capture: r.capture_id, run: r.id }))), deviationGroupsOf(ctx, runs)]);
  return runs.map((run, i) => {
    const steps = stepsByRun[i];
    const shown = steps.filter((s) => s.displayDefects);
    return {
      groups: groupsByRun[i],
      journey: {
        project: run.project,
        name: run.name,
        title: run.title,
        unit: unitOf(run),
        outcome: (outcomes.includes(run.outcome as JourneyOutcome) ? run.outcome : 'error') as JourneyOutcome,
        run: {
          id: run.id,
          trigger: run.trigger,
          by: run.requested_by,
          change: run.change_id,
          reference: run.reference_id,
          startedAt: iso(run.started_at)!,
          finishedAt: iso(run.finished_at),
          error: run.error,
        },
        reference: run.reference_id,
        capture: run.capture_id,
        durationMs: steps.reduce((n, s) => n + s.durationMs, 0),
        steps,
        deviations: [],
        ...(shown.length ? { display: { defects: shown.reduce((n, s) => n + s.displayDefects!, 0), steps: shown.map((s) => s.ordinal) } } : {}),
        link: journeyLink(ctx.publicUrl, run.project, run.name),
        ...undescribed,
      },
    };
  });
}

/** Groupes d'écarts posés sur leurs parcours, causes communes mises à part. */
function settle(ctx: ReportContext, entries: { journey: ReportJourney; groups: any[] }[]): Cause[] {
  const { causes, perRun } = summarizeFromCauses(entries.map((e) => ({ journey: e.journey.name, groups: e.groups })));
  perRun.forEach((r: any, i) => {
    const j = entries[i].journey;
    j.deviations = r.groups.map((g: any) => ({
      ...g,
      summary: deviationSummary(g),
      link: j.run ? deviationLink(ctx.publicUrl, j.project, j.run.id, g.ids[0]) : j.link,
    }));
    if (r.fromCause) j.fromCause = r.fromCause;
  });
  return causes;
}

function summarize(journeys: ReportJourney[]): ReportSummary {
  const s = Object.fromEntries(outcomes.map((o) => [o, 0])) as ReportSummary;
  s.journeys = journeys.length;
  for (const j of journeys) s[j.outcome]++;
  return s;
}

/** État des sources de chaque projet pour l'objet du rapport : celui de l'exécution, l'arrivée du changement, celui de la baseline. */
async function subjectStates(ctx: ReportContext, subject?: ReportSubject): Promise<Map<string, { state: string; algorithm: string }>> {
  const out = new Map<string, { state: string; algorithm: string }>();
  if (!subject || subject.kind === 'product') return out;
  const sql = subject.kind === 'run'
    ? `select x.name as project, r.state, s.algorithm from run r join project x on x.id = r.project_id left join source_state s on s.project_id = r.project_id and s.state = r.state where r.id = $1 and r.state is not null`
    : subject.kind === 'change'
      ? `select x.name as project, c.to_state as state, s.algorithm from code_change c join project x on x.id = c.project_id left join source_state s on s.project_id = c.project_id and s.state = c.to_state where c.id = $1 and c.to_state is not null`
      : `select v->>'project' as project, v->>'state' as state, v->>'algorithm' as algorithm from baseline b, jsonb_array_elements(b.versions) v where b.id = $1 and v ? 'state'`;
  const id = subject.kind === 'run' ? subject.run : subject.kind === 'change' ? subject.change : subject.baseline;
  try {
    const { rows } = await ctx.pool.query<{ project: string; state: string; algorithm: string | null }>(sql, [id]);
    for (const r of rows) out.set(r.project, { state: r.state, algorithm: r.algorithm ?? 'sha1' });
  } catch {
    /* base antérieure aux états nommés */
  }
  return out;
}

/**
 * Identité : version du banc, empreintes des règles des captures, empreintes nommées des sources de chaque projet
 * (versions et état), dépôt observé.
 */
export async function reportIdentity(ctx: ReportContext, projects: string[], captures: number[], subject?: ReportSubject): Promise<ReportIdentity> {
  const { rows } = await ctx.pool.query<{ project: string; hash: string }>(
    `select distinct x.name as project, c.rules_hash as hash from capture c join project x on x.id = c.project_id
      where c.id = any($1::int[]) and c.rules_hash is not null order by 1, 2`,
    [captures],
  );
  const fingerprints = [];
  const recorded = await subjectStates(ctx, subject);
  for (const project of [...new Set(projects)].sort()) {
    const contract = ctx.contractOf(project);
    const list = contract ? await new BenchSourceProvider(ctx.pool, contract).list() : [];
    const digest = crypto.createHash('sha256');
    for (const f of [...list].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))) digest.update(`${f.path}\t${f.version}\n`);
    const named: { name: string; algorithm: string; value: string }[] = [{ name: 'sources', algorithm: 'sha256', value: digest.digest('hex') }];
    let repository: ReportRepository | undefined;
    if (contract) {
      const view = await repositoryView(contract).catch(() => null);
      const state = recorded.get(project) ?? (view ? { state: view.state, algorithm: view.algorithm } : null);
      if (state) named.push({ name: 'state', algorithm: `git-tree-${state.algorithm}`, value: state.state });
      if (view) repository = view.repository
        ? { present: true, remote: view.remote, branch: view.branch, commit: view.commit, clean: view.clean }
        : { present: false, remote: null, branch: null, commit: null, clean: null };
    }
    fingerprints.push({ project, fingerprints: named, ...(repository ? { repository } : {}) });
  }
  return {
    bench: benchPackage(),
    generatedAt: new Date().toISOString(),
    rules: rows.map((r) => ({ project: r.project, algorithm: 'sha256-16', value: r.hash })),
    projects: fingerprints,
  };
}

/** Description d'attente, remplacée par describeAll avant la sortie du rapport. */
const undescribed = { nature: 'other' as const, intent: null, walkthrough: [] };

/** Pose sur chaque parcours du rapport sa nature, sa phrase et ses pas lisibles. */
async function describeAll(ctx: ReportContext, journeys: ReportJourney[]) {
  const { rows } = await ctx.pool.query<{ id: number; project: string; name: string }>(
    `select j.id, x.name as project, j.name from journey j join project x on x.id = j.project_id
      where (x.name, j.name) in (select * from unnest($1::text[], $2::text[]))`,
    [journeys.map((j) => j.project), journeys.map((j) => j.name)],
  );
  const read = await readings(ctx.pool, rows.map((r) => r.id));
  const byKey = new Map(rows.map((r) => [`${r.project}\u0000${r.name}`, read.get(r.id)]));
  for (const j of journeys) {
    const d = byKey.get(`${j.project}\u0000${j.name}`);
    j.nature = d?.nature ?? 'other';
    j.intent = d?.intent ?? null;
    j.walkthrough = d?.walkthrough ?? [];
  }
}

/** Jugements ouverts à porter au rapport : ceux de ses parcours pour une exécution ou un changement, tous ceux de ses projets sinon. */
async function judgmentsFor(ctx: ReportContext, subject: ReportSubject, journeys: ReportJourney[], projects: string[]): Promise<ReportJudgment[]> {
  const { rows } = await ctx.pool.query<{ id: number }>('select id from project where name = any($1::text[])', [projects]);
  const judged = await listJudgments(ctx.pool, { projects: rows.map((row) => row.id), states: pendingStates });
  const whole = subject.kind === 'product' || subject.kind === 'baseline';
  const inReport = new Set(journeys.map((j) => `${j.project}/${j.name}`));
  return judged
    .filter((g) => whole || inReport.has(`${g.project}/${g.journey}`))
    .map(({ id, project, criterion, severity, priority, status, observation, evidence, ownerWords, author, role, journey, run, step, measuredBy }) => ({
      id, project, criterion, severity, priority, status, observation, evidence, ownerWords, author, role, journey, run, step, measuredBy, link: judgmentLink(ctx.publicUrl, project, id),
    }));
}

async function assemble(
  ctx: ReportContext,
  subject: ReportSubject,
  screen: string,
  entries: { journey: ReportJourney; groups: any[] }[],
  projects: string[],
  change?: ReportChange,
  baseline?: ReportBaseline,
  coverage?: ReportCoverage,
): Promise<Report> {
  const causes = settle(ctx, entries);
  const journeys = entries.map((e) => e.journey);
  await describeAll(ctx, journeys);
  const captures = journeys.map((j) => j.capture).filter((c): c is number => c !== null);
  const judgments = await judgmentsFor(ctx, subject, journeys, projects);
  return {
    format: reportFormat,
    subject,
    identity: await reportIdentity(ctx, projects, captures, subject),
    summary: summarize(journeys),
    ...(change ? { change } : {}),
    ...(baseline ? { baseline } : {}),
    journeys,
    causes,
    ...(judgments.length ? { judgments } : {}),
    coverage: coverage ?? (await cumulatedCoverage(ctx, captures)),
    links: { screen, publicUrl: ctx.publicUrl },
  };
}

/** Rapport d'une exécution close : ses pas, ses écarts et la couverture de sa capture. */
export async function runReport(ctx: ReportContext, runId: number): Promise<Report> {
  const { rows: [run] } = await ctx.pool.query<RunRow>(`${runSelect} where r.id = $1`, [runId]);
  if (!run) throw new BenchError(`Exécution inconnue : ${runId}.`);
  if (!run.finished_at) throw new BenchError(`Exécution en cours : ${runId}.`);
  return assemble(
    ctx,
    { kind: 'run', run: run.id, project: run.project, journey: run.name },
    runLink(ctx.publicUrl, run.project, run.id),
    await journeysFromRuns(ctx, [run]),
    [run.project],
  );
}

/** Rapport d'un changement : les exécutions closes qu'il a déclenchées, ses fichiers et sa réponse quand elle existe. */
export async function changeReport(ctx: ReportContext, changeId: number): Promise<Report> {
  const { rows: [c] } = await ctx.pool.query(
    `select c.id, c.detected_at, c.files, x.name as project, r.ready_at, r.delay_ms, r.body
       from code_change c join project x on x.id = c.project_id left join response r on r.change_id = c.id where c.id = $1`,
    [changeId],
  );
  if (!c) throw new BenchError(`Changement inconnu : ${changeId}.`);
  const { rows: runs } = await ctx.pool.query<RunRow>(`${runSelect} where r.change_id = $1 and r.finished_at is not null order by r.id`, [changeId]);
  const entries = await journeysFromRuns(ctx, runs);
  const files = (c.body?.change?.files ?? (Array.isArray(c.files) ? c.files : [])).map((f: any) => ({
    path: f.path,
    functions: f.functions ?? [],
    lines: f.lines ?? f.newChanged ?? [],
  }));
  const change: ReportChange = {
    id: c.id,
    project: c.project,
    detectedAt: iso(c.detected_at)!,
    files,
    response: c.body
      ? { readyAt: iso(c.ready_at)!, delayMs: c.delay_ms, replayed: c.body.replayed ?? [], notReplayed: c.body.notReplayed ?? [], uncovered: c.body.uncovered ?? [] }
      : null,
  };
  return assemble(
    ctx,
    { kind: 'change', change: c.id, project: c.project },
    changeLink(ctx.publicUrl, c.project, c.id),
    entries,
    [c.project, ...runs.map((r) => r.project)],
    change,
  );
}

/** Rapport d'un produit : par unité, la dernière exécution close de chaque parcours, sinon sa référence active. */
export async function productReport(ctx: ReportContext, productName: string): Promise<Report> {
  const { rows: [p] } = await ctx.pool.query('select id, name, label from product where name = $1 and retired_at is null', [productName]);
  if (!p) throw new BenchError(`Produit inconnu : ${productName}.`);
  const { rows: projects } = await ctx.pool.query<{ name: string }>(
    'select x.name from product_project px join project x on x.id = px.project_id where px.product_id = $1 order by x.name',
    [p.id],
  );
  const { rows: journeys } = await ctx.pool.query<JourneyRow & { id: number; reference: number | null; selection: number | null }>(
    `select j.id, j.name, j.title, x.name as project, u.name as unit_name, u.label as unit_label, u.ci as unit_ci,
            r.id as reference, r.selection_capture_id as selection
       from journey j join product_project px on px.project_id = j.project_id and px.product_id = $1 join project x on x.id = j.project_id
       left join product_unit u on u.id = j.unit_id left join reference r on r.journey_id = j.id and r.replaced_at is null
      order by u.position nulls last, x.name, j.name`,
    [p.id],
  );
  const { rows: lastRuns } = await ctx.pool.query<RunRow & { journey_id: number }>(
    `select k.id as journey_id, l.* from unnest($1::int[]) as k(id)
       cross join lateral (${runSelect} where r.journey_id = k.id and r.finished_at is not null order by r.id desc limit 1) l`,
    [journeys.map((j) => j.id)],
  );
  const lastOf = new Map(lastRuns.map((r) => [r.journey_id, r]));
  const replayed = journeys.filter((j) => lastOf.has(j.id));
  const fromRuns = new Map(replayed.map((j, i) => [j.id, i]));
  const runEntries = await journeysFromRuns(ctx, replayed.map((j) => lastOf.get(j.id)!));
  const idle = journeys.filter((j) => !lastOf.has(j.id));
  const idleSteps = await stepsOfMany(ctx, idle.filter((j) => j.selection).map((j) => ({ capture: j.selection!, run: null })));
  const stepsOfIdle = new Map(idle.filter((j) => j.selection).map((j, i) => [j.id, idleSteps[i]]));
  const entries = journeys.map((j) => {
    if (fromRuns.has(j.id)) return runEntries[fromRuns.get(j.id)!];
    const steps = stepsOfIdle.get(j.id) ?? [];
    return {
      groups: [],
      journey: {
        project: j.project,
        name: j.name,
        title: j.title,
        unit: unitOf(j),
        outcome: 'notReplayed' as const,
        run: null,
        reference: j.reference,
        capture: j.selection,
        durationMs: steps.reduce((n, s) => n + s.durationMs, 0),
        steps,
        deviations: [],
        link: journeyLink(ctx.publicUrl, j.project, j.name),
        ...undescribed,
      },
    };
  });
  // La couverture d'un produit est celle de ses références actives, comme coverage_read et l'écran : une exécution
  // en écart ou en échec n'atteste pas les lignes du parcours validé.
  return assemble(ctx, { kind: 'product', product: p.name, label: p.label }, productLink(ctx.publicUrl), entries, projects.map((x) => x.name), undefined, undefined, await productProjectsCoverage(ctx, p.id));
}

/** Rapport d'une baseline : ses rejeux, sa demande, son issue et les versions attestées. */
export async function baselineReport(ctx: ReportContext, baselineId: number): Promise<Report> {
  const { rows: [b] } = await ctx.pool.query(
    `select b.id, b.requested_by, b.started_at, b.finished_at, b.outcome, b.reason, b.versions, p.name as product
       from baseline b join product p on p.id = b.product_id where b.id = $1`,
    [baselineId],
  );
  if (!b) throw new BenchError(`Baseline inconnue : ${baselineId}.`);
  const { rows: runs } = await ctx.pool.query<RunRow>(
    `${runSelect} join baseline_run br on br.run_id = r.id where br.baseline_id = $1 and r.finished_at is not null order by r.id`,
    [baselineId],
  );
  const entries = await journeysFromRuns(ctx, runs);
  const { rows: projects } = await ctx.pool.query<{ name: string }>(
    'select x.name from product_project px join project x on x.id = px.project_id join product p on p.id = px.product_id where p.name = $1 order by x.name',
    [b.product],
  );
  const baseline: ReportBaseline = {
    id: b.id,
    product: b.product,
    requestedBy: b.requested_by ?? null,
    startedAt: iso(b.started_at)!,
    finishedAt: iso(b.finished_at),
    outcome: b.outcome ?? null,
    reason: b.reason ?? null,
    versions: Array.isArray(b.versions) ? b.versions : [],
  };
  return assemble(ctx, { kind: 'baseline', baseline: b.id, product: b.product }, productLink(ctx.publicUrl), entries, projects.map((x) => x.name), undefined, baseline);
}

/**
 * Captures qui font la couverture de projets : capture de sélection (dernier passage propre) de chaque référence active
 * d'un parcours de ces projets ou dont un pas a exécuté un de leurs fichiers. Même ensemble que coverage_read et l'écran.
 */
async function activeSelections(ctx: ReportContext, projects: string[]): Promise<number[]> {
  const { rows } = await ctx.pool.query<{ id: number }>(
    `select distinct r.selection_capture_id as id
       from reference r join journey j on j.id = r.journey_id
      where r.replaced_at is null and r.selection_capture_id is not null
        and (
          j.project_id in (select id from project where name = any($1::text[]))
          or exists (
            select 1 from capture_step s
             where s.capture_id = r.selection_capture_id and s.ordinal > 0
               and exists (select 1 from jsonb_object_keys(s.coverage) k where split_part(k, '/', 1) = any($1::text[]))
          )
        )
      order by 1`,
    [projects],
  );
  return rows.map((r) => r.id);
}

/** Couverture d'un projet : captures de sélection de ses références actives et des parcours cross-service touchant ses fichiers. */
export async function projectCoverage(ctx: ReportContext, project: string): Promise<{ project: string; coverage: ReportCoverage }> {
  const { rows: [x] } = await ctx.pool.query<{ id: number }>('select id from project where name = $1', [project]);
  if (!x) throw new BenchError(`Projet inconnu : ${project}.`);
  return { project, coverage: await cumulatedCoverage(ctx, await activeSelections(ctx, [project]), [project]) };
}

/** Couverture d'un produit : celle de ses projets, mêmes captures que la couverture de chacun. */
export async function productCoverage(ctx: ReportContext, product: string): Promise<{ product: string; coverage: ReportCoverage }> {
  const { rows: [p] } = await ctx.pool.query<{ id: number }>('select id from product where name = $1 and retired_at is null', [product]);
  if (!p) throw new BenchError(`Produit inconnu : ${product}.`);
  return { product, coverage: await productProjectsCoverage(ctx, p.id) };
}

async function productProjectsCoverage(ctx: ReportContext, productId: number): Promise<ReportCoverage> {
  const { rows } = await ctx.pool.query<{ name: string }>(
    'select x.name from product_project px join project x on x.id = px.project_id where px.product_id = $1 order by x.name',
    [productId],
  );
  const projects = rows.map((r) => r.name);
  return cumulatedCoverage(ctx, await activeSelections(ctx, projects), projects);
}
