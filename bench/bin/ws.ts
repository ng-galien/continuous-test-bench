#!/usr/bin/env node
import { parseArgs } from 'node:util';
import pg from 'pg';
import { scopes as validScopes, type Scope } from '../src/api/auth.ts';
import { apiDb } from '../src/api/db.ts';
import { apiSettings, parseScopesList } from '../src/api/settings.ts';
import { startUplink } from '../src/api/uplink.ts';
import { apiWriterPool } from '../src/api/write.ts';
import { BenchError } from '../src/common.ts';

/** Connecteur WebSocket JSON-RPC 2.0 sortant (mode uplink) lancé à la demande. */
const usage = `Usage :
  ctb ws connect <ws://...|wss://...> [--token-env <VAR>] [--scopes <liste>] [--after <id>] [--project <nom>] [--reconnect-max-ms <ms>]`;

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      'token-env': { type: 'string' },
      scopes: { type: 'string' },
      after: { type: 'string' },
      project: { type: 'string' },
      'reconnect-max-ms': { type: 'string' },
      help: { type: 'boolean' },
    },
  });
  const [sub, url] = positionals;
  if (values.help || !sub) return console.log(usage);
  if (sub !== 'connect' || !url) throw new BenchError(usage);
  if (!/^wss?:\/\//.test(url)) throw new BenchError(`Adresse WebSocket attendue (ws:// ou wss://) : ${url}.`);

  const settings = apiSettings();
  const tokenEnv = values['token-env'] ?? settings.uplink.tokenEnv;
  const token = tokenEnv ? (process.env[tokenEnv]?.trim() || null) : null;
  if (tokenEnv && !token) throw new BenchError(`Variable d'environnement absente ou vide : ${tokenEnv}.`);

  let chosenScopes: Scope[] = settings.uplink.scopes;
  if (values.scopes !== undefined) {
    const rawParts = values.scopes.split(',').map((s) => s.trim()).filter(Boolean);
    const bad = rawParts.filter((s) => !(validScopes as readonly string[]).includes(s));
    if (bad.length) throw new BenchError(`Portées inconnues : ${bad.join(', ')}. Portées admises : ${validScopes.join(', ')}.`);
    chosenScopes = parseScopesList(values.scopes);
  }

  let after: number | null = null;
  if (values.after !== undefined) {
    const n = Number(values.after);
    if (!Number.isSafeInteger(n) || n < 0) throw new BenchError('--after : entier positif ou nul attendu.');
    after = n;
  }

  let reconnectMaxMs = settings.uplink.reconnectMaxMs;
  if (values['reconnect-max-ms'] !== undefined) {
    const n = Number(values['reconnect-max-ms']);
    if (!Number.isSafeInteger(n) || n < 50) throw new BenchError('--reconnect-max-ms : entier de 50 ms ou plus attendu.');
    reconnectMaxMs = n;
  }

  const pool = new pg.Pool({ ...settings.database, max: 6, connectionTimeoutMillis: 3000, statement_timeout: 15000 });
  pool.on('error', () => {});
  const writer = apiWriterPool();
  const db = apiDb(pool, 60000, { writer });

  const handle = startUplink({
    url,
    token,
    db,
    scopes: chosenScopes,
    pollMs: settings.pollMs,
    after,
    project: values.project ?? null,
    reconnectMaxMs,
    log: (line) => console.error(line),
  });
  console.log(`Uplink WebSocket JSON-RPC 2.0 vers ${url} (portées : ${chosenScopes.join(', ') || 'aucune'})`);

  const stop = () => {
    void handle.stop().finally(() => Promise.allSettled([pool.end(), writer.end()]).finally(() => process.exit(0)));
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

main().catch((error) => {
  console.error(error instanceof BenchError ? error.message : `Erreur : ${(error as Error).message}`);
  process.exit(1);
});
