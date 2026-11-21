import crypto from 'node:crypto';
import { Ajv } from 'ajv';
import type pg from 'pg';
import type { Contract } from './config.ts';
import type { Deviation, Variables } from './compare.ts';
import { one } from './db.ts';
import { actionSchema, type Action, type StepResult } from './driver.ts';
import type { DisplayFinding, DisplayResult } from './display/sweep.ts';

export type JourneyDefinition = {
  name: string;
  title: string;
  variables: Record<string, { kind: 'unique'; prefix: string }>;
  actions: Action[];
};

const journeySchema = {
  type: 'object',
  required: ['name', 'title', 'variables', 'actions'],
  additionalProperties: false,
  properties: {
    name: { type: 'string', pattern: '^[a-z0-9][a-z0-9-]*$' },
    title: { type: 'string', minLength: 1 },
    variables: {
      type: 'object',
      additionalProperties: {
        type: 'object',
        required: ['kind', 'prefix'],
        additionalProperties: false,
        properties: { kind: { const: 'unique' }, prefix: { type: 'string', pattern: '^[a-z0-9-]+$' } },
      },
    },
    actions: { type: 'array', minItems: 1, items: actionSchema },
  },
};

/** Variables capturées dans les réponses par les pas HTTP du parcours. */
export function capturedNames(actions: unknown[]): string[] {
  return [...new Set(actions.flatMap((a) => (a && typeof a === 'object' && 'capture' in a ? Object.keys((a as { capture: object }).capture ?? {}) : [])))];
}

export const ajv = new Ajv({ allErrors: true });
export const validateAction = ajv.compile(actionSchema);
export const validateJourney = ajv.compile(journeySchema);

export class BenchError extends Error {
  name = 'BenchError';
}

export type ChangedFile = {
  path: string;
  side: 'server' | 'browser';
  fromHash: string | null;
  toHash: string | null;
  newChanged: number[];
  functions: string[];
  /** Fichier hors du changement courant qui diffère encore de la version vue par la référence : seule sa cause est désignée. */
  standing?: true;
  /** Fichier changé par un changement antérieur depuis la version vue par la référence du parcours rejoué : ce changement. */
  change?: number;
};

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function substitute<T>(value: T, vars: Variables): T {
  return JSON.parse(JSON.stringify(value).replace(/\$\{([a-zA-Z0-9_]+)\}/g, (m, name) => (name in vars ? vars[name] : m)));
}

export function placeholders<T>(value: T, vars: Variables): T {
  let text = JSON.stringify(value);
  for (const [name, v] of Object.entries(vars)) if (v) text = text.split(v).join('${' + name + '}');
  return JSON.parse(text);
}

export function generateValues(variables: JourneyDefinition['variables']): Variables {
  const out: Variables = {};
  for (const [name, spec] of Object.entries(variables)) out[name] = `${spec.prefix}-${crypto.randomBytes(4).toString('hex')}`;
  return out;
}

export async function journeyByName(pool: pg.Pool, name: string) {
  return one<{ id: number; name: string; title: string; definition: JourneyDefinition }>(pool, 'select * from journey where name = $1', [name]);
}

export async function activeReference(pool: pg.Pool, journeyId: number) {
  return one<{ id: number; capture_id: number; selection_capture_id: number }>(
    pool,
    'select id, capture_id, selection_capture_id from reference where journey_id = $1 and replaced_at is null',
    [journeyId],
  );
}

export async function saveStep(pool: pg.Pool, captureId: number, ordinal: number, step: StepResult, breaches: Deviation[]) {
  await pool.query(
    `insert into capture_step (capture_id, ordinal, action, outcome, error, measures, breaches, coverage, trace_id, started_at, duration_ms)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
    [captureId, ordinal, step.action, step.outcome, step.error, step.measures, JSON.stringify(breaches), step.coverage, step.traceId, step.startedAt, step.durationMs],
  );
}

/** Défaut d'affichage enregistré : image de sa largeur en base (image), sans le relevé. */
export type ShownDefect = Omit<DisplayFinding, 'touch'> & { input: 'doigt' | 'souris'; image?: { id: number; width: number; height: number } };

/** Défaut d'affichage d'une exécution : son pas, l'action du pas et les fonctions modifiées exécutées. */
export type RunDefect = ShownDefect & { step: number; action: string; changedFunctions: unknown[] };

/** Enregistre l'affichage mesuré d'un pas : images des largeurs en défaut, défauts avec leur image. */
export async function saveDisplay(pool: pg.Pool, captureId: number, ordinal: number, display: DisplayResult | undefined): Promise<ShownDefect[]> {
  if (!display) return [];
  const images = new Map<number, { id: number; width: number; height: number }>();
  for (const image of display.images) {
    const row = await one<{ id: number }>(pool, 'insert into display_image (capture_id, ordinal, width, jpeg) values ($1, $2, $3, $4) returning id', [captureId, ordinal, image.width, Buffer.from(image.jpeg)]);
    images.set(image.width, { id: row!.id, width: image.imageWidth, height: image.imageHeight });
  }
  const defects: ShownDefect[] = display.findings.map(({ touch, ...f }) => ({ ...f, input: touch ? 'doigt' : 'souris', ...(images.has(f.width) ? { image: images.get(f.width)! } : {}) }));
  await pool.query('update capture_step set display = $3 where capture_id = $1 and ordinal = $2', [
    captureId,
    ordinal,
    JSON.stringify({ scope: display.scope, widths: display.widths, durationMs: display.durationMs, ...(display.error ? { error: display.error } : {}), defects }),
  ]);
  return defects;
}

const scriptExtensions = ['.js', '.mjs', '.cjs', '.ts', '.mts', '.cts'];
export const isScript = (rel: string) => scriptExtensions.some((e) => rel.endsWith(e));

export function servedPath(contract: Contract, rel: string): string | null {
  for (const s of contract.sources) {
    if (s.side === 'browser' && s.urlPrefix && rel.startsWith(s.dir + '/')) return s.urlPrefix + rel.slice(s.dir.length + 1);
  }
  return null;
}
