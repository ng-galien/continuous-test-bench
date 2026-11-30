import { pgDir, ports } from '../config.ts';

/** Adresse et port d'écoute de l'API, et accès à la base du banc ; l'environnement surcharge chaque valeur. */
export type ApiSettings = {
  host: string;
  port: number;
  database: { host: string; port: number; user: string; database: string };
  /** Intervalle de relecture des événements pour le flux, en millisecondes. */
  pollMs: number;
};

export const defaultApiPort = 4473;

export function apiSettings(env: NodeJS.ProcessEnv = process.env): ApiSettings {
  return {
    host: env.CTB_API_HOST || '127.0.0.1',
    port: Number(env.CTB_API_PORT || defaultApiPort),
    database: {
      host: env.CTB_API_PG_HOST || pgDir,
      port: Number(env.CTB_API_PG_PORT || ports.pg),
      user: env.CTB_API_PG_USER || 'bench_reader',
      database: env.CTB_API_PG_DATABASE || 'bench',
    },
    pollMs: Number(env.CTB_API_POLL_MS || 1000),
  };
}

const loopback = new Set(['127.0.0.1', '::1', 'localhost']);

/** Vrai pour une adresse qui n'écoute que sur la machine. */
export function isLoopback(host: string): boolean {
  return loopback.has(host) || /^127\.\d+\.\d+\.\d+$/.test(host);
}
