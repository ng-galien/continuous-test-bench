import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Browser, BrowserContext, CDPSession, Page, Request } from 'playwright';
import type pg from 'pg';
import { root, type Contract } from './config.ts';
import type { Measures, NetworkEntry } from './compare.ts';
import { executedLines, type StepCoverage, type V8Script } from './coverage.ts';
import type { ServerCoverage } from './inspector.ts';
import { insertSpans, type SpanRow } from './otlp.ts';
import { hashOf, urlToSource } from './sources.ts';

export type Action =
  | { goto: string }
  | { click: { role: string; name: string } }
  | { fill: { label: string; value: string } }
  | { select: { label: string; option: string } }
  | { press: { key: string; label?: string } }
  | { reload: true }
  | { revisit: number };

export const actionSchema = {
  type: 'object',
  oneOf: [
    { required: ['goto'], properties: { goto: { type: 'string', pattern: '^/' } }, additionalProperties: false },
    {
      required: ['click'],
      properties: {
        click: {
          type: 'object',
          required: ['role', 'name'],
          properties: { role: { type: 'string', minLength: 1 }, name: { type: 'string', minLength: 1 } },
          additionalProperties: false,
        },
      },
      additionalProperties: false,
    },
    {
      required: ['fill'],
      properties: {
        fill: {
          type: 'object',
          required: ['label', 'value'],
          properties: { label: { type: 'string', minLength: 1 }, value: { type: 'string' } },
          additionalProperties: false,
        },
      },
      additionalProperties: false,
    },
    {
      required: ['select'],
      properties: {
        select: {
          type: 'object',
          required: ['label', 'option'],
          properties: { label: { type: 'string', minLength: 1 }, option: { type: 'string' } },
          additionalProperties: false,
        },
      },
      additionalProperties: false,
    },
    {
      required: ['press'],
      properties: {
        press: {
          type: 'object',
          required: ['key'],
          properties: { key: { type: 'string', minLength: 1 }, label: { type: 'string' } },
          additionalProperties: false,
        },
      },
      additionalProperties: false,
    },
    { required: ['reload'], properties: { reload: { const: true } }, additionalProperties: false },
    { required: ['revisit'], properties: { revisit: { type: 'integer', minimum: 1 } }, additionalProperties: false },
  ],
} as const;

export function describeAction(action: Action): string {
  if ('goto' in action) return `aller à ${action.goto}`;
  if ('click' in action) return `cliquer sur ${action.click.role} « ${action.click.name} »`;
  if ('fill' in action) return `remplir « ${action.fill.label} » avec « ${action.fill.value} »`;
  if ('select' in action) return `choisir « ${action.select.option} » dans « ${action.select.label} »`;
  if ('reload' in action) return 'recharger la page';
  if ('revisit' in action) return `revenir à l'adresse du pas ${action.revisit}`;
  return `appuyer sur ${action.press.key}${action.press.label ? ` dans « ${action.press.label} »` : ''}`;
}

export type StepResult = {
  action: Action;
  outcome: 'done' | 'failed';
  error: string | null;
  measures: Measures;
  coverage: StepCoverage;
  traceId: string;
  startedAt: Date;
  durationMs: number;
  warnings: string[];
};

const hex = (bytes: number) => crypto.randomBytes(bytes).toString('hex');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const quietMs = Number(process.env.CTB_QUIET_MS || 60);
const minWaitMs = Number(process.env.CTB_MIN_WAIT_MS || 40);
export const actionTimeoutDefaultMs = 5000;
export const actionTimeoutAfterCauseMs = Number(process.env.CTB_ACTION_TIMEOUT_AFTER_CAUSE_MS || 400);

type Tracked = { entry: NetworkEntry; started: number; request: Request };

export class Tab {
  context: BrowserContext;
  page: Page;
  cdp: CDPSession;
  private tracked: Tracked[] = [];
  private inflight = 0;
  private lastActivity = Date.now();
  private consoleErrors: string[] = [];

  private constructor(context: BrowserContext, page: Page, cdp: CDPSession) {
    this.context = context;
    this.page = page;
    this.cdp = cdp;
  }

  static async open(browser: Browser): Promise<Tab> {
    const context = await browser.newContext({ viewport: { width: 1100, height: 800 }, locale: 'fr-FR' });
    const page = await context.newPage();
    const cdp = await context.newCDPSession(page);
    await cdp.send('Debugger.enable');
    await cdp.send('Profiler.enable');
    await cdp.send('Profiler.startPreciseCoverage', { callCount: true, detailed: true });
    const tab = new Tab(context, page, cdp);
    page.on('request', (request) => {
      tab.inflight++;
      tab.lastActivity = Date.now();
      const url = new URL(request.url());
      tab.tracked.push({
        entry: { method: request.method(), path: url.pathname + url.search, status: 0, type: request.resourceType(), durationMs: 0 },
        started: Date.now(),
        request,
      });
    });
    const done = async (request: Request, failure?: string) => {
      const t = tab.tracked.find((x) => x.request === request);
      if (t) {
        t.entry.durationMs = Date.now() - t.started;
        if (failure) t.entry.failure = failure;
        else t.entry.status = (await request.response().catch(() => null))?.status() ?? 0;
      }
      tab.inflight = Math.max(0, tab.inflight - 1);
      tab.lastActivity = Date.now();
    };
    page.on('requestfinished', (r) => void done(r));
    page.on('requestfailed', (r) => void done(r, r.failure()?.errorText || 'échec'));
    page.on('console', (msg) => {
      if (msg.type() === 'error' && !msg.text().startsWith('Failed to load resource')) tab.consoleErrors.push(msg.text());
    });
    page.on('pageerror', (error) => tab.consoleErrors.push(`pageerror: ${error.message}`));
    return tab;
  }

  async close(): Promise<void> {
    await this.context.close().catch(() => {});
  }

  private onFrame: ((jpeg: string) => void) | null = null;
  private handleFrame = (frame: { data: string; sessionId: number }) => {
    void this.cdp.send('Page.screencastFrameAck', { sessionId: frame.sessionId }).catch(() => {});
    this.onFrame?.(frame.data);
  };

  /** Images de la page en JPEG, émises par Chromium à chaque repeint, tant que la source est démarrée. */
  frames(): { start(onFrame: (jpeg: string) => void): Promise<void>; stop(): Promise<void> } {
    return {
      start: async (onFrame) => {
        if (this.onFrame) return;
        this.onFrame = onFrame;
        this.cdp.on('Page.screencastFrame', this.handleFrame);
        await this.cdp.send('Page.startScreencast', { format: 'jpeg', quality: 60, maxWidth: 1100, maxHeight: 800 });
      },
      stop: async () => {
        if (!this.onFrame) return;
        this.onFrame = null;
        this.cdp.off('Page.screencastFrame', this.handleFrame);
        await this.cdp.send('Page.stopScreencast');
      },
    };
  }

  private async settle(): Promise<void> {
    const deadline = Date.now() + 10000;
    const actionEnd = Date.now();
    await this.page.waitForLoadState('load', { timeout: 10000 }).catch(() => {});
    while (Date.now() < deadline) {
      const quiet = Date.now() - this.lastActivity;
      if (this.inflight === 0 && quiet >= quietMs && Date.now() - actionEnd >= minWaitMs) return;
      await sleep(10);
    }
  }

  private sources = new Map<string, string>();

  async takeBrowserCoverage(contract: Contract): Promise<(V8Script & { source?: string })[]> {
    const taken = (await this.cdp.send('Profiler.takePreciseCoverage').catch(() => ({ result: [] }))) as any;
    const scripts = taken.result as (V8Script & { source?: string })[];
    for (const s of scripts) {
      if (!s.scriptId || !urlToSource(contract, s.url)) continue;
      if (!this.sources.has(s.scriptId)) {
        const r = (await this.cdp.send('Debugger.getScriptSource', { scriptId: s.scriptId }).catch(() => null)) as any;
        if (r) this.sources.set(s.scriptId, r.scriptSource);
      }
      s.source = this.sources.get(s.scriptId);
    }
    return scripts;
  }

  private async perform(action: Action, baseUrl: string, timeout: number, visited: string[]): Promise<void> {
    const page = this.page;
    if ('goto' in action) await page.goto(baseUrl + action.goto, { timeout });
    else if ('reload' in action) await page.reload({ timeout });
    else if ('revisit' in action) {
      const url = visited[action.revisit - 1];
      if (!url) throw new Error(`aucun pas ${action.revisit} avant ce pas : revisit nomme un pas précédent de l'exécution (1 à ${visited.length})`);
      await page.goto(url, { timeout });
    }
    else if ('click' in action) await page.getByRole(action.click.role as any, { name: action.click.name, exact: true }).click({ timeout });
    else if ('fill' in action) await page.getByLabel(action.fill.label, { exact: true }).fill(action.fill.value, { timeout });
    else if ('select' in action) await page.getByLabel(action.select.label, { exact: true }).selectOption({ label: action.select.option }, { timeout });
    else if (action.press.label) await page.getByLabel(action.press.label, { exact: true }).press(action.press.key, { timeout });
    else await page.keyboard.press(action.press.key);
  }

  async measure(): Promise<Omit<Measures, 'network' | 'console' | 'durationMs'>> {
    const page = this.page;
    const aria = (await page.locator('body').ariaSnapshot({ timeout: 3000 }).catch(() => '')).split('\n').filter((l) => l.trim());
    const text = (await page.locator('body').innerText({ timeout: 3000 }).catch(() => ''))
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean);
    const pageHeight = await page.evaluate(() => document.documentElement.scrollHeight).catch(() => 0);
    return { url: page.url(), aria, text, pageHeight };
  }

  async step(options: {
    action: Action;
    contract: Contract;
    pool: pg.Pool;
    server: ServerCoverage;
    lock: <T>(fn: () => Promise<T>) => Promise<T>;
    actionTimeoutMs?: number;
    /** Adresse de chaque pas précédent de l'exécution, pour revisit. */
    visited?: string[];
    /** Reçoit l'identifiant de trace du pas avant l'action. */
    onTrace?: (traceId: string) => void;
  }): Promise<StepResult> {
    const { action, contract, pool, server, lock, actionTimeoutMs = actionTimeoutDefaultMs, visited = [], onTrace } = options;
    return lock(async () => {
      const traceId = hex(16);
      onTrace?.(traceId);
      const actionSpanId = hex(8);
      await this.page.setExtraHTTPHeaders({ traceparent: `00-${traceId}-${actionSpanId}-01` });
      await this.cdp.send('Profiler.takePreciseCoverage').catch(() => null);
      await server.take();
      this.lastActivity = Date.now();
      this.tracked = [];
      this.consoleErrors = [];
      const startedAt = new Date();
      const t0 = performance.now();
      const startNs = BigInt(startedAt.getTime()) * 1000000n;
      let error: string | null = null;
      try {
        await this.perform(action, contract.baseUrl, actionTimeoutMs, visited);
      } catch (e) {
        error = String((e as Error).message || e).split('\n')[0];
      }
      await this.settle();
      const durationMs = Math.round(performance.now() - t0);
      const network = this.tracked.map((t) => ({ ...t.entry }));
      const appOrigin = new URL(contract.baseUrl).origin;
      const expectedServer = this.tracked.filter((t) => t.request.url().startsWith(appOrigin) && !t.entry.failure).length;
      const received = await waitForServerSpans(pool, traceId, expectedServer);
      const warnings = received < expectedServer ? [`traces serveur : ${received} reçue(s) sur ${expectedServer} requête(s) vers l'application après 2 s`] : [];
      const measures: Measures = { ...(await this.measure()), network, console: [...this.consoleErrors], durationMs };
      const browserScripts = await this.takeBrowserCoverage(contract);
      const serverScripts = await server.take((url) => Boolean(urlToSource(contract, url)));
      const coverage = await mapCoverage(pool, contract, [...browserScripts, ...serverScripts]);
      const endNs = startNs + BigInt(durationMs) * 1000000n;
      const spans: SpanRow[] = [
        {
          trace_id: traceId,
          span_id: actionSpanId,
          parent_span_id: null,
          source: 'bench',
          service: 'continuous-test-bench',
          name: describeAction(action),
          kind: 1,
          start_ns: String(startNs),
          end_ns: String(endNs),
          status_code: error ? 2 : 1,
          attributes: { action, error },
        },
        ...this.tracked.map((t) => {
          const s = BigInt(Math.round(t.started)) * 1000000n;
          return {
            trace_id: traceId,
            span_id: hex(8),
            parent_span_id: actionSpanId,
            source: 'browser' as const,
            service: 'chromium',
            name: `${t.entry.method} ${t.entry.path}`,
            kind: 3,
            start_ns: String(s),
            end_ns: String(s + BigInt(t.entry.durationMs) * 1000000n),
            status_code: t.entry.failure || t.entry.status >= 500 ? 2 : 1,
            attributes: { 'http.request.method': t.entry.method, 'url.path': t.entry.path, 'http.response.status_code': t.entry.status, type: t.entry.type },
          };
        }),
      ];
      await insertSpans(pool, spans);
      if (!Object.values(coverage).some((c) => c.side === 'server') && expectedServer) warnings.push('couverture serveur absente : inspecteur non joint');
      return { action, outcome: error ? 'failed' : 'done', error, measures, coverage, traceId, startedAt, durationMs, warnings };
    });
  }
}

async function waitForServerSpans(pool: pg.Pool, traceId: string, expected: number): Promise<number> {
  if (!expected) return 0;
  const deadline = Date.now() + 2000;
  let n = 0;
  while (Date.now() < deadline) {
    const { rows } = await pool.query("select count(*)::int as n from span where trace_id = $1 and source = 'server' and kind = 2", [traceId]);
    n = rows[0].n;
    if (n >= expected) return n;
    await sleep(50);
  }
  return n;
}

const blobCache = new Set<string>();

export async function storeBlob(pool: pg.Pool, relPath: string, content: string): Promise<string> {
  const hash = hashOf(content);
  if (!blobCache.has(hash)) {
    await pool.query('insert into source_blob (hash, path, content) values ($1, $2, $3) on conflict do nothing', [hash, relPath, content]);
    blobCache.add(hash);
  }
  return hash;
}

async function mapCoverage(pool: pg.Pool, contract: Contract, scripts: (V8Script & { source?: string })[]): Promise<StepCoverage> {
  const coverage: StepCoverage = {};
  for (const script of scripts) {
    const source = urlToSource(contract, script.url);
    if (!source) continue;
    const file = path.join(root, source.path);
    if (script.source === undefined && !fs.existsSync(file)) continue;
    const content = script.source ?? fs.readFileSync(file, 'utf8');
    const { lines, functions, unexecuted } = executedLines(content, script.functions);
    if (!lines.length && !functions.length) continue;
    const hash = await storeBlob(pool, source.path, content);
    const previous = coverage[source.path];
    if (previous && previous.hash === hash) {
      previous.lines = [...new Set([...previous.lines, ...lines])].sort((a, b) => a - b);
      previous.functions = [...previous.functions, ...functions.filter((f) => !previous.functions.some((p) => p.name === f.name && p.start === f.start))];
      delete previous.unexecuted;
    } else {
      coverage[source.path] = { hash, side: source.side, lines, functions, unexecuted };
    }
  }
  return coverage;
}
