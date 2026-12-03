#!/usr/bin/env node
import pg from 'pg';
import { dbTokenStore } from '../src/api/auth.ts';
import { apiDb } from '../src/api/db.ts';
import { routes } from '../src/api/routes.ts';
import { apiServer } from '../src/api/server.ts';
import { apiSettings, isLoopback } from '../src/api/settings.ts';
import { startUplink, type UplinkHandle } from '../src/api/uplink.ts';
import { apiWriterPool } from '../src/api/write.ts';

/** Serveur de l'API d'intégration : processus à part qui lit la base du banc et n'y écrit que tâches et missions. */
const settings = apiSettings();
const pool = new pg.Pool({ ...settings.database, max: 6, connectionTimeoutMillis: 3000, statement_timeout: 15000 });
pool.on('error', () => {});
const writer = apiWriterPool();
const tokens = dbTokenStore(pool);

if (!isLoopback(settings.host)) {
  let active = 0;
  try {
    active = await tokens.activeCount();
  } catch (error) {
    console.error(`API : base du banc injoignable, impossible de vérifier les jetons (${(error as Error).message}).`);
    process.exit(1);
  }
  if (!active) {
    console.error(`API : écoute sur ${settings.host} refusée : aucun jeton actif. Créez-en un avec node bench/bin/api-token.ts create, ou écoutez sur 127.0.0.1.`);
    process.exit(1);
  }
}

const db = apiDb(pool, 60000, { writer });
const server = apiServer(routes({ pollMs: settings.pollMs }), db, tokens, (line) => console.error(line), { pollMs: settings.pollMs });
server.on('error', (error) => {
  console.error(`API : écoute impossible sur ${settings.host}:${settings.port} (${error.message}).`);
  process.exit(1);
});

let uplink: UplinkHandle | null = null;
if (settings.uplink.url) {
  const tokenEnv = settings.uplink.tokenEnv;
  const token = tokenEnv ? (process.env[tokenEnv]?.trim() || null) : null;
  if (tokenEnv && !token) {
    console.error(`API : uplink refusé : variable d'environnement ${tokenEnv} absente ou vide.`);
    process.exit(1);
  }
  uplink = startUplink({
    url: settings.uplink.url,
    token,
    db,
    scopes: settings.uplink.scopes,
    pollMs: settings.pollMs,
    reconnectMaxMs: settings.uplink.reconnectMaxMs,
    log: (line) => console.error(line),
  });
}

server.listen(settings.port, settings.host, () => {
  const where = settings.host.includes(':') ? `[${settings.host}]` : settings.host;
  console.log(`API du banc : http://${where}:${settings.port}/api/v1 (WebSocket : ws://${where}:${settings.port}/api/v1/ws)`);
  if (settings.uplink.url) console.log(`Uplink WebSocket : ${settings.uplink.url}`);
});

const stop = () => {
  server.closeAllConnections();
  server.close(() => void Promise.allSettled([uplink?.stop(), pool.end(), writer.end()]).finally(() => process.exit(0)));
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
