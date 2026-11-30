/** Codes d'erreur stables de l'API, avec leur statut HTTP. */
export const errorStatus = {
  not_found: 404,
  invalid_parameter: 400,
  invalid_cursor: 400,
  unauthorized: 401,
  forbidden: 403,
  method_not_allowed: 405,
  token_store_missing: 503,
  database_unavailable: 503,
  internal: 500,
} as const;

export type ErrorCode = keyof typeof errorStatus;

export type ErrorBody = { error: { code: ErrorCode; message: string; details?: unknown } };

export class ApiError extends Error {
  name = 'ApiError';
  code: ErrorCode;
  details?: unknown;
  constructor(code: ErrorCode, message: string, details?: unknown) {
    super(message);
    this.code = code;
    this.details = details;
  }
  get status(): number {
    return errorStatus[this.code];
  }
  body(): ErrorBody {
    return { error: { code: this.code, message: this.message, ...(this.details === undefined ? {} : { details: this.details }) } };
  }
}

export const notFound = (message: string) => new ApiError('not_found', message);
export const invalidParameter = (message: string, details?: unknown) => new ApiError('invalid_parameter', message, details);

const connectionCodes = new Set(['ECONNREFUSED', 'ENOENT', 'ETIMEDOUT', 'ECONNRESET', '57P01', '57P03', '53300']);

/** Erreur quelconque traduite en erreur de l'API ; un défaut interne ne porte ni pile ni texte de la base. */
export function toApiError(error: unknown): ApiError {
  if (error instanceof ApiError) return error;
  const code = (error as { code?: string })?.code;
  if (code && connectionCodes.has(code)) return new ApiError('database_unavailable', 'Base du banc injoignable.');
  if (/timeout|terminated/i.test((error as Error)?.message ?? '')) return new ApiError('database_unavailable', 'Base du banc injoignable.');
  return new ApiError('internal', 'Erreur interne de l\'API.');
}
