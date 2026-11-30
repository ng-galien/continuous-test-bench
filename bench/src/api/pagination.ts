import { ApiError, invalidParameter } from './errors.ts';

export const pageLimit = { default: 50, max: 500 };

export type Page<T> = { items: T[]; next: string | null };

/** Curseur opaque : la clé d'ordre du dernier élément rendu. */
export function encodeCursor(key: string | number): string {
  return Buffer.from(JSON.stringify({ k: key }), 'utf8').toString('base64url');
}

export function decodeCursor(cursor: string | null | undefined, kind: 'number'): number | null;
export function decodeCursor(cursor: string | null | undefined, kind: 'string'): string | null;
export function decodeCursor(cursor: string | null | undefined, kind: 'number' | 'string'): number | string | null {
  if (cursor == null || cursor === '') return null;
  try {
    const value = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'))?.k;
    if (kind === 'number' ? Number.isSafeInteger(value) : typeof value === 'string') return value;
  } catch {}
  throw new ApiError('invalid_cursor', 'Curseur illisible : repassez la valeur next d\'une réponse précédente.');
}

export function parseLimit(raw: string | null): number {
  if (raw == null || raw === '') return pageLimit.default;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > pageLimit.max) throw invalidParameter(`limit : entier de 1 à ${pageLimit.max}.`);
  return n;
}

/** Page tirée de limit + 1 lignes lues dans l'ordre : next existe quand la ligne de trop est là. */
export function pageOf<R, T>(rows: R[], limit: number, keyOf: (row: R) => string | number, map: (row: R) => T): Page<T> {
  const kept = rows.slice(0, limit);
  return { items: kept.map(map), next: rows.length > limit && kept.length ? encodeCursor(keyOf(kept[kept.length - 1])) : null };
}
