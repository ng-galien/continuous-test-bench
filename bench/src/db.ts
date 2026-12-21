import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import pg from 'pg';
import { fileURLToPath } from 'node:url';
import { databaseConnection } from './config.ts';

/** Durée maximale d'une transaction ouverte sans ordre en cours : au-delà, le serveur ferme la session et rend ses verrous. */
export const idleInTransactionMs = 60000;

export function connect(user = 'bench', max = 8): pg.Pool {
  const pool = new pg.Pool({
    ...databaseConnection(user),
    max,
    connectionTimeoutMillis: 3000,
    statement_timeout: 15000,
    idle_in_transaction_session_timeout: idleInTransactionMs,
  });
  pool.on('error', () => {});
  return pool;
}

/** Dossier des migrations du schéma, à côté du code : bench/sql/migrations, ou dist/sql/migrations dans le paquet. */
export const migrationsDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'sql', 'migrations');

export type Migration = { version: number; name: string; file: string; checksum: string };
export type AppliedMigration = { version: number; name: string; checksum: string };

const migrationName = /^(\d{4})-[A-Za-z0-9._-]+\.sql$/;

/** Migrations d'un dossier, NNNN-nom.sql, dans l'ordre des numéros ; deux fichiers d'un même numéro sont refusés. */
export function listMigrations(dir = migrationsDir): Migration[] {
  const found = fs
    .readdirSync(dir)
    .filter((f) => migrationName.test(f))
    .map((f) => ({
      version: Number(f.slice(0, 4)),
      name: f,
      file: path.join(dir, f),
      checksum: crypto.createHash('sha256').update(fs.readFileSync(path.join(dir, f))).digest('hex'),
    }))
    .sort((a, b) => a.version - b.version);
  for (let i = 1; i < found.length; i++) {
    if (found[i].version === found[i - 1].version) throw new Error(`Deux migrations portent le numéro ${found[i].version} : ${found[i - 1].name} et ${found[i].name}.`);
  }
  return found;
}

/** Version attendue du schéma : la plus haute migration connue du banc. */
export const expectedSchema = (known: Migration[] = listMigrations()) => (known.length ? known[known.length - 1].version : 0);

/**
 * Migrations à appliquer, dans l'ordre des numéros. Refuse une base plus récente que le banc, une migration appliquée
 * dont le fichier a changé et une migration appliquée dont le fichier manque.
 */
export function planMigrations(known: Migration[], applied: AppliedMigration[]): Migration[] {
  const top = expectedSchema(known);
  const highest = applied.reduce((m, a) => Math.max(m, a.version), 0);
  if (highest > top) {
    throw new Error(`La base est au schéma ${highest} ; ce banc connaît le schéma jusqu'à ${top} : le banc est plus ancien que sa base et ne démarre pas.`);
  }
  for (const a of applied) {
    const file = known.find((k) => k.version === a.version);
    if (!file) throw new Error(`La migration ${a.name}, appliquée à la base, manque dans ${migrationsDir}.`);
    if (file.checksum !== a.checksum) throw new Error(`La migration ${file.name} a changé depuis son application à la base : une évolution du schéma s'écrit dans une migration de numéro supérieur.`);
  }
  const done = new Set(applied.map((a) => a.version));
  return known.filter((k) => !done.has(k.version));
}

/** Versions appliquées à la base ; vide quand la table des versions n'existe pas encore. */
export async function appliedMigrations(pool: pg.Pool | pg.PoolClient): Promise<AppliedMigration[]> {
  const exists = await pool.query("select to_regclass('public.schema_migration') is not null as ok");
  if (!exists.rows[0].ok) return [];
  const { rows } = await pool.query('select version, name, checksum from schema_migration order by version');
  return rows;
}

/** Version du schéma de la base ; null pour une base sans table des versions. */
export async function schemaVersion(pool: pg.Pool): Promise<number | null> {
  const applied = await appliedMigrations(pool);
  return applied.length ? applied[applied.length - 1].version : null;
}

/** Applique les migrations manquantes, chacune dans sa transaction, sous verrou consultatif ; rend celles appliquées. */
export async function migrate(pool: pg.Pool, dir = migrationsDir): Promise<Migration[]> {
  const known = listMigrations(dir);
  const client = await pool.connect();
  try {
    await client.query("select pg_advisory_lock(hashtext('ctb-schema-migration'))");
    await client.query(`create table if not exists schema_migration (
      version int primary key,
      name text not null,
      checksum text not null,
      applied_at timestamptz not null default now()
    )`);
    const todo = planMigrations(known, await appliedMigrations(client));
    for (const m of todo) {
      try {
        await client.query('begin');
        await client.query(fs.readFileSync(m.file, 'utf8'));
        await client.query('insert into schema_migration (version, name, checksum) values ($1, $2, $3)', [m.version, m.name, m.checksum]);
        await client.query('commit');
      } catch (error) {
        await client.query('rollback').catch(() => {});
        throw new Error(`Migration ${m.name} non appliquée : ${(error as Error).message}`);
      }
    }
    await client.query("do $$ begin if exists (select 1 from pg_roles where rolname = 'bench_reader') then grant select on schema_migration to bench_reader; end if; end $$");
    return todo;
  } finally {
    await client.query("select pg_advisory_unlock(hashtext('ctb-schema-migration'))").catch(() => {});
    client.release();
  }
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
