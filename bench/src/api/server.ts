import http from 'node:http';
import { authorize, type TokenStore } from './auth.ts';
import type { ApiDb } from './db.ts';
import { ApiError, toApiError } from './errors.ts';
import { basePath, compile, match, type Route } from './router.ts';
import { streaming } from './routes.ts';

function send(res: http.ServerResponse, status: number, body: unknown) {
  if (res.headersSent) return res.end();
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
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
      if (route.scope) await authorize(tokens, req.headers.authorization, route.scope);
      const body = await route.handle({ req, res, params, query: url.searchParams, db });
      if (body !== streaming) send(res, 200, body);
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
