import fs from 'node:fs';
import path from 'node:path';
import { schemasDir } from './schemas.ts';
import { pageDelayDefaultMs } from './site.ts';
import { settingVersions } from './versions.ts';

/** Amorçage des fichiers d'un projet neuf : contrat, règles, invariants, et affichage d'un site externe ; un fichier présent est gardé. */

/** `url` : adresse d'un site public externe, inscrit sans commande, ni base, ni sources. */
export type InitOptions = { name?: string; port?: number; url?: string; schemas?: string };
export type InitLine = { file: string; state: 'créé' | 'gardé' };

const slug = /^[a-z0-9][a-z0-9-]*$/;

/** Nom de projet tiré d'un dossier : minuscules, chiffres et tirets. */
export const nameOf = (dir: string) =>
  path
    .basename(path.resolve(dir))
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '');

type Files = Record<string, unknown>;
type SchemaRef = (file: string) => string;

function appFiles(name: string, port: number, ref: SchemaRef): Files {
  return {
    'contract.json': {
      $schema: ref('contract.schema.json'),
      version: settingVersions.contract,
      name,
      baseUrl: `http://127.0.0.1:${port}`,
      health: '/health',
      start: { cwd: '.', command: ['node', 'server.js'], env: { APP_PORT: String(port), OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: '${OTLP_TRACES_ENDPOINT}' } },
      traces: { protocol: 'otlp-http-json', propagation: 'w3c-traceparent' },
      coverage: {},
      sources: [{ dir: '.', side: 'server', exclude: ['bench', 'package.json', 'package-lock.json', '**/*.test.ts', '**/*.test.tsx', '**/*.spec.ts', '**/__tests__/**'] }],
      rules: 'bench/rules.json',
      invariants: 'bench/invariants.json',
    },
    'rules.json': {
      $schema: ref('rules.schema.json'),
      version: settingVersions.rules,
      volatile: [],
      budgets: { requests: { ratio: 0.5, absolute: 2 }, latencyMs: { ratio: 3, absolute: 2500 }, pageHeight: { ratio: 0.25, absolute: 40 } },
    },
    'invariants.json': {
      $schema: ref('invariants.schema.json'),
      version: settingVersions.invariants,
      consoleErrors: { max: 0 },
      failedRequests: { minStatus: 500 },
      requestsPerStep: { max: 40 },
      latencyPerStepMs: { max: 8000 },
    },
  };
}

function siteUrl(address: string): URL {
  const url = URL.canParse(address) ? new URL(address) : null;
  if (!url || !/^https?:$/.test(url.protocol)) throw new Error(`Adresse de site invalide : ${address} ; https://… attendu (--url).`);
  return url;
}

/** Fichiers d'un site public externe : lu par son adresse, sans commande, ni base, ni sources. */
const siteFiles = (name: string, url: URL, ref: SchemaRef): Files => ({
  'contract.json': {
    $schema: ref('contract.schema.json'),
    version: settingVersions.contract,
    name,
    baseUrl: url.origin,
    health: '/robots.txt',
    site: { pages: [url.pathname + url.search], pageDelayMs: pageDelayDefaultMs },
    coverage: {},
    sources: [],
    rules: 'bench/rules.json',
    invariants: 'bench/invariants.json',
    display: 'bench/display.json',
  },
  'rules.json': {
    $schema: ref('rules.schema.json'),
    version: settingVersions.rules,
    volatile: [],
    budgets: { requests: { ratio: 0.5, absolute: 20 }, latencyMs: { ratio: 3, absolute: 8000 }, pageHeight: { ratio: 0.25, absolute: 80 } },
  },
  'invariants.json': {
    $schema: ref('invariants.schema.json'),
    version: settingVersions.invariants,
    consoleErrors: { max: 0 },
    failedRequests: { minStatus: 400 },
    requestsPerStep: { max: 500 },
    latencyPerStepMs: { max: 30000 },
  },
  'display.json': { $schema: ref('display.schema.json'), version: settingVersions.display, widths: [320, 390, 568, 768, 844, 1024, 1440], heights: { touch: 844, pointer: 900, at: { 568: 320, 844: 390 } }, touchBelow: 1024 },
});

/** Produit du projet : un parcours s'inscrit dans une de ses unités. */
const productFile = (name: string, ref: SchemaRef) => ({
  $schema: ref('product.schema.json'),
  version: settingVersions.product,
  name,
  projects: [name],
  units: [{ name: 'parcours', label: 'Parcours', ci: false }],
});

export function initProject(dir: string, options: InitOptions = {}): InitLine[] {
  const abs = path.resolve(dir);
  const name = options.name ?? nameOf(abs);
  if (!slug.test(name)) throw new Error(`Nom de projet invalide : ${name || '(vide)'} ; minuscules, chiffres et tirets (--name).`);
  const port = options.port ?? 4460;
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`Port invalide : ${port}.`);
  const benchDir = path.join(abs, 'bench');
  const ref = (file: string) => path.relative(benchDir, path.join(options.schemas ?? schemasDir, file)).split(path.sep).join('/');
  const files: Files = options.url === undefined ? appFiles(name, port, ref) : siteFiles(name, siteUrl(options.url), ref);
  files['product.json'] = productFile(name, ref);
  fs.mkdirSync(benchDir, { recursive: true });
  return Object.entries(files).map(([file, body]) => {
    const target = path.join(benchDir, file);
    const shown = `${path.basename(abs)}/bench/${file}`;
    try {
      fs.writeFileSync(target, JSON.stringify(body, null, 2) + '\n', { flag: 'wx' });
      return { file: shown, state: 'créé' as const };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'EEXIST') return { file: shown, state: 'gardé' as const };
      throw e;
    }
  });
}
