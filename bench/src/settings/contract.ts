import fs from 'node:fs';
import path from 'node:path';
import * as z from 'zod';
import { siteFaults, siteSchema } from './site.ts';
import { readJson, schemaField, versionField, zodFaults, type Fault } from './versions.ts';

/** Contrat d'un projet, bench/contract.json : chemins relatifs au dossier du projet. */

export const contractFileName = 'bench/contract.json';

const slug = z.string().regex(/^[a-z0-9][a-z0-9-]*$/, { error: 'minuscules, chiffres et tirets' });
export const secretName = z.string().regex(/^[a-zA-Z_][a-zA-Z0-9_]*$/, { error: 'nom de secret : lettres, chiffres et _' });
const relPath = z.string().min(1);
const strings = z.array(z.string().min(1));

/** Raison du refus d'une entrée `exclude` ; null quand elle est admise. */
export function excludeFault(entry: string): string | null {
  if (entry.startsWith('/') || entry.includes('\\')) return `chemin relatif au dossier de la source attendu : ${entry}`;
  if (entry.split('/').some((part) => part === '..' || part === '.' || part === '')) return `segment vide, . ou .. interdit : ${entry}`;
  let depth = 0;
  for (const ch of entry) {
    if (ch === '[') depth++;
    else if (ch === ']') depth--;
    if (depth < 0 || depth > 1) return `crochets déséquilibrés : ${entry}`;
  }
  if (depth !== 0) return `crochets déséquilibrés : ${entry}`;
  if (/[^/]\*\*|\*\*[^/]/.test(entry)) return `** forme un segment entier (**/ ou /**) : ${entry}`;
  return null;
}

const excludeEntry = z
  .string()
  .min(1)
  .superRefine((entry, ctx) => {
    const fault = excludeFault(entry);
    if (fault) ctx.addIssue({ code: 'custom', message: fault });
  })
  .describe('Chemin exact, préfixe de dossier, ou motif glob relatif au dossier de la source (**/*.test.ts, **/__tests__/**)');

const source = z.strictObject({
  dir: relPath,
  side: z.enum(['server', 'browser']),
  extensions: strings.optional(),
  exclude: z.array(excludeEntry).optional(),
  urlPrefix: z.string().optional(),
});

/** Bornes des durées qu'un projet se donne : sous les 60 s sans pas terminé qui coupent un rejeu. */
export const maxWaitMs = 50000;
export const maxStepBudgetMs = 55000;

export const contractSchema = z
  .strictObject({
    $schema: schemaField,
    version: versionField('contract', false),
    name: slug,
    label: z.string().trim().min(1).max(40).optional().describe("Libellé du projet à l'écran de suivi ; son nom par défaut"),
    baseUrl: z.string().regex(/^https?:\/\/[^/\s]+$/, { error: 'adresse http(s)://hôte:port sans chemin attendue' }),
    health: z.string().regex(/^\/\S*$/, { error: 'chemin commençant par / attendu' }),
    /** Page d'entrée de l'application, que l'écran ouvre : chemin sous baseUrl. */
    home: z.string().regex(/^\/\S*$/, { error: 'chemin commençant par / attendu' }).optional(),
    start: z
      .strictObject({
        cwd: relPath,
        command: z.array(z.string().min(1)).min(1),
        env: z.record(z.string(), z.string()),
        state: z
          .enum(['process'])
          .optional()
          .describe("process : l'état de l'application vit dans son processus ; un rejeu coupé sans remise en état complète la fait relancer à la relance du banc"),
      })
      .optional(),
    database: slug.optional(),
    site: siteSchema.optional(),
    traces: z.strictObject({
      protocol: z.string().min(1),
      propagation: z.string().min(1),
      serviceName: z.string().min(1).optional(),
      origins: z
        .array(z.string().regex(/^https?:\/\/[^/\s]+$/, { error: 'origine http(s)://hôte:port sans chemin attendue' }))
        .optional()
        .describe('Autres origines de l\'application (API, service) qui reçoivent traceparent, en plus de baseUrl'),
    }).optional().describe("Traces de l'application ; facultatif pour un site externe seulement"),
    coverage: z.strictObject({
      server: z.strictObject({ adapter: z.string().min(1), address: z.string().regex(/^[^\s:]+:\d+$/, { error: 'hôte:port attendu' }) }).optional(),
      browser: z.strictObject({ adapter: z.string().min(1) }).optional(),
    }),
    sources: z.array(source).describe('Dossiers de sources ; vide pour un site externe seulement'),
    browser: z
      .strictObject({
        initScripts: z
          .array(z.string().regex(/\.js$/, { error: 'fichier JavaScript .js attendu' }))
          .describe('Scripts du projet installés dans chaque page avant ses propres scripts (addInitScript), chemins relatifs au dossier du projet')
          .optional(),
        gpu: z
          .boolean()
          .optional()
          .describe('Pages dessinées sur la carte graphique (WebGPU, WebGL matériel), sans son ; d’office pour un site externe ; ailleurs false par défaut : WebGL 2 logiciel, sans WebGPU'),
        clock: z
          .enum(['stepped'])
          .optional()
          .describe("stepped : le temps de la page n'avance que pendant les pas, par images de durée fixe ; elle est immobile pendant la mesure d'affichage et entre les pas"),
        doubles: relPath.optional().describe('Réponses doublées, que nomme un pas { "double": "<nom>" } pour la suite de son seul parcours'),
        states: relPath.optional().describe('États déclarés, que nomme un pas { "state": "<nom>" }'),
      })
      .optional(),
    steps: z
      .strictObject({
        waitMs: z.number().int().min(1000).max(maxWaitMs).optional().describe("Plafond d'une attente (wait) et d'une mise en état (state), en ms ; celui du banc moins 3 s par défaut"),
        budgetMs: z
          .number()
          .int()
          .min(1000)
          .max(maxStepBudgetMs)
          .optional()
          .describe("Durée admise d'un pas qui laisse passer le temps (wait, hold, state), en ms ; les autres gardent latencyPerStepMs des invariants"),
      })
      .optional(),
    rules: relPath,
    invariants: relPath,
    display: relPath.optional(),
    criteria: relPath.optional().describe('Critères qualitatifs au regard desquels le produit est jugé'),
    finish: relPath.optional().describe('Fiche ou contrat de finition du produit (ctb finish), relatif au dossier du projet ; il peut se trouver ailleurs dans le dépôt'),
    secrets: relPath.optional(),
    ciSecrets: z.array(secretName).optional(),
    accounts: relPath.optional(),
  })
  .meta({ title: "Contrat d'un projet du banc", description: 'bench/contract.json' });

export type ContractSettings = z.infer<typeof contractSchema>;

/** Vrai lorsque l'application cible est gérée hors de CTB (aucun bloc `start`). */
export function isExternalTarget(c: Pick<ContractSettings, 'start'>): boolean {
  return c.start === undefined;
}

/** Nom de service OTLP d'un projet : `traces.serviceName`, sinon `start.env.OTEL_SERVICE_NAME`, sinon `name`. */
export function otelServiceName(c: Pick<ContractSettings, 'name' | 'traces' | 'start'>): string {
  return c.traces?.serviceName || c.start?.env.OTEL_SERVICE_NAME || c.name;
}

/** Noms que le banc fournit aux gabarits ${NOM} de start.env. */
export const benchTemplateNames = ['PGHOST', 'PGPORT', 'PGUSER', 'CTB_PG_PORT', 'OTLP_TRACES_ENDPOINT'] as const;

/** Port d'un projet, avec la clé du contrat qui le porte et l'hôte normalisé (loopback par défaut). */
export type PortUse = { port: number; host?: string; role: 'application' | 'inspecteur'; key: string };

/** Chemin dans le dossier du projet ; null s'il en sort. */
export function insideProject(dir: string, rel: string): string | null {
  const norm = path.posix.normalize(rel.split(path.sep).join('/'));
  if (norm.startsWith('..') || path.isAbsolute(norm)) return null;
  return path.join(dir, norm);
}

function normalizePortHost(raw: string | null | undefined): string {
  const h = (raw ?? '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!h || h === 'localhost' || h === '::1' || h === '0.0.0.0' || h.startsWith('127.')) return 'loopback';
  return h;
}

const hostPortOf = (url: string): { host: string; port: number } | null => {
  try {
    const u = new URL(url);
    return {
      host: normalizePortHost(u.hostname),
      port: Number(u.port || (u.protocol === 'https:' ? 443 : 80)),
    };
  } catch {
    return null;
  }
};

const addressHostPort = (address: string): { host: string; port: number } => {
  const idx = address.lastIndexOf(':');
  return {
    host: normalizePortHost(idx > 0 ? address.slice(0, idx) : 'loopback'),
    port: Number(address.slice(idx + 1)),
  };
};

/** Ports que déclare un contrat : baseUrl, APP_PORT, --inspect=, --inspect-brk=, --inspect-wait= et coverage.server.address ; fautes de concordance. */
export function contractPorts(c: ContractSettings, file: string): { uses: PortUse[]; faults: Fault[] } {
  const uses: PortUse[] = [];
  const faults: Fault[] = [];
  const appEndpoint = hostPortOf(c.baseUrl);
  const app = appEndpoint?.port ?? null;
  if (appEndpoint !== null) uses.push({ port: appEndpoint.port, ...(appEndpoint.host !== 'loopback' ? { host: appEndpoint.host } : {}), role: 'application', key: 'baseUrl' });
  const address = c.coverage.server?.address;
  if (!c.start) {
    if (address) {
      const ep = addressHostPort(address);
      uses.push({ port: ep.port, ...(ep.host !== 'loopback' ? { host: ep.host } : {}), role: 'inspecteur', key: 'coverage.server.address' });
    }
    return { uses, faults };
  }
  const appPort = c.start.env.APP_PORT;
  if (appPort !== undefined && !/\$\{/.test(appPort)) {
    if (!/^\d+$/.test(appPort)) faults.push({ file, key: 'start.env.APP_PORT', message: 'numéro de port attendu' });
    else if (Number(appPort) !== app) faults.push({ file, key: 'start.env.APP_PORT', message: `port ${appPort} différent du port de baseUrl ${app}` });
  }
  let inspect: number | null = null;
  c.start.command.forEach((arg, i) => {
    const m = /^--inspect(?:-brk|-wait)?=(?:[^:\s]+:)?(\d+)$/.exec(arg);
    if (m) {
      inspect = Number(m[1]);
      uses.push({ port: inspect, role: 'inspecteur', key: `start.command[${i}]` });
    }
  });
  if (address) {
    const port = Number(address.slice(address.lastIndexOf(':') + 1));
    if (inspect === null) faults.push({ file, key: 'coverage.server.address', message: `port ${port} sans --inspect=${address} dans start.command` });
    else if (port !== inspect) faults.push({ file, key: 'coverage.server.address', message: `port ${port} différent du port de --inspect ${inspect}` });
  }
  return { uses, faults };
}

/** Un site externe n'a ni processus, ni base, ni comptes, ni sources ; tout autre projet a des sources et des traces. */
function siteContractFaults(c: ContractSettings): { key: string; message: string }[] {
  if (!c.site) {
    return [
      ...(c.sources.length ? [] : [{ key: 'sources', message: 'au moins une source attendue' }]),
      ...(c.traces ? [] : [{ key: 'traces', message: 'clé attendue' }]),
    ];
  }
  const without = [
    ['start', c.start], ['database', c.database], ['accounts', c.accounts], ['secrets', c.secrets], ['coverage.server', c.coverage.server], ['coverage.browser', c.coverage.browser], ['sources', c.sources.length ? c.sources : undefined],
  ] as const;
  return [...without.filter(([, value]) => value !== undefined).map(([key]) => ({ key, message: 'sans objet pour un site externe (clé site)' })), ...siteFaults(c.site)];
}

export type ContractCheck = {
  /** Contrat lu, quand son schéma passe. */
  contract: ContractSettings | null;
  /** Fichier tel qu'affiché : <projet>/bench/contract.json. */
  file: string;
  faults: Fault[];
  ports: PortUse[];
};

/** Vérifie le contrat du dossier d'un projet : schéma, chemins dans le dossier, fichiers nommés présents, gabarits, ports. */
export function checkContract(dir: string, shown = path.basename(dir)): ContractCheck {
  const file = `${shown}/${contractFileName}`;
  const read = readJson(path.join(dir, contractFileName), file, (p) => fs.readFileSync(p, 'utf8'));
  if ('fault' in read) return { contract: null, file, faults: [read.fault], ports: [] };
  const parsed = contractSchema.safeParse(read.raw);
  if (!parsed.success) return { contract: null, file, faults: zodFaults(file, read.raw, parsed.error), ports: [] };
  const c = parsed.data;
  const faults: Fault[] = [];
  const named = (key: string, rel: string, kind: 'dir' | 'file' | 'any') => {
    const abs = insideProject(dir, rel);
    if (!abs) return faults.push({ file, key, message: `chemin hors du dossier du projet : ${rel}` });
    if (kind === 'any') return;
    const stat = fs.statSync(abs, { throwIfNoEntry: false });
    if (!stat) faults.push({ file, key, message: `${kind === 'dir' ? 'dossier' : 'fichier'} absent : ${rel}` });
    else if (kind === 'dir' ? !stat.isDirectory() : !stat.isFile()) faults.push({ file, key, message: `${kind === 'dir' ? 'dossier' : 'fichier'} attendu : ${rel}` });
  };
  faults.push(...siteContractFaults(c).map((fault) => ({ file, ...fault })));
  if (c.start) named('start.cwd', c.start.cwd, 'dir');
  c.sources.forEach((s, i) => named(`sources[${i}].dir`, s.dir, 'dir'));
  named('rules', c.rules, 'file');
  named('invariants', c.invariants, 'file');
  if (c.display) named('display', c.display, 'file');
  if (c.criteria) named('criteria', c.criteria, 'file');
  if (c.finish && !fs.statSync(path.resolve(dir, c.finish), { throwIfNoEntry: false })?.isFile()) faults.push({ file, key: 'finish', message: `fichier absent : ${c.finish}` });
  if (c.accounts) named('accounts', c.accounts, 'file');
  c.browser?.initScripts?.forEach((rel, i) => named(`browser.initScripts[${i}]`, rel, 'file'));
  if (c.browser?.states) named('browser.states', c.browser.states, 'file');
  if (c.browser?.doubles) named('browser.doubles', c.browser.doubles, 'file');
  if (c.site?.checks) named('site.checks', c.site.checks, 'file');
  if (c.secrets) named('secrets', c.secrets, 'any');
  if (c.start) {
    for (const [k, v] of Object.entries(c.start.env)) {
      for (const m of v.matchAll(/\$\{([^}]*)\}/g)) {
        if (!(benchTemplateNames as readonly string[]).includes(m[1])) {
          faults.push({ file, key: `start.env.${k}`, message: `gabarit \${${m[1]}} inconnu ; gabarits du banc : ${benchTemplateNames.join(', ')}` });
        }
      }
    }
  }
  const ports = contractPorts(c, file);
  faults.push(...ports.faults);
  return { contract: c, file, faults, ports: ports.uses };
}
