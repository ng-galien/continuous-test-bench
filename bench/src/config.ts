import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseDisplayConfig, type DisplayConfig } from './display/config.ts';
import {
  BenchConfigError,
  benchVersion,
  findPackageDir,
  loadBenchConfig,
  pathsOf,
  defaultStateDir,
  type BenchConfig,
  type LoadedBenchConfig,
} from './settings/bench-config.ts';

/** Dossier du paquet du banc (le checkout, ou le paquet installé). */
export const packageDir = findPackageDir(path.dirname(fileURLToPath(import.meta.url)));
export const root = packageDir;
export const version = benchVersion(packageDir);

function tryLoad(): { loaded: LoadedBenchConfig; fault: BenchConfigError | null } {
  try {
    return { loaded: loadBenchConfig({ packageDir }), fault: null };
  } catch (error) {
    if (!(error instanceof BenchConfigError)) throw error;
    const stateDir = defaultStateDir(packageDir);
    const config: BenchConfig = {
      listen: '127.0.0.1',
      ports: { pg: 5470, mcp: 4470, otlp: 4471, screen: 4472 },
      stateDir,
      database: { bin: null, maxConnections: 30 },
      limits: { stopTimeoutMs: 10000, startTimeoutMs: 20000, sessionIdleMs: 300000 },
    };
    return { loaded: { config, origins: {}, file: null, packageDir, paths: pathsOf(stateDir) }, fault: error };
  }
}

const { loaded, fault } = tryLoad();

/** Configuration effective du banc ; `configFault` dit la faute qui interdit de démarrer, valeurs par défaut en place. */
export const benchConfig = loaded;
export const configFault = fault;

export const stateDir = loaded.config.stateDir;
export const dataDir = loaded.paths.data;
export const pgDir = loaded.paths.pg;
export const runDir = loaded.paths.run;
export const reportsDir = loaded.paths.reports;
export const listen = loaded.config.listen;
export const limits = loaded.config.limits;
export const ports = { ...loaded.config.ports };

export type SourceDir = {
  dir: string;
  side: 'server' | 'browser';
  extensions?: string[];
  exclude?: string[];
  urlPrefix?: string;
};

/** Contrat tel que le projet l'écrit dans bench/contract.json : chemins relatifs au dossier du projet. */
export type ContractFile = {
  name: string;
  baseUrl: string;
  health: string;
  start: { cwd: string; command: string[]; env: Record<string, string> };
  /** Base de l'application dans la grappe du banc ; aucune sans elle. */
  database?: string;
  traces: { protocol: string; propagation: string };
  coverage: { server?: { adapter: string; address: string }; browser?: { adapter: string } };
  sources: SourceDir[];
  rules: string;
  invariants: string;
  /** Configuration d'affichage du projet ; sans elle, l'affichage n'est pas mesuré. */
  display?: string;
  /** Fichier JSON des secrets du projet, hors dépôt : {"nom": "valeur"}, employés par {{nom}} dans un parcours HTTP. */
  secrets?: string;
  /** Secrets requis au démarrage de la CI, hors des fichiers Hurl. */
  ciSecrets?: string[];
  /** Fichier JSON des comptes du projet : {"nom": façon d'obtenir la session} ; valeurs secrètes écrites {{nom}}. */
  accounts?: string;
};

/**
 * Contrat résolu : `dir` est le dossier du projet ; `start.cwd`, `rules`, `invariants` et `display` sont absolus ; le
 * `dir` de chaque source est un chemin enregistré, préfixé par le nom du projet (sample-app/public).
 */
export type Contract = ContractFile & { dir: string; file: string };

export type Tolerance = { ratio: number; absolute: number };

export type Rules = {
  version: number;
  volatile: { name: string; description?: string; pattern: string; measures: string[] }[];
  budgets: { requests: Tolerance; latencyMs: Tolerance; pageHeight: Tolerance };
};

export type Invariants = {
  version: number;
  consoleErrors: { max: number };
  failedRequests: { minStatus: number };
  requestsPerStep: { max: number };
  latencyPerStepMs: { max: number };
};

/** Fichier du contrat dans le dossier d'un projet. */
export const contractFileOf = (dir: string) => path.join(dir, 'bench', 'contract.json');

const projectName = /^[a-z0-9][a-z0-9-]*$/;

/** Lit et résout le contrat d'un projet depuis son dossier. */
export function loadProject(dir: string): Contract {
  const abs = path.resolve(dir);
  const file = contractFileOf(abs);
  if (!fs.existsSync(file)) throw new Error(`Aucun contrat dans ${abs} : bench/contract.json attendu.`);
  const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as ContractFile;
  if (!projectName.test(raw.name ?? '')) throw new Error(`Nom de projet invalide dans ${file} : minuscules, chiffres et tirets.`);
  const inside = (p: string) => {
    const rel = path.posix.normalize(String(p).split(path.sep).join('/'));
    if (rel.startsWith('..') || path.isAbsolute(rel)) throw new Error(`Chemin hors du dossier du projet dans ${file} : ${p}.`);
    return rel === '.' ? '' : rel.replace(/\/$/, '');
  };
  return {
    ...raw,
    dir: abs,
    file,
    start: { ...raw.start, cwd: path.join(abs, inside(raw.start.cwd)) },
    sources: raw.sources.map((s) => ({ ...s, dir: [raw.name, inside(s.dir)].filter(Boolean).join('/') })),
    rules: path.join(abs, inside(raw.rules)),
    invariants: path.join(abs, inside(raw.invariants)),
    ...(raw.display ? { display: path.join(abs, inside(raw.display)) } : {}),
    ...(raw.secrets ? { secrets: path.join(abs, inside(raw.secrets)) } : {}),
    ...(raw.accounts ? { accounts: path.join(abs, inside(raw.accounts)) } : {}),
  };
}

/** Fichier sur disque d'un chemin enregistré : le nom du projet en tête, puis le chemin dans son dossier. */
export function fileOf(contract: Pick<Contract, 'name' | 'dir'>, rel: string): string {
  if (rel === contract.name) return contract.dir;
  return path.join(contract.dir, rel.startsWith(contract.name + '/') ? rel.slice(contract.name.length + 1) : rel);
}

/** Chemin enregistré d'un fichier du projet ; null hors de son dossier. */
export function relOf(contract: Pick<Contract, 'name' | 'dir'>, abs: string): string | null {
  const rel = path.relative(contract.dir, abs).split(path.sep).join('/');
  if (rel.startsWith('..') || path.isAbsolute(rel)) return null;
  return rel ? `${contract.name}/${rel}` : contract.name;
}

export function loadRules(contract: Contract): Rules {
  return JSON.parse(fs.readFileSync(contract.rules, 'utf8'));
}

export function loadInvariants(contract: Contract): Invariants {
  return JSON.parse(fs.readFileSync(contract.invariants, 'utf8'));
}

export const pgEnv = () => ({ PGHOST: pgDir, PGPORT: String(ports.pg), PGUSER: 'bench' });

/** Configuration d'affichage du projet, relue à chaque appel ; null quand le contrat n'en déclare pas. */
export function loadDisplay(contract: Contract): DisplayConfig | null {
  return contract.display ? parseDisplayConfig(JSON.parse(fs.readFileSync(contract.display, 'utf8'))) : null;
}

/** Journal et processus de l'application d'un projet, sous .run/. */
export const appRunName = (project: string) => `app-${project}`;
export const appLogOf = (project: string) => path.join(runDir, `${appRunName(project)}.log`);
