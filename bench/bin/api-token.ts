#!/usr/bin/env node
import { parseArgs } from 'node:util';
import pg from 'pg';
import { defaultScopes, newTokenSecret, scopes, tokenHash } from '../src/api/auth.ts';
import { apiSettings } from '../src/api/settings.ts';
import { apiAdminUser } from '../src/config.ts';

/** Jetons de l'API : create, list, revoke. Écrit dans la base du banc avec le rôle api.database.adminUser. */
const usage = `Usage :
  node bench/bin/api-token.ts create --label <nom> [--scopes <portées séparées par des virgules>]
      portées : ${scopes.join(', ')} ; sans --scopes : ${defaultScopes.join(', ')} (lecture seule).
      jobs:run déclenche rejeux et baselines ; missions:manage lance des agents avec les pouvoirs du rôle choisi.
  node bench/bin/api-token.ts list
  node bench/bin/api-token.ts revoke <id>`;

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { label: { type: 'string' }, scopes: { type: 'string' } },
});
const [command, arg] = positionals;

const settings = apiSettings();
const pool = new pg.Pool({ ...settings.database, user: apiAdminUser(), max: 1, connectionTimeoutMillis: 3000 });

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

try {
  if (command === 'create') {
    const label = (values.label ?? '').trim();
    if (!label) fail(`--label est obligatoire.\n${usage}`);
    const wanted = (values.scopes ?? defaultScopes.join(',')).split(',').map((s) => s.trim()).filter(Boolean);
    const unknown = wanted.filter((s) => !(scopes as readonly string[]).includes(s));
    if (unknown.length || !wanted.length) fail(`Portées attendues parmi ${scopes.join(', ')} ; reçues : ${wanted.join(', ') || 'aucune'}.`);
    const secret = newTokenSecret();
    const { rows } = await pool.query<{ id: number }>('insert into api_token (label, token_hash, scopes) values ($1, $2, $3) returning id', [label, tokenHash(secret), [...new Set(wanted)]]);
    console.log(`Jeton ${rows[0].id} (${label}, ${[...new Set(wanted)].join(', ')}) ; il ne sera plus affiché :`);
    console.log(secret);
  } else if (command === 'list') {
    const { rows } = await pool.query('select id, label, scopes, created_at, revoked_at from api_token order by id');
    if (!rows.length) console.log('Aucun jeton.');
    for (const r of rows) {
      console.log(`${r.id}\t${r.label}\t${r.scopes.join(',')}\tcréé ${r.created_at.toISOString()}\t${r.revoked_at ? 'révoqué ' + r.revoked_at.toISOString() : 'actif'}`);
    }
  } else if (command === 'revoke') {
    const id = Number(arg);
    if (!Number.isSafeInteger(id) || id < 1) fail(`Identifiant de jeton attendu.\n${usage}`);
    const { rows } = await pool.query<{ id: number; already: boolean }>(
      'update api_token set revoked_at = coalesce(revoked_at, now()) where id = $1 returning id, revoked_at < now() as already',
      [id],
    );
    if (!rows[0]) fail(`Jeton inconnu : ${id}.`);
    console.log(rows[0].already ? `Jeton ${id} déjà révoqué.` : `Jeton ${id} révoqué.`);
  } else {
    fail(usage);
  }
} catch (error) {
  if ((error as { code?: string }).code === '23514') fail('Portée refusée par la base : appliquez les migrations de la base du banc (0040-jobs.sql, 0070-sources-scope.sql).');
  if ((error as { code?: string }).code === '42P01') fail('Table des jetons absente : appliquez bench/sql/migrations/0020-api.sql à la base du banc.');
  fail(`Base du banc : ${(error as Error).message}`);
} finally {
  await pool.end().catch(() => {});
}
