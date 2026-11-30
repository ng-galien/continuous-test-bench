import fs from 'node:fs';
import path from 'node:path';
import { SettingsError } from './versions.ts';

/**
 * Secrets d'un projet, lus d'une seule façon : le fichier que nomme `secrets` dans son contrat ({"nom": "valeur"}),
 * puis les variables d'environnement CTB_SECRET_<nom>. Un secret présent aux deux endroits prend la valeur de
 * l'environnement. Un fichier nommé absent n'apporte aucun secret ; illisible ou invalide, il lève SettingsError.
 */

export const secretEnvPrefix = 'CTB_SECRET_';

/** Variables d'un compte fournies par le banc, jamais des secrets. */
const accountVariables = new Set(['account_token', 'account_cookie']);

export type SecretSource = 'fichier' | 'environnement';

export type ProjectSecrets = {
  values: Record<string, string>;
  /** Origine de chaque secret retenu. */
  sources: Record<string, SecretSource>;
  /** Fichier des secrets tel qu'affiché ; null quand le contrat n'en nomme pas. */
  file: string | null;
  /** Le fichier nommé existe. */
  filePresent: boolean;
};

/** Projet tel que le lisent les secrets : son dossier et le chemin `secrets` du contrat, relatif ou absolu. */
export type SecretsHolder = { dir: string; secrets?: string; name?: string };

/** Lit les secrets d'un projet ; seule lecture du fichier des secrets et de CTB_SECRET_<nom>. */
export function readSecrets(project: SecretsHolder, env: NodeJS.ProcessEnv = process.env): ProjectSecrets {
  const values: Record<string, string> = {};
  const sources: Record<string, SecretSource> = {};
  let file: string | null = null;
  let filePresent = false;
  if (project.secrets) {
    const abs = path.isAbsolute(project.secrets) ? project.secrets : path.join(project.dir, project.secrets);
    file = `${project.name ?? path.basename(project.dir)}/${path.relative(project.dir, abs).split(path.sep).join('/')}`;
    let text: string | null = null;
    try {
      text = fs.readFileSync(abs, 'utf8');
      filePresent = true;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT') throw new SettingsError(file, '', `fichier illisible (${code ?? (e as Error).message})`);
    }
    if (text !== null) {
      let raw: unknown;
      try {
        raw = JSON.parse(text);
      } catch (e) {
        throw new SettingsError(file, '', `JSON invalide : ${(e as Error).message}`);
      }
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new SettingsError(file, '', 'objet {"nom": "valeur"} attendu');
      for (const [name, value] of Object.entries(raw as Record<string, unknown>)) {
        if (typeof value !== 'string') throw new SettingsError(file, name, 'texte attendu');
        values[name] = value;
        sources[name] = 'fichier';
      }
    }
  }
  for (const [key, value] of Object.entries(env)) {
    if (key.startsWith(secretEnvPrefix) && value) {
      const name = key.slice(secretEnvPrefix.length);
      values[name] = value;
      sources[name] = 'environnement';
    }
  }
  return { values, sources, file, filePresent };
}

/** Noms {{nom}} d'un texte, hors variables de compte et noms exclus. */
export function secretNamesIn(text: string, exclude: Set<string> = new Set()): string[] {
  const out = new Set<string>();
  for (const m of text.matchAll(/\{\{\s*([A-Za-z0-9_]+)\s*\}\}/g)) if (!accountVariables.has(m[1]) && !exclude.has(m[1])) out.add(m[1]);
  return [...out];
}

/** Noms capturés par la section [Captures] d'un texte Hurl : des variables, pas des secrets. */
export function hurlCaptures(text: string): Set<string> {
  const out = new Set<string>();
  let inCaptures = false;
  for (const line of text.split('\n')) {
    const t = line.trim();
    if (/^\[[A-Za-z]+\]$/.test(t)) inCaptures = t === '[Captures]';
    else if (/^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s/.test(t) || /^HTTP\b/.test(t)) inCaptures = false;
    else if (inCaptures) {
      const m = /^([A-Za-z_][A-Za-z0-9_-]*)\s*:/.exec(t);
      if (m) out.add(m[1]);
    }
  }
  return out;
}

export type SecretsInventory = { expected: string[]; present: { name: string; source: SecretSource }[]; missing: string[] };

/** Secrets attendus, présents et manquants, par nom seulement. */
export function secretsInventory(expected: Iterable<string>, secrets: ProjectSecrets): SecretsInventory {
  const exp = [...new Set(expected)].sort();
  return {
    expected: exp,
    present: Object.keys(secrets.values).sort().map((name) => ({ name, source: secrets.sources[name] })),
    missing: exp.filter((n) => !(n in secrets.values)),
  };
}
