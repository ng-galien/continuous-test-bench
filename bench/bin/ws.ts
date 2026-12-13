#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { BenchError } from '../src/common.ts';
import { attachWorkspace, joinCliShellArgs, runRemoteShell } from '../src/workspace-sync.ts';

/**
 * Sous-commandes `ctb ws` :
 * - `ctb ws connect <ws://...|wss://...> ...` : connecteur WebSocket JSON-RPC 2.0 sortant (uplink) ;
 * - `ctb ws attach <projet> --url <api> --token <ctbm_...> --dir <dossier> [--state <S>] [--read-only] [--once] [--poll-ms <ms>]` :
 *    matérialise un dossier POSIX local synchronisé avec le workspace CTB (ou verrouillé `:ro` pour un relecteur) ;
 * - `ctb ws sh <projet> --url <api> --token <ctbm_...> [--state <S>] [--cwd <dir>] [--timeout-ms <ms>] [--json] -- <commande>` :
 *    exécute une commande shell réelle à distance sur le workspace CTB (ou dans une vue OS `:ro`).
 */

const usage = `Usage :
  ctb ws connect <ws://...|wss://...> [--token-env <VAR>] [--scopes <liste>] [--after <id>] [--project <nom>] [--reconnect-max-ms <ms>]
  ctb ws attach <projet> --url <http://...> [--token <jeton> | --token-env <VAR>] --dir <dossier> [--state <S>] [--read-only] [--once] [--poll-ms <ms>]
  ctb ws sh <projet> --url <http://...> [--token <jeton> | --token-env <VAR>] [--state <S>] [--cwd <dossier>] [--timeout-ms <ms>] [--json] -- <commande shell>`;

function resolveMissionToken(tokenOpt: string | undefined, tokenEnvOpt: string | undefined): string {
  if (tokenOpt?.trim()) return tokenOpt.trim();
  const envName = tokenEnvOpt?.trim() || 'CTB_MISSION_TOKEN';
  const fromEnv = process.env[envName]?.trim();
  if (fromEnv) return fromEnv;
  throw new BenchError(`Jeton de mission requis : passez --token <jeton>, --token-env <VAR> ou définissez ${envName}.`);
}

async function runConnect(args: string[]) {
  const { default: pg } = await import('pg');
  const { scopes: validScopes } = await import('../src/api/auth.ts');
  const { apiDb } = await import('../src/api/db.ts');
  const { apiSettings, parseScopesList } = await import('../src/api/settings.ts');
  const { startUplink } = await import('../src/api/uplink.ts');
  const { apiWriterPool } = await import('../src/api/write.ts');

  const { values, positionals } = parseArgs({
    args,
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
  const [url] = positionals;
  if (values.help || !url) return console.log(usage);
  if (!/^wss?:\/\//.test(url)) throw new BenchError(`Adresse WebSocket attendue (ws:// ou wss://) : ${url}.`);

  const settings = apiSettings();
  const tokenEnv = values['token-env'] ?? settings.uplink.tokenEnv;
  const token = tokenEnv ? (process.env[tokenEnv]?.trim() || null) : null;
  if (tokenEnv && !token) throw new BenchError(`Variable d'environnement absente ou vide : ${tokenEnv}.`);

  let chosenScopes = settings.uplink.scopes;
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

async function runAttach(args: string[]) {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      url: { type: 'string' },
      token: { type: 'string' },
      'token-env': { type: 'string' },
      dir: { type: 'string' },
      state: { type: 'string' },
      'read-only': { type: 'boolean' },
      once: { type: 'boolean' },
      'poll-ms': { type: 'string' },
      help: { type: 'boolean' },
    },
  });
  if (values.help) return console.log(usage);
  const [project] = positionals;
  if (!project || !values.url || !values.dir) {
    throw new BenchError('Usage : ctb ws attach <projet> --url <http://...> [--token <jeton>] --dir <dossier> [--state <S>] [--read-only] [--once] [--poll-ms <ms>]');
  }
  const token = resolveMissionToken(values.token, values['token-env']);
  let pollMs: number | undefined;
  if (values['poll-ms'] !== undefined) {
    const n = Number(values['poll-ms']);
    if (!Number.isSafeInteger(n) || n < 25) throw new BenchError('--poll-ms : entier >= 25 attendu.');
    pollMs = n;
  }

  const handle = await attachWorkspace({
    project,
    url: values.url,
    token,
    dir: values.dir,
    state: values.state,
    readOnly: values['read-only'],
    once: values.once,
    pollMs,
    onSync: ({ direction, count, state }) => {
      console.error(`[sync:${direction}] ${count} fichier(s) -> état ${state.slice(0, 12)}`);
    },
    onError: (err) => {
      console.error(`[sync:erreur] ${err.message}`);
    },
  });

  console.log(
    `Workspace ${handle.project} attaché dans ${handle.dir} (${handle.readOnly ? 'lecture seule OS :ro' : 'synchronisation bidirectionnelle'}, rôle ${handle.role}, état ${handle.state.slice(0, 12)}, ${handle.fileCount} fichier(s))`,
  );

  if (handle.readOnly || values.once) {
    await handle.stop();
    return;
  }

  // Garde la boucle vivante tant que le signal d'arrêt n'est pas reçu.
  const keepAlive = setInterval(() => {}, 60_000);
  const stop = () => {
    clearInterval(keepAlive);
    void handle.stop().finally(() => process.exit(0));
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

async function runSh(args: string[]) {
  const dashDash = args.indexOf('--');
  const flagArgs = dashDash >= 0 ? args.slice(0, dashDash) : args;
  const cmdTokens = dashDash >= 0 ? args.slice(dashDash + 1) : [];

  const { values, positionals } = parseArgs({
    args: flagArgs,
    allowPositionals: true,
    options: {
      url: { type: 'string' },
      token: { type: 'string' },
      'token-env': { type: 'string' },
      state: { type: 'string' },
      cwd: { type: 'string' },
      'timeout-ms': { type: 'string' },
      json: { type: 'boolean' },
      help: { type: 'boolean' },
    },
  });
  if (values.help) return console.log(usage);
  const [project, ...inlineCmd] = positionals;
  const commandTokens = cmdTokens.length ? cmdTokens : inlineCmd;
  if (!project || !values.url || !commandTokens.length) {
    throw new BenchError('Usage : ctb ws sh <projet> --url <http://...> [--token <jeton>] [--state <S>] [--cwd <dossier>] [--timeout-ms <ms>] [--json] -- <commande>');
  }

  const token = resolveMissionToken(values.token, values['token-env']);
  let timeoutMs: number | undefined;
  if (values['timeout-ms'] !== undefined) {
    const n = Number(values['timeout-ms']);
    if (!Number.isSafeInteger(n) || n < 100) throw new BenchError('--timeout-ms : entier >= 100 attendu.');
    timeoutMs = n;
  }

  const command = joinCliShellArgs(commandTokens);
  const result = await runRemoteShell({
    project,
    url: values.url,
    token,
    command,
    cwd: values.cwd,
    state: values.state,
    timeoutMs,
  });

  if (values.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    if (result.stdout) process.stdout.write(result.stdout);
    if (result.stderr) process.stderr.write(result.stderr);
  }
  process.exitCode = result.exitCode ?? (result.timedOut ? 124 : 1);
}

async function main() {
  const argv = process.argv.slice(2);
  const [sub, ...subArgs] = argv;
  if (!sub || sub === '--help' || sub === '-h' || sub === 'help') {
    console.log(usage);
    return;
  }
  if (sub === 'connect') return runConnect(subArgs);
  if (sub === 'attach') return runAttach(subArgs);
  if (sub === 'sh') return runSh(subArgs);
  throw new BenchError(usage);
}

main().catch((error) => {
  console.error(error instanceof BenchError ? error.message : `Erreur : ${(error as Error).message}`);
  process.exit(1);
});
