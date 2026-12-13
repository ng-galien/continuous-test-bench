import pg from 'pg';
import { apiWriterUser, listen, ports } from '../config.ts';
import { ApiError } from './errors.ts';
import { apiSettings } from './settings.ts';

/**
 * Écriture de l'API dans la base du banc. Elle sert seulement aux tâches (une ligne job, sous jobs:run) et aux missions
 * (la mission et son jeton, par bench/src/missions.ts, sous missions:manage) ; toute autre route lit en bench_reader.
 */

/** Rôle de la base employé pour écrire : api.database.writerUser. */
export { apiWriterUser };

/** Pool en écriture : même base que la lecture, rôle d'écriture, deux connexions. */
export function apiWriterPool(): pg.Pool {
  const { database } = apiSettings();
  const pool = new pg.Pool({ ...database, user: apiWriterUser(), max: 2, connectionTimeoutMillis: 3000, statement_timeout: 15000 });
  pool.on('error', () => {});
  return pool;
}

/** Adresse du serveur des outils donnée dans le kit d'une mission : l'adresse d'écoute et le port MCP du banc. */
export function missionMcpUrl(): string {
  const host = listen === '0.0.0.0' ? '127.0.0.1' : listen.includes(':') ? `[${listen}]` : listen;
  return `http://${host}:${ports.mcp}/mcp`;
}

/** Adresse HTTP de l'API du banc (pour `ctb ws attach` / `ctb ws sh` et `/api/v1/projects/{project}/ws/*`). */
export function missionApiUrl(): string {
  const host = listen === '0.0.0.0' ? '127.0.0.1' : listen.includes(':') ? `[${listen}]` : listen;
  return `http://${host}:${ports.api}`;
}

export function requireWriter(writer: pg.Pool | undefined): pg.Pool {
  if (!writer) throw new ApiError('writer_unavailable', 'Écriture indisponible : l\'API tourne sans accès en écriture à la base du banc.');
  return writer;
}
