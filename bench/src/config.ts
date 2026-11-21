import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseDisplayConfig, type DisplayConfig } from './display/config.ts';

export const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const dataDir = path.join(root, '.data');
export const pgDir = path.join(dataDir, 'pg');
export const runDir = path.join(root, '.run');

export const ports = {
  pg: Number(process.env.CTB_PG_PORT || 5470),
  mcp: Number(process.env.CTB_MCP_PORT || 4470),
  otlp: Number(process.env.CTB_OTLP_PORT || 4471),
  screen: Number(process.env.CTB_SCREEN_PORT || 4472),
};

export type SourceDir = {
  dir: string;
  side: 'server' | 'browser';
  extensions?: string[];
  exclude?: string[];
  urlPrefix?: string;
};

export type Contract = {
  name: string;
  baseUrl: string;
  health: string;
  start: { cwd: string; command: string[]; env: Record<string, string> };
  database: string;
  traces: { protocol: string; propagation: string };
  coverage: { server?: { adapter: string; address: string }; browser?: { adapter: string } };
  sources: SourceDir[];
  rules: string;
  invariants: string;
  /** Configuration d'affichage du projet, à côté du contrat ; sans elle, l'affichage n'est pas mesuré. */
  display?: string;
};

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

export const contractPath = path.resolve(root, process.env.CTB_CONTRACT || 'sample-app/bench/contract.json');

export function loadContract(): Contract {
  return JSON.parse(fs.readFileSync(contractPath, 'utf8'));
}

export function loadRules(contract: Contract): Rules {
  return JSON.parse(fs.readFileSync(path.resolve(path.dirname(contractPath), contract.rules), 'utf8'));
}

export function loadInvariants(contract: Contract): Invariants {
  return JSON.parse(fs.readFileSync(path.resolve(path.dirname(contractPath), contract.invariants), 'utf8'));
}

export const pgEnv = () => ({ PGHOST: pgDir, PGPORT: String(ports.pg), PGUSER: 'bench' });

export const displayPath = (contract: Contract) => (contract.display ? path.resolve(path.dirname(contractPath), contract.display) : null);

/** Configuration d'affichage du projet, relue à chaque appel ; null quand le contrat n'en déclare pas. */
export function loadDisplay(contract: Contract): DisplayConfig | null {
  const file = displayPath(contract);
  return file ? parseDisplayConfig(JSON.parse(fs.readFileSync(file, 'utf8'))) : null;
}
