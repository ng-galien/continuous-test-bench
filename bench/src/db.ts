import fs from 'node:fs';
import path from 'node:path';
import pg from 'pg';
import { pgDir, ports, root } from './config.ts';

export function connect(user = 'bench', max = 8): pg.Pool {
  return new pg.Pool({ host: pgDir, port: ports.pg, user, database: 'bench', max });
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

export async function readOnlyQuery(pool: pg.Pool, sql: string, limit = 200): Promise<{ rows: unknown[]; truncated: boolean }> {
  const client = await pool.connect();
  try {
    await client.query('begin transaction read only');
    await client.query("set local statement_timeout = '5s'");
    const result = await client.query(sql);
    await client.query('rollback');
    return { rows: result.rows.slice(0, limit), truncated: result.rows.length > limit };
  } catch (error) {
    await client.query('rollback').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}
