/**
 * Filtre commun d'inclusion / exclusion pour les collecteurs CTB (Node, Java, Dart).
 *
 * Syntaxe des règles (séparées par `,` ou `;`) :
 * - préfixe `!` : règle d'exclusion ;
 * - `/regex/` : expression régulière JavaScript ;
 * - wildcards `*` (segment sans `/`), `**` (tout sous-chemin), `?` (un caractère hors `/`) ;
 * - préfixe simple (sans wildcard ni `/.../`) : correspond au fichier ou dossier préfixé.
 */

function compileRule(raw, normalizeDots) {
  let pattern = raw.trim();
  if (!pattern) return null;
  if (pattern.length >= 2 && pattern.startsWith('/') && pattern.endsWith('/')) {
    try {
      return new RegExp(pattern.slice(1, -1));
    } catch {
      return null;
    }
  }
  pattern = pattern.replace(/\\/g, '/').replace(/^\/+/, '');
  if (normalizeDots) pattern = pattern.replace(/\./g, '/');

  if (!/[*?]/.test(pattern)) {
    const clean = pattern.replace(/\/+$/, '');
    const escaped = clean.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`^${escaped}(?:$|/)`);
  }

  let re = '^';
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === '*' && pattern[i + 1] === '*') {
      if (pattern[i + 2] === '/') {
        re += '(?:.*/)?';
        i += 2;
      } else {
        re += '.*';
        i += 1;
      }
    } else if (ch === '*') {
      re += '[^/]*';
    } else if (ch === '?') {
      re += '[^/]';
    } else if (/[.+^${}()|[\]\\]/.test(ch)) {
      re += `\\${ch}`;
    } else {
      re += ch;
    }
  }
  re += '$';
  return new RegExp(re);
}

/**
 * Construit un prédicat `(path) => boolean` à partir de chaînes d'inclusion et d'exclusion.
 * Si aucune règle d'inclusion n'est fournie, tous les chemins sont inclus sauf ceux exclus.
 */
export function createPathMatcher(includeRaw = '', excludeRaw = '', { normalizeDots = false } = {}) {
  const includes = [];
  const excludes = [];

  for (const part of String(includeRaw || '').split(/[,;]/)) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith('!')) {
      const rx = compileRule(trimmed.slice(1), normalizeDots);
      if (rx) excludes.push(rx);
    } else {
      const rx = compileRule(trimmed, normalizeDots);
      if (rx) includes.push(rx);
    }
  }

  for (const part of String(excludeRaw || '').split(/[,;]/)) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const rx = compileRule(trimmed.startsWith('!') ? trimmed.slice(1) : trimmed, normalizeDots);
    if (rx) excludes.push(rx);
  }

  return function matches(relPath) {
    const norm = String(relPath || '').replace(/\\/g, '/').replace(/^\/+/, '');
    if (includes.length > 0 && !includes.some((rx) => rx.test(norm))) return false;
    if (excludes.some((rx) => rx.test(norm))) return false;
    return true;
  };
}
