import fs from 'node:fs';
import path from 'node:path';
import pg from 'pg';
import { pgDir, ports, root } from './config.ts';

export function connect(user = 'bench', max = 8): pg.Pool {
  const pool = new pg.Pool({ host: pgDir, port: ports.pg, user, database: 'bench', max, connectionTimeoutMillis: 3000, statement_timeout: 15000 });
  pool.on('error', () => {});
  return pool;
}

export async function migrate(pool: pg.Pool): Promise<void> {
  await pool.query(fs.readFileSync(path.join(root, 'bench', 'sql', 'schema.sql'), 'utf8'));
}

export async function one<T = any>(pool: pg.Pool, sql: string, params: unknown[] = []): Promise<T | undefined> {
  const result = await pool.query(sql, params);
  return result.rows[0] as T | undefined;
}

export async function all<T = any>(pool: pg.Pool, sql: string, params: unknown[] = []): Promise<T[]> {
  const result = await pool.query(sql, params);
  return result.rows as T[];
}

export const queryLimit = { default: 200, max: 2000 };

/** Requête en lecture seule : `limit` lignes à partir de `offset` ; `total` et `next` disent la coupe. */
export async function readOnlyQuery(
  pool: pg.Pool,
  sql: string,
  limit = queryLimit.default,
  offset = 0,
): Promise<{ rows: unknown[]; truncated: boolean; total: number; offset?: number; next?: { offset: number } }> {
  if (!(limit >= 1 && limit <= queryLimit.max)) throw new Error(`limit : de 1 à ${queryLimit.max}.`);
  if (!(offset >= 0)) throw new Error('offset : 0 ou plus.');
  const client = await pool.connect();
  try {
    await client.query('begin transaction read only');
    await client.query("set local statement_timeout = '5s'");
    const result: any = await client.query(sql);
    await client.query('rollback');
    if (Array.isArray(result)) {
      throw new Error(`Une seule requête est admise par appel ; ${result.length} requêtes séparées par un point-virgule ont été reçues.`);
    }
    const total = result.rows.length;
    const end = offset + limit;
    return {
      rows: result.rows.slice(offset, end),
      truncated: end < total || offset > 0,
      total,
      ...(offset ? { offset } : {}),
      ...(end < total ? { next: { offset: end } } : {}),
    };
  } catch (error: any) {
    await client.query('rollback').catch(() => {});
    if (error?.code === '42703' || error?.code === '42P01') {
      const { rows } = await client.query(
        `select table_name, string_agg(column_name, ', ' order by ordinal_position) as columns
           from information_schema.columns where table_schema = 'public' group by table_name order by table_name`,
      );
      const named = rows.filter((r: any) => new RegExp(`\\b${r.table_name}\\b`).test(sql));
      const list = (named.length ? named : rows).map((r: any) => `${r.table_name} (${r.columns})`).join(' ; ');
      throw new Error(`${error.message}. ${named.length ? 'Colonnes' : 'Tables et colonnes'} : ${list}`);
    }
    throw error;
  } finally {
    client.release();
  }
}
