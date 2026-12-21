import type http from 'node:http';

/** Réponse de GET /health : le processus du banc répond. */
export type HealthInfo = { status: 'ok'; version: string; schema: number | null; pid: number; stateDir: string; startedAt: string };

/** Réponse de GET /ready : le banc sert ; `reason` dit ce qui manque. */
export type Readiness = { ready: boolean; reason?: string; schema?: number | null; expectedSchema?: number };

export type HealthProbe = { info: () => HealthInfo; ready: () => Promise<Readiness>; metrics?: () => Promise<string> };

function send(res: http.ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}

/** Sert /health, /ready et /metrics (format d'exposition Prometheus) ; rend faux pour toute autre requête. */
export function handleHealth(req: http.IncomingMessage, res: http.ServerResponse, probe: HealthProbe): boolean {
  if (req.method !== 'GET') return false;
  const pathname = (req.url || '').split('?')[0];
  if (pathname === '/metrics' && probe.metrics) {
    probe.metrics().then(
      (text) => {
        res.writeHead(200, { 'content-type': 'text/plain; version=0.0.4; charset=utf-8', 'cache-control': 'no-store' });
        res.end(text);
      },
      (error) => {
        res.writeHead(503, { 'content-type': 'text/plain; charset=utf-8' });
        res.end(`# base du banc sans réponse : ${(error as Error).message}\n`);
      },
    );
    return true;
  }
  if (pathname === '/health') {
    send(res, 200, probe.info());
    return true;
  }
  if (pathname === '/ready') {
    probe.ready().then(
      (r) => send(res, r.ready ? 200 : 503, r),
      (error) => send(res, 503, { ready: false, reason: (error as Error).message }),
    );
    return true;
  }
  return false;
}

/** Pose /health et /ready devant les gestionnaires de requête déjà inscrits sur un serveur HTTP. */
export function mountHealth(server: http.Server, probe: HealthProbe): void {
  const handlers = server.listeners('request') as ((req: http.IncomingMessage, res: http.ServerResponse) => void)[];
  server.removeAllListeners('request');
  server.on('request', (req: http.IncomingMessage, res: http.ServerResponse) => {
    if (handleHealth(req, res, probe)) return;
    for (const h of handlers) h.call(server, req, res);
  });
}

/** État lu d'un banc par ses routes : `legacy` pour un banc sans route de santé dont le serveur MCP répond. */
export type BenchProbe =
  | { state: 'down' }
  | { state: 'legacy' }
  | { state: 'up'; health: HealthInfo; readiness: Readiness };

async function getJson(url: string, timeoutMs: number): Promise<{ status: number; body: any } | null> {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    const text = await res.text();
    let body: any = null;
    try {
      body = JSON.parse(text);
    } catch {}
    return { status: res.status, body };
  } catch {
    return null;
  }
}

/** Interroge /health puis /ready d'un banc ; repli sur GET /mcp (405) pour un banc lancé avant ces routes. */
export async function probeBench(baseUrl: string, timeoutMs = 1500): Promise<BenchProbe> {
  const health = await getJson(`${baseUrl}/health`, timeoutMs);
  if (!health) return { state: 'down' };
  if (health.status === 404) {
    const mcp = await getJson(`${baseUrl}/mcp`, timeoutMs);
    return mcp && mcp.status === 405 ? { state: 'legacy' } : { state: 'down' };
  }
  if (health.status !== 200 || !health.body) return { state: 'down' };
  const ready = await getJson(`${baseUrl}/ready`, timeoutMs);
  const readiness: Readiness = ready?.body && typeof ready.body.ready === 'boolean' ? ready.body : { ready: false, reason: 'GET /ready ne répond pas' };
  return { state: 'up', health: health.body, readiness };
}
