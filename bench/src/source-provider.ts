import fs from 'node:fs';
import type pg from 'pg';
import { fileOf, relOf, type Contract } from './config.ts';
import { all, one } from './db.ts';
import { hashOf, sourceDirOf } from './sources.ts';

export type SourceFile = {
  path: string;
  side: 'server' | 'browser';
  version: string | null;
  language: string;
};

export type SourceContent = {
  path: string;
  version: string;
  content: string;
};

/**
 * Fournisseur de sources de l'application observée.
 * Une version est un identifiant opaque rendu par le fournisseur ; `head` est la version courante.
 */
export interface SourceProvider {
  list(): Promise<SourceFile[]>;
  read(path: string, version?: string): Promise<SourceContent | null>;
  /** Versions courantes de plusieurs fichiers d'une seule lecture ; un fichier inconnu manque. */
  readHeads?(paths: string[]): Promise<Map<string, SourceContent>>;
}

/** Versions courantes de fichiers : d'une lecture quand le fournisseur le permet, sinon fichier par fichier. */
export async function headsOf(provider: SourceProvider, paths: string[]): Promise<Map<string, SourceContent>> {
  if (provider.readHeads) return provider.readHeads(paths);
  const out = new Map<string, SourceContent>();
  for (const p of paths) {
    const head = await provider.read(p);
    if (head) out.set(p, head);
  }
  return out;
}

const languages: Record<string, string> = {
  '.js': 'javascript',
  '.mjs': 'javascript',
  '.cjs': 'javascript',
  '.ts': 'typescript',
  '.mts': 'typescript',
  '.cts': 'typescript',
  '.java': 'java',
  '.kt': 'kotlin',
  '.dart': 'dart',
  '.css': 'css',
  '.html': 'html',
  '.json': 'json',
  '.sql': 'sql',
  '.md': 'markdown',
};

export function languageOf(path: string): string {
  const dot = path.lastIndexOf('.');
  return (dot >= 0 && languages[path.slice(dot).toLowerCase()]) || 'plaintext';
}

/** Type de fichier montré à l'écran : son icône dans l'arbre des sources. */
export type FileKind = 'ts' | 'js' | 'sql' | 'html' | 'css' | 'json' | 'md' | 'test' | 'config' | 'other';

const kindOfLanguage: Record<string, FileKind> = { typescript: 'ts', javascript: 'js', sql: 'sql', html: 'html', css: 'css', json: 'json', markdown: 'md' };
const configFile = /(^|\/)(package\.json|tsconfig[^/]*\.json|jsconfig\.json|\.[^/]*rc(\.[a-z]+)?|[^/]+\.config\.[a-z]+|dockerfile|makefile|[^/]+\.(ya?ml|toml|ini|env))$/i;
const testFile = /(^|\/)(tests?|__tests__|spec)\/|\.(test|spec)\.[a-z]+$/i;

/** Type d'un fichier tiré de son chemin : fichier de test et configuration d'abord, puis le langage de son extension. */
export function fileKindOf(path: string): FileKind {
  const lang = languageOf(path);
  if (testFile.test(path) && lang !== 'plaintext') return 'test';
  if (configFile.test(path)) return 'config';
  return kindOfLanguage[lang] ?? 'other';
}

/** Implémentation simple : les versions que le banc garde en base (source_head pour la courante, source_blob pour toutes). */
export class BenchSourceProvider implements SourceProvider {
  private pool: pg.Pool;
  private contract: Contract;

  constructor(pool: pg.Pool, contract: Contract) {
    this.pool = pool;
    this.contract = contract;
  }

  async list(): Promise<SourceFile[]> {
    const rows = await all<{ path: string; hash: string }>(this.pool, 'select path, hash from source_head order by path');
    return rows
      .map((r) => ({ path: r.path, side: sourceDirOf(this.contract, r.path)?.side ?? 'server', version: r.hash, language: languageOf(r.path) }))
      .filter((f) => sourceDirOf(this.contract, f.path));
  }

  async readHeads(paths: string[]): Promise<Map<string, SourceContent>> {
    const rows = paths.length
      ? await all<{ path: string; hash: string; content: string }>(
          this.pool,
          'select h.path, b.hash, b.content from source_head h join source_blob b on b.hash = h.hash where h.path = any($1::text[])',
          [paths],
        )
      : [];
    return new Map(rows.map((r) => [r.path, { path: r.path, version: r.hash, content: r.content }]));
  }

  /** Une version se lit par son empreinte seule : un contenu vu d'abord sous un autre chemin (renommé, identique) se retrouve. */
  async read(path: string, version?: string): Promise<SourceContent | null> {
    const row = version
      ? await one<{ hash: string; content: string }>(this.pool, 'select hash, content from source_blob where hash = $1', [version])
      : await one<{ hash: string; content: string }>(
          this.pool,
          'select b.hash, b.content from source_head h join source_blob b on b.hash = h.hash where h.path = $1',
          [path],
        );
    if (row) return { path, version: row.hash, content: row.content };
    return version ? null : this.onDisk(path);
  }

  /**
   * Fichier source du projet sans version gardée (nommé par un span d'un rejeu antérieur au relevé des fichiers déclarés) :
   * sa version actuelle du dépôt, jamais hors du dépôt ni hors des sources du contrat.
   */
  private onDisk(path: string): SourceContent | null {
    if (!path.startsWith(`${this.contract.name}/`) || !sourceDirOf(this.contract, path)) return null;
    try {
      const abs = fileOf(this.contract, path);
      if (relOf({ ...this.contract, dir: fs.realpathSync(this.contract.dir) }, fs.realpathSync(abs)) === null) return null;
      const content = fs.readFileSync(abs, 'utf8');
      return { path, version: hashOf(content), content };
    } catch {
      return null;
    }
  }
}
