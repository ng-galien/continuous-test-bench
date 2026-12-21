import { BenchError } from '../../common.ts';
import { describeAction, kindOf } from '../../driver.ts';
import { applyDescription, screenOf, type DescriptionVia } from '../../journey-description.ts';
import { listJourneys } from '../../readings.ts';
import { httpStepView, journeyText } from '../../thread.ts';
import { readStepTraces } from '../../trace-read.ts';
import { iso, isoOf, type ApiDb } from '../db.ts';
import { ApiError, notFound } from '../errors.ts';
import { decodeCursor, pageOf } from '../pagination.ts';
import { RawReply } from '../router.ts';
import { requireWriter } from '../write.ts';
import { projectId } from './catalog.ts';

/** Parcours d'un projet, désignés par (projet, nom), et leurs références. */

async function journeysOf(db: ApiDb, project: string) {
  const id = await projectId(db, project);
  const rows = await listJourneys({ id, pool: db.pool } as Parameters<typeof listJourneys>[0]);
  const { rows: units } = await db.pool.query<{ id: number; name: string }>('select id, name from product_unit');
  const unitName = new Map(units.map((u) => [u.id, u.name]));
  return rows.map((r: any) => ({
    journey: { project, name: r.name as string },
    title: r.title,
    account: r.account ?? null,
    unit: r.unit_id == null ? null : (unitName.get(r.unit_id) ?? null),
    steps: r.steps == null ? null : Number(r.steps),
    reference:
      r.reference == null
        ? null
        : {
            id: r.reference,
            since: isoOf(r.reference_since),
            validatedBy: r.validated_by ?? null,
            seenBy: r.seen_by_reference ? { capture: r.seen_by_reference.capture, run: r.seen_by_reference.run ?? null, at: iso(r.seen_by_reference.at) } : null,
          },
    pendingProposals: Number(r.pending_proposals ?? 0),
    nature: r.nature,
    intent: r.intent ?? null,
    walkthrough: r.walkthrough,
  }));
}

/** Parcours de plusieurs projets, ceux d'un produit quand il est nommé. */
export async function journeysIn(db: ApiDb, filter: { product: string | null; project: string | null }) {
  const { rows } = await db.pool.query<{ name: string }>(
    `select x.name from project x where x.retired_at is null and ($2::text is null or x.name = $2)
        and ($1::text is null or exists (select 1 from product_project px join product p on p.id = px.product_id where px.project_id = x.id and p.name = $1 and p.retired_at is null))
      order by x.name`,
    [filter.product, filter.project],
  );
  if (filter.project && !rows.length) throw notFound(`Projet inconnu : ${filter.project}.`);
  if (filter.product) {
    const { rows: found } = await db.pool.query('select 1 from product where name = $1 and retired_at is null', [filter.product]);
    if (!found.length) throw notFound(`Produit inconnu : ${filter.product}.`);
  }
  return (await Promise.all(rows.map((r) => journeysOf(db, r.name)))).flat();
}

const admitted = ['nature', 'intent', 'steps', 'by'];

/** Change la description d'un parcours (nature, phrase, libellés) ; mêmes contrôles que ctb describe ; rend le parcours décrit. */
export async function describeJourney(db: ApiDb, project: string, name: string, body: unknown, token: { label: string; id: number | null } | null, via: DescriptionVia) {
  if (body === undefined || body === null || typeof body !== 'object' || Array.isArray(body)) throw new ApiError('invalid_body', `Corps JSON attendu : ${admitted.join(', ')}.`);
  const unknown = Object.keys(body).filter((k) => !admitted.includes(k));
  if (unknown.length) throw new ApiError('invalid_body', `Champs inconnus : ${unknown.join(', ')}. Champs admis : ${admitted.join(', ')}.`, { unknown });
  const b = body as Record<string, unknown>;
  if (typeof b.by !== 'string' || !b.by.trim()) throw new ApiError('invalid_body', 'by : nom de qui change la description, obligatoire.');
  const id = await projectId(db, project);
  const writer = requireWriter(db.writer);
  try {
    await applyDescription(writer, id, name, { nature: b.nature, intent: b.intent, labels: b.steps }, b.by, via, token ? { token: token.label } : {});
  } catch (error) {
    if (error instanceof BenchError) {
      if (/^Parcours inconnu/.test(error.message)) throw notFound(`Parcours inconnu : ${name} dans ${project}.`);
      throw new ApiError('invalid_body', error.message);
    }
    throw error;
  }
  return readJourney({ ...db, pool: writer }, project, name);
}

/** Écran d'un pas, copie du dernier rejeu propre d'un parcours nominal de navigateur. */
export async function journeyScreen(db: ApiDb, project: string, name: string, ordinal: number) {
  const shot = await screenOf(db.pool, project, name, ordinal);
  if (!shot) throw notFound(`Aucun écran du pas ${ordinal} du parcours ${name} dans ${project}.`);
  return shot;
}

export async function journeyScreenReply(db: ApiDb, project: string, name: string, ordinal: number) {
  return new RawReply('image/jpeg', (await journeyScreen(db, project, name, ordinal)).jpeg);
}

export async function listProjectJourneys(db: ApiDb, project: string, cursor: string | null, limit: number) {
  const after = decodeCursor(cursor, 'string');
  const rows = (await journeysOf(db, project)).filter((j) => after === null || j.journey.name > after).sort((a, b) => (a.journey.name < b.journey.name ? -1 : 1));
  return pageOf(rows.slice(0, limit + 1), limit, (j) => j.journey.name, (j) => j);
}

export async function referencesOf(db: ApiDb, project: string, name: string) {
  const id = await projectId(db, project);
  const { rows: found } = await db.pool.query<{ id: number }>('select id from journey where project_id = $1 and name = $2', [id, name]);
  if (!found[0]) throw notFound(`Parcours inconnu : ${name} dans ${project}.`);
  const { rows } = await db.pool.query(
    `select r.id, r.capture_id, r.selection_capture_id, r.proposal_id, r.created_at, r.replaced_at, r.replaced_by, v.validated_by, v.reason, v.at
       from reference r join validation v on v.id = r.validation_id where r.journey_id = $1 order by r.id desc`,
    [found[0].id],
  );
  return rows.map((r: any) => ({
    id: r.id,
    journey: { project, name },
    active: r.replaced_at == null,
    capture: r.capture_id,
    selectionCapture: r.selection_capture_id,
    proposal: r.proposal_id,
    validation: { by: r.validated_by, reason: r.reason, at: isoOf(r.at) },
    createdAt: isoOf(r.created_at),
    replacedAt: iso(r.replaced_at),
    replacedBy: r.replaced_by ?? null,
  }));
}

export async function readJourney(db: ApiDb, project: string, name: string) {
  const journey = (await journeysOf(db, project)).find((j) => j.journey.name === name);
  if (!journey) throw notFound(`Parcours inconnu : ${name} dans ${project}.`);
  return { ...journey, references: await referencesOf(db, project, name) };
}

const MAX_SPANS_PER_STEP = 200;
const MAX_ATTR_LENGTH = 2000;
const MAX_ATTR_KEYS = 40;
const PRIORITY_ATTRIBUTE_KEYS = [
  'http.route',
  'http.request.method',
  'http.method',
  'url.path',
  'url.full',
  'http.target',
  'http.response.status_code',
  'http.status_code',
  'db.system',
  'db.system.name',
  'db.name',
  'db.collection.name',
  'db.operation',
  'db.operation.name',
  'db.statement',
  'db.query.text',
  'code.namespace',
  'code.function',
  'code.function.name',
  'code.file.path',
  'code.line.number',
  'gen_ai.tool.name',
  'enduser.id',
  'error.type',
  'exception.type',
  'exception.message',
] as const;

export type StepSpan = {
  spanId: string;
  parentSpanId: string | null;
  service: string | null;
  name: string;
  kind: number | null;
  startMs: number;
  offsetMs: number;
  durationMs: number;
  statusCode: number | null;
  attributes?: Record<string, string | number | boolean>;
};

type RawStepSpanRow = {
  trace_id?: string;
  span_id: string;
  parent_span_id: string | null;
  service: string | null;
  name: string;
  kind: number | null;
  start_ns: string | number | bigint;
  end_ns: string | number | bigint;
  status_code: number | null;
  attributes?: Record<string, unknown> | null;
};

function parseNs(value: string | number | bigint | null | undefined): bigint {
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? BigInt(Math.trunc(value)) : 0n;
  if (typeof value === 'string') {
    const integer = value.trim().split('.')[0];
    if (integer && /^-?\d+$/.test(integer)) return BigInt(integer);
  }
  return 0n;
}

const SENSITIVE_ATTR_RE = /(?:secret|token|password|passwd|apikey|api_key|authorization|cookie|credential)/i;

export function compactSpanAttributes(raw: unknown): Record<string, string | number | boolean> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const source = raw as Record<string, unknown>;
  const out: Record<string, string | number | boolean> = {};
  const prioritySet = new Set<string>(PRIORITY_ATTRIBUTE_KEYS);
  const orderedKeys = [
    ...PRIORITY_ATTRIBUTE_KEYS,
    ...Object.keys(source).filter((k) => !prioritySet.has(k) && !SENSITIVE_ATTR_RE.test(k)).sort(),
  ];
  let kept = 0;
  for (const key of orderedKeys) {
    if (kept >= MAX_ATTR_KEYS) break;
    const value = source[key];
    if (typeof value === 'string') {
      const isSql = key === 'db.statement' || key === 'db.query.text';
      const normalized = isSql ? value.trim() : value.replace(/\s+/g, ' ').trim();
      if (!normalized) continue;
      out[key] = normalized.length > MAX_ATTR_LENGTH ? `${normalized.slice(0, MAX_ATTR_LENGTH - 1)}…` : normalized;
      kept++;
    } else if (typeof value === 'number' && Number.isFinite(value)) {
      out[key] = value;
      kept++;
    } else if (typeof value === 'boolean') {
      out[key] = value;
      kept++;
    }
  }
  return kept > 0 ? out : undefined;
}

/** Formate les spans serveur OTLP d'un pas en charge utile compacte, ordonnée par horodatage de début. */
export function formatStepSpans(rows: RawStepSpanRow[]): StepSpan[] {
  if (!rows.length) return [];
  // Tri sur la précision reçue (nanosecondes) : deux spans frères de la même milliseconde gardent leur ordre réel.
  const parsed = rows
    .map((row) => ({ row, startNs: parseNs(row.start_ns), endNs: parseNs(row.end_ns) }))
    .sort((a, b) => (a.startNs < b.startNs ? -1 : a.startNs > b.startNs ? 1 : 0))
    .slice(0, MAX_SPANS_PER_STEP);
  let minStartNs = parsed[0].startNs;
  for (const entry of parsed) {
    if (entry.startNs < minStartNs) minStartNs = entry.startNs;
  }
  return parsed.map(({ row, startNs, endNs }) => {
    const offsetNs = startNs > minStartNs ? startNs - minStartNs : 0n;
    const durationNs = endNs > startNs ? endNs - startNs : 0n;
    const attributes = compactSpanAttributes(row.attributes);
    return {
      spanId: String(row.span_id),
      parentSpanId: row.parent_span_id ? String(row.parent_span_id) : null,
      service: row.service ? String(row.service) : null,
      name: String(row.name ?? ''),
      kind: typeof row.kind === 'number' ? row.kind : null,
      startMs: Number(startNs / 1_000_000n),
      offsetMs: Math.round((Number(offsetNs) / 1e6) * 10) / 10,
      durationMs: Math.round((Number(durationNs) / 1e6) * 10) / 10,
      statusCode: typeof row.status_code === 'number' ? row.status_code : null,
      ...(attributes ? { attributes } : {}),
    };
  });
}

/** Détail exécutable d'un parcours : pas (actions navigateur ou requêtes HTTP + Hurl), appels réseau, traces serveur, écrans, écarts et erreurs. */
export async function readJourneySteps(db: ApiDb, project: string, name: string) {
  const id = await projectId(db, project);
  const { rows: jRows } = await db.pool.query<any>(
    `select id, name, title, nature, intent, account, step_labels, definition
       from journey where project_id = $1 and name = $2`,
    [id, name],
  );
  const j = jRows[0];
  if (!j) throw notFound(`Parcours inconnu : ${name} dans ${project}.`);

  const { rows: runRows } = await db.pool.query<any>(
    `select id, capture_id, trigger, requested_by, change_id, outcome, error, started_at, finished_at
       from run where journey_id = $1 and finished_at is not null order by id desc limit 1`,
    [j.id],
  );
  const run = runRows[0] ?? null;
  let captureId: number | null = run?.capture_id ?? null;
  if (captureId === null) {
    const { rows: refRows } = await db.pool.query<{ capture_id: number }>(
      `select capture_id from reference where journey_id = $1 and replaced_at is null order by id desc limit 1`,
      [j.id],
    );
    captureId = refRows[0]?.capture_id ?? null;
  }

  const labels: (string | null)[] = Array.isArray(j.step_labels) ? j.step_labels : [];
  const defActions: any[] = Array.isArray(j.definition?.actions) ? j.definition.actions : [];
  const kind: 'http' | 'browser' = defActions.length && kindOf(defActions[0]) === 'http' ? 'http' : 'browser';

  const { rows: stepRows } =
    captureId !== null
      ? await db.pool.query<any>(
          `select s.ordinal, s.action, s.outcome, s.error, s.measures, s.duration_ms, s.display, s.trace_id,
                  coalesce((select jsonb_agg(jsonb_build_object(
                    'id', d.id, 'measure', d.measure, 'class', d.class, 'kind', d.kind,
                    'reference', d.reference, 'observed', d.observed, 'functions', d.changed_functions
                  ) order by d.id)
                    from deviation d where d.run_id = $2 and d.ordinal = s.ordinal), '[]') as deviations
             from capture_step s
            where s.capture_id = $1 and s.ordinal > 0
            order by s.ordinal`,
          [captureId, run?.id ?? null],
        )
      : { rows: [] };

  const traceIds = [...new Set(stepRows.map((s: any) => s.trace_id).filter((t: unknown): t is string => typeof t === 'string' && t.length > 0))];
  const stepSpans = await readStepTraces(db.pool, traceIds);
  const rawSpansByTrace = new Map<string, RawStepSpanRow[]>();
  for (const [traceId, spans] of stepSpans) {
    const rows: RawStepSpanRow[] = spans
      .filter((sp) => sp.source === 'server')
      .map((sp) => ({
        trace_id: sp.traceId,
        span_id: sp.spanId,
        parent_span_id: sp.parentSpanId,
        service: sp.service,
        name: sp.name,
        kind: sp.kind,
        start_ns: sp.startNs,
        end_ns: sp.endNs,
        status_code: sp.statusCode,
        attributes: sp.attributes,
      }));
    if (rows.length) rawSpansByTrace.set(traceId, rows);
  }
  const spansByTrace = new Map<string, StepSpan[]>();
  for (const [traceId, rows] of rawSpansByTrace) {
    spansByTrace.set(traceId, formatStepSpans(rows));
  }

  const { rows: screenRows } =
    kind === 'browser'
      ? await db.pool.query<{ ordinal: number }>(
          `select distinct ss.ordinal
             from step_screen ss
             join run r on r.capture_id = ss.capture_id
             join reference ref on ref.id = r.reference_id and ref.replaced_at is null
            where r.journey_id = $1 and r.outcome = 'clean'`,
          [j.id],
        )
      : { rows: [] };
  const screenOrdinals = new Set(screenRows.map((r) => Number(r.ordinal)));

  let hurl: string | null = null;
  if (kind === 'http' && stepRows.length) {
    try {
      const { rows: capRows } = await db.pool.query<any>('select variables from capture where id = $1', [captureId]);
      const cap = capRows[0];
      const rules = await db.rulesOf(project);
      const generated = Array.isArray(j.definition?.generated) ? j.definition.generated : [];
      hurl = journeyText(
        stepRows.filter((s) => kindOf(s.action) === 'http').map((s) => ({ action: s.action, measures: s.measures ?? {} })),
        '{{base_url}}',
        cap?.variables ?? {},
        generated,
        rules,
        j.account ?? null,
      );
    } catch {
      hurl = null;
    }
  }

  const steps = stepRows.map((s: any) => {
    const ordinal = Number(s.ordinal);
    const stepKind = kindOf(s.action);
    const label = typeof labels[ordinal - 1] === 'string' && labels[ordinal - 1]?.trim() ? labels[ordinal - 1] : null;
    const actionText = describeAction(s.action);
    const network: Array<{ method: string; path: string; status: number | null }> = Array.isArray(s.measures?.network)
      ? s.measures.network.map((n: any) => ({
          method: String(n?.method ?? 'GET'),
          path: String(n?.path ?? n?.url ?? ''),
          status: typeof n?.status === 'number' ? n.status : null,
        }))
      : [];
    const consoleErrors: string[] = Array.isArray(s.measures?.console)
      ? s.measures.console.map((c: any) => (typeof c === 'string' ? c : String(c?.text ?? c?.message ?? JSON.stringify(c))))
      : [];
    const displayDefects: Array<{ rule: string; width?: number; target?: string; message?: string; severity?: 'error' | 'indicator' }> = Array.isArray(s.display?.defects)
      ? s.display.defects.map((d: any) => {
          const target = typeof d?.target === 'string' ? d.target : typeof d?.element === 'string' ? d.element : undefined;
          const formatted =
            d?.value !== undefined && d?.expected !== undefined
              ? `mesuré ${String(d.value)} (attendu ${String(d.expected)})${typeof d?.detail === 'string' && d.detail ? ` · ${d.detail}` : ''}`
              : typeof d?.detail === 'string'
                ? d.detail
                : undefined;
          const message = typeof d?.message === 'string' ? d.message : formatted;
          const severity = d?.severity === 'indicator' || d?.severity === 'error' ? d.severity : undefined;
          return {
            rule: String(d?.rule ?? d?.kind ?? 'display'),
            ...(typeof d?.width === 'number' ? { width: d.width } : {}),
            ...(target ? { target } : {}),
            ...(message ? { message } : {}),
            ...(severity ? { severity } : {}),
          };
        })
      : [];
    const displayWidths: number[] = Array.isArray(s.display?.widths)
      ? s.display.widths.filter((w: unknown): w is number => typeof w === 'number')
      : [];

    const spans = typeof s.trace_id === 'string' ? (spansByTrace.get(s.trace_id) ?? []) : [];

    const base = {
      ordinal,
      kind: stepKind,
      label,
      actionText,
      actionKind: typeof s.action?.kind === 'string' ? s.action.kind : stepKind,
      outcome: String(s.outcome ?? 'ok'),
      error: typeof s.error === 'string' ? s.error : null,
      durationMs: typeof s.duration_ms === 'number' ? s.duration_ms : null,
      url: typeof s.measures?.url === 'string' ? s.measures.url : null,
      network,
      consoleErrors,
      hasScreen: screenOrdinals.has(ordinal),
      display: displayWidths.length || displayDefects.length ? { widths: displayWidths, defects: displayDefects } : null,
      deviations: Array.isArray(s.deviations) ? s.deviations : [],
      ...(spans.length ? { spans } : {}),
    };
    if (stepKind === 'http') {
      return {
        ...base,
        http: httpStepView(s.action, s.measures ?? null, { diffs: base.deviations }),
      };
    }
    return base;
  });

  return {
    project,
    journey: j.name,
    title: j.title ?? j.name,
    kind,
    nature: j.nature,
    intent: j.intent ?? null,
    run: run
      ? {
          id: run.id,
          outcome: run.outcome,
          error: run.error ?? null,
          trigger: run.trigger ?? null,
          requestedBy: run.requested_by ?? null,
          changeId: run.change_id ?? null,
          durationMs: steps.reduce((sum: number, st: any) => sum + (st.durationMs ?? 0), 0),
          finishedAt: iso(run.finished_at),
        }
      : null,
    hurl,
    steps,
  };
}
