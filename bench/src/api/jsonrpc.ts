import { benchPackage } from '../report/collect.ts';
import { coverageFormats, isCoverageFormat, isReportFormat, reportFormats, toCoverageSummary, toCtrf } from '../report/index.ts';
import type { Report } from '../report/model.ts';
import type { Scope, Token } from './auth.ts';
import { proposalStates, type ProposalState } from './codes.ts';
import type { ApiDb } from './db.ts';
import { ApiError, invalidParameter, toApiError } from './errors.ts';
import { isoOf } from './db.ts';
import { pageLimit } from './pagination.ts';
import { getJob, postBaseline, postReplay } from './resources/jobs.ts';
import { describeJourney, journeyScreen, journeysIn, readJourney, readJourneySteps } from './resources/journeys.ts';
import { createMission, listMissions, stopMission } from './resources/missions.ts';
import { listProposals } from './resources/proposals.ts';
import { coverageOfProduct, coverageOfProject, reportFor } from './resources/reports.ts';
import { diffProjectSource, listProjectSources, readProjectSource } from './resources/sources.ts';
import { productCommit, projectCommit } from './resources/states.ts';
import { apiTxCommit, apiTxList, apiTxStatus } from './resources/transactions.ts';
import { decide } from '../review.ts';
import { enumFilter, RawReply, Reply, type Context } from './router.ts';
import { missionApiUrl, missionMcpUrl, requireWriter } from './write.ts';
import type { WsConnection } from './ws.ts';

/** Protocole JSON-RPC 2.0 exposé sur WebSocket (serveur /api/v1/ws et connecteur sortant uplink). */
export const jsonRpcProtocol = 'ctb-jsonrpc/1';

export type JsonRpcId = string | number | null;
export type JsonRpcErrorObject = { code: number; message: string; data?: unknown };
export type JsonRpcResponse = { jsonrpc: '2.0'; id: JsonRpcId; result?: unknown; error?: JsonRpcErrorObject };
export type JsonRpcNotification = { jsonrpc: '2.0'; method: string; params?: unknown };

const methodScopes: Record<string, Scope | null> = {
  'session.info': null,
  'events.subscribe': 'events:read',
  'events.unsubscribe': 'events:read',
  'report.get': 'bench:read',
  'coverage.get': 'bench:read',
  'commit.read': 'bench:read',
  'job.get': 'bench:read',
  'proposals.list': 'bench:read',
  'proposals.decide': 'journeys:write',
  'job.replay': 'jobs:run',
  'job.baseline': 'jobs:run',
  'source.list': 'sources:read',
  'source.read': 'sources:read',
  'source.diff': 'sources:read',
  'tx.status': 'bench:read',
  'tx.list': 'bench:read',
  'tx.commit': 'jobs:run',
  'missions.create': 'missions:manage',
  'missions.list': 'missions:manage',
  'missions.stop': 'missions:manage',
  'journeys.list': 'bench:read',
  'journeys.get': 'bench:read',
  'journeys.steps': 'bench:read',
  'journeys.screen': 'bench:read',
  'journeys.describe': 'journeys:write',
};

const eventSelect = `
  select e.id, e.at, e.kind, e.change_id, e.run_id, e.proposal_id, e.journey_name, e.actor, e.detail, x.name as project
    from loop_event e left join project x on x.id = e.project_id`;

function rpcErrorOf(error: unknown): JsonRpcErrorObject {
  const apiErr = toApiError(error);
  let code = -32603;
  if (apiErr.code === 'invalid_parameter' || apiErr.code === 'invalid_body' || apiErr.code === 'invalid_cursor') code = -32602;
  else if (apiErr.code === 'unauthorized') code = -32001;
  else if (apiErr.code === 'forbidden') code = -32003;
  else if (apiErr.code === 'not_found') code = -32004;
  else if (apiErr.code === 'baseline_running' || apiErr.code === 'idempotency_conflict' || apiErr.code === 'run_in_progress' || apiErr.code === 'refused') code = -32009;
  else if (apiErr.code === 'payload_too_large') code = -32013;
  return {
    code,
    message: apiErr.message,
    data: { apiCode: apiErr.code, ...(apiErr.details === undefined ? {} : { details: apiErr.details }) },
  };
}

function asObject(value: unknown, name: string): Record<string, unknown> {
  if (value === undefined || value === null) return {};
  if (typeof value !== 'object' || Array.isArray(value)) throw invalidParameter(`${name} : objet JSON attendu.`);
  return value as Record<string, unknown>;
}

function asOptionalString(obj: Record<string, unknown>, key: string): string | null {
  const v = obj[key];
  if (v === undefined || v === null || v === '') return null;
  if (typeof v !== 'string') throw invalidParameter(`${key} : texte attendu.`);
  return v;
}

function asRequiredString(obj: Record<string, unknown>, key: string): string {
  const v = asOptionalString(obj, key);
  if (!v) throw invalidParameter(`${key} : texte requis.`);
  return v;
}

function asOptionalInt(obj: Record<string, unknown>, key: string): number | null {
  const v = obj[key];
  if (v === undefined || v === null) return null;
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 0) throw invalidParameter(`${key} : entier positif ou nul attendu.`);
  return v;
}

function unwrapReply(value: unknown): unknown {
  if (value instanceof RawReply) {
    if (typeof value.text !== 'string') return { contentType: value.contentType, encoding: 'base64', body: Buffer.from(value.text).toString('base64') };
    if (value.contentType.includes('application/json')) return JSON.parse(value.text);
    return { contentType: value.contentType, body: value.text };
  }
  if (value instanceof Reply) return value.body;
  return value;
}

function fakeContext(db: ApiDb, token: Token, body: unknown, idempotencyKey: string | null): Context<ApiDb> {
  const headers: Record<string, string> = {};
  if (idempotencyKey) headers['idempotency-key'] = idempotencyKey;
  return {
    req: { headers } as any,
    res: {} as any,
    params: {},
    query: new URLSearchParams(),
    db,
    token,
    body,
  };
}

type Subscription = {
  after: number;
  project: string | null;
  kinds: string[] | null;
  includeSummary: boolean;
  timer: ReturnType<typeof setInterval>;
  busy: boolean;
};

/** Session JSON-RPC 2.0 bidirectionnelle posée sur une connexion WebSocket (serveur ou uplink). */
export class JsonRpcSession {
  private conn: WsConnection;
  private db: ApiDb;
  private token: Token;
  private pollMs: number;
  private subscription: Subscription | null = null;
  private onEventDelivered?: (id: number) => void;
  private closed = false;

  constructor(conn: WsConnection, options: { db: ApiDb; token: Token; pollMs: number; onEventDelivered?: (id: number) => void }) {
    this.conn = conn;
    this.db = options.db;
    this.token = options.token;
    this.pollMs = Math.max(options.pollMs, 50);
    this.onEventDelivered = options.onEventDelivered;

    conn.on('message', (text: string) => void this.onMessage(text));
    conn.on('close', () => this.stop());
  }

  notify(method: string, params?: unknown): boolean {
    if (this.closed || this.conn.readyState !== 'open') return false;
    const msg: JsonRpcNotification = { jsonrpc: '2.0', method, ...(params === undefined ? {} : { params }) };
    return this.conn.sendText(JSON.stringify(msg));
  }

  /** Démarre un abonnement interne aux événements du banc (utilisé par events.subscribe et par le connecteur uplink). */
  async subscribe(params: { after?: number | null; project?: string | null; kinds?: string[] | null; includeSummary?: boolean } = {}): Promise<{ subscribed: true; after: number }> {
    this.unsubscribe();
    let after = params.after ?? null;
    if (after === null) {
      const { rows } = await this.db.pool.query<{ id: number | null }>('select max(id) as id from loop_event');
      after = rows[0]?.id ?? 0;
    }
    if (this.closed || this.conn.readyState !== 'open') return { subscribed: true, after };
    const sub: Subscription = {
      after,
      project: params.project ?? null,
      kinds: params.kinds?.length ? params.kinds : null,
      includeSummary: params.includeSummary !== false,
      busy: false,
      timer: setInterval(() => void this.pollEvents(), this.pollMs),
    };
    sub.timer.unref?.();
    this.subscription = sub;
    queueMicrotask(() => void this.pollEvents());
    return { subscribed: true, after };
  }

  unsubscribe(): boolean {
    if (!this.subscription) return false;
    clearInterval(this.subscription.timer);
    this.subscription = null;
    return true;
  }

  stop(): void {
    this.closed = true;
    this.unsubscribe();
  }

  private sendResponse(res: JsonRpcResponse): void {
    if (this.closed || this.conn.readyState !== 'open') return;
    this.conn.sendText(JSON.stringify(res));
  }

  private async onMessage(text: string): Promise<void> {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return this.sendResponse({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'JSON invalide.' } });
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return this.sendResponse({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Requête JSON-RPC 2.0 invalide.' } });
    }
    const msg = parsed as Record<string, unknown>;
    const hasId = Object.prototype.hasOwnProperty.call(msg, 'id');
    const rawId = hasId ? msg.id : null;
    const validId = rawId === null || typeof rawId === 'string' || (typeof rawId === 'number' && Number.isFinite(rawId));
    if (hasId && !validId) {
      return this.sendResponse({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Champ id invalide : texte, nombre ou null attendu.' } });
    }
    const id = hasId ? (rawId as JsonRpcId) : null;
    if (msg.jsonrpc !== '2.0' || typeof msg.method !== 'string' || !msg.method.trim()) {
      return this.sendResponse({ jsonrpc: '2.0', id: hasId ? id : null, error: { code: -32600, message: 'Champs jsonrpc: "2.0" et method requis.' } });
    }
    const method = msg.method;
    if (!(method in methodScopes)) {
      if (hasId) this.sendResponse({ jsonrpc: '2.0', id, error: { code: -32601, message: `Méthode inconnue : ${method}.` } });
      return;
    }
    try {
      const requiredScope = methodScopes[method]!;
      if (requiredScope && !this.token.scopes.includes(requiredScope)) {
        throw new ApiError('forbidden', `Portée ${requiredScope} absente de ce jeton.`, { required: requiredScope, granted: this.token.scopes });
      }
      const result = await this.dispatch(method, msg.params);
      if (hasId) this.sendResponse({ jsonrpc: '2.0', id, result });
    } catch (error) {
      if (hasId) this.sendResponse({ jsonrpc: '2.0', id, error: rpcErrorOf(error) });
    }
  }

  private async dispatch(method: string, rawParams: unknown): Promise<unknown> {
    const params = asObject(rawParams, 'params');

    if (method === 'session.info') {
      return {
        protocol: jsonRpcProtocol,
        bench: benchPackage(),
        token: { label: this.token.label, scopes: this.token.scopes },
        endpoints: { apiUrl: missionApiUrl(), mcpUrl: missionMcpUrl() },
        methods: Object.entries(methodScopes).map(([name, scope]) => ({ name, scope })),
        formats: { reports: [...reportFormats], coverage: [...coverageFormats] },
      };
    }

    if (method === 'events.subscribe') {
      const after = asOptionalInt(params, 'after');
      const project = asOptionalString(params, 'project');
      let kinds: string[] | null = null;
      if (params.kind !== undefined && params.kind !== null) {
        if (Array.isArray(params.kind) && params.kind.every((k) => typeof k === 'string')) kinds = params.kind as string[];
        else if (typeof params.kind === 'string') kinds = params.kind.split(',').map((k) => k.trim()).filter(Boolean);
        else throw invalidParameter('kind : texte ou tableau de textes attendu.');
      }
      const includeSummary = params.includeSummary === undefined ? true : Boolean(params.includeSummary);
      return this.subscribe({ after, project, kinds, includeSummary });
    }

    if (method === 'events.unsubscribe') {
      return { unsubscribed: this.unsubscribe() };
    }

    if (method === 'report.get') {
      const formatRaw = asOptionalString(params, 'format') ?? 'ctrf';
      if (!isReportFormat(formatRaw)) throw invalidParameter(`format : valeurs attendues parmi ${reportFormats.join(', ')}.`);
      const targets = ['run', 'change', 'baseline', 'product'].filter((k) => params[k] !== undefined && params[k] !== null);
      if (targets.length !== 1) throw invalidParameter('Un seul sujet requis parmi run, change, baseline, product.');
      const key = targets[0]!;
      const target =
        key === 'product'
          ? { kind: 'product' as const, name: asRequiredString(params, 'product') }
          : { kind: key as 'run' | 'change' | 'baseline', id: asOptionalInt(params, key)! };
      if (key !== 'product' && (!target.id || target.id < 1)) throw invalidParameter(`${key} : entier strictement positif attendu.`);
      return unwrapReply(await reportFor(this.db, target, formatRaw));
    }

    if (method === 'coverage.get') {
      const formatRaw = asOptionalString(params, 'format') ?? 'coverage-summary';
      if (!isCoverageFormat(formatRaw)) throw invalidParameter(`format : valeurs attendues parmi ${coverageFormats.join(', ')}.`);
      const project = asOptionalString(params, 'project');
      const product = asOptionalString(params, 'product');
      if (Boolean(project) === Boolean(product)) throw invalidParameter('Donnez exactement un de project ou product.');
      const out = project
        ? await coverageOfProject(this.db, project, formatRaw)
        : await coverageOfProduct(this.db, product!, formatRaw);
      return unwrapReply(out);
    }

    if (method === 'commit.read') {
      const commit = asRequiredString(params, 'commit');
      const project = asOptionalString(params, 'project');
      const product = asOptionalString(params, 'product');
      if (Boolean(project) === Boolean(product)) throw invalidParameter('Donnez exactement un de project ou product.');
      return project ? projectCommit(this.db, project, commit) : productCommit(this.db, product!, commit);
    }

    if (method === 'journeys.list') {
      const project = asOptionalString(params, 'project');
      const product = asOptionalString(params, 'product');
      return { items: await journeysIn(this.db, { project, product }) };
    }

    if (method === 'journeys.get') {
      return readJourney(this.db, asRequiredString(params, 'project'), asRequiredString(params, 'journey'));
    }

    if (method === 'journeys.steps') {
      return readJourneySteps(this.db, asRequiredString(params, 'project'), asRequiredString(params, 'journey'));
    }

    if (method === 'journeys.screen') {
      const ordinal = asOptionalInt(params, 'ordinal');
      if (!ordinal || ordinal < 1) throw invalidParameter('ordinal : rang du pas, entier dès 1.');
      const shot = await journeyScreen(this.db, asRequiredString(params, 'project'), asRequiredString(params, 'journey'), ordinal);
      return { contentType: 'image/jpeg', encoding: 'base64', width: shot.width, height: shot.height, capture: shot.capture, body: shot.jpeg.toString('base64') };
    }

    if (method === 'journeys.describe') {
      const project = asRequiredString(params, 'project');
      const journey = asRequiredString(params, 'journey');
      const { project: _p, journey: _j, ...body } = params;
      return describeJourney(this.db, project, journey, body, this.token, 'jsonrpc');
    }

    if (method === 'job.get') {
      const id = asOptionalInt(params, 'id');
      if (!id || id < 1) throw invalidParameter('id : entier strictement positif attendu.');
      return getJob(this.db, id);
    }

    if (method === 'proposals.list') {
      const project = asOptionalString(params, 'project');
      const journey = asOptionalString(params, 'journey');
      if (journey && !project) throw invalidParameter('journey : un parcours se désigne par son projet et son nom ; donnez aussi project.');
      let states: ProposalState[] | null = null;
      if (params.state !== undefined && params.state !== null && params.state !== '') {
        if (typeof params.state === 'string') {
          states = enumFilter('state', params.state, proposalStates);
        } else if (Array.isArray(params.state) && params.state.every((v) => typeof v === 'string')) {
          states = enumFilter('state', (params.state as string[]).join(','), proposalStates);
        } else {
          throw invalidParameter('state : texte ou tableau de textes attendu.');
        }
      }
      let limit = pageLimit.default;
      if (params.limit !== undefined && params.limit !== null) {
        if (typeof params.limit !== 'number' || !Number.isInteger(params.limit) || params.limit < 1 || params.limit > pageLimit.max) {
          throw invalidParameter(`limit : entier de 1 à ${pageLimit.max}.`);
        }
        limit = params.limit;
      }
      const cursor = asOptionalString(params, 'cursor');
      return listProposals(this.db, { project, journey, states }, cursor, limit);
    }

    if (method === 'job.replay') {
      const idempotencyKey = asOptionalString(params, 'idempotencyKey');
      const body: Record<string, unknown> = { project: params.project, journey: params.journey };
      if (params.account !== undefined) body.account = params.account;
      return unwrapReply(await postReplay(fakeContext(this.db, this.token, body, idempotencyKey)));
    }

    if (method === 'job.baseline') {
      const idempotencyKey = asOptionalString(params, 'idempotencyKey');
      return unwrapReply(await postBaseline(fakeContext(this.db, this.token, { product: params.product }, idempotencyKey)));
    }

    if (method === 'source.list') {
      return listProjectSources(this.db, asRequiredString(params, 'project'), asOptionalString(params, 'prefix'));
    }

    if (method === 'source.read') {
      return readProjectSource(
        this.db,
        asRequiredString(params, 'project'),
        asRequiredString(params, 'path'),
        asOptionalString(params, 'version'),
        asOptionalString(params, 'state'),
      );
    }

    if (method === 'source.diff') {
      return diffProjectSource(this.db, asRequiredString(params, 'project'), asRequiredString(params, 'path'), {
        from: asOptionalString(params, 'from'),
        to: asOptionalString(params, 'to'),
        fromState: asOptionalString(params, 'fromState'),
        toState: asOptionalString(params, 'toState'),
      });
    }

    if (method === 'tx.status') {
      const tx = asOptionalInt(params, 'tx');
      if (tx !== null && tx < 1) throw invalidParameter('tx : entier strictement positif attendu.');
      return apiTxStatus(this.db, asRequiredString(params, 'project'), tx);
    }

    if (method === 'tx.list') {
      const limit = asOptionalInt(params, 'limit');
      return apiTxList(this.db, asRequiredString(params, 'project'), {
        state: asOptionalString(params, 'state'),
        limit,
      });
    }

    if (method === 'missions.create') {
      const body: Record<string, unknown> = {};
      for (const k of ['role', 'objective', 'agent', 'project', 'product', 'unit', 'limits', 'expiresIn']) {
        if (params[k] !== undefined) body[k] = params[k];
      }
      const created = unwrapReply(await createMission(fakeContext(this.db, this.token, body, null))) as Record<string, unknown>;
      return { ...created, endpoints: { apiUrl: missionApiUrl(), mcpUrl: missionMcpUrl() } };
    }

    if (method === 'missions.list') {
      const state = asOptionalString(params, 'state');
      const project = asOptionalString(params, 'project');
      const rawLimit = asOptionalInt(params, 'limit');
      const limit = rawLimit === null ? pageLimit.default : Math.min(Math.max(rawLimit, 1), pageLimit.max);
      return listMissions(this.db, { state, project }, asOptionalString(params, 'cursor'), limit);
    }

    if (method === 'missions.stop') {
      const id = asOptionalInt(params, 'id');
      if (id === null || id <= 0) throw invalidParameter('id : identifiant entier de mission requis.');
      const reason = asOptionalString(params, 'reason');
      return stopMission(fakeContext(this.db, this.token, reason ? { reason } : {}, null), id);
    }

    if (method === 'proposals.decide') {
      const id = asOptionalInt(params, 'id');
      if (id === null || id <= 0) throw invalidParameter('id : identifiant entier de proposition requis.');
      const decisionRaw = asOptionalString(params, 'decision') ?? 'validated';
      if (decisionRaw !== 'validated' && decisionRaw !== 'rejected') {
        throw invalidParameter('decision : "validated" ou "rejected" attendu.');
      }
      const by = asRequiredString(params, 'by');
      const reason = asRequiredString(params, 'reason');
      const writer = requireWriter(this.db.writer);
      return decide(writer, id, decisionRaw, by, reason);
    }

    if (method === 'tx.commit') {
      const project = asRequiredString(params, 'project');
      const tx = asOptionalInt(params, 'tx');
      const message = asOptionalString(params, 'message') ?? undefined;
      const by = asOptionalString(params, 'by') ?? this.token.label ?? 'operator';
      return apiTxCommit(this.db, project, { ...(tx !== null ? { tx } : {}), message, by });
    }

    throw new ApiError('internal', `Méthode non gérée : ${method}.`);
  }

  private async enrichEvent(row: any): Promise<Record<string, unknown> | undefined> {
    if (!this.token.scopes.includes('bench:read')) return undefined;
    try {
      const detail = row.detail && typeof row.detail === 'object' ? row.detail : {};
      let target: { kind: 'run' | 'change' | 'baseline'; id: number } | null = null;
      if (typeof detail.baseline === 'number' && Number.isInteger(detail.baseline) && /^baseline-(accepted|refused|error)$/.test(String(row.kind))) {
        target = { kind: 'baseline', id: detail.baseline };
      } else if (typeof row.run_id === 'number' && /^(run-finished|replay-finished|run-clean|run-deviations)$/.test(String(row.kind))) {
        target = { kind: 'run', id: row.run_id };
      } else if (typeof row.change_id === 'number' && (row.kind === 'response' || row.kind === 'change-response')) {
        target = { kind: 'change', id: row.change_id };
      }
      if (!target) return undefined;
      const report = (await reportFor(this.db, target, 'json')) as Report;
      const ctrf = toCtrf(report);
      const cov = toCoverageSummary(report.coverage);
      return {
        ctrfSummary: ctrf.results.summary,
        coverageTotal: cov.total,
        subject: report.subject,
        links: report.links,
      };
    } catch {
      return undefined;
    }
  }

  private async pollEvents(): Promise<void> {
    const sub = this.subscription;
    if (!sub || sub.busy || this.closed || this.conn.readyState !== 'open') return;
    sub.busy = true;
    try {
      for (;;) {
        if (!this.subscription || this.subscription !== sub || this.closed || this.conn.readyState !== 'open') break;
        const { rows } = await this.db.pool.query(
          `${eventSelect} where e.id > $1 and ($2::text[] is null or e.kind = any($2)) and ($3::text is null or x.name = $3) order by e.id limit 200`,
          [sub.after, sub.kinds, sub.project],
        );
        for (const e of rows) {
          if (!this.subscription || this.subscription !== sub || this.closed || this.conn.readyState !== 'open') break;
          const summary = sub.includeSummary ? await this.enrichEvent(e) : undefined;
          const payload = {
            id: e.id,
            at: isoOf(e.at),
            kind: e.kind,
            project: e.project ?? null,
            journey: e.journey_name ? { project: e.project ?? '', name: e.journey_name } : null,
            change: e.change_id ?? null,
            run: e.run_id ?? null,
            proposal: e.proposal_id ?? null,
            actor: e.actor ?? null,
            detail: e.detail && typeof e.detail === 'object' && !Array.isArray(e.detail) ? e.detail : {},
            ...(summary ? { summary } : {}),
          };
          if (!this.notify('bench.event', payload)) break;
          sub.after = e.id;
          this.onEventDelivered?.(e.id);
        }
        if (rows.length < 200) break;
      }
    } catch {
      // Base momentanément indisponible : nouvel essai au cycle suivant.
    } finally {
      sub.busy = false;
    }
  }
}

/** Schéma JSON Draft-07 du contrat WebSocket JSON-RPC 2.0 (exposé par /api/v1/schemas/jsonrpc). */
export const jsonRpcContractSchema = {
  $schema: 'http://json-schema.org/draft-07/schema#',
  $id: 'https://continuous-test-bench/schemas/jsonrpc.json',
  title: 'ctb-jsonrpc/1',
  description: 'Contrat WebSocket JSON-RPC 2.0 de Continuous Test Bench (serveur /api/v1/ws et connecteur sortant uplink).',
  type: 'object',
  properties: {
    jsonrpc: { const: '2.0' },
    id: { type: ['string', 'integer', 'null'] },
    method: { enum: [...Object.keys(methodScopes), 'bench.event', 'uplink.hello'] },
    params: { type: 'object' },
    result: {},
    error: {
      type: 'object',
      required: ['code', 'message'],
      properties: { code: { type: 'integer' }, message: { type: 'string' }, data: {} },
    },
  },
  required: ['jsonrpc'],
} as const;
