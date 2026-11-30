import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** Configuration effective du banc. */
export type BenchConfig = {
  listen: string;
  ports: { pg: number; mcp: number; otlp: number; screen: number };
  stateDir: string;
  database: { bin: string | null; maxConnections: number };
  limits: { stopTimeoutMs: number; startTimeoutMs: number; sessionIdleMs: number };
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

/**
 * Adresse où les serveurs du banc écoutent réellement, et que visent ses clients. Le serveur MCP, le récepteur OTLP et
 * l'écran écoutent sur 127.0.0.1 tant qu'ils ne prennent pas `listen` en paramètre.
 */
export const servedHost = '127.0.0.1';

const loopbackExpected =
  "adresse de boucle locale : 127.0.0.0/8 ou ::1 ; un banc joignable hors de la machine attend la décision du propriétaire";

/** Vrai pour une adresse IPv4 de 127.0.0.0/8 ou pour ::1. */
export function isLoopback(address: string): boolean {
  if (address === '::1') return true;
  const parts = address.split('.');
  return parts.length === 4 && parts[0] === '127' && parts.every((p) => /^\d{1,3}$/.test(p) && Number(p) <= 255);
}

type Kind = 'port' | 'ms' | 'connections' | 'listen' | 'dir';

type KeySpec = { key: string; env?: string; kind: Kind };

const keys: KeySpec[] = [
  { key: 'listen', env: 'CTB_LISTEN', kind: 'listen' },
  { key: 'ports.pg', env: 'CTB_PG_PORT', kind: 'port' },
  { key: 'ports.mcp', env: 'CTB_MCP_PORT', kind: 'port' },
  { key: 'ports.otlp', env: 'CTB_OTLP_PORT', kind: 'port' },
  { key: 'ports.screen', env: 'CTB_SCREEN_PORT', kind: 'port' },
  { key: 'stateDir', env: 'CTB_STATE_DIR', kind: 'dir' },
  { key: 'database.bin', env: 'CTB_PG_BIN', kind: 'dir' },
  { key: 'database.maxConnections', kind: 'connections' },
  { key: 'limits.stopTimeoutMs', env: 'CTB_STOP_TIMEOUT_MS', kind: 'ms' },
  { key: 'limits.startTimeoutMs', env: 'CTB_START_TIMEOUT_MS', kind: 'ms' },
  { key: 'limits.sessionIdleMs', env: 'CTB_SESSION_IDLE_MS', kind: 'ms' },
];

/** Clés admises dans le fichier, avec la variable qui l'emporte sur chacune. */
export const benchConfigKeys = keys.map(({ key, env }) => ({ key, env: env ?? null }));

const expectedOf: Record<Kind, string> = {
  port: 'entier de 1 à 65535',
  ms: 'entier positif de millisecondes',
  connections: 'entier de 5 à 10000',
  listen: loopbackExpected,
  dir: 'chemin de dossier non vide',
};

/** Valeur vérifiée d'une clé ; `fromText` pour une variable d'environnement. */
function check(spec: KeySpec, value: unknown, source: string, fromText: boolean): string | number {
  const fail = () => {
    throw new BenchConfigError(source, spec.key, value, expectedOf[spec.kind]);
  };
  if (spec.kind === 'listen' || spec.kind === 'dir') {
    if (typeof value !== 'string' || !value.trim()) fail();
    const text = (value as string).trim();
    if (spec.kind === 'listen' && !isLoopback(text)) fail();
    return text;
  }
  const n = fromText ? (/^\d+$/.test(String(value).trim()) ? Number(value) : NaN) : value;
  if (typeof n !== 'number' || !Number.isInteger(n)) fail();
  const num = n as number;
  if (spec.kind === 'port' && !(num >= 1 && num <= 65535)) fail();
  if (spec.kind === 'ms' && !(num >= 1)) fail();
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

const defaults = (stateDir: string): Record<string, string | number | null> => ({
  listen: '127.0.0.1',
  'ports.pg': 5470,
  'ports.mcp': 4470,
  'ports.otlp': 4471,
  'ports.screen': 4472,
  stateDir,
  'database.bin': null,
  'database.maxConnections': 30,
  'limits.stopTimeoutMs': 10000,
  'limits.startTimeoutMs': 20000,
  'limits.sessionIdleMs': 300000,
});

/** Clés plates d'un objet de fichier : {"ports": {"mcp": 1}} donne ports.mcp. */
function flatten(raw: Record<string, unknown>, file: string): Map<string, unknown> {
  const out = new Map<string, unknown>();
  const known = new Set(keys.map((k) => k.key));
  const groups = new Set(keys.filter((k) => k.key.includes('.')).map((k) => k.key.split('.')[0]));
  const admitted = keys.map((k) => k.key).join(', ');
  for (const [name, value] of Object.entries(raw)) {
    if (groups.has(name)) {
      if (!value || typeof value !== 'object' || Array.isArray(value)) throw new BenchConfigError(file, name, value, `objet aux clés ${admitted}`);
      for (const [sub, v] of Object.entries(value as Record<string, unknown>)) {
        const key = `${name}.${sub}`;
        if (!known.has(key)) throw new BenchConfigError(file, key, v, `une clé parmi ${admitted}`);
        out.set(key, v);
      }
    } else if (known.has(name)) out.set(name, value);
    else throw new BenchConfigError(file, name, value, `une clé parmi ${admitted}`);
  }
  return out;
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
  const values = defaults(fallbackState);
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

  const portKeys = ['ports.pg', 'ports.mcp', 'ports.otlp', 'ports.screen'];
  for (const [i, a] of portKeys.entries()) {
    for (const b of portKeys.slice(i + 1)) {
      if (values[a] === values[b]) throw new BenchConfigError(origins[b], b, values[b], `port différent de ${a}`);
    }
  }

  const config: BenchConfig = {
    listen: values.listen as string,
    ports: { pg: values['ports.pg'] as number, mcp: values['ports.mcp'] as number, otlp: values['ports.otlp'] as number, screen: values['ports.screen'] as number },
    stateDir: values.stateDir as string,
    database: { bin: values['database.bin'] as string | null, maxConnections: values['database.maxConnections'] as number },
    limits: {
      stopTimeoutMs: values['limits.stopTimeoutMs'] as number,
      startTimeoutMs: values['limits.startTimeoutMs'] as number,
      sessionIdleMs: values['limits.sessionIdleMs'] as number,
    },
  };
  return { config, origins, file: read, packageDir, paths: pathsOf(config.stateDir) };
}

/** Valeurs plates de la configuration, dans l'ordre des clés. */
export function flatConfig(config: BenchConfig): Record<string, string | number | null> {
  return {
    listen: config.listen,
    'ports.pg': config.ports.pg,
    'ports.mcp': config.ports.mcp,
    'ports.otlp': config.ports.otlp,
    'ports.screen': config.ports.screen,
    stateDir: config.stateDir,
    'database.bin': config.database.bin,
    'database.maxConnections': config.database.maxConnections,
    'limits.stopTimeoutMs': config.limits.stopTimeoutMs,
    'limits.startTimeoutMs': config.limits.startTimeoutMs,
    'limits.sessionIdleMs': config.limits.sessionIdleMs,
  };
}

/** Lignes « clé valeur origine » de la configuration effective. */
export function describeConfig(loaded: LoadedBenchConfig): string[] {
  const flat = flatConfig(loaded.config);
  const width = Math.max(...Object.keys(flat).map((k) => k.length));
  return Object.entries(flat).map(([k, v]) => `${k.padEnd(width)}  ${v === null ? '(aucune)' : String(v)}  ${loaded.origins[k]}`);
}

/** Version du paquet du banc. */
export function benchVersion(packageDir: string): string {
  return JSON.parse(fs.readFileSync(path.join(packageDir, 'package.json'), 'utf8')).version;
}
