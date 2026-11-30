import { benchConfig } from '../config.ts';

/**
 * Adresse et port d'écoute de l'API, et accès à la base du banc, lus de la configuration du banc (clés api.* et ports.api) ;
 * les variables CTB_API_* l'emportent, comme pour toute clé de cette configuration.
 */
export type ApiSettings = {
  host: string;
  port: number;
  database: { host: string; port: number; user: string; database: string };
  /** Intervalle de relecture des événements pour le flux, en millisecondes. */
  pollMs: number;
};

export const defaultApiPort = 4473;

export function apiSettings(): ApiSettings {
  const { api, ports } = benchConfig.config;
  return {
    host: api.listen,
    port: ports.api,
    database: { host: api.database.host, port: api.database.port, user: api.database.user, database: api.database.name },
    pollMs: api.pollMs,
  };
}

const loopback = new Set(['127.0.0.1', '::1', 'localhost']);

/** Vrai pour une adresse qui n'écoute que sur la machine. */
export function isLoopback(host: string): boolean {
  return loopback.has(host) || /^127\.\d+\.\d+\.\d+$/.test(host);
}
