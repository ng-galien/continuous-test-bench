import fs from 'node:fs';
import path from 'node:path';
import type { Repository } from './repository.ts';

/**
 * Moteur partagé d'évaluation des règles d'exclusion (`.gitignore` + `.git/info/exclude` + invariants de sécurité)
 * pour le workspace POSIX distribué CTB v2.
 *
 * - Pur TypeScript, zéro dépendance externe, zéro binaire `git` requis côté client (`ctb ws attach`).
 * - Agnostique du langage et du stack (Java/Maven `target/`, Gradle `.gradle/`/`build/`, Python `.venv/`/`__pycache__/`,
 *   Rust `target/`, .NET `bin/`/`obj/`, Go, Node `dist/`/`coverage/`, etc.).
 * - Respecte la sémantique Git : commentaires `#`/`\#`, espaces finaux non échappés, négations `!`, dossiers `foo/`,
 *   ancrages `/foo` et `a/b`, globs `*`/`?`/`[...]`/`**`, `.gitignore` imbriqués, priorité `.git/info/exclude` < racine
 *   < sous-dossiers, règle de non-réinclusion sous un dossier parent ignoré, et exemption des fichiers suivis (`trackedPaths`).
 * - Invariants de sécurité toujours exclus : tout segment `.git`, liens symboliques (gérés au parcours), secrets du projet.
 */

export type IgnoreRuleGroup = {
  /** Dossier relatif au projet (`''` pour la racine du projet, `'sub/dir'` pour un `.gitignore` imbriqué). */
  base: string;
  /** Lignes brutes de motifs `.gitignore` (commentaires et lignes vides admis). */
  patterns: string[];
};

type CompiledRule = {
  base: string;
  negated: boolean;
  dirOnly: boolean;
  anchored: boolean;
  regex: RegExp;
};

const regexSpecials = /[.+^${}()|\\]/g;

/** Normalise un chemin relatif en POSIX sans slash initial/final (`a/b/c` ou `''`). */
function normalizeRel(raw: string): string {
  const cleaned = raw.replaceAll('\\', '/').replace(/^\/+/, '').replace(/\/+$/, '');
  if (!cleaned || cleaned === '.') return '';
  return cleaned;
}

/** Retourne vrai si le chemin traverse ou désigne `.git`. */
export function isGitInternalPath(rawPath: string): boolean {
  const norm = normalizeRel(rawPath);
  if (!norm) return false;
  return norm.split('/').some((seg) => seg === '.git');
}

/** Retourne vrai si le chemin est le fichier de secrets du projet ou `bench/secrets.json`. */
export function isSecretWorkspacePath(rawPath: string, secretsRel?: string | null): boolean {
  const norm = normalizeRel(rawPath).toLowerCase();
  if (!norm) return false;
  if (norm === 'bench/secrets.json') return true;
  if (secretsRel) {
    const sec = normalizeRel(secretsRel).toLowerCase();
    if (sec && (norm === sec || norm.startsWith(`${sec}/`))) return true;
  }
  return false;
}

/** Retourne vrai si le chemin désigne un fichier `.gitignore` (racine ou sous-dossier). */
export function isGitignoreFile(rawPath: string): boolean {
  const norm = normalizeRel(rawPath);
  return norm === '.gitignore' || norm.endsWith('/.gitignore');
}

/** Convertit une classe de caractères `[...]` gitignore (avec `[!a-z]` -> `[^a-z]`) en fragment RegExp. */
function compileCharClass(pattern: string, startIndex: number): { regex: string; nextIndex: number } | null {
  let i = startIndex + 1;
  if (i >= pattern.length) return null;
  let out = '[';
  if (pattern[i] === '!' || pattern[i] === '^') {
    out += '^';
    i++;
  }
  let first = true;
  while (i < pattern.length) {
    const ch = pattern[i]!;
    if (ch === ']' && !first) {
      return { regex: `${out}]`, nextIndex: i + 1 };
    }
    first = false;
    if (ch === '\\' && i + 1 < pattern.length) {
      out += `\\${pattern[i + 1]!}`;
      i += 2;
      continue;
    }
    if (ch === '/') return null;
    if (ch === '[') {
      out += '\\[';
    } else {
      out += ch;
    }
    i++;
  }
  return null;
}

/** Convertit un motif glob `.gitignore` (déjà débarrassé de `!`, `/` final et `/` initial) en expression régulière. */
function globToRegExp(glob: string, anchored: boolean): RegExp {
  let out = anchored ? '^' : '(?:^|/)';
  let i = 0;
  while (i < glob.length) {
    const ch = glob[i]!;
    if (ch === '\\' && i + 1 < glob.length) {
      const next = glob[i + 1]!;
      out += next.replace(regexSpecials, '\\$&').replace(/[\[*?]/g, '\\$&');
      i += 2;
      continue;
    }
    if (ch === '*') {
      if (glob[i + 1] === '*') {
        const before = i === 0 || glob[i - 1] === '/';
        const afterSlash = glob[i + 2] === '/';
        const atEnd = i + 2 === glob.length;
        if (before && afterSlash) {
          // `**/` correspond à zéro ou plusieurs dossiers.
          out += '(?:.*/)?';
          i += 3;
          continue;
        }
        if (before && atEnd) {
          out += '.*';
          i += 2;
          continue;
        }
        // `**` intra-segment se comporte comme `.*`.
        out += '.*';
        i += 2;
        continue;
      }
      out += '[^/]*';
      i++;
      continue;
    }
    if (ch === '?') {
      out += '[^/]';
      i++;
      continue;
    }
    if (ch === '[') {
      const cls = compileCharClass(glob, i);
      if (cls) {
        out += cls.regex;
        i = cls.nextIndex;
        continue;
      }
      out += '\\[';
      i++;
      continue;
    }
    out += ch.replace(regexSpecials, '\\$&');
    i++;
  }
  out += '$';
  return new RegExp(out);
}

/** Supprime les espaces finaux non échappés d'une ligne `.gitignore`. */
function trimTrailingUnescapedSpaces(line: string): string {
  let end = line.length;
  while (end > 0 && line[end - 1] === ' ') {
    let backslashes = 0;
    let k = end - 2;
    while (k >= 0 && line[k] === '\\') {
      backslashes++;
      k--;
    }
    if (backslashes % 2 === 1) break;
    end--;
  }
  return line.slice(0, end);
}

/** Compile une ligne `.gitignore` en règle exploitable, ou `null` pour commentaire / ligne vide. */
export function compileIgnoreLine(rawLine: string, baseDir = ''): CompiledRule | null {
  const withoutCr = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
  const trimmed = trimTrailingUnescapedSpaces(withoutCr);
  if (!trimmed) return null;
  if (trimmed.startsWith('#')) return null;

  let body = trimmed;
  let negated = false;
  if (body.startsWith('!')) {
    negated = true;
    body = body.slice(1);
    if (!body) return null;
  } else if (body.startsWith('\\#') || body.startsWith('\\!')) {
    // Préserve le caractère échappé lors de la conversion glob (`\#` / `\!`).
  }

  let dirOnly = false;
  if (body.endsWith('/') && !body.endsWith('\\/')) {
    dirOnly = true;
    body = body.slice(0, -1);
    if (!body) return null;
  }

  let anchored = false;
  if (body.startsWith('/')) {
    anchored = true;
    body = body.slice(1);
    if (!body) return null;
  } else if (body.includes('/')) {
    // Selon gitignore(5), un slash interne (autre qu'un slash final déjà retiré) ancre le motif à `baseDir`.
    anchored = true;
  }

  const base = normalizeRel(baseDir);
  return {
    base,
    negated,
    dirOnly,
    anchored,
    regex: globToRegExp(body, anchored),
  };
}

/** Découpe un contenu `.gitignore` en lignes utiles (sans commentaires ni lignes vides). */
export function extractIgnoreLines(content: string): string[] {
  const lines: string[] = [];
  for (const raw of content.split('\n')) {
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    const trimmed = trimTrailingUnescapedSpaces(line);
    if (!trimmed || trimmed.startsWith('#')) continue;
    lines.push(trimmed);
  }
  return lines;
}

/**
 * Évaluateur de règles d'exclusion symétrique serveur <-> client.
 *
 * Ordre de priorité (identique à Git) :
 * 1. Invariants de sécurité (`.git`, secrets) -> toujours ignorés.
 * 2. Fichiers déjà suivis par Git (`trackedPaths`) -> jamais masqués par `.gitignore` (sauf invariant sécurité).
 * 3. Règles extra (ex. `.git/info/exclude`, `.gitignore` ancêtres d'un monorepo), puis `.gitignore` racine,
 *    puis `.gitignore` des sous-dossiers du plus proche de la racine au plus profond.
 * 4. Pour un chemin `a/b/c`, chaque dossier parent `a`, `a/b` est évalué en amont : si un dossier parent est ignoré,
 *    aucune règle `!` sur un descendant ne peut le ré-inclure (comportement natif Git).
 */
export class WorkspaceIgnore {
  private readonly rules: CompiledRule[];
  private readonly secretsRel: string | null;
  private readonly trackedPaths: ReadonlySet<string>;
  private readonly trackedDirs: ReadonlySet<string>;

  constructor(options: {
    groups?: readonly IgnoreRuleGroup[];
    secretsRel?: string | null;
    trackedPaths?: ReadonlySet<string> | readonly string[];
  } = {}) {
    this.secretsRel = options.secretsRel ? normalizeRel(options.secretsRel) : null;
    const tracked = new Set<string>(
      Array.from(options.trackedPaths ?? [], normalizeRel).filter(Boolean),
    );
    this.trackedPaths = tracked;

    const dirs = new Set<string>();
    for (const p of tracked) {
      const parts = p.split('/');
      let acc = '';
      for (let i = 0; i < parts.length - 1; i++) {
        acc = acc ? `${acc}/${parts[i]!}` : parts[i]!;
        dirs.add(acc);
      }
    }
    this.trackedDirs = dirs;

    const compiled: CompiledRule[] = [];
    for (const group of options.groups ?? []) {
      const base = normalizeRel(group.base);
      for (const pattern of group.patterns) {
        const rule = compileIgnoreLine(pattern, base);
        if (rule) compiled.push(rule);
      }
    }
    this.rules = compiled;
  }

  /** Vrai si le chemin exact fait partie des fichiers suivis par Git. */
  isTracked(rawPath: string): boolean {
    const norm = normalizeRel(rawPath);
    return Boolean(norm && this.trackedPaths.has(norm));
  }

  /** Vrai si au moins un fichier suivi par Git existe sous ce dossier (pour ne jamais couper sa descente). */
  hasTrackedUnder(rawDir: string): boolean {
    const norm = normalizeRel(rawDir);
    if (!norm) return this.trackedPaths.size > 0;
    return this.trackedDirs.has(norm);
  }

  /** Évalue uniquement les règles `.gitignore` sur un chemin exact (sans tester ses ancêtres ni `trackedPaths`). */
  private matchDirect(norm: string, isDir: boolean): boolean {
    let ignored = false;
    for (const rule of this.rules) {
      if (rule.dirOnly && !isDir) continue;
      let target: string;
      if (rule.base === '') {
        target = norm;
      } else {
        if (!norm.startsWith(`${rule.base}/`)) continue;
        target = norm.slice(rule.base.length + 1);
      }
      if (rule.regex.test(target)) {
        ignored = !rule.negated;
      }
    }
    return ignored;
  }

  /**
   * Détermine si `rawPath` correspond aux règles d'exclusion (invariants sécurité + `.gitignore`),
   * en respectant la règle Git des dossiers parents ignorés.
   * Par défaut (`respectTracked: true`), un fichier déjà suivi dans `trackedPaths` n'est jamais ignoré.
   */
  isIgnored(rawPath: string, isDir = false, options: { respectTracked?: boolean } = {}): boolean {
    const norm = normalizeRel(rawPath);
    if (!norm) return false;
    if (isGitInternalPath(norm)) return true;
    if (isSecretWorkspacePath(norm, this.secretsRel)) return true;

    const respectTracked = options.respectTracked ?? true;
    if (respectTracked && !isDir && this.trackedPaths.has(norm)) {
      return false;
    }

    const parts = norm.split('/');
    let ancestor = '';
    for (let i = 0; i < parts.length - 1; i++) {
      ancestor = ancestor ? `${ancestor}/${parts[i]!}` : parts[i]!;
      if (this.matchDirect(ancestor, true)) return true;
    }
    return this.matchDirect(norm, isDir);
  }

  /**
   * Indique si le parcours d'un dossier peut être entièrement court-circuité :
   * oui si le dossier est ignoré ET ne contient aucun fichier déjà suivi par Git.
   */
  shouldSkipDir(rawDir: string): boolean {
    const norm = normalizeRel(rawDir);
    if (!norm) return false;
    if (isGitInternalPath(norm)) return true;
    if (isSecretWorkspacePath(norm, this.secretsRel)) return true;
    if (this.hasTrackedUnder(norm)) return false;
    return this.isIgnored(norm, true, { respectTracked: false });
  }

  /**
   * Filtre rapide pour les événements `fs.watch` :
   * - laisse toujours passer `.gitignore` (pour réagir immédiatement à une édition à chaud) ;
   * - ignore `.git`, secrets et tout chemin dont le fichier ou un dossier parent est ignoré (hors fichiers suivis).
   */
  shouldSkipWatchPath(rawPath: string): boolean {
    const norm = normalizeRel(rawPath);
    if (!norm) return false;
    if (isGitInternalPath(norm)) return true;
    if (isSecretWorkspacePath(norm, this.secretsRel)) return true;
    if (isGitignoreFile(norm)) return false;
    if (this.trackedPaths.has(norm) || this.trackedDirs.has(norm)) return false;

    // Un événement fs.watch ne dit pas toujours si le chemin est un fichier ou un dossier (ou déjà supprimé).
    if (this.isIgnored(norm, false)) return true;
    if (this.matchDirect(norm, true) && !this.hasTrackedUnder(norm)) return true;
    return false;
  }
}

export type LoadWorkspaceIgnoreOptions = {
  secretsRel?: string | null;
  extraRules?: readonly IgnoreRuleGroup[];
  trackedPaths?: ReadonlySet<string> | readonly string[];
  /**
   * Surcharges en mémoire pour les fichiers `.gitignore` en cours d'application dans un lot (`POST /ws/apply`) :
   * - `string` : nouveau contenu du `.gitignore` à ce chemin relatif (`'.gitignore'`, `'sub/.gitignore'`) ;
   * - `null` : `.gitignore` supprimé dans le lot.
   */
  gitignoreOverrides?: ReadonlyMap<string, string | null>;
};

/**
 * Charge l'évaluateur d'exclusion effectif d'un dossier en combinant :
 * 1. `extraRules` (ex. `.git/info/exclude` et `.gitignore` ancêtres relayés par le serveur),
 * 2. les fichiers `.gitignore` du dossier (racine puis sous-dossiers par profondeur croissante, sans descendre dans les dossiers déjà ignorés),
 * 3. `gitignoreOverrides` (pour valider un lot `POST /ws/apply` qui modifie/supprime un `.gitignore` en même temps que d'autres fichiers).
 */
export function loadWorkspaceIgnore(rootDir: string, options: LoadWorkspaceIgnoreOptions = {}): WorkspaceIgnore {
  const secretsRel = options.secretsRel ? normalizeRel(options.secretsRel) : null;
  const overrides = new Map<string, string | null>();
  for (const [k, v] of options.gitignoreOverrides ?? []) {
    overrides.set(normalizeRel(k), v);
  }

  const groups: IgnoreRuleGroup[] = [];
  for (const extra of options.extraRules ?? []) {
    if (extra.patterns.length > 0) {
      groups.push({ base: normalizeRel(extra.base), patterns: [...extra.patterns] });
    }
  }

  const readGitignoreAt = (relDir: string): string[] | null => {
    const relFile = relDir ? `${relDir}/.gitignore` : '.gitignore';
    if (overrides.has(relFile)) {
      const ov = overrides.get(relFile);
      return ov === null || ov === undefined ? null : extractIgnoreLines(ov);
    }
    const abs = path.join(rootDir, relFile);
    try {
      const st = fs.lstatSync(abs);
      if (!st.isFile() || st.isSymbolicLink()) return null;
      return extractIgnoreLines(fs.readFileSync(abs, 'utf8'));
    } catch {
      return null;
    }
  };

  // Parcours en largeur (BFS) pour garantir l'ordre exact Git : racine -> profondeur 1 -> profondeur 2...
  const seenDirs = new Set<string>();
  const queue: string[] = [''];
  seenDirs.add('');

  // Inclut aussi les dossiers mentionnés par une surcharge `.gitignore` (ex. création d'un nouveau sous-dossier + `.gitignore` dans le même lot).
  const overrideDirs = new Set<string>();
  for (const relFile of overrides.keys()) {
    if (!isGitignoreFile(relFile)) continue;
    const dir = relFile === '.gitignore' ? '' : relFile.slice(0, -'/.gitignore'.length);
    if (dir) overrideDirs.add(dir);
  }

  while (queue.length > 0) {
    const relDir = queue.shift()!;
    const lines = readGitignoreAt(relDir);
    if (lines && lines.length > 0) {
      groups.push({ base: relDir, patterns: lines });
    }

    const currentMatcher = new WorkspaceIgnore({ groups, secretsRel, trackedPaths: options.trackedPaths });
    const absDir = relDir ? path.join(rootDir, relDir) : rootDir;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(absDir, { withFileTypes: true });
    } catch {
      continue;
    }
    const subdirs = entries
      .filter((d) => d.isDirectory() && !d.isSymbolicLink() && d.name !== '.git')
      .map((d) => (relDir ? `${relDir}/${d.name}` : d.name))
      .sort((a, b) => a.localeCompare(b));

    for (const childRel of subdirs) {
      if (seenDirs.has(childRel)) continue;
      if (currentMatcher.shouldSkipDir(childRel)) continue;
      seenDirs.add(childRel);
      queue.push(childRel);
    }
  }

  // Applique d'éventuelles surcharges `.gitignore` dans des sous-dossiers non encore créés sur disque.
  const extraOverrideDirs = [...overrideDirs]
    .filter((d) => !seenDirs.has(d))
    .sort((a, b) => a.split('/').length - b.split('/').length || a.localeCompare(b));
  for (const dir of extraOverrideDirs) {
    const lines = readGitignoreAt(dir);
    if (lines && lines.length > 0) {
      groups.push({ base: dir, patterns: lines });
    }
  }

  return new WorkspaceIgnore({ groups, secretsRel, trackedPaths: options.trackedPaths });
}

/**
 * Rebase un motif `.gitignore` d'un dossier ancêtre (à distance `relToProject`, ex. `apps/my-app`)
 * vers la racine du projet (`base: ''`) sans exposer de chemins parents hors du projet.
 * Retourne `null` si le motif ancré ne peut jamais concerner le projet.
 */
export function rebaseAncestorIgnoreLine(rawLine: string, relToProject: string): string | null {
  const prefix = normalizeRel(relToProject);
  const withoutCr = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
  const trimmed = trimTrailingUnescapedSpaces(withoutCr);
  if (!trimmed || trimmed.startsWith('#')) return null;
  if (!prefix) return trimmed;

  let body = trimmed;
  let negated = false;
  if (body.startsWith('!')) {
    negated = true;
    body = body.slice(1);
    if (!body) return null;
  }

  let dirOnly = false;
  if (body.endsWith('/') && !body.endsWith('\\/')) {
    dirOnly = true;
    body = body.slice(0, -1);
    if (!body) return null;
  }

  const hasLeadingSlash = body.startsWith('/');
  const cleanBody = hasLeadingSlash ? body.slice(1) : body;
  if (!cleanBody) return null;

  // Motif non ancré (aucun `/` interne) ou commençant par `**/` : s'applique identiquement sous le projet.
  if (!hasLeadingSlash && !cleanBody.includes('/')) {
    return `${negated ? '!' : ''}${cleanBody}${dirOnly ? '/' : ''}`;
  }
  if (cleanBody.startsWith('**/')) {
    return `${negated ? '!' : ''}${cleanBody}${dirOnly ? '/' : ''}`;
  }

  // Motif ancré à l'ancêtre : on consomme le préfixe segment par segment.
  const prefixSegs = prefix.split('/');
  const patSegs = cleanBody.split('/');

  let i = 0;
  let j = 0;
  while (i < prefixSegs.length && j < patSegs.length) {
    const pSeg = patSegs[j]!;
    if (pSeg === '**') {
      const rest = patSegs.slice(j).join('/');
      return `${negated ? '!' : ''}${rest}${dirOnly ? '/' : ''}`;
    }
    const segRegex = globToRegExp(pSeg, true);
    if (!segRegex.test(prefixSegs[i]!)) {
      return null;
    }
    i++;
    j++;
  }

  // Le motif s'arrête sur un ancêtre ou sur le dossier projet lui-même (ex. `/apps/my-app/`).
  if (j === patSegs.length) {
    return null;
  }

  // Reste des segments sous le projet -> ancré à la racine du projet.
  const rest = patSegs.slice(j).join('/');
  return `${negated ? '!' : ''}/${rest}${dirOnly ? '/' : ''}`;
}

/**
 * Collecte côté serveur les règles d'exclusion qui n'existent pas dans les fichiers `.gitignore` du dossier projet :
 * 1. `.git/info/exclude` (rebasé sur `repo.prefix` le cas échéant) ;
 * 2. les `.gitignore` ancêtres entre `repo.root` et `projectDir` dans un monorepo (rebasés sur `projectDir`) ;
 * 3. optionnellement les `.gitignore` présents sur disque dans `projectDir` (utile pour `snapshotFromState` quand
 *    l'instantané d'état ne contient pas `.gitignore`).
 */
export function collectServerExtraIgnoreRules(
  projectDir: string,
  repo: Pick<Repository, 'root' | 'prefix'> | null,
  options: { includeProjectGitignores?: boolean; secretsRel?: string | null } = {},
): IgnoreRuleGroup[] {
  const groups: IgnoreRuleGroup[] = [];

  if (repo) {
    // 1. `.git/info/exclude` (gère aussi les dépôts où `.git` est un fichier `gitdir: ...`).
    const gitDot = path.join(repo.root, '.git');
    let gitDir: string | null = null;
    try {
      const st = fs.lstatSync(gitDot);
      if (st.isDirectory()) {
        gitDir = gitDot;
      } else if (st.isFile()) {
        const content = fs.readFileSync(gitDot, 'utf8').trim();
        const match = /^gitdir:\s*(.+)$/i.exec(content);
        if (match?.[1]) gitDir = path.resolve(repo.root, match[1].trim());
      }
    } catch {
      gitDir = null;
    }

    if (gitDir) {
      const excludeFile = path.join(gitDir, 'info', 'exclude');
      try {
        const st = fs.lstatSync(excludeFile);
        if (st.isFile() && !st.isSymbolicLink()) {
          const raw = fs.readFileSync(excludeFile, 'utf8');
          const rebased = extractIgnoreLines(raw)
            .map((line) => rebaseAncestorIgnoreLine(line, repo.prefix))
            .filter((line): line is string => line !== null);
          if (rebased.length > 0) {
            groups.push({ base: '', patterns: rebased });
          }
        }
      } catch {}
    }

    // 2. `.gitignore` ancêtres entre `repo.root` et `projectDir` (monorepo).
    const prefix = normalizeRel(repo.prefix);
    if (prefix) {
      const segs = prefix.split('/');
      let curDir = repo.root;
      for (let i = 0; i < segs.length; i++) {
        const relToProject = segs.slice(i).join('/');
        const gitignorePath = path.join(curDir, '.gitignore');
        try {
          const st = fs.lstatSync(gitignorePath);
          if (st.isFile() && !st.isSymbolicLink()) {
            const raw = fs.readFileSync(gitignorePath, 'utf8');
            const rebased = extractIgnoreLines(raw)
              .map((line) => rebaseAncestorIgnoreLine(line, relToProject))
              .filter((line): line is string => line !== null);
            if (rebased.length > 0) {
              groups.push({ base: '', patterns: rebased });
            }
          }
        } catch {}
        curDir = path.join(curDir, segs[i]!);
      }
    }
  }

  if (options.includeProjectGitignores && fs.existsSync(projectDir)) {
    const secretsRel = options.secretsRel ? normalizeRel(options.secretsRel) : null;
    const queue: string[] = [''];
    const seen = new Set<string>(['']);
    while (queue.length > 0) {
      const relDir = queue.shift()!;
      const relFile = relDir ? `${relDir}/.gitignore` : '.gitignore';
      const absFile = path.join(projectDir, relFile);
      try {
        const st = fs.lstatSync(absFile);
        if (st.isFile() && !st.isSymbolicLink()) {
          const lines = extractIgnoreLines(fs.readFileSync(absFile, 'utf8'));
          if (lines.length > 0) groups.push({ base: relDir, patterns: lines });
        }
      } catch {}

      const matcher = new WorkspaceIgnore({ groups, secretsRel });
      const absDir = relDir ? path.join(projectDir, relDir) : projectDir;
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(absDir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const d of entries) {
        if (!d.isDirectory() || d.isSymbolicLink() || d.name === '.git') continue;
        const child = relDir ? `${relDir}/${d.name}` : d.name;
        if (seen.has(child) || matcher.shouldSkipDir(child)) continue;
        seen.add(child);
        queue.push(child);
      }
    }
  }

  return groups;
}
