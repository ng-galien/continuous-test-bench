import fs from 'node:fs';
import path from 'node:path';
import { schemasDir } from './schemas.ts';
import { settingVersions } from './versions.ts';

/** Amorçage des fichiers d'un projet neuf : contrat, règles et invariants conformes ; un fichier présent est gardé. */

export type InitOptions = { name?: string; port?: number; schemas?: string };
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

export function initProject(dir: string, options: InitOptions = {}): InitLine[] {
  const abs = path.resolve(dir);
  const name = options.name ?? nameOf(abs);
  if (!slug.test(name)) throw new Error(`Nom de projet invalide : ${name || '(vide)'} ; minuscules, chiffres et tirets (--name).`);
  const port = options.port ?? 4460;
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`Port invalide : ${port}.`);
  const benchDir = path.join(abs, 'bench');
  const ref = (file: string) => path.relative(benchDir, path.join(options.schemas ?? schemasDir, file)).split(path.sep).join('/');
  const files: Record<string, unknown> = {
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
