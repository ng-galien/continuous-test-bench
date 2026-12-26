import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseDisplayConfig, type DisplayConfig } from './display/config.ts';
import {
  BenchConfigError,
  benchVersion,
  defaultBenchConfig,
  findPackageDir,
  loadBenchConfig,
  pathsOf,
  defaultStateDir,
  type LoadedBenchConfig,
} from './settings/bench-config.ts';
import { clockScript } from './page-clock.ts';
import { checkContract } from './settings/contract.ts';
import { invariantsSchema, rulesSchema } from './settings/rules.ts';
import { criteriaSchema, type CriteriaFile } from './settings/criteria.ts';
import type { SiteSettings } from './settings/site.ts';
import { doublesSchema, type DoubledResponse, type DoublesSettings } from './settings/doubles.ts';
import { statesSchema, type StateCall, type StatesSettings } from './settings/states.ts';
import { zodFaults } from './settings/versions.ts';
import { vitalsScript } from './site/vitals.ts';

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
    return { loaded: { config: defaultBenchConfig(stateDir), origins: {}, file: null, packageDir, paths: pathsOf(stateDir) }, fault: error };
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

/** Réglages du moteur, des missions et de l'API, lus de la configuration du banc. */
const c = loaded.config;
export const parallelReplays = () => c.replay.parallel;
export const runTimeoutMs = () => c.replay.runTimeoutMs;
export const stepTimeoutMs = () => c.replay.stepTimeoutMs;
/** Part d'un pas laissée à sa mesure après une attente. */
const stepMeasureMs = 3000;
/** Plafond d'une attente du projet : le sien, sinon celui que laisse le délai d'un pas. */
export const waitLimitMs = (contract: Pick<Contract, 'steps'>) => contract.steps?.waitMs ?? Math.max(100, stepTimeoutMs() - stepMeasureMs);
/** Délai d'un pas du projet : celui du banc, prolongé quand le projet attend plus longtemps. */
export const stepTimeoutOf = (contract: Pick<Contract, 'steps'>) => Math.max(stepTimeoutMs(), (contract.steps?.waitMs ?? 0) + stepMeasureMs);
export const restartWaitMs = () => c.replay.restartWaitMs;
export const sessionRestartWaitMs = () => c.sessions.restartWaitMs;
/** Fois où un pas d'enregistrement sans second effet est rejoué après une indisponibilité brève ; 0 : jamais. */
export const sessionOutageRetries = () => c.sessions.outageRetries;
export const headlessSessions = () => c.sessions.headless;
export const browserQuietMs = () => c.browser.quietMs;
export const browserMinWaitMs = () => c.browser.minWaitMs;
export const actionTimeoutAfterCauseMs = () => c.browser.actionTimeoutAfterCauseMs;
/** Attente bornée de l'écran attendu d'un pas rejoué avant sa comparaison ; 0 la désactive. */
export const browserScreenWaitMs = () => c.browser.screenWaitMs;
/** Plafond de l'attente des animations et transitions de durée finie avant le relevé d'un pas ou d'une largeur. */
export const browserRenderingWaitMs = () => c.browser.renderingWaitMs;
/** Fermeture des sessions sans action depuis ce délai ; 0 la désactive. */
export const sessionCloseIdleMs = () => c.limits.sessionCloseIdleMs;
export const maxAgentSessions = () => c.limits.maxAgentSessions;
export const maxAgentReplays = () => c.limits.maxAgentReplays;
/** Attente maximale d'une place par ctb replay, display-check et baseline ; 0 : refus immédiat. */
export const placeWaitMs = () => c.limits.placeWaitMs;
export const missionRequired = () => c.missions.required;
export const otlpListen = () => c.otlp.listen;
export const apiListen = () => c.api.listen;
export const apiWriterUser = () => c.api.database.writerUser;
export const apiAdminUser = () => c.api.database.adminUser;
export const jobPollMs = () => c.jobs.pollMs;
export const jobConcurrency = () => c.jobs.concurrency;
export const perfSampleMs = () => c.perf.sampleMs;
/** Jours pendant lesquels les traces de tous les rejeux sont gardées. */
export const traceRunDays = () => c.traces.runDays;
/** Attente des spans tardifs d'une trace après la fin de son pas. */
export const traceLateMs = () => c.traces.lateMs;
export const reportPublicUrl = () => c.reports.publicUrl;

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
  /** Libellé du projet à l'écran de suivi ; son nom par défaut. */
  label?: string;
  baseUrl: string;
  health: string;
  home?: string;
  /** Absent lorsque l'application est gérée hors de CTB (cible externe / sidecar). */
  start?: { cwd: string; command: string[]; env?: Record<string, string>; state?: 'process' };
  /** Base de l'application dans la grappe du banc ; aucune sans elle. */
  database?: string;
  /** Site public externe, observé en lecture seule. */
  site?: SiteSettings;
  /** Traces OTLP de l'application ; sans elles, aucune n'est attendue après un pas. */
  traces?: { protocol: string; propagation: string; serviceName?: string; origins?: string[] };
  coverage: { server?: { adapter: string; address: string }; browser?: { adapter: string } };
  sources: SourceDir[];
  /**
   * `initScripts` : scripts installés dans chaque page avant les siens ; chemins relatifs au dossier du projet, gardés
   * tels quels. `gpu` : pages dessinées sur la carte graphique.
   */
  browser?: { initScripts?: string[]; gpu?: boolean; clock?: 'stepped'; states?: string; doubles?: string };
  steps?: { waitMs?: number; budgetMs?: number };
  rules: string;
  invariants: string;
  /** Configuration d'affichage du projet ; sans elle, l'affichage n'est pas mesuré. */
  display?: string;
  /** Critères qualitatifs du projet ; sans eux, aucun jugement ne s'enregistre. */
  criteria?: string;
  /** Fiche ou contrat de finition du produit, que joue ctb finish ; son rapport, rangé à côté, se lit à l'écran. */
  finish?: string;
  /** Fichier JSON des secrets du projet, hors dépôt : {"nom": "valeur"}, employés par {{nom}} dans un parcours HTTP. */
  secrets?: string;
  /** Secrets requis au démarrage de la CI, hors des fichiers Hurl. */
  ciSecrets?: string[];
  /** Fichier JSON des comptes du projet : {"nom": façon d'obtenir la session} ; valeurs secrètes écrites {{nom}}. */
  accounts?: string;
};

/**
 * Contrat résolu : `dir` est le dossier du projet ; `start.cwd`, `rules`, `invariants`, `display`, `criteria` et `finish` sont absolus ; le
 * `dir` de chaque source est un chemin enregistré, préfixé par le nom du projet (sample-app/public).
 */
export type Contract = ContractFile & { dir: string; file: string };

export type Tolerance = { ratio: number; absolute: number };

export type Rules = {
  version: number;
  volatile: { name: string; description?: string; pattern: string; measures: string[]; whole?: boolean }[];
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
  const checked = checkContract(abs);
  if (checked.faults.length) throw new Error(`Contrat fautif : ${checked.faults.map(faultText).join(' ; ')}.`);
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
    ...(raw.start ? { start: { ...raw.start, cwd: path.join(abs, inside(raw.start.cwd)) } } : {}),
    sources: raw.sources.map((s) => ({ ...s, dir: [raw.name, inside(s.dir)].filter(Boolean).join('/') })),
    rules: path.join(abs, inside(raw.rules)),
    invariants: path.join(abs, inside(raw.invariants)),
    ...(raw.display ? { display: path.join(abs, inside(raw.display)) } : {}),
    ...(raw.criteria ? { criteria: path.join(abs, inside(raw.criteria)) } : {}),
    ...(raw.finish ? { finish: path.resolve(abs, raw.finish) } : {}),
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

const faultText = (f: { file: string; key: string; message: string }) => `${f.file} : ${f.key ? `${f.key} : ` : ''}${f.message}`;

/** Fichier JSON d'un projet validé par son schéma ; une faute nomme le fichier, la clé et la raison. */
function validated<T>(contract: Contract, abs: string, shape: { safeParse(v: unknown): { success: true; data: unknown } | { success: false; error: any } }, what: string): T {
  const shown = `${path.basename(contract.dir)}/${path.relative(contract.dir, abs).split(path.sep).join('/')}`;
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(abs, 'utf8'));
  } catch (e) {
    throw new Error(`${what} : ${shown} : ${(e as Error).message}.`);
  }
  const parsed = shape.safeParse(raw);
  if (!parsed.success) throw new Error(`${what} : ${zodFaults(shown, raw, parsed.error).map(faultText).join(' ; ')}.`);
  return raw as T;
}

export function loadRules(contract: Contract): Rules {
  return validated<Rules>(contract, contract.rules, rulesSchema, 'Règles fautives');
}

function safeMtime(file: string): number {
  try {
    return fs.statSync(file).mtimeMs;
  } catch {
    return -1;
  }
}

/** Chargeur de règles avec rechargement automatique quand le mtimeMs de bench/rules.json change sur disque. */
export function createRulesLoader(contract: Contract): () => Rules {
  let cached = loadRules(contract);
  let cachedMtime = safeMtime(contract.rules);
  return () => {
    const mtime = safeMtime(contract.rules);
    if (mtime !== cachedMtime) {
      try {
        cached = loadRules(contract);
        cachedMtime = mtime;
      } catch {
        // Fichier temporairement invalide pendant une édition : conserver la dernière version valide.
      }
    }
    return cached;
  };
}

export function loadInvariants(contract: Contract): Invariants {
  return validated<Invariants>(contract, contract.invariants, invariantsSchema, 'Invariants fautifs');
}

export const isExternalDatabase = () => Boolean(benchConfig.config.database.host);

export function databasePassword(): string | undefined {
  const envName = benchConfig.config.database.passwordEnv || 'CTB_PG_PASSWORD';
  const raw = process.env[envName];
  return raw !== undefined && raw !== '' ? raw : undefined;
}

export function databaseConnection(user?: string): {
  host: string;
  port: number;
  user: string;
  database: string;
  password?: string;
  ssl?: { rejectUnauthorized: boolean };
} {
  const db = benchConfig.config.database;
  if (db.host) {
    const password = databasePassword();
    return {
      host: db.host,
      port: ports.pg,
      user: db.user,
      database: db.name,
      ...(password !== undefined ? { password } : {}),
      ...(db.ssl ? { ssl: { rejectUnauthorized: false } } : {}),
    };
  }
  return { host: pgDir, port: ports.pg, user: user ?? 'bench', database: 'bench' };
}

export const pgEnv = (): Record<string, string> => {
  const db = benchConfig.config.database;
  if (db.host) {
    return { PGHOST: db.host, PGPORT: String(ports.pg), PGUSER: db.user, PGDATABASE: db.name };
  }
  return { PGHOST: pgDir, PGPORT: String(ports.pg), PGUSER: 'bench' };
};

/** Configuration d'affichage du projet, relue à chaque appel ; null quand le contrat n'en déclare pas. */
/** Chemins enregistrés (préfixés du nom du projet) des scripts initiaux du navigateur. */
export const initScriptPaths = (contract: Pick<Contract, 'name' | 'browser'>): string[] =>
  (contract.browser?.initScripts ?? []).map((rel) => `${contract.name}/${path.posix.normalize(rel)}`);

/** Textes des scripts initiaux du navigateur, lus à chaque ouverture de contexte. */
export function initScriptsOf(contract: Pick<Contract, 'dir' | 'browser' | 'site'>): string[] {
  const declared = (contract.browser?.initScripts ?? []).map((rel) => fs.readFileSync(path.join(contract.dir, rel), 'utf8'));
  return contract.site ? [vitalsScript, ...declared] : declared;
}

/** Scripts posés dans les pages pilotées : l'horloge tenue par le banc (`browser.clock`), puis les scripts initiaux du projet. */
export const pageScriptsOf = (contract: Pick<Contract, 'dir' | 'browser'>): string[] => [
  ...(contract.browser?.clock === 'stepped' ? [clockScript] : []),
  ...initScriptsOf(contract),
];

/** Vrai quand les pages du projet se dessinent sur la carte graphique (`browser.gpu` du contrat). */
export const drawsOnGpu = (contract: Pick<Contract, 'browser' | 'site'>): boolean => contract.browser?.gpu ?? contract.site !== undefined;

/** Réponses d'un jeu déclaré dans `browser.doubles` ; un nom inconnu est refusé avec la liste des jeux. */
export function doubledResponses(contract: Contract, name: string): DoubledResponse[] {
  const rel = contract.browser?.doubles;
  if (!rel) throw new Error(`réponses « ${name} » : le contrat ne déclare aucune réponse doublée (browser.doubles)`);
  const { doubles } = validated<DoublesSettings>(contract, path.join(contract.dir, rel), doublesSchema, 'Réponses doublées fautives');
  const double = doubles[name];
  if (!double) throw new Error(`réponses « ${name} » non déclarées ; jeux de ${rel} : ${Object.keys(doubles).join(', ') || 'aucun'}`);
  return double.responses;
}

/** Appels d'un état déclaré du projet, relus à chaque pas ; un nom inconnu est refusé avec les noms du fichier. */
export function stateCalls(contract: Contract, name: string): StateCall[] {
  const rel = contract.browser?.states;
  if (!rel) throw new Error(`état « ${name} » : le contrat ne déclare aucun état (browser.states)`);
  const { states } = validated<StatesSettings>(contract, path.join(contract.dir, rel), statesSchema, 'États fautifs');
  const state = states[name];
  if (!state) throw new Error(`état « ${name} » non déclaré ; états de ${rel} : ${Object.keys(states).join(', ') || 'aucun'}`);
  return state.calls;
}

/** Critères qualitatifs du projet, relus à chaque appel ; null quand le contrat n'en déclare pas. */
export function loadCriteria(contract: Contract): CriteriaFile | null {
  return contract.criteria ? validated<CriteriaFile>(contract, contract.criteria, criteriaSchema, 'Critères fautifs') : null;
}

export function loadDisplay(contract: Contract): DisplayConfig | null {
  return contract.display ? parseDisplayConfig(JSON.parse(fs.readFileSync(contract.display, 'utf8'))) : null;
}

/** Journal et processus de l'application d'un projet, sous .run/. */
export const appRunName = (project: string) => `app-${project}`;
export const appLogOf = (project: string) => path.join(runDir, `${appRunName(project)}.log`);
