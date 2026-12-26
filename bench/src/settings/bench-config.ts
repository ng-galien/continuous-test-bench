import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** Configuration effective du banc. */
export type BenchConfig = {
  listen: string;
  ports: { pg: number; mcp: number; otlp: number; screen: number; api: number };
  stateDir: string;
  database: { bin: string | null; maxConnections: number; host: string | null; user: string; name: string; passwordEnv: string | null; ssl: boolean };
  limits: {
    stopTimeoutMs: number;
    startTimeoutMs: number;
    sessionIdleMs: number;
    sessionCloseIdleMs: number;
    maxAgentSessions: number;
    maxAgentReplays: number;
    placeWaitMs: number;
  };
  missions: { required: boolean };
  replay: { parallel: number; runTimeoutMs: number; stepTimeoutMs: number; restartWaitMs: number };
  sessions: { restartWaitMs: number; outageRetries: number; headless: boolean };
  browser: { quietMs: number; minWaitMs: number; actionTimeoutAfterCauseMs: number; screenWaitMs: number; renderingWaitMs: number };
  otlp: { listen: string };
  api: {
    listen: string;
    pollMs: number;
    database: { host: string; port: number; user: string; name: string; writerUser: string; adminUser: string };
    uplink: { url: string | null; tokenEnv: string | null; scopes: string; reconnectMaxMs: number };
  };
  jobs: { pollMs: number; concurrency: number };
  perf: { sampleMs: number };
  traces: { runDays: number; lateMs: number };
  reports: { publicUrl: string };
};

/** Dossiers tirés du dossier d'état. */
export type BenchPaths = { data: string; pg: string; run: string; reports: string };

/** Configuration lue : valeurs, origine de chaque clé, fichier lu, dossier du paquet. */
export type LoadedBenchConfig = {
  config: BenchConfig;
  origins: Record<string, string>;
  file: string | null;
  packageDir: string;
  paths: BenchPaths;
};

/** Faute de configuration : la source (fichier ou variable), la clé, la valeur lue et la valeur admise. */
export class BenchConfigError extends Error {
  name = 'BenchConfigError';
  source: string;
  key: string;
  value: unknown;
  expected: string;
  constructor(source: string, key: string, value: unknown, expected: string) {
    super(`Configuration du banc fautive : ${source}, clé ${key}, valeur ${JSON.stringify(value)} ; admis : ${expected}.`);
    this.source = source;
    this.key = key;
    this.value = value;
    this.expected = expected;
  }
}

/** Adresse par défaut de `listen`. Les serveurs du banc écoutent sur `listen` ; ses clients la visent. */
export const servedHost = '127.0.0.1';

const loopbackExpected =
  "adresse de boucle locale : 127.0.0.0/8 ou ::1 ; un banc joignable hors de la machine attend la décision du propriétaire";

/** Vrai pour une adresse IPv4 de 127.0.0.0/8 ou pour ::1. */
export function isLoopback(address: string): boolean {
  if (address === '::1') return true;
  const parts = address.split('.');
  return parts.length === 4 && parts[0] === '127' && parts.every((p) => /^\d{1,3}$/.test(p) && Number(p) <= 255);
}

/** Hôte d'une adresse dans une URL : entre crochets pour IPv6. */
export const urlHost = (address: string) => (address.includes(':') ? `[${address}]` : address);

type Kind = 'port' | 'ms' | 'ms0' | 'ms50' | 'count' | 'count0' | 'connections' | 'listen' | 'host' | 'text' | 'wsUrl' | 'scopes' | 'dir' | 'bool';

type Value = string | number | boolean | null;

/** Clé de la configuration : sa variable, sa sorte et sa valeur par défaut (null : tirée d'une autre valeur). */
type KeySpec = { key: string; env?: string; kind: Kind; def: Value };

const keys: KeySpec[] = [
  { key: 'listen', env: 'CTB_LISTEN', kind: 'listen', def: '127.0.0.1' },
  { key: 'ports.pg', env: 'CTB_PG_PORT', kind: 'port', def: 5470 },
  { key: 'ports.mcp', env: 'CTB_MCP_PORT', kind: 'port', def: 4470 },
  { key: 'ports.otlp', env: 'CTB_OTLP_PORT', kind: 'port', def: 4471 },
  { key: 'ports.screen', env: 'CTB_SCREEN_PORT', kind: 'port', def: 4472 },
  { key: 'ports.api', env: 'CTB_API_PORT', kind: 'port', def: 4473 },
  { key: 'stateDir', env: 'CTB_STATE_DIR', kind: 'dir', def: null },
  { key: 'database.bin', env: 'CTB_PG_BIN', kind: 'dir', def: null },
  { key: 'database.maxConnections', kind: 'connections', def: 60 },
  { key: 'database.host', env: 'CTB_PG_HOST', kind: 'host', def: null },
  { key: 'database.user', env: 'CTB_PG_USER', kind: 'text', def: 'bench' },
  { key: 'database.name', env: 'CTB_PG_DATABASE', kind: 'text', def: 'bench' },
  { key: 'database.passwordEnv', env: 'CTB_PG_PASSWORD_ENV', kind: 'text', def: null },
  { key: 'database.ssl', env: 'CTB_PG_SSL', kind: 'bool', def: false },
  { key: 'limits.stopTimeoutMs', env: 'CTB_STOP_TIMEOUT_MS', kind: 'ms', def: 10000 },
  { key: 'limits.startTimeoutMs', env: 'CTB_START_TIMEOUT_MS', kind: 'ms', def: 20000 },
  { key: 'limits.sessionIdleMs', env: 'CTB_SESSION_IDLE_MS', kind: 'ms', def: 300000 },
  { key: 'limits.sessionCloseIdleMs', env: 'CTB_SESSION_CLOSE_IDLE_MS', kind: 'ms0', def: 300000 },
  { key: 'limits.maxAgentSessions', env: 'CTB_MAX_AGENT_SESSIONS', kind: 'count0', def: 8 },
  { key: 'limits.maxAgentReplays', env: 'CTB_MAX_AGENT_REPLAYS', kind: 'count0', def: 6 },
  { key: 'limits.placeWaitMs', env: 'CTB_PLACE_WAIT_MS', kind: 'ms0', def: 600000 },
  { key: 'missions.required', env: 'CTB_MISSION_REQUIRED', kind: 'bool', def: false },
  { key: 'replay.parallel', env: 'CTB_PARALLEL_REPLAYS', kind: 'count', def: 4 },
  { key: 'replay.runTimeoutMs', env: 'CTB_RUN_TIMEOUT_MS', kind: 'ms', def: 60000 },
  { key: 'replay.stepTimeoutMs', env: 'CTB_STEP_TIMEOUT_MS', kind: 'ms', def: 20000 },
  { key: 'replay.restartWaitMs', env: 'CTB_RESTART_WAIT_MS', kind: 'ms', def: 60000 },
  { key: 'sessions.restartWaitMs', env: 'CTB_SESSION_RESTART_WAIT_MS', kind: 'ms', def: 15000 },
  { key: 'sessions.outageRetries', env: 'CTB_SESSION_OUTAGE_RETRIES', kind: 'count0', def: 2 },
  { key: 'sessions.headless', env: 'CTB_HEADLESS_SESSIONS', kind: 'bool', def: false },
  { key: 'browser.quietMs', env: 'CTB_QUIET_MS', kind: 'ms0', def: 60 },
  { key: 'browser.minWaitMs', env: 'CTB_MIN_WAIT_MS', kind: 'ms0', def: 40 },
  { key: 'browser.actionTimeoutAfterCauseMs', env: 'CTB_ACTION_TIMEOUT_AFTER_CAUSE_MS', kind: 'ms', def: 400 },
  { key: 'browser.screenWaitMs', env: 'CTB_SCREEN_WAIT_MS', kind: 'ms0', def: 5000 },
  { key: 'browser.renderingWaitMs', env: 'CTB_RENDERING_WAIT_MS', kind: 'ms0', def: 2000 },
  { key: 'otlp.listen', env: 'CTB_OTLP_HOST', kind: 'host', def: null },
  { key: 'api.listen', env: 'CTB_API_HOST', kind: 'host', def: '127.0.0.1' },
  { key: 'api.pollMs', env: 'CTB_API_POLL_MS', kind: 'ms', def: 1000 },
  { key: 'api.database.host', env: 'CTB_API_PG_HOST', kind: 'host', def: null },
  { key: 'api.database.port', env: 'CTB_API_PG_PORT', kind: 'port', def: null },
  { key: 'api.database.user', env: 'CTB_API_PG_USER', kind: 'text', def: 'bench_reader' },
  { key: 'api.database.name', env: 'CTB_API_PG_DATABASE', kind: 'text', def: 'bench' },
  { key: 'api.database.writerUser', env: 'CTB_API_PG_WRITER_USER', kind: 'text', def: 'bench' },
  { key: 'api.database.adminUser', env: 'CTB_API_PG_ADMIN_USER', kind: 'text', def: 'bench' },
  { key: 'api.uplink.url', env: 'CTB_UPLINK_URL', kind: 'wsUrl', def: null },
  { key: 'api.uplink.tokenEnv', env: 'CTB_UPLINK_TOKEN_ENV', kind: 'text', def: null },
  { key: 'api.uplink.scopes', env: 'CTB_UPLINK_SCOPES', kind: 'scopes', def: 'bench:read,events:read,sources:read' },
  { key: 'api.uplink.reconnectMaxMs', env: 'CTB_UPLINK_RECONNECT_MAX_MS', kind: 'ms50', def: 30000 },
  { key: 'jobs.pollMs', env: 'CTB_JOB_POLL_MS', kind: 'ms50', def: 1000 },
  { key: 'jobs.concurrency', env: 'CTB_JOB_CONCURRENCY', kind: 'count', def: 2 },
  { key: 'perf.sampleMs', env: 'CTB_PERF_SAMPLE_MS', kind: 'ms0', def: 60000 },
  { key: 'traces.runDays', env: 'CTB_TRACE_RUN_DAYS', kind: 'count0', def: 7 },
  { key: 'traces.lateMs', env: 'CTB_TRACE_LATE_MS', kind: 'ms0', def: 30000 },
  { key: 'reports.publicUrl', env: 'CTB_PUBLIC_URL', kind: 'text', def: null },
];

/** Clés admises dans le fichier, avec la variable qui l'emporte sur chacune. */
export const benchConfigKeys = keys.map(({ key, env }) => ({ key, env: env ?? null }));

const portKeys = keys.filter((k) => k.key.startsWith('ports.')).map((k) => k.key);

const validApiScopes = new Set(['bench:read', 'events:read', 'jobs:run', 'missions:manage', 'sources:read', 'journeys:write']);

const expectedOf: Record<Kind, string> = {
  port: 'entier de 1 à 65535',
  ms: 'entier positif de millisecondes',
  ms0: 'entier de millisecondes, 0 ou plus',
  ms50: 'entier de 50 millisecondes ou plus',
  count: 'entier de 1 ou plus',
  count0: 'entier de 0 ou plus',
  connections: 'entier de 5 à 10000',
  listen: loopbackExpected,
  host: 'adresse ou nom d\'hôte non vide',
  text: 'texte non vide',
  wsUrl: 'adresse WebSocket ws:// ou wss:// valide',
  scopes: 'liste de portées séparées par des virgules parmi bench:read, events:read, jobs:run, missions:manage, sources:read',
  dir: 'chemin de dossier non vide',
  bool: 'true ou false (variable : 1, 0, true ou false)',
};

/** Valeur vérifiée d'une clé ; `fromText` pour une variable d'environnement. */
function check(spec: KeySpec, value: unknown, source: string, fromText: boolean): Value {
  const fail = (): never => {
    throw new BenchConfigError(source, spec.key, value, expectedOf[spec.kind]);
  };
  if (spec.kind === 'bool') {
    if (typeof value === 'boolean' && !fromText) return value;
    if (fromText && typeof value === 'string') {
      const t = value.trim().toLowerCase();
      if (t === '1' || t === 'true') return true;
      if (t === '0' || t === 'false') return false;
    }
    return fail();
  }
  if (spec.kind === 'listen' || spec.kind === 'dir' || spec.kind === 'host' || spec.kind === 'text' || spec.kind === 'wsUrl' || spec.kind === 'scopes') {
    if (typeof value !== 'string' || !value.trim()) fail();
    const text = (value as string).trim();
    if (spec.kind === 'listen' && !isLoopback(text)) fail();
    if (spec.kind === 'wsUrl') {
      try {
        const parsed = new URL(text);
        if (parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') fail();
      } catch {
        fail();
      }
    }
    if (spec.kind === 'scopes') {
      const parts = text.split(',').map((s) => s.trim()).filter(Boolean);
      if (!parts.length || parts.some((s) => !validApiScopes.has(s))) fail();
      return [...new Set(parts)].join(',');
    }
    return text;
  }
  const n = fromText ? (/^\d+$/.test(String(value).trim()) ? Number(value) : NaN) : value;
  if (typeof n !== 'number' || !Number.isInteger(n)) fail();
  const num = n as number;
  if (spec.kind === 'port' && !(num >= 1 && num <= 65535)) fail();
  if ((spec.kind === 'ms' || spec.kind === 'count') && !(num >= 1)) fail();
  if ((spec.kind === 'ms0' || spec.kind === 'count0') && !(num >= 0)) fail();
  if (spec.kind === 'ms50' && !(num >= 50)) fail();
  if (spec.kind === 'connections' && !(num >= 5 && num <= 10000)) fail();
  return num;
}

/** Dossier du paquet : le premier dossier parent dont le package.json porte le nom du banc. */
export function findPackageDir(from: string): string {
  let dir = from;
  for (;;) {
    const file = path.join(dir, 'package.json');
    if (fs.existsSync(file)) {
      try {
        if (JSON.parse(fs.readFileSync(file, 'utf8')).name === 'continuous-test-bench') return dir;
      } catch {}
    }
    const up = path.dirname(dir);
    if (up === dir) throw new Error(`Paquet continuous-test-bench introuvable au-dessus de ${from}.`);
    dir = up;
  }
}

/** Dossier d'état par défaut : la racine d'un checkout Git, sinon le dossier d'état de l'utilisateur. */
export function defaultStateDir(packageDir: string, env: NodeJS.ProcessEnv = process.env): string {
  if (fs.existsSync(path.join(packageDir, '.git'))) return packageDir;
  const base = env.XDG_STATE_HOME?.trim() || path.join(os.homedir(), '.local', 'state');
  return path.join(base, 'continuous-test-bench');
}

export const configFileName = 'ctb.config.json';

export function pathsOf(stateDir: string): BenchPaths {
  const data = path.join(stateDir, '.data');
  return { data, pg: path.join(data, 'pg'), run: path.join(stateDir, '.run'), reports: path.join(stateDir, 'test-results') };
}

/** Clés plates d'un objet de fichier : {"ports": {"mcp": 1}} donne ports.mcp. */
function flatten(raw: Record<string, unknown>, file: string): Map<string, unknown> {
  const out = new Map<string, unknown>();
  const known = new Set(keys.map((k) => k.key));
  const admitted = keys.map((k) => k.key).join(', ');
  const isGroup = (prefix: string) => keys.some((k) => k.key.startsWith(prefix + '.'));
  const walk = (obj: Record<string, unknown>, prefix: string) => {
    for (const [name, value] of Object.entries(obj)) {
      const key = prefix ? `${prefix}.${name}` : name;
      if (known.has(key)) out.set(key, value);
      else if (isGroup(key)) {
        if (!value || typeof value !== 'object' || Array.isArray(value)) throw new BenchConfigError(file, key, value, `objet aux clés ${admitted}`);
        walk(value as Record<string, unknown>, key);
      } else throw new BenchConfigError(file, key, value, `une clé parmi ${admitted}`);
    }
  };
  walk(raw, '');
  return out;
}

/** Objet imbriqué depuis des clés plates. */
function nest(values: Record<string, Value>): BenchConfig {
  const out: Record<string, any> = {};
  for (const [key, value] of Object.entries(values)) {
    const parts = key.split('.');
    let at = out;
    for (const p of parts.slice(0, -1)) at = at[p] ??= {};
    at[parts[parts.length - 1]] = value;
  }
  return out as BenchConfig;
}

/** Valeurs tirées d'une autre : la base de l'API est celle du banc, l'adresse publique est celle de l'écran. */
function derive(values: Record<string, Value>, origins: Record<string, string>) {
  const externalHost = values['database.host'] as string | null;
  if (values['api.database.host'] === null) {
    values['api.database.host'] = externalHost ?? pathsOf(values.stateDir as string).pg;
    origins['api.database.host'] = externalHost ? 'défaut (database.host)' : 'défaut (base du banc)';
  }
  if (values['api.database.port'] === null) {
    values['api.database.port'] = values['ports.pg'];
    origins['api.database.port'] = 'défaut (ports.pg)';
  }
  if (externalHost) {
    if (!origins['api.database.name'] || origins['api.database.name'] === 'défaut') {
      values['api.database.name'] = values['database.name'];
      origins['api.database.name'] = 'défaut (database.name)';
    }
    if (!origins['api.database.user'] || origins['api.database.user'] === 'défaut') {
      values['api.database.user'] = values['database.user'];
      origins['api.database.user'] = 'défaut (database.user)';
    }
    if (!origins['api.database.writerUser'] || origins['api.database.writerUser'] === 'défaut') {
      values['api.database.writerUser'] = values['database.user'];
      origins['api.database.writerUser'] = 'défaut (database.user)';
    }
    if (!origins['api.database.adminUser'] || origins['api.database.adminUser'] === 'défaut') {
      values['api.database.adminUser'] = values['database.user'];
      origins['api.database.adminUser'] = 'défaut (database.user)';
    }
  }
  if (values['otlp.listen'] === null) {
    values['otlp.listen'] = values.listen;
    origins['otlp.listen'] = 'défaut (listen)';
  }
  if (values['reports.publicUrl'] === null) {
    values['reports.publicUrl'] = `http://${urlHost(values.listen as string)}:${values['ports.screen']}/`;
    origins['reports.publicUrl'] = 'défaut (écran sur listen)';
  }
}

/** Configuration aux valeurs par défaut, pour un dossier d'état donné. */
export function defaultBenchConfig(stateDir: string): BenchConfig {
  const values: Record<string, Value> = Object.fromEntries(keys.map((k) => [k.key, k.def]));
  values.stateDir = stateDir;
  derive(values, {});
  return nest(values);
}

/**
 * Lit la configuration du banc : valeurs par défaut, puis fichier (CTB_CONFIG, sinon ctb.config.json du dossier d'état
 * par défaut), puis variables CTB_*. Une valeur vide d'une variable est ignorée. Lève BenchConfigError sur une faute.
 */
export function loadBenchConfig(options: { env?: NodeJS.ProcessEnv; packageDir?: string; cwd?: string } = {}): LoadedBenchConfig {
  const env = options.env ?? process.env;
  const cwd = options.cwd ?? process.cwd();
  const packageDir = options.packageDir ?? findPackageDir(path.dirname(fileURLToPath(import.meta.url)));
  const fallbackState = defaultStateDir(packageDir, env);
  const values: Record<string, Value> = Object.fromEntries(keys.map((k) => [k.key, k.def]));
  values.stateDir = fallbackState;
  const origins: Record<string, string> = Object.fromEntries(keys.map((k) => [k.key, 'défaut']));

  const named = env.CTB_CONFIG?.trim();
  const file = named ? path.resolve(cwd, named) : path.join(fallbackState, configFileName);
  let read: string | null = null;
  if (named && !fs.existsSync(file)) throw new BenchConfigError('variable CTB_CONFIG', 'CTB_CONFIG', named, 'chemin d\'un fichier JSON existant');
  if (fs.existsSync(file)) {
    let raw: unknown;
    try {
      raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (error) {
      throw new BenchConfigError(`fichier ${file}`, '(fichier entier)', (error as Error).message, 'JSON valide');
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new BenchConfigError(`fichier ${file}`, '(fichier entier)', raw, 'objet JSON');
    for (const [key, value] of flatten(raw as Record<string, unknown>, `fichier ${file}`)) {
      const spec = keys.find((k) => k.key === key)!;
      let v = check(spec, value, `fichier ${file}`, false);
      if (spec.kind === 'dir') v = path.resolve(path.dirname(file), v as string);
      values[key] = v;
      origins[key] = `fichier ${file}`;
    }
    read = file;
  }
  for (const spec of keys) {
    const text = spec.env ? env[spec.env] : undefined;
    if (text === undefined || text === '') continue;
    let v = check(spec, text, `variable ${spec.env}`, true);
    if (spec.kind === 'dir') v = path.resolve(cwd, v as string);
    values[spec.key] = v;
    origins[spec.key] = `variable ${spec.env}`;
  }

  for (const [i, a] of portKeys.entries()) {
    for (const b of portKeys.slice(i + 1)) {
      if (values[a] === values[b]) throw new BenchConfigError(origins[b], b, values[b], `port différent de ${a}`);
    }
  }
  derive(values, origins);

  const config = nest(values);
  return { config, origins, file: read, packageDir, paths: pathsOf(config.stateDir) };
}

/** Valeurs plates de la configuration, dans l'ordre des clés. */
export function flatConfig(config: BenchConfig): Record<string, string | number | boolean | null> {
  return Object.fromEntries(
    keys.map(({ key }) => [key, key.split('.').reduce<any>((at, p) => (at === undefined || at === null ? at : at[p]), config) ?? null]),
  );
}

/** Lignes « clé valeur origine » de la configuration effective. */
export function describeConfig(loaded: LoadedBenchConfig): string[] {
  const flat = flatConfig(loaded.config);
  const width = Math.max(...Object.keys(flat).map((k) => k.length));
  return Object.entries(flat).map(([k, v]) => `${k.padEnd(width)}  ${v === null ? '(aucune)' : String(v)}  ${loaded.origins[k] ?? 'défaut'}`);
}

/** Version du paquet du banc. */
export function benchVersion(packageDir: string): string {
  return JSON.parse(fs.readFileSync(path.join(packageDir, 'package.json'), 'utf8')).version;
}
