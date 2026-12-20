#!/usr/bin/env node
import path from 'node:path';
import { parseArgs } from 'node:util';
import { BenchError } from '../src/common.ts';
import { attachWorkspace, joinCliShellArgs, runRemoteShell, syncRemoteBranch, updateRemoteScope } from '../src/workspace-sync.ts';
import { removeReadOnlyDir } from '../src/workspace-views.ts';

/**
 * Sous-commandes `ctb ws` :
 * - `ctb ws connect <ws://...|wss://...> ...` : connecteur WebSocket JSON-RPC 2.0 sortant (uplink) ;
 * - `ctb ws attach <projet> --url <api> --token <ctbm_...> --dir <dossier> [--state <S>] [--read-only] [--once] [--poll-ms <ms>]` :
 *    matérialise un dossier POSIX local synchronisé avec le workspace CTB (ou verrouillé `:ro` pour un relecteur) ;
 * - `ctb ws sh <projet> --url <api> --token <ctbm_...> [--state <S>] [--cwd <dir>] [--timeout-ms <ms>] [--json] -- <commande>` :
 *    exécute une commande shell réelle à distance sur le workspace CTB (ou dans une vue OS `:ro`).
 */

const usage = `Usage:
  ctb ws connect <ws://...|wss://...> [--token-env <VAR>] [--scopes <list>] [--after <id>] [--project <name>] [--reconnect-max-ms <ms>]
  ctb ws attach <project> --url <http://...> [--token <token> | --token-env <VAR>] --dir <dir> [--state <S>] [--read-only] [--once] [--poll-ms <ms>]
  ctb ws detach --dir <dir>
  ctb ws sh <project> --url <http://...> [--token <token> | --token-env <VAR>] [--state <S>] [--cwd <dir>] [--timeout-ms <ms>] [--json] -- <shell command>
  ctb ws scope <project> --url <http://...> [--token <token> | --token-env <VAR>] [--add <path> ...] [--remove <path> ...] [--tx <id>] [<paths...>]
  ctb ws sync <project> --url <http://...> [--token <token> | --token-env <VAR>] [--remote <name>] [--source-branch <branch>] [--branch <local>]`;

function resolveMissionToken(tokenOpt: string | undefined, tokenEnvOpt: string | undefined): string {
  if (tokenOpt?.trim()) return tokenOpt.trim();
  const envName = tokenEnvOpt?.trim() || 'CTB_MISSION_TOKEN';
  const fromEnv = process.env[envName]?.trim();
  if (fromEnv) return fromEnv;
  throw new BenchError(`Mission token required: pass --token <token>, --token-env <VAR>, or set ${envName}.`);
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
  if (!/^wss?:\/\//.test(url)) throw new BenchError(`Expected WebSocket URL (ws:// or wss://): ${url}.`);

  const settings = apiSettings();
  const tokenEnv = values['token-env'] ?? settings.uplink.tokenEnv;
  const token = tokenEnv ? (process.env[tokenEnv]?.trim() || null) : null;
  if (tokenEnv && !token) throw new BenchError(`Missing or empty environment variable: ${tokenEnv}.`);

  let chosenScopes = settings.uplink.scopes;
  if (values.scopes !== undefined) {
    const rawParts = values.scopes.split(',').map((s) => s.trim()).filter(Boolean);
    const bad = rawParts.filter((s) => !(validScopes as readonly string[]).includes(s));
    if (bad.length) throw new BenchError(`Unknown scopes: ${bad.join(', ')}. Allowed scopes: ${validScopes.join(', ')}.`);
    chosenScopes = parseScopesList(values.scopes);
  }

  let after: number | null = null;
  if (values.after !== undefined) {
    const n = Number(values.after);
    if (!Number.isSafeInteger(n) || n < 0) throw new BenchError('--after must be a non-negative integer.');
    after = n;
  }

  let reconnectMaxMs = settings.uplink.reconnectMaxMs;
  if (values['reconnect-max-ms'] !== undefined) {
    const n = Number(values['reconnect-max-ms']);
    if (!Number.isSafeInteger(n) || n < 50) throw new BenchError('--reconnect-max-ms must be an integer >= 50.');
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
  console.log(`JSON-RPC 2.0 WebSocket uplink to ${url} (scopes: ${chosenScopes.join(', ') || 'none'})`);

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
    throw new BenchError('Usage: ctb ws attach <project> --url <http://...> [--token <token> | --token-env <VAR>] --dir <dir> [--state <S>] [--read-only] [--once] [--poll-ms <ms>]');
  }
  const token = resolveMissionToken(values.token, values['token-env']);
  let pollMs: number | undefined;
  if (values['poll-ms'] !== undefined) {
    const n = Number(values['poll-ms']);
    if (!Number.isSafeInteger(n) || n < 25) throw new BenchError('--poll-ms must be an integer >= 25.');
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
      console.error(`[sync:${direction}] ${count} file(s) -> state ${state.slice(0, 12)}`);
    },
    onError: (err) => {
      console.error(`[sync:error] ${err.message}`);
    },
  });

  console.log(
    `Attached workspace ${handle.project} at ${handle.dir} (${handle.readOnly ? 'read-only OS :ro' : 'bidirectional sync'}, role ${handle.role}, state ${handle.state.slice(0, 12)}, ${handle.fileCount} file(s))`,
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
    throw new BenchError('Usage: ctb ws sh <project> --url <http://...> [--token <token> | --token-env <VAR>] [--state <S>] [--cwd <dir>] [--timeout-ms <ms>] [--json] -- <shell command>');
  }

  const token = resolveMissionToken(values.token, values['token-env']);
  let timeoutMs: number | undefined;
  if (values['timeout-ms'] !== undefined) {
    const n = Number(values['timeout-ms']);
    if (!Number.isSafeInteger(n) || n < 100) throw new BenchError('--timeout-ms must be an integer >= 100.');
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

async function runScope(args: string[]) {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      url: { type: 'string' },
      token: { type: 'string' },
      'token-env': { type: 'string' },
      add: { type: 'string', multiple: true },
      remove: { type: 'string', multiple: true },
      tx: { type: 'string' },
      json: { type: 'boolean' },
      help: { type: 'boolean' },
    },
  });
  if (values.help) return console.log(usage);
  const [project, ...extraAdd] = positionals;
  const scope = [...(values.add ?? []), ...extraAdd];
  const remove = values.remove ?? [];
  if (!project || !values.url || (!scope.length && !remove.length)) {
    throw new BenchError('Usage: ctb ws scope <project> --url <http://...> [--token <token>] [--add <path> ...] [--remove <path> ...] [<paths...>]');
  }
  const token = resolveMissionToken(values.token, values['token-env']);
  const tx = values.tx !== undefined ? Number(values.tx) : undefined;
  const result = await updateRemoteScope({ project, url: values.url, token, scope, remove, tx });
  if (values.json) console.log(JSON.stringify(result, null, 2));
  else console.log(`Scope updated on ${project}: ${(result.declaredScope as string[] | undefined)?.join(', ') || '(unrestricted)'}`);
}

async function runSync(args: string[]) {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      url: { type: 'string' },
      token: { type: 'string' },
      'token-env': { type: 'string' },
      remote: { type: 'string' },
      'source-branch': { type: 'string' },
      branch: { type: 'string' },
      json: { type: 'boolean' },
      help: { type: 'boolean' },
    },
  });
  if (values.help) return console.log(usage);
  const [project] = positionals;
  if (!project || !values.url) {
    throw new BenchError('Usage: ctb ws sync <project> --url <http://...> [--token <token>] [--remote <name>] [--source-branch <branch>] [--branch <local>]');
  }
  const token = resolveMissionToken(values.token, values['token-env']);
  const result = await syncRemoteBranch({
    project,
    url: values.url,
    token,
    remote: values.remote,
    sourceBranch: values['source-branch'],
    branch: values.branch,
  });
  if (values.json) console.log(JSON.stringify(result, null, 2));
  else console.log(`Workspace ${project} synced (${result.branch}@${String(result.commit).slice(0, 12)}, state ${String(result.state).slice(0, 12)}, updated: ${result.updated ? 'yes' : 'no'})`);
}

async function runDetach(args: string[]) {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      dir: { type: 'string' },
      help: { type: 'boolean' },
    },
  });
  if (values.help) return console.log(usage);
  const rawDir = values.dir || positionals[0];
  if (!rawDir?.trim()) throw new BenchError('Usage: ctb ws detach --dir <dir>');
  const resolved = path.resolve(rawDir);
  if (resolved === '/' || resolved === path.parse(resolved).root) {
    throw new BenchError(`Refused to remove root path: ${resolved}`);
  }
  removeReadOnlyDir(resolved);
  console.log(`Detached and cleaned mirror directory: ${resolved}`);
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
  if (sub === 'detach') return runDetach(subArgs);
  if (sub === 'sh') return runSh(subArgs);
  if (sub === 'scope') return runScope(subArgs);
  if (sub === 'sync') return runSync(subArgs);
  throw new BenchError(usage);
}

main().catch((error) => {
  console.error(error instanceof BenchError ? error.message : `Error: ${(error as Error).message}`);
  process.exit(1);
});
