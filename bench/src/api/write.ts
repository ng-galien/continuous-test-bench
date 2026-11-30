import pg from 'pg';
import { listen, ports } from '../config.ts';
import { ApiError } from './errors.ts';
import { apiSettings } from './settings.ts';

/**
 * Écriture de l'API dans la base du banc. Elle sert seulement aux tâches (une ligne job, sous jobs:run) et aux missions
 * (la mission et son jeton, par bench/src/missions.ts, sous missions:manage) ; toute autre route lit en bench_reader.
 */

/** Rôle de la base employé pour écrire (CTB_API_PG_WRITER_USER, bench par défaut). */
export const apiWriterUser = (env: NodeJS.ProcessEnv = process.env) => env.CTB_API_PG_WRITER_USER || 'bench';

/** Pool en écriture : même base que la lecture, rôle d'écriture, deux connexions. */
export function apiWriterPool(env: NodeJS.ProcessEnv = process.env): pg.Pool {
  const { database } = apiSettings();
  const pool = new pg.Pool({ ...database, user: apiWriterUser(env), max: 2, connectionTimeoutMillis: 3000, statement_timeout: 15000 });
  pool.on('error', () => {});
  return pool;
}

/** Adresse du serveur des outils donnée dans le kit d'une mission : l'adresse d'écoute et le port MCP du banc. */
export function missionMcpUrl(): string {
  const host = listen.includes(':') ? `[${listen}]` : listen;
  return `http://${host}:${ports.mcp}/mcp`;
}

export function requireWriter(writer: pg.Pool | undefined): pg.Pool {
  if (!writer) throw new ApiError('writer_unavailable', 'Écriture indisponible : l\'API tourne sans accès en écriture à la base du banc.');
  return writer;
}
