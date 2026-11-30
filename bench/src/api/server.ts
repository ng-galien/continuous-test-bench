import http from 'node:http';
import { authorize, type TokenStore } from './auth.ts';
import type { ApiDb } from './db.ts';
import { ApiError, toApiError } from './errors.ts';
import { basePath, compile, match, RawReply, Reply, type Route } from './router.ts';
import { streaming } from './routes.ts';

function send(res: http.ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) {
  if (res.headersSent) return res.end();
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers });
  res.end(JSON.stringify(body));
}

/** Taille maximale du corps d'une requête. */
export const maxBodyBytes = 65536;

/** Corps JSON d'une requête ; undefined quand il est vide. */
async function readBody(req: http.IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > maxBodyBytes) throw new ApiError('payload_too_large', `Corps de requête au-delà de ${maxBodyBytes} octets.`);
    chunks.push(chunk as Buffer);
  }
  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (!text) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    throw new ApiError('invalid_body', 'Corps de requête : JSON attendu.');
  }
}

/** Gestionnaire HTTP de l'API : route, jeton, réponse JSON ou erreur d'une seule forme. */
export function apiHandler(routes: Route<ApiDb>[], db: ApiDb, tokens: TokenStore, log: (line: string) => void = () => {}) {
  const compiled = compile(routes);
  return async (req: http.IncomingMessage, res: http.ServerResponse) => {
    let url: URL;
    try {
      url = new URL(req.url || '/', 'http://localhost');
    } catch {
      return send(res, 400, new ApiError('invalid_parameter', 'Adresse illisible.').body());
    }
    try {
      if (url.pathname !== basePath && !url.pathname.startsWith(basePath + '/')) throw new ApiError('not_found', 'Adresse inconnue : l\'API se sert sous /api/v1.');
      const { route, params } = match(compiled, req.method || 'GET', url.pathname.slice(basePath.length) || '/');
      const token = route.scope ? await authorize(tokens, req.headers.authorization, route.scope) : null;
      const input = req.method === 'POST' ? await readBody(req) : undefined;
      const body = await route.handle({ req, res, params, query: url.searchParams, db, token, body: input });
      if (body === streaming) return;
      if (body instanceof RawReply) {
        if (res.headersSent) return res.end();
        res.writeHead(200, { 'content-type': body.contentType, 'cache-control': 'no-store' });
        return res.end(body.text);
      }
      if (body instanceof Reply) return send(res, body.status, body.body, body.headers);
      send(res, route.status ?? 200, body);
    } catch (error) {
      const failure = toApiError(error);
      if (failure.code === 'internal') log(`${req.method} ${url.pathname} : ${(error as Error)?.stack ?? error}`);
      send(res, failure.status, failure.body());
    }
  };
}

export function apiServer(routes: Route<ApiDb>[], db: ApiDb, tokens: TokenStore, log?: (line: string) => void): http.Server {
  return http.createServer(apiHandler(routes, db, tokens, log));
}
