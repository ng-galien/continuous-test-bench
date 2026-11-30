import type pg from 'pg';
import type { Contract } from './config.ts';
import { all, one } from './db.ts';
import { sourceDirOf } from './sources.ts';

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
}

const languages: Record<string, string> = {
  '.js': 'javascript',
  '.mjs': 'javascript',
  '.cjs': 'javascript',
  '.ts': 'typescript',
  '.mts': 'typescript',
  '.cts': 'typescript',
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

  /** Une version se lit par son empreinte seule : un contenu vu d'abord sous un autre chemin (renommé, identique) se retrouve. */
  async read(path: string, version?: string): Promise<SourceContent | null> {
    const row = version
      ? await one<{ hash: string; content: string }>(this.pool, 'select hash, content from source_blob where hash = $1', [version])
      : await one<{ hash: string; content: string }>(
          this.pool,
          'select b.hash, b.content from source_head h join source_blob b on b.hash = h.hash where h.path = $1',
          [path],
        );
    return row ? { path, version: row.hash, content: row.content } : null;
  }
}
