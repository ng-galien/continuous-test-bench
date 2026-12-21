import crypto from 'node:crypto';
import { Ajv } from 'ajv';
import type pg from 'pg';
import type { Contract } from './config.ts';
import type { Deviation, Variables } from './compare.ts';
import { one } from './db.ts';
import { ingestHelp, ingestMetric, observe, observeStepGap, timed } from './perf-metrics.ts';
import { actionSchema, browserInputSchema, type Action, type StepResult } from './driver.ts';
import { hideIn } from './http.ts';
import type { DisplayFinding, DisplayResult } from './display/sweep.ts';

export type JourneyDefinition = {
  name: string;
  title: string;
  variables: Record<string, { kind: 'unique'; prefix: string }>;
  /** Compte sous lequel le parcours tourne ; `name` est alors parcours@compte. */
  account?: string;
  actions: Action[];
  /** Nombre de derniers pas de remise en état, toujours joués (bench/src/restore.ts). */
  restore?: number;
};

const variablesSchema = {
  type: 'object',
  additionalProperties: {
    type: 'object',
    required: ['kind', 'prefix'],
    additionalProperties: false,
    properties: { kind: { const: 'unique' }, prefix: { type: 'string', pattern: '^[a-z0-9-]+$' } },
  },
};

const journeySchema = {
  type: 'object',
  required: ['name', 'title', 'variables', 'actions'],
  additionalProperties: false,
  properties: {
    name: { type: 'string', pattern: '^[a-z0-9][a-z0-9-]*(@[a-z0-9][a-z0-9-]*)?$' },
    title: { type: 'string', minLength: 1 },
    account: { type: 'string', pattern: '^[a-z0-9][a-z0-9-]*$' },
    variables: variablesSchema,
    actions: { type: 'array', minItems: 1, items: actionSchema },
    restore: { type: 'integer', minimum: 1 },
  },
};

/** Variables capturées dans les réponses par les pas HTTP du parcours. */
export function capturedNames(actions: unknown[]): string[] {
  return [...new Set(actions.flatMap((a) => (a && typeof a === 'object' && 'capture' in a ? Object.keys((a as { capture: object }).capture ?? {}) : [])))];
}

export const ajv = new Ajv({ allErrors: true });
export const validateAction = ajv.compile(browserInputSchema);
export const validateVariables = ajv.compile(variablesSchema);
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

export function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`sans réponse après ${ms} ms`)), ms);
    promise.then(
      (v) => (clearTimeout(t), resolve(v)),
      (e) => (clearTimeout(t), reject(e)),
    );
  });
}

/** Places partagées : au plus `size` détenteurs à la fois, les autres attendent dans l'ordre d'arrivée. */
export class Slots {
  size: number;
  private held = 0;
  private waiting: (() => void)[] = [];

  constructor(size: number) {
    this.size = size;
  }

  async take(): Promise<() => void> {
    if (this.held >= this.size) await new Promise<void>((resolve) => this.waiting.push(resolve));
    else this.held++;
    let given = false;
    return () => {
      if (given) return;
      given = true;
      const next = this.waiting.shift();
      if (next) next();
      else this.held--;
    };
  }
}

export type EventFields = { change?: number; run?: number; proposal?: number; journey?: string; actor?: string; detail?: unknown; mission?: number | null };

/** Consigne un événement de la boucle ; `project` nul pour un événement du banc ; `mission` seulement pour un appelant prouvé. */
export async function insertEvent(pool: Pick<pg.Pool, 'query'>, project: number | null, kind: string, fields: EventFields) {
  const values = [kind, fields.change ?? null, fields.run ?? null, fields.proposal ?? null, fields.journey ?? null, fields.actor ?? null, fields.detail ?? {}, project];
  if (fields.mission == null) {
    await pool.query('insert into loop_event (kind, change_id, run_id, proposal_id, journey_name, actor, detail, project_id) values ($1, $2, $3, $4, $5, $6, $7, $8)', values);
    return;
  }
  await pool.query(
    'insert into loop_event (kind, change_id, run_id, proposal_id, journey_name, actor, detail, project_id, mission_id) values ($1, $2, $3, $4, $5, $6, $7, $8, $9)',
    [...values, fields.mission],
  );
}

/** Copie d'une valeur JSON dont chaque texte, clés comprises, passe par `edit`. */
function mapTexts<T>(value: T, edit: (s: string) => string): T {
  const walk = (v: unknown): unknown => {
    if (typeof v === 'string') return edit(v);
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [edit(k), walk(x)]));
    return v;
  };
  return walk(JSON.parse(JSON.stringify(value))) as T;
}

/** Remplace ${nom} par la valeur de la variable, telle quelle quels que soient ses caractères. */
export function substitute<T>(value: T, vars: Variables): T {
  if (value === undefined) return value;
  return mapTexts(value, (s) => s.replace(/\$\{([a-zA-Z0-9_]+)\}/g, (m, name) => (name in vars ? vars[name] : m)));
}

/** Remplace chaque valeur de variable par ${nom}. */
export function placeholders<T>(value: T, vars: Variables): T {
  if (value === undefined) return value;
  const named = Object.entries(vars).filter(([, v]) => v);
  return mapTexts(value, (s) => named.reduce((text, [name, v]) => text.split(v).join('${' + name + '}'), s));
}

export function generateValues(variables: JourneyDefinition['variables']): Variables {
  const out: Variables = {};
  for (const [name, spec] of Object.entries(variables)) out[name] = `${spec.prefix}-${crypto.randomBytes(4).toString('hex')}`;
  return out;
}

/** Parcours d'un projet par son nom. */
export async function journeyByName(pool: pg.Pool, name: string, project: number) {
  return one<{ id: number; name: string; title: string; definition: JourneyDefinition; project_id: number }>(pool, 'select * from journey where name = $1 and project_id = $2', [name, project]);
}

/**
 * Nom complet d'un parcours donné sans son compte : le nom tel quel s'il existe ; sinon l'unique parcours « nom@compte »
 * (du projet s'il est donné). Plusieurs candidats : BenchError qui les liste. Aucun : le nom tel quel, que l'appelant refuse.
 */
export async function resolveJourneyName(db: Pick<pg.Pool, 'query'>, name: string, project?: number | null): Promise<string> {
  const scope = project ?? null;
  const exact = await db.query('select 1 from journey where name = $1 and ($2::int is null or project_id = $2)', [name, scope]);
  if (exact.rows.length || name.includes('@')) return name;
  const { rows } = await db.query<{ name: string }>(
    "select name from journey where starts_with(name, $1 || '@') and ($2::int is null or project_id = $2) order by name",
    [name, scope],
  );
  if (rows.length === 1) return rows[0].name;
  if (rows.length > 1) throw new BenchError(`Parcours ambigu : ${name}. Précisez le compte : ${rows.map((r) => r.name).join(', ')}.`);
  return name;
}

export async function activeReference(pool: pg.Pool, journeyId: number) {
  return one<{ id: number; capture_id: number; selection_capture_id: number }>(
    pool,
    'select id, capture_id, selection_capture_id from reference where journey_id = $1 and replaced_at is null',
    [journeyId],
  );
}

export async function saveStep(pool: pg.Pool, captureId: number, ordinal: number, step: StepResult, breaches: Deviation[], hidden: Record<string, string> = {}) {
  step = hideIn(step, hidden);
  breaches = hideIn(breaches, hidden);
  await timed(ingestMetric, ingestHelp, { table: 'capture_step' }, () =>
    pool.query(
      `insert into capture_step (capture_id, ordinal, action, outcome, error, measures, breaches, coverage, trace_id, started_at, duration_ms, warnings)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
      [captureId, ordinal, step.action, step.outcome, step.error, step.measures, JSON.stringify(breaches), step.coverage, step.traceId, step.startedAt, step.durationMs, JSON.stringify(step.warnings ?? [])],
    ),
  );
  observe('ctb_step_duration_seconds', "Durée d'un pas, action et mesures comprises.", (step.durationMs ?? 0) / 1000);
  observeStepGap(captureId, ordinal, step.startedAt, step.durationMs);
}

/**
 * Images d'affichage d'un pas, rangées par empreinte : une image déjà stockée garde son numéro, les autres s'insèrent
 * en une requête. Rend le numéro de chaque image, dans l'ordre reçu.
 */
export async function storeImages(pool: pg.Pool, captureId: number, ordinal: number, images: { width: number; jpeg: Uint8Array }[]): Promise<number[]> {
  if (!images.length) return [];
  const hashes = images.map((i) => crypto.createHash('sha256').update(i.jpeg).digest());
  const ids = new Map<string, number>();
  const { rows: known } = await pool.query<{ id: number; hash: Buffer }>(
    'select distinct on (hash) id, hash from display_image where hash = any($1::bytea[]) order by hash, id',
    [hashes],
  );
  for (const r of known) ids.set(r.hash.toString('hex'), r.id);
  const fresh = images.map((image, i) => ({ image, hash: hashes[i] })).filter((x, i, all) => !ids.has(x.hash.toString('hex')) && all.findIndex((y) => y.hash.equals(x.hash)) === i);
  if (fresh.length) {
    const { rows } = await pool.query<{ id: number; hash: Buffer }>(
      `insert into display_image (capture_id, ordinal, width, jpeg, hash)
       select $1, $2, w, j, h from unnest($3::int[], $4::bytea[], $5::bytea[]) as x(w, j, h) returning id, hash`,
      [captureId, ordinal, fresh.map((f) => f.image.width), fresh.map((f) => Buffer.from(f.image.jpeg)), fresh.map((f) => f.hash)],
    );
    for (const r of rows) ids.set(r.hash.toString('hex'), r.id);
  }
  return hashes.map((h) => ids.get(h.toString('hex'))!);
}

/** Défaut d'affichage enregistré : image de sa largeur en base (image), sans le relevé. */
export type ShownDefect = Omit<DisplayFinding, 'touch'> & { input: 'doigt' | 'souris'; image?: { id: number; width: number; height: number } };

/** Défaut d'affichage d'une exécution : son pas, l'action du pas et les fonctions modifiées exécutées. */
export type RunDefect = ShownDefect & { step: number; action: string; changedFunctions: unknown[] };

/** Enregistre l'affichage mesuré d'un pas : images des largeurs en défaut, défauts avec leur image. */
export async function saveDisplay(pool: pg.Pool, captureId: number, ordinal: number, display: DisplayResult | undefined): Promise<ShownDefect[]> {
  if (!display) return [];
  const images = new Map<number, { id: number; width: number; height: number }>();
  const ids = await timed(ingestMetric, ingestHelp, { table: 'display_image' }, () => storeImages(pool, captureId, ordinal, display.images));
  display.images.forEach((image, i) => images.set(image.width, { id: ids[i], width: image.imageWidth, height: image.imageHeight }));
  const defects: ShownDefect[] = display.findings.map(({ touch, ...f }) => ({ ...f, input: touch ? 'doigt' : 'souris', ...(images.has(f.width) ? { image: images.get(f.width)! } : {}) }));
  await pool.query('update capture_step set display = $3 where capture_id = $1 and ordinal = $2', [
    captureId,
    ordinal,
    JSON.stringify({ widths: display.widths, durationMs: display.durationMs, ...(display.settle ? { settle: display.settle } : {}), ...(display.apart ? { apart: display.apart } : {}), ...(display.error ? { error: display.error } : {}), defects }),
  ]);
  return defects;
}

const scriptExtensions = ['.js', '.mjs', '.cjs', '.ts', '.mts', '.cts', '.java', '.kt', '.dart'];
export const isScript = (rel: string) => scriptExtensions.some((e) => rel.endsWith(e));

export function servedPath(contract: Contract, rel: string): string | null {
  for (const s of contract.sources) {
    if (s.side === 'browser' && s.urlPrefix && rel.startsWith(s.dir + '/')) return s.urlPrefix + rel.slice(s.dir.length + 1);
  }
  return null;
}
