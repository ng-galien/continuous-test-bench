/** Trace d'un rejeu telle que l'API de l'écran la sert : types communs au serveur et à la page, sans dépendance. */

/** Type de fichier montré à l'écran : son icône dans l'arbre des sources. */
export type FileKind = 'ts' | 'js' | 'sql' | 'html' | 'css' | 'json' | 'md' | 'test' | 'config' | 'other';

/** Requête d'un pas sans span correspondant. */
export type TraceRequest = { method: string; path: string; status: number; type: string; durationMs: number; failure?: string };

export type TraceError = { message: string; type?: string };

export type TraceHttp = {
  request: { method: string; path: string };
  response: { status: number; headers?: Record<string, string>; body?: unknown; failure?: string; durationMs?: number };
};

export type TraceNode = {
  traceId: string;
  spanId: string;
  service: string;
  source: 'bench' | 'browser' | 'server';
  name: string;
  kind: number | null;
  /** Début par rapport au début du pas. */
  offsetMs: number;
  durationMs: number;
  status: 'ok' | 'error' | 'unset';
  error?: TraceError;
  /** Exceptions enregistrées par le span, même sans statut d'erreur. */
  exceptions: TraceError[];
  attributes: Record<string, unknown>;
  http?: TraceHttp;
  /** Tête de la branche « après la réponse » : délai entre la fin du pas et le début du span. */
  afterMs?: number;
  /** Tête de branche rattachée à la trace du pas par un lien, et non par sa filiation. */
  linked?: true;
  children: TraceNode[];
};

export type TraceFile = { path: string; version: string; side: 'server' | 'browser'; lines: number[]; ranges: string };

export type TraceStep = {
  step: number;
  action: string;
  outcome: 'done' | 'failed';
  error?: string;
  durationMs: number;
  traceId: string | null;
  services: string[];
  spans: number;
  /** Spans de la trace au-delà du plafond, non montrés. */
  omittedSpans?: number;
  tree: TraceNode[];
  after: TraceNode[];
  /** Requêtes du pas sans span correspondant. */
  network: TraceRequest[];
  files: TraceFile[];
  /** Fichiers nommés par les spans du pas (`code.file.path`) hors des fichiers exécutés, à leur version du rejeu. */
  declared?: TraceFile[];
};

export type RunTrace = {
  run: number;
  journey: string;
  project: string | null;
  spans: number;
  services: string[];
  errors: number;
  steps: TraceStep[];
};

/** Trace d'un rejeu servie à l'écran : fichiers typés, en-têtes sans secret. */
export type ShownFile = TraceFile & { kind: FileKind; language: string };
export type ShownStep = Omit<TraceStep, 'files'> & { files: ShownFile[] };
export type ShownTrace = Omit<RunTrace, 'steps'> & { steps: ShownStep[] };

export type TraceRun = { id: number; journey: string; project: string | null; outcome: string | null; startedAt: string; finishedAt: string | null; trigger: string | null; change: number | null };
export type TraceView = { trace: ShownTrace; run: TraceRun; history: { id: number; at: string; outcome: string | null }[] };
