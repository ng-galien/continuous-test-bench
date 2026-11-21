import type http from 'node:http';
import type pg from 'pg';
import type { Measures } from './compare.ts';
import { describeAction, kindOf, type Action } from './driver.ts';
import type { HttpAction } from './http.ts';
import type { SpanRow } from './otlp.ts';
import { httpStepView, plumbing, serverFunctions, type HttpStepView } from './thread.ts';
import type { ShownDefect } from './common.ts';

/** Sorte d'une exécution suivie en direct. */
export type LiveKind = 'change' | 'agent' | 'session' | 'rehearsal';

/** Trace reçue de l'application pendant un pas. */
export type LiveSpan = { id: string; parent: string | null; name: string; detail: string; kind: number | null; status: number | null; startMs: number; durationMs: number };

/** Pas d'une exécution : sa forme ne dépend pas du pilote qui l'exécute. */
export type LiveStep = {
  step: number;
  action: string;
  startedAt: string;
  durationMs: number | null;
  state: 'en cours' | 'fait' | 'écarts' | 'impossible' | 'non enregistré';
  error: string | null;
  place: string | null;
  deviations: number;
  spans: LiveSpan[];
  /** Pas HTTP : requête, réponse, écarts et fonctions du serveur. */
  http?: HttpStepView;
  /** Défauts d'affichage du pas. */
  display?: ShownDefect[];
};

export type LiveExecution = {
  id: string;
  project: string | null;
  kind: LiveKind;
  journey: string;
  by: string | null;
  change: number | null;
  run: number | null;
  total: number | null;
  startedAt: string;
  finishedAt: string | null;
  outcome: string | null;
  error: string | null;
  steps: LiveStep[];
};

/** Source d'images d'une page pilotée, démarrée seulement quand quelqu'un regarde. */
export type FrameSource = { start(onFrame: (jpeg: string) => void): Promise<void>; stop(): Promise<void> };

const keptExecutions = 12;
const spansPerStep = 80;
const flushMs = 100;

function spanDetail(row: SpanRow): string {
  const a = row.attributes as Record<string, any>;
  if (a['db.query.text']) return String(a['db.query.text']).replace(/\s+/g, ' ').trim();
  if (a['http.request.method'] && a['url.path']) {
    const status = a['http.response.status_code'];
    return `${a['http.request.method']} ${a['url.path']}${a['url.query'] ? `?${a['url.query']}` : ''}${status ? ` → ${status}` : ''}`;
  }
  return '';
}

export function toSpan(row: SpanRow): LiveSpan {
  const start = BigInt(row.start_ns);
  return {
    id: row.span_id,
    parent: row.parent_span_id,
    name: row.name,
    detail: spanDetail(row),
    kind: row.kind,
    status: row.status_code,
    startMs: Number(start / 1000000n),
    durationMs: Number(BigInt(row.end_ns) - start) / 1e6,
  };
}

/**
 * Fil des exécutions en cours et récentes, tenu en mémoire par le banc et diffusé en SSE : exécutions et pas à chaque
 * événement, traces de l'application à leur arrivée, image de la page pilotée tant qu'un client écoute.
 */
export class Live {
  executions: LiveExecution[] = [];
  private frames = new Map<string, string>();
  private sources = new Map<string, FrameSource>();
  private traces = new Map<string, { exec: string; step: number }>();
  private clients = new Set<http.ServerResponse>();
  private dirty = new Set<string>();
  private framesDue = new Set<string>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private seq = 0;

  get watched(): boolean {
    return this.clients.size > 0;
  }

  begin(input: { project?: string | null; kind: LiveKind; journey: string; by?: string | null; change?: number | null; run?: number | null; total?: number | null }): string {
    const id = `${Date.now().toString(36)}-${++this.seq}`;
    this.executions.push({
      id,
      project: input.project ?? null,
      kind: input.kind,
      journey: input.journey,
      by: input.by ?? null,
      change: input.change ?? null,
      run: input.run ?? null,
      total: input.total ?? null,
      startedAt: new Date().toISOString(),
      finishedAt: null,
      outcome: null,
      error: null,
      steps: [],
    });
    while (this.executions.length > keptExecutions) {
      const old = this.executions.findIndex((e) => e.finishedAt);
      if (old < 0) break;
      this.forget(this.executions[old].id);
      this.executions.splice(old, 1);
    }
    this.touch(id);
    return id;
  }

  private find(id: string | undefined): LiveExecution | undefined {
    return id ? this.executions.find((e) => e.id === id) : undefined;
  }

  private forget(id: string) {
    this.frames.delete(id);
    for (const [trace, t] of this.traces) if (t.exec === id) this.traces.delete(trace);
  }

  /** Rattache la page pilotée de l'exécution : ses images sont diffusées tant qu'un client écoute. */
  attach(id: string, source: FrameSource) {
    this.sources.set(id, source);
    if (this.watched) void source.start((jpeg) => this.frame(id, jpeg)).catch(() => {});
  }

  detach(id: string) {
    const source = this.sources.get(id);
    this.sources.delete(id);
    if (source && this.watched) void source.stop().catch(() => {});
  }

  stepStart(id: string | undefined, step: number, action: string, http?: HttpStepView) {
    const e = this.find(id);
    if (!e) return;
    const entry: LiveStep = { step, action, startedAt: new Date().toISOString(), durationMs: null, state: 'en cours', error: null, place: null, deviations: 0, spans: [], ...(http ? { http } : {}) };
    const i = e.steps.findIndex((s) => s.step === step);
    if (i >= 0) e.steps[i] = entry;
    else e.steps.push(entry);
    this.touch(e.id);
  }

  /** Identifiant de trace du pas : les traces de l'application qui le portent sont rattachées au pas. */
  trace(id: string | undefined, step: number, traceId: string) {
    if (!this.find(id)) return;
    this.traces.set(traceId, { exec: id!, step });
    if (this.traces.size > 2000) this.traces.delete(this.traces.keys().next().value!);
  }

  stepEnd(
    id: string | undefined,
    step: number,
    result: { state: LiveStep['state']; durationMs?: number | null; error?: string | null; place?: string | null; deviations?: number; http?: HttpStepView; display?: ShownDefect[] },
  ) {
    const s = this.find(id)?.steps.find((x) => x.step === step);
    if (!s) return;
    Object.assign(s, { state: result.state, durationMs: result.durationMs ?? s.durationMs, error: result.error ?? null, place: result.place ?? s.place, deviations: result.deviations ?? 0 });
    if (result.http) s.http = result.http;
    if (result.display?.length) s.display = result.display;
    this.touch(id!);
  }

  dropStep(id: string | undefined, step: number) {
    const e = this.find(id);
    if (!e) return;
    e.steps = e.steps.filter((s) => s.step !== step);
    this.touch(e.id);
  }

  end(id: string | undefined, result: { outcome: string; error?: string | null; run?: number | null }) {
    const e = this.find(id);
    if (!e || e.finishedAt) return;
    this.detach(e.id);
    for (const s of e.steps) if (s.state === 'en cours') s.state = 'non enregistré';
    Object.assign(e, { finishedAt: new Date().toISOString(), outcome: result.outcome, error: result.error ?? null, run: result.run ?? e.run });
    this.touch(e.id);
  }

  /** Traces reçues de l'application : rattachées au pas dont elles portent l'identifiant de trace. */
  spans(rows: SpanRow[]) {
    for (const row of rows) {
      const t = this.traces.get(row.trace_id);
      if (!t) continue;
      const s = this.find(t.exec)?.steps.find((x) => x.step === t.step);
      if (!s || s.spans.length >= spansPerStep || s.spans.some((x) => x.id === row.span_id)) continue;
      s.spans.push(toSpan(row));
      this.touch(t.exec);
    }
  }

  private frame(id: string, jpeg: string) {
    this.frames.set(id, jpeg);
    this.framesDue.add(id);
    this.schedule();
  }

  private touch(id: string) {
    this.dirty.add(id);
    this.schedule();
  }

  private schedule() {
    if (this.timer || !this.watched) {
      if (!this.watched) {
        this.dirty.clear();
        this.framesDue.clear();
      }
      return;
    }
    this.timer = setTimeout(() => this.flush(), flushMs);
  }

  private flush() {
    this.timer = null;
    const out: string[] = [];
    for (const id of this.dirty) {
      const e = this.find(id);
      if (e) out.push(`event: execution\ndata: ${JSON.stringify(e)}\n\n`);
    }
    for (const id of this.framesDue) {
      const jpeg = this.frames.get(id);
      if (jpeg) out.push(`event: frame\ndata: ${JSON.stringify({ exec: id, jpeg })}\n\n`);
    }
    this.dirty.clear();
    this.framesDue.clear();
    const data = out.join('');
    if (data) for (const c of this.clients) c.write(data);
  }

  serve(req: http.IncomingMessage, res: http.ServerResponse) {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
    res.write(`retry: 2000\n\n`);
    const frames = Object.fromEntries(this.executions.filter((e) => this.frames.has(e.id)).map((e) => [e.id, this.frames.get(e.id)]));
    res.write(`event: hello\ndata: ${JSON.stringify({ executions: this.executions, frames })}\n\n`);
    const first = !this.watched;
    this.clients.add(res);
    if (first) for (const [id, source] of this.sources) void source.start((jpeg) => this.frame(id, jpeg)).catch(() => {});
    const beat = setInterval(() => res.write(': \n\n'), 15000);
    req.on('close', () => {
      clearInterval(beat);
      this.clients.delete(res);
      if (!this.watched) for (const source of this.sources.values()) void source.stop().catch(() => {});
    });
  }

  /** Dernières exécutions closes, relues de la base au démarrage du banc : la rubrique reste lisible après une relance. */
  async seed(pool: pg.Pool) {
    const captures = (
      await pool.query(
        `select c.id, c.project_id, p.name as project, c.journey_name, c.variables, c.origin, c.agent, c.started_at, c.finished_at, r.id as run, r.trigger, r.requested_by, r.change_id, r.outcome, r.error,
                exists (select 1 from proposal p where p.capture_id = c.id) as proposed,
                (select count(*)::int from capture_step x where x.capture_id = r2.capture_id and x.ordinal > 0) as total
           from capture c left join project p on p.id = c.project_id left join run r on r.capture_id = c.id left join reference r2 on r2.id = r.reference_id
          where c.finished_at is not null and (c.origin = 'session' or r.id is not null)
          order by c.id desc limit 6`,
      )
    ).rows.reverse();
    for (const c of captures) {
      const steps = (
        await pool.query(
          `select ordinal, action, outcome, error, started_at, duration_ms, trace_id, measures->>'url' as url,
                  case when action ? 'request' then measures end as measures, case when action ? 'request' then coverage end as coverage,
                  coalesce((select jsonb_agg(jsonb_build_object('measure', d.measure, 'kind', d.kind, 'reference', d.reference, 'observed', d.observed, 'functions', d.changed_functions))
                              from deviation d where d.run_id = $2 and d.ordinal = s.ordinal), '[]') as found,
                  (select r.volatile_ignored from run_step r where r.run_id = $2 and r.ordinal = s.ordinal) as ignored
             from capture_step s where capture_id = $1 and ordinal > 0 order by ordinal`,
          [c.id, c.run],
        )
      ).rows;
      const spans = steps.length
        ? (await pool.query(`select * from span where source = 'server' and trace_id = any($1) order by start_ns limit 4000`, [steps.map((s) => s.trace_id)])).rows
        : [];
      const common = steps.some((s) => s.measures) ? await plumbing(pool, c.project_id) : new Set<string>();
      const kind: LiveKind = c.origin === 'session' ? 'session' : c.trigger === 'change' ? 'change' : 'agent';
      this.executions.push({
        id: `${new Date(c.started_at).getTime().toString(36)}-c${c.id}`,
        project: c.project ?? null,
        kind,
        journey: c.journey_name,
        by: kind === 'session' ? c.agent : c.requested_by,
        change: c.change_id,
        run: c.run,
        total: kind === 'session' ? null : c.total,
        startedAt: new Date(c.started_at).toISOString(),
        finishedAt: new Date(c.finished_at).toISOString(),
        outcome: kind === 'session' ? (c.proposed ? 'proposée' : 'fermée') : c.outcome,
        error: c.error,
        steps: steps.map((s) => ({
          step: s.ordinal,
          action: describeAction(s.action as Action),
          startedAt: new Date(s.started_at).toISOString(),
          durationMs: s.duration_ms,
          state: s.outcome === 'failed' ? 'impossible' : s.found.length ? 'écarts' : 'fait',
          error: s.error,
          place: s.url ? placeOf(s.url) : null,
          deviations: s.found.length,
          ...(kindOf(s.action) === 'http'
            ? {
                http: httpStepView(s.action as HttpAction, s.measures as Measures, {
                  diffs: s.found,
                  ignored: s.ignored ?? [],
                  functions: serverFunctions(s.coverage, common, s.found.flatMap((d: any) => d.functions ?? []), c.change_id),
                  variables: c.variables ?? {},
                }),
              }
            : {}),
          spans: spans
            .filter((x) => x.trace_id === s.trace_id)
            .slice(0, spansPerStep)
            .map((x) => toSpan({ ...x, start_ns: String(x.start_ns), end_ns: String(x.end_ns) })),
        })),
      });
    }
  }
}

/** Adresse d'une page sans son origine. */
export function placeOf(url: string): string {
  try {
    const u = new URL(url);
    return u.protocol.startsWith('http') ? u.pathname + u.search : url;
  } catch {
    return url;
  }
}
