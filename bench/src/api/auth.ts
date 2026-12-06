import crypto from 'node:crypto';
import type pg from 'pg';
import { ApiError } from './errors.ts';

/**
 * Portées d'un jeton ; une route en exige une, ou l'une de plusieurs. bench:read et events:read lisent ; jobs:run inscrit
 * une tâche de rejeu ou de baseline ; missions:manage crée, lit et arrête les missions d'agents ; sources:read lit les
 * fichiers sources et leurs diffs en lecture seule.
 */
export const scopes = ['bench:read', 'events:read', 'jobs:run', 'missions:manage', 'sources:read', 'journeys:write'] as const;
export type Scope = (typeof scopes)[number];

/** Portées d'un jeton créé sans portée nommée : la lecture seule. */
export const defaultScopes: readonly Scope[] = ['bench:read', 'events:read'];

export type Token = { id: number | null; label: string; scopes: string[]; revokedAt: Date | null };

/** Magasin des jetons : trouve un jeton par l'empreinte de son secret. */
export type TokenStore = {
  byHash(hash: string): Promise<Token | undefined>;
  activeCount(): Promise<number>;
};

export const tokenPrefix = 'ctb_';

export function newTokenSecret(): string {
  return tokenPrefix + crypto.randomBytes(32).toString('base64url');
}

export function tokenHash(secret: string): string {
  return crypto.createHash('sha256').update(secret, 'utf8').digest('hex');
}

const missingTable = (error: unknown) => (error as { code?: string })?.code === '42P01';
const storeMissing = () => new ApiError('token_store_missing', 'Table des jetons absente : appliquez la migration 0020-api.sql à la base du banc.');

export function dbTokenStore(db: Pick<pg.Pool, 'query'>): TokenStore {
  return {
    async byHash(hash) {
      try {
        const { rows } = await db.query<{ id: number; label: string; scopes: string[]; revoked_at: Date | null }>(
          'select id, label, scopes, revoked_at from api_token where token_hash = $1',
          [hash],
        );
        const row = rows[0];
        return row && { id: row.id, label: row.label, scopes: row.scopes, revokedAt: row.revoked_at };
      } catch (error) {
        if (missingTable(error)) throw storeMissing();
        throw error;
      }
    },
    async activeCount() {
      try {
        const { rows } = await db.query<{ n: number }>('select count(*)::int as n from api_token where revoked_at is null');
        return rows[0]?.n ?? 0;
      } catch (error) {
        if (missingTable(error)) return 0;
        throw error;
      }
    },
  };
}

/** Jeton porteur de la requête, contrôlé : présent, connu, non révoqué, et portant la portée exigée (ou l'une d'elles). */
export async function authorize(store: TokenStore, header: string | undefined, scope: Scope | readonly Scope[]): Promise<Token> {
  const wanted: readonly Scope[] = typeof scope === 'string' ? [scope] : scope;
  const match = /^Bearer\s+(\S+)\s*$/i.exec(header ?? '');
  if (!match) throw new ApiError('unauthorized', 'Jeton d\'accès attendu : en-tête Authorization: Bearer <jeton>.');
  const token = await store.byHash(tokenHash(match[1]));
  if (!token) throw new ApiError('unauthorized', 'Jeton d\'accès inconnu.');
  if (token.revokedAt) throw new ApiError('unauthorized', 'Jeton d\'accès révoqué.');
  if (!wanted.some((w) => token.scopes.includes(w))) {
    throw new ApiError('forbidden', `Portée ${wanted.join(' ou ')} absente de ce jeton.`, { required: wanted.length === 1 ? wanted[0] : wanted, granted: token.scopes });
  }
  return token;
}
