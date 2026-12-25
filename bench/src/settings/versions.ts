import * as z from 'zod';

/** Version prise en charge de chaque fichier de configuration d'un projet, d'un produit et d'un contrat de finition. */
export const settingVersions = { contract: 1, rules: 1, invariants: 1, display: 1, accounts: 1, product: 1, finish: 1, genre: 1, answers: 1, finishRules: 1, finishGame: 1, states: 1, criteria: 1, doubles: 1 } as const;

export type SettingKind = keyof typeof settingVersions;

/** Faute d'un fichier : le fichier tel qu'affiché, la clé fautive (vide pour le fichier entier) et la raison. */
export type Fault = { file: string; key: string; message: string };

/** Erreur de configuration qui porte le fichier et la clé. */
export class SettingsError extends Error {
  name = 'SettingsError';
  file: string;
  key: string;
  reason: string;
  constructor(file: string, key: string, reason: string) {
    super(`${file}${key ? ` : ${key}` : ''} : ${reason}`);
    this.file = file;
    this.key = key;
    this.reason = reason;
  }
}

/** Champ version d'un fichier : la version prise en charge ; absente, elle vaut cette version quand `required` est faux. */
export function versionField(kind: SettingKind, required: boolean) {
  const v = z.literal(settingVersions[kind], { error: (issue) => versionMessage(kind, issue.input) });
  return required ? v : v.optional();
}

export const versionMessage = (kind: SettingKind, read: unknown) =>
  read === undefined ? `version ${settingVersions[kind]} attendue` : `version ${JSON.stringify(read)} non prise en charge ; version ${settingVersions[kind]} attendue`;

/** Clé $schema : désigne le schéma publié, sans effet sur la lecture. */
export const schemaField = z.string().optional();

const TYPES: Record<string, string> = {
  string: 'texte',
  number: 'nombre',
  int: 'entier',
  boolean: 'booléen',
  object: 'objet',
  array: 'liste',
  record: 'objet',
};

/** Chemin d'une clé : sources[1].dir. */
export function keyOf(path: readonly PropertyKey[]): string {
  return path.reduce<string>((out, p) => (typeof p === 'number' ? `${out}[${p}]` : out ? `${out}.${String(p)}` : String(p)), '');
}

function at(raw: unknown, path: readonly PropertyKey[]): unknown {
  let v: any = raw;
  for (const p of path) v = v && typeof v === 'object' ? v[p as any] : undefined;
  return v;
}

/** Fautes d'une validation zod, une par clé, en français. */
export function zodFaults(file: string, raw: unknown, error: z.ZodError): Fault[] {
  const out: Fault[] = [];
  for (const issue of error.issues) {
    const key = keyOf(issue.path);
    if (issue.code === 'unrecognized_keys') {
      for (const k of issue.keys) out.push({ file, key: keyOf([...issue.path, k]), message: 'clé inconnue' });
      continue;
    }
    if (issue.code === 'invalid_type') {
      const missing = at(raw, issue.path) === undefined;
      out.push({ file, key, message: missing ? 'clé obligatoire absente' : `${TYPES[issue.expected] ?? issue.expected} attendu` });
      continue;
    }
    if (issue.code === 'too_small' && issue.origin === 'array') {
      out.push({ file, key, message: `liste d'au moins ${issue.minimum} élément${Number(issue.minimum) > 1 ? 's' : ''} attendue` });
      continue;
    }
    if (issue.code === 'too_small' && issue.origin === 'string') {
      out.push({ file, key, message: 'texte non vide attendu' });
      continue;
    }
    if (issue.code === 'too_small' || issue.code === 'too_big') {
      out.push({ file, key, message: `${issue.code === 'too_small' ? 'au moins' : 'au plus'} ${issue.code === 'too_small' ? issue.minimum : issue.maximum} attendu` });
      continue;
    }
    if (issue.code === 'invalid_value') {
      out.push({ file, key, message: issue.message.startsWith('version') ? issue.message : `valeur attendue parmi : ${issue.values.map((v) => JSON.stringify(v)).join(', ')}` });
      continue;
    }
    const english = issue.code === 'invalid_union' || issue.message.startsWith('Invalid');
    out.push({ file, key, message: english ? (issue.code === 'invalid_format' ? 'format invalide' : 'valeur invalide') : issue.message });
  }
  return out;
}

/** Lecture d'un fichier JSON : la valeur, ou la faute nommée (absent, illisible, JSON invalide). */
export function readJson(abs: string, file: string, read: (p: string) => string): { raw: unknown } | { fault: Fault } {
  let text: string;
  try {
    text = read(abs);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    return { fault: { file, key: '', message: code === 'ENOENT' ? 'fichier absent' : `fichier illisible (${code ?? (e as Error).message})` } };
  }
  try {
    return { raw: JSON.parse(text) };
  } catch (e) {
    return { fault: { file, key: '', message: `JSON invalide : ${(e as Error).message}` } };
  }
}
