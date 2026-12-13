import type http from 'node:http';
import type { z } from 'zod';
import type { Mission } from '../missions.ts';
import type { Scope, Token } from './auth.ts';
import { ApiError, invalidParameter } from './errors.ts';

export const basePath = '/api/v1';

/** Paramètre de requête documenté d'une route. */
export type QueryParam = { name: string; description: string; type?: 'string' | 'integer'; enum?: readonly string[] };

export type Context<Db> = {
  req: http.IncomingMessage;
  res: http.ServerResponse;
  params: Record<string, string>;
  query: URLSearchParams;
  db: Db;
  /** Jeton d'API de la requête ; null sur une route libre ou de mission. */
  token: Token | null;
  /** Mission prouvée par son jeton `ctbm_…` sur une route `auth: 'mission'`. */
  mission?: Mission | null;
  /** Corps JSON d'une requête POST ; undefined sans corps. */
  body: unknown;
};

/** Réponse au statut et aux en-têtes choisis, corps JSON. */
export class Reply {
  status: number;
  body: unknown;
  headers: Record<string, string>;
  constructor(status: number, body: unknown, headers: Record<string, string> = {}) {
    this.status = status;
    this.body = body;
    this.headers = headers;
  }
}

/** Réponse en texte d'un type de contenu donné (XML, LCOV). */
export class RawReply {
  contentType: string;
  text: string | Uint8Array;
  constructor(contentType: string, text: string | Uint8Array) {
    this.contentType = contentType;
    this.text = text;
  }
}

/** Route déclarée : méthode, motif sous /api/v1, portée exigée (null : lecture libre ; liste : l'une d'elles), schémas, gestionnaire. */
export type Route<Db> = {
  method: 'GET' | 'POST' | 'PUT' | 'DELETE';
  path: string;
  scope: Scope | readonly Scope[] | null;
  /** Mode d'authentification : jeton d'API (défaut) ou jeton de mission (`ctbm_…`). */
  auth?: 'api' | 'mission';
  /** Taille maximale du corps JSON pour cette route (défaut : maxBodyBytes du serveur). */
  maxBodyBytes?: number;
  summary: string;
  tag: string;
  query?: QueryParam[];
  /** Schéma de la réponse JSON, ou de chaque élément d'une liste ; absent pour un flux. */
  response?: z.ZodType;
  /** Liste paginée par curseur : la réponse est { items, next }. */
  list?: boolean;
  /** Type du corps quand la réponse n'est pas JSON. */
  stream?: 'text/event-stream';
  /** Schéma du corps JSON attendu par une route POST. */
  body?: z.ZodType;
  /** Statut d'une réponse réussie, 200 par défaut. */
  status?: number;
  /** Types de contenu possibles, quand la réponse n'est pas toujours JSON. */
  produces?: string[];
  /** En-têtes de requête documentés. */
  headers?: { name: string; description: string }[];
  handle(ctx: Context<Db>): Promise<unknown>;
};

type Compiled<Db> = { route: Route<Db>; pattern: RegExp; names: string[] };

export function compile<Db>(routes: Route<Db>[]): Compiled<Db>[] {
  return routes.map((route) => {
    const names: string[] = [];
    const source = route.path.replace(/[.*+?^$()|[\]\\]/g, '\\$&').replace(/\{(\w+)\}/g, (_, name: string) => {
      names.push(name);
      return '([^/]+)';
    });
    return { route, pattern: new RegExp(`^${source}$`), names };
  });
}

/** Route servant la méthode et le chemin (sans /api/v1) ; 404 pour un chemin inconnu, 405 pour une méthode non servie. */
export function match<Db>(compiled: Compiled<Db>[], method: string, pathname: string): { route: Route<Db>; params: Record<string, string> } {
  const allowed: string[] = [];
  for (const c of compiled) {
    const m = c.pattern.exec(pathname);
    if (!m) continue;
    if (c.route.method !== method) {
      allowed.push(c.route.method);
      continue;
    }
    const params: Record<string, string> = {};
    c.names.forEach((name, i) => {
      try {
        params[name] = decodeURIComponent(m[i + 1]);
      } catch {
        throw invalidParameter(`${name} : encodage invalide.`);
      }
    });
    return { route: c.route, params };
  }
  if (allowed.length) throw new ApiError('method_not_allowed', `Méthode ${method} non servie sur cette adresse.`, { allowed: [...new Set(allowed)] });
  throw new ApiError('not_found', 'Adresse inconnue.');
}

/** Identifiant entier positif lu d'un paramètre de chemin ou de requête. */
export function intParam(name: string, raw: string | null | undefined): number {
  const n = Number(raw);
  if (raw == null || raw === '' || !Number.isSafeInteger(n) || n < 1) throw invalidParameter(`${name} : entier positif attendu.`);
  return n;
}

export function optionalInt(name: string, raw: string | null): number | null {
  return raw == null || raw === '' ? null : intParam(name, raw);
}

/** Valeurs d'un filtre parmi une liste fermée, séparées par des virgules ; null sans filtre. */
export function enumFilter<T extends string>(name: string, raw: string | null, values: readonly T[]): T[] | null {
  if (raw == null || raw === '') return null;
  const list = raw.split(',').map((v) => v.trim()).filter(Boolean);
  const wrong = list.filter((v) => !values.includes(v as T));
  if (wrong.length) throw invalidParameter(`${name} : valeurs attendues parmi ${values.join(', ')}.`, { invalid: wrong });
  return list as T[];
}

/** Filtre de parcours : il désigne un parcours par son projet et son nom, donc exige project. */
export function journeyFilter(query: URLSearchParams): { project: string | null; journey: string | null } {
  const project = query.get('project') || null;
  const journey = query.get('journey') || null;
  if (journey && !project) throw invalidParameter('journey : un parcours se désigne par son projet et son nom ; donnez aussi project.');
  return { project, journey };
}

/** Adresse d'une ressource sous /api/v1. */
export const link = (path: string) => basePath + path;
