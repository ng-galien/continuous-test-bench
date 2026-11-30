import fs from 'node:fs';
import path from 'node:path';
import * as z from 'zod';
import { parseAccounts } from '../accounts.ts';
import { ports as benchPortsOf } from '../config.ts';
import { parseDisplayConfig } from '../display/config.ts';
import { loadProductSpec } from '../product-spec.ts';
import { checkContract, insideProject, type PortUse } from './contract.ts';
import { invariantsSchema, rulesSchema } from './rules.ts';
import { hurlCaptures, readSecrets, secretNamesIn, secretsInventory, type SecretsInventory } from './secrets.ts';
import { readJson, SettingsError, zodFaults, type Fault } from './versions.ts';

/** Vérification des fichiers d'un ou plusieurs projets et d'une déclaration de produit, sans le banc ni sa base. */

export type FileVerdict = { file: string; faults: Fault[] };

export type ProjectReport = {
  dir: string;
  name: string | null;
  files: FileVerdict[];
  secrets: (SecretsInventory & { file: string | null }) | null;
  ports: PortUse[];
};

export type ProductReport = FileVerdict & { projects: { name: string; checked: boolean }[] };

export type CheckReport = { ok: boolean; projects: ProjectReport[]; collisions: Fault[]; product: ProductReport | null };

/** Ports du banc, que nul projet n'emploie : base, MCP, OTLP, écran, API d'intégration. */
export function benchPorts(env: NodeJS.ProcessEnv = process.env): Record<string, number> {
  return { ...benchPortsOf, api: Number(env.CTB_API_PORT || 4473) };
}

const read = (p: string) => fs.readFileSync(p, 'utf8');

function zodFile(abs: string, file: string, shape: z.ZodType): FileVerdict {
  const r = readJson(abs, file, read);
  if ('fault' in r) return { file, faults: [r.fault] };
  const parsed = shape.safeParse(r.raw);
  return { file, faults: parsed.success ? [] : zodFaults(file, r.raw, parsed.error) };
}

/** Faute d'un validateur écrit à la main, « clé : raison » ou « raison », rendue avec sa clé. */
function handFault(file: string, message: string): Fault {
  let rest = message.replace(/\.$/, '');
  const keys: string[] = [];
  for (let m = /^([A-Za-z0-9_$.[\]-]+) : (.*)$/s.exec(rest); m; m = /^([A-Za-z0-9_$.[\]-]+) : (.*)$/s.exec(rest)) {
    keys.push(m[1]);
    rest = m[2];
  }
  const unknown = /^clé inconnue ([^ ;]+)/.exec(rest);
  if (unknown) keys.push(unknown[1]);
  return { file, key: keys.join('.'), message: rest };
}

function checkProject(dir: string, env: NodeJS.ProcessEnv): ProjectReport {
  const shown = path.basename(dir);
  const contract = checkContract(dir, shown);
  const files: FileVerdict[] = [{ file: contract.file, faults: contract.faults }];
  const report: ProjectReport = { dir, name: contract.contract?.name ?? null, files, secrets: null, ports: contract.ports };
  const c = contract.contract;
  if (!c) return report;
  const at = (rel: string) => insideProject(dir, rel);
  const shownOf = (rel: string) => `${shown}/${path.posix.normalize(rel)}`;
  for (const [rel, shape] of [[c.rules, rulesSchema], [c.invariants, invariantsSchema]] as const) {
    const abs = at(rel);
    if (abs && fs.existsSync(abs)) files.push(zodFile(abs, shownOf(rel), shape));
  }
  if (c.display && at(c.display) && fs.existsSync(at(c.display)!)) {
    const file = shownOf(c.display);
    const r = readJson(at(c.display)!, file, read);
    if ('fault' in r) files.push({ file, faults: [r.fault] });
    else {
      try {
        parseDisplayConfig(r.raw);
        files.push({ file, faults: [] });
      } catch (e) {
        files.push({ file, faults: [handFault(file, (e as Error).message.replace(/^configuration d'affichage : /, ''))] });
      }
    }
  }
  const expected = new Set<string>(c.ciSecrets ?? []);
  if (c.accounts && at(c.accounts) && fs.existsSync(at(c.accounts)!)) {
    const file = shownOf(c.accounts);
    const r = readJson(at(c.accounts)!, file, read);
    if ('fault' in r) files.push({ file, faults: [r.fault] });
    else {
      try {
        const accounts = parseAccounts(r.raw, dir, file);
        files.push({ file, faults: [] });
        for (const n of secretNamesIn(JSON.stringify(accounts))) expected.add(n);
        for (const a of Object.values(accounts)) {
          if (!a.hurl) continue;
          const text = read(path.join(dir, path.posix.normalize(a.hurl)));
          for (const n of secretNamesIn(text, hurlCaptures(text))) expected.add(n);
        }
      } catch (e) {
        files.push({ file, faults: [handFault(file, (e as Error).message.slice(file.length + 3))] });
      }
    }
  }
  const secretsShown = c.secrets ? shownOf(c.secrets) : `${shown}/bench/contract.json`;
  try {
    const secrets = readSecrets({ dir, secrets: c.secrets, name: shown }, env);
    const inventory = secretsInventory(expected, secrets);
    report.secrets = { ...inventory, file: secrets.file };
    if (c.secrets || inventory.missing.length) {
      files.push({
        file: secretsShown,
        faults: inventory.missing.map((n) => ({ file: secretsShown, key: n, message: `secret manquant, ni dans ${c.secrets ? 'le fichier' : 'un fichier de secrets'} ni dans CTB_SECRET_${n}` })),
      });
    }
  } catch (e) {
    if (!(e instanceof SettingsError)) throw e;
    files.push({ file: secretsShown, faults: [{ file: e.file, key: e.key, message: e.reason }] });
  }
  return report;
}

const ROLE: Record<PortUse['role'], string> = { application: 'application', inspecteur: 'inspecteur' };

/** Collisions : un port employé par deux projets, deux fois par un projet, ou par un projet et le banc. */
function collisions(projects: ProjectReport[], bench: Record<string, number>): Fault[] {
  const out: Fault[] = [];
  const seen = new Map<number, { who: string; key: string; project: string; role: string }>();
  for (const [service, port] of Object.entries(bench)) seen.set(port, { who: `le banc (${service})`, key: service, project: '', role: service });
  for (const p of projects) {
    const file = p.files[0].file;
    for (const use of p.ports) {
      const prev = seen.get(use.port);
      const who = `${p.name ?? path.basename(p.dir)} (${ROLE[use.role]}, ${use.key})`;
      if (prev && !(prev.project === p.dir && prev.role === use.role)) out.push({ file, key: use.key, message: `port ${use.port} aussi employé par ${prev.who}` });
      else if (!prev) seen.set(use.port, { who, key: use.key, project: p.dir, role: use.role });
    }
  }
  return out;
}

function checkProduct(file: string, checked: ProjectReport[]): ProductReport {
  const shown = path.relative(process.cwd(), path.resolve(file)).split(path.sep).join('/') || file;
  const r = readJson(file, shown, read);
  if ('fault' in r) return { file: shown, faults: [r.fault], projects: [] };
  const names = new Set(checked.map((p) => p.name).filter(Boolean));
  try {
    const product = loadProductSpec(file);
    return { file: shown, faults: [], projects: product.projects.map((name) => ({ name, checked: names.has(name) })) };
  } catch (e) {
    if (e instanceof z.ZodError) return { file: shown, faults: zodFaults(shown, r.raw, e), projects: [] };
    return { file: shown, faults: [{ file: shown, key: '', message: (e as Error).message.replace(/\.$/, '') }], projects: [] };
  }
}

/** Vérifie des dossiers de projet et, au besoin, une déclaration de produit. */
export function checkSettings(dirs: string[], options: { product?: string; env?: NodeJS.ProcessEnv } = {}): CheckReport {
  const env = options.env ?? process.env;
  const projects = dirs.map((d) => checkProject(path.resolve(d), env));
  const coll = collisions(projects, benchPorts(env));
  const product = options.product ? checkProduct(options.product, projects) : null;
  const ok = !coll.length && projects.every((p) => p.files.every((f) => !f.faults.length)) && (!product || !product.faults.length);
  return { ok, projects, collisions: coll, product };
}

const faultLine = (f: Fault) => `${f.file} : fautif : ${f.key ? `${f.key} : ` : ''}${f.message}`;

/** Rapport en texte : une ligne par fichier conforme, une ligne par faute. */
export function reportText(report: CheckReport): string {
  const lines: string[] = [];
  for (const p of report.projects) {
    for (const f of p.files) {
      if (!f.faults.length) lines.push(`${f.file} : conforme`);
      else for (const fault of f.faults) lines.push(faultLine(fault));
    }
    if (p.secrets) {
      const s = p.secrets;
      const present = s.present.map((x) => `${x.name} (${x.source})`).join(', ') || 'aucun';
      lines.push(`${p.name ?? path.basename(p.dir)} : secrets attendus : ${s.expected.join(', ') || 'aucun'} ; présents : ${present} ; manquants : ${s.missing.join(', ') || 'aucun'}`);
    }
  }
  for (const c of report.collisions) lines.push(faultLine(c));
  if (!report.collisions.length && report.projects.length) lines.push('ports : aucune collision');
  if (report.product) {
    const pr = report.product;
    if (!pr.faults.length) {
      const projects = pr.projects.map((p) => `${p.name}${p.checked ? '' : ' (non vérifié ici)'}`).join(', ');
      lines.push(`${pr.file} : conforme ; projets : ${projects}`);
    } else for (const fault of pr.faults) lines.push(faultLine(fault));
  }
  return lines.join('\n') + '\n';
}
