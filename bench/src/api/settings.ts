import { benchConfig, databasePassword } from '../config.ts';
import { scopes as validScopes, type Scope } from './auth.ts';

/**
 * Adresse et port d'écoute de l'API, et accès à la base du banc, lus de la configuration du banc (clés api.* et ports.api) ;
 * les variables CTB_API_* l'emportent, comme pour toute clé de cette configuration.
 */
export type UplinkSettings = {
  url: string | null;
  tokenEnv: string | null;
  scopes: Scope[];
  reconnectMaxMs: number;
};

export type ApiSettings = {
  host: string;
  port: number;
  database: {
    host: string;
    port: number;
    user: string;
    database: string;
    password?: string;
    ssl?: { rejectUnauthorized: boolean };
  };
  /** Intervalle de relecture des événements pour le flux, en millisecondes. */
  pollMs: number;
  uplink: UplinkSettings;
};

export const defaultApiPort = 4473;

export function parseScopesList(raw: string): Scope[] {
  const out: Scope[] = [];
  for (const part of raw.split(',').map((s) => s.trim()).filter(Boolean)) {
    if ((validScopes as readonly string[]).includes(part)) out.push(part as Scope);
  }
  return out;
}

export function apiSettings(): ApiSettings {
  const { api, database, ports } = benchConfig.config;
  const password = databasePassword();
  return {
    host: api.listen,
    port: ports.api,
    database: {
      host: api.database.host,
      port: api.database.port,
      user: api.database.user,
      database: api.database.name,
      ...(password !== undefined ? { password } : {}),
      ...(database.ssl ? { ssl: { rejectUnauthorized: false } } : {}),
    },
    pollMs: api.pollMs,
    uplink: {
      url: api.uplink.url,
      tokenEnv: api.uplink.tokenEnv,
      scopes: parseScopesList(api.uplink.scopes),
      reconnectMaxMs: api.uplink.reconnectMaxMs,
    },
  };
}

const loopback = new Set(['127.0.0.1', '::1', 'localhost']);

/** Vrai pour une adresse qui n'écoute que sur la machine. */
export function isLoopback(host: string): boolean {
  return loopback.has(host) || /^127\.\d+\.\d+\.\d+$/.test(host);
}
