import type pg from 'pg';
import { BenchError, insertEvent } from './common.ts';
import { asAccountOf, describeAction, type Action } from './driver.ts';

/** Nature d'un parcours : nominal documente comment l'utilisateur accomplit une action ; other couvre variantes et cas limites. */
export const natures = ['nominal', 'other'] as const;
export type Nature = (typeof natures)[number];

/** Description d'un parcours : nature, action de l'utilisateur en une phrase, libellé de chaque pas (null : sans libellé). */
export type Description = { nature: Nature; intent: string | null; labels: (string | null)[] };

/** Pas lisible d'un parcours, transmis partout où le banc transmet un parcours. */
export type WalkthroughStep = {
  ordinal: number;
  label: string | null;
  action: string;
  /** Compte d'un pas HTTP joué sous un autre compte que celui du parcours. */
  account?: string;
  screen: { capture: number; width: number; height: number; link: string } | null;
};

export type JourneyReading = { nature: Nature; intent: string | null; walkthrough: WalkthroughStep[] };

/** Origine d'un changement de description, portée par l'événement journey-described. */
export type DescriptionVia = 'validation' | 'cli' | 'api' | 'jsonrpc';

const text = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null);

/**
 * Contrôle une description pour un parcours de `steps` pas. nominal : phrase non vide et un libellé non vide par pas ;
 * other : phrase et libellés facultatifs. Un libellé en trop est refusé ; des libellés manquants sont complétés de null pour other.
 */
export function checkDescription(input: { nature?: unknown; intent?: unknown; labels?: unknown }, steps: number): Description {
  if (!natures.includes(input.nature as Nature)) throw new BenchError(`nature : nominal ou other, pas ${JSON.stringify(input.nature ?? null)}.`);
  const nature = input.nature as Nature;
  if (input.intent !== undefined && input.intent !== null && typeof input.intent !== 'string') throw new BenchError('intent : une phrase.');
  const intent = text(input.intent);
  const given = input.labels ?? [];
  if (!Array.isArray(given) || given.some((l) => l !== null && typeof l !== 'string')) throw new BenchError('steps : liste de libellés, un par pas, dans l\'ordre.');
  if (given.length > steps) throw new BenchError(`steps : ${given.length} libellés pour un parcours de ${steps} pas.`);
  const labels = Array.from({ length: steps }, (_, i) => text(given[i]));
  if (nature === 'nominal') {
    if (!intent) throw new BenchError('Un parcours nominal porte l\'action de l\'utilisateur en une phrase (intent), par exemple « Pour retrouver une opération, l\'utilisateur cherche son libellé dans le journal ».');
    const missing = labels.flatMap((l, i) => (l ? [] : [i + 1]));
    if (missing.length) throw new BenchError(`Un parcours nominal porte un libellé lisible pour chacun de ses ${steps} pas (steps) ; sans libellé : pas ${missing.join(', ')}.`);
  }
  return { nature, intent, labels };
}

type Current = { nature: Nature; intent: string | null; step_labels: (string | null)[]; steps: number };

/**
 * Description déclarée par une proposition de référence de `steps` pas. Sans nature : un parcours nouveau est other, un
 * parcours existant garde sa description quand son nombre de pas ne change pas. Une phrase ou des libellés absents
 * reprennent ceux du parcours existant au même nombre de pas.
 */
export function declaredDescription(input: { nature?: unknown; intent?: unknown; labels?: unknown }, existing: Current | null, steps: number, fallbackLabels?: (string | null)[]): Description {
  const same = existing && existing.steps === steps ? existing : null;
  const nature = input.nature ?? existing?.nature ?? 'other';
  const intent = input.intent ?? existing?.intent ?? null;
  const autoLabels =
    input.labels === undefined && !same && nature === 'nominal' && fallbackLabels?.length === steps
      ? fallbackLabels
      : undefined;
  const labels = input.labels ?? same?.step_labels ?? autoLabels;
  try {
    return checkDescription({ nature, intent, labels }, steps);
  } catch (error) {
    if (existing?.nature === 'nominal' && input.labels === undefined && existing.steps !== steps) {
      throw new BenchError(`Le parcours est nominal et passe de ${existing.steps} à ${steps} pas : déclarez les libellés des ${steps} pas (steps), ou nature other.`);
    }
    throw error;
  }
}

/** Description courante d'un parcours et son nombre de pas ; null pour un parcours inconnu. */
export async function currentDescription(pool: Pick<pg.Pool, 'query'>, project: number, name: string): Promise<(Current & { id: number }) | null> {
  const { rows } = await pool.query(
    `select id, nature, intent, step_labels, jsonb_array_length(definition->'actions') as steps from journey where project_id = $1 and name = $2`,
    [project, name],
  );
  return rows[0] ? { ...rows[0], steps: Number(rows[0].steps) } : null;
}

/**
 * Capture du dernier rejeu propre, comparé à la référence active, qui a des écrans de pas : seuls ses écrans se montrent,
 * jamais ceux d'un rejeu en cours, en écart ou d'une référence remplacée.
 */
const lastCleanCapture = (journey: string) =>
  `select max(q.capture_id) from run q join reference f on f.id = q.reference_id and f.replaced_at is null
    where q.journey_id = ${journey} and q.outcome = 'clean' and exists (select 1 from step_screen t where t.capture_id = q.capture_id)`;

/** Adresse de l'écran d'un pas dans l'API d'intégration. */
export const screenLink = (project: string, journey: string, ordinal: number) =>
  `/api/v1/projects/${encodeURIComponent(project)}/journeys/${encodeURIComponent(journey)}/steps/${ordinal}/screen`;

/** Nature, phrase et pas lisibles de parcours désignés par leur identifiant, avec l'écran de chaque pas quand le banc en a une copie. */
export async function readings(pool: Pick<pg.Pool, 'query'>, journeyIds: number[]): Promise<Map<number, JourneyReading>> {
  const out = new Map<number, JourneyReading>();
  if (!journeyIds.length) return out;
  const [{ rows: steps }, { rows: screens }] = await Promise.all([
    pool.query(
      `select j.id, j.name, x.name as project, j.nature, j.intent, j.step_labels, a.ordinal::int as ordinal, a.action
         from journey j join project x on x.id = j.project_id
         cross join lateral jsonb_array_elements(j.definition->'actions') with ordinality as a(action, ordinal)
        where j.id = any($1::int[]) order by j.id, a.ordinal`,
      [journeyIds],
    ),
    pool.query(
      `select r.journey_id, s.capture_id, s.ordinal, s.width, s.height from step_screen s join run r on r.capture_id = s.capture_id
        where r.journey_id = any($1::int[]) and s.capture_id = (${lastCleanCapture('r.journey_id')})`,
      [journeyIds],
    ),
  ]);
  const shot = new Map(screens.map((s: any) => [`${s.journey_id}:${s.ordinal}`, s]));
  for (const r of steps as any[]) {
    let entry = out.get(r.id);
    if (!entry) {
      entry = { nature: r.nature, intent: r.intent ?? null, walkthrough: [] };
      out.set(r.id, entry);
    }
    const s: any = shot.get(`${r.id}:${r.ordinal}`);
    entry.walkthrough.push({
      ordinal: r.ordinal,
      label: (r.step_labels as (string | null)[])[r.ordinal - 1] ?? null,
      action: describeAction(r.action as Action),
      ...(asAccountOf(r.action) ? { account: asAccountOf(r.action)! } : {}),
      screen: s ? { capture: s.capture_id, width: s.width, height: s.height, link: screenLink(r.project, r.name, r.ordinal) } : null,
    });
  }
  return out;
}

/** Lecture d'un parcours désigné par projet et nom ; null pour un parcours inconnu. */
export async function readingOf(pool: Pick<pg.Pool, 'query'>, project: string, name: string): Promise<(JourneyReading & { id: number }) | null> {
  const { rows } = await pool.query('select j.id from journey j join project x on x.id = j.project_id where x.name = $1 and j.name = $2', [project, name]);
  if (!rows[0]) return null;
  const r = (await readings(pool, [rows[0].id])).get(rows[0].id);
  return r ? { id: rows[0].id, ...r } : null;
}

/** Applique une description à un parcours et publie journey-described ; même contrôle pour chaque voie. */
export async function applyDescription(
  pool: Pick<pg.Pool, 'query'>,
  project: number,
  name: string,
  input: { nature?: unknown; intent?: unknown; labels?: unknown },
  by: string,
  via: DescriptionVia,
  extra: Record<string, unknown> = {},
): Promise<Description> {
  if (!by?.trim()) throw new BenchError('by : le nom de qui change la description est obligatoire.');
  const current = await currentDescription(pool, project, name);
  if (!current) throw new BenchError(`Parcours inconnu : ${name}.`);
  const description = checkDescription(
    { nature: input.nature, intent: input.intent === undefined ? current.intent : input.intent, labels: input.labels === undefined ? current.step_labels : input.labels },
    current.steps,
  );
  await pool.query('update journey set nature = $2, intent = $3, step_labels = $4 where id = $1', [current.id, description.nature, description.intent, JSON.stringify(description.labels)]);
  await insertEvent(pool, project, 'journey-described', {
    journey: name,
    actor: by.trim(),
    detail: { nature: description.nature, intent: description.intent, steps: current.steps, previous: { nature: current.nature, intent: current.intent }, via, ...extra },
  });
  return description;
}

/** Rejeux non propres dont chaque parcours garde les écrans : les plus récents. */
export const deviatingRunsKept = 3;

/**
 * Rejeu fini : propre, ses écrans remplacent ceux des rejeux propres plus anciens du parcours et ceux d'une autre
 * référence ; sinon ils restent, pour être regardés, avec ceux des derniers rejeux non propres du parcours
 * (deviatingRunsKept). Les écrans d'un rejeu encore en cours restent ; un rejeu propre dont aucune copie d'écran n'a
 * abouti ne retire rien : le parcours garde les écrans qu'il avait.
 */
export async function keepScreens(pool: Pick<pg.Pool, 'query'>, journeyId: number, capture: number, clean: boolean): Promise<void> {
  if (clean) {
    await pool.query(
      `delete from step_screen s using run r, run mine
        where r.capture_id = s.capture_id and r.journey_id = $1 and mine.capture_id = $2 and s.capture_id <> $2
          and r.outcome = 'clean' and (s.capture_id < $2 or r.reference_id <> mine.reference_id)
          and exists (select 1 from step_screen own where own.capture_id = $2)`,
      [journeyId, capture],
    );
  } else {
    await pool.query(
      `delete from step_screen s using run r
        where r.capture_id = s.capture_id and r.journey_id = $1 and r.outcome is not null and r.outcome <> 'clean'
          and r.id not in (select q.id from run q where q.journey_id = $1 and q.outcome is not null and q.outcome <> 'clean'
                              and exists (select 1 from step_screen t where t.capture_id = q.capture_id) order by q.id desc limit $2)`,
      [journeyId, deviatingRunsKept],
    );
  }
}

export async function saveScreen(pool: Pick<pg.Pool, 'query'>, capture: number, ordinal: number, shot: { jpeg: Uint8Array; width: number; height: number }) {
  await pool.query(
    'insert into step_screen (capture_id, ordinal, jpeg, width, height) values ($1, $2, $3, $4, $5) on conflict (capture_id, ordinal) do update set jpeg = excluded.jpeg, width = excluded.width, height = excluded.height',
    [capture, ordinal, Buffer.from(shot.jpeg), shot.width, shot.height],
  );
}

/**
 * Écran d'un pas à une largeur : l'écran du pas s'il a cette largeur, sinon l'image que la mesure d'affichage garde à
 * cette largeur, qu'elle ne garde que pour une largeur en défaut.
 */
async function runScreenAt(pool: Pick<pg.Pool, 'query'>, run: number, ordinal: number, width: number): Promise<StepScreen> {
  const { rows } = await pool.query(
    `select r.capture_id, j.name as journey, x.name as project, c.display, s.width as screen_width
       from run r join journey j on j.id = r.journey_id join project x on x.id = r.project_id
       left join capture_step c on c.capture_id = r.capture_id and c.ordinal = $2
       left join step_screen s on s.capture_id = r.capture_id and s.ordinal = $2
      where r.id = $1`,
    [run, ordinal],
  );
  const r = rows[0];
  if (!r) throw new BenchError(`Rejeu inconnu : ${run}.`);
  if (r.screen_width === width) return runScreen(pool, run, ordinal);
  const display = (r.display ?? {}) as { widths?: { width: number }[]; defects?: { width: number; image?: { id: number; width: number; height: number } }[] };
  const measured = (display.widths ?? []).map((w) => w.width);
  const image = (display.defects ?? []).find((d) => d.width === width && d.image)?.image;
  if (image) {
    const { rows: img } = await pool.query('select jpeg from display_image where id = $1', [image.id]);
    if (img[0]) return { run, capture: r.capture_id, journey: r.journey, project: r.project, step: ordinal, jpeg: img[0].jpeg, width: image.width, height: image.height };
  }
  const withImage = [...new Set([...(r.screen_width ? [r.screen_width] : []), ...(display.defects ?? []).filter((d) => d.image).map((d) => d.width)])].sort((a, b) => a - b);
  const why = !measured.length ? "affichage non mesuré à ce pas"
    : !measured.includes(width) ? `largeur non mesurée ; largeurs mesurées : ${measured.join(', ')} px`
    : `aucun défaut d'affichage à ${width} px, et la mesure ne garde d'image qu'aux largeurs en défaut`;
  throw new BenchError(`Rejeu ${run} (${r.journey}), pas ${ordinal} : pas d'image à ${width} px ; ${why}${withImage.length ? ` ; images disponibles : ${withImage.join(', ')} px` : ''}.`);
}

/** Écran d'un pas d'un parcours, du dernier rejeu propre de la référence active qui en a ; null sans copie. */
export async function screenOf(pool: Pick<pg.Pool, 'query'>, project: string, name: string, ordinal: number) {
  const { rows } = await pool.query(
    `select s.capture_id, s.jpeg, s.width, s.height, (select max(r.id) from run r where r.capture_id = s.capture_id) as run
       from journey j join project x on x.id = j.project_id
       join step_screen s on s.capture_id = (${lastCleanCapture('j.id')}) and s.ordinal = $3
      where x.name = $1 and j.name = $2`,
    [project, name, ordinal],
  );
  return rows[0]
    ? { run: rows[0].run as number, capture: rows[0].capture_id as number, jpeg: rows[0].jpeg as Buffer, width: rows[0].width as number, height: rows[0].height as number }
    : null;
}

/**
 * Écran d'un pas au dernier rejeu fini du parcours, propre ou non : ce que le produit montre aujourd'hui. Un dernier
 * rejeu sans écran à ce pas est refusé, sans retomber sur un rejeu plus ancien ; null pour un parcours jamais rejoué.
 */
export async function lastRunScreen(pool: Pick<pg.Pool, 'query'>, project: string, name: string, ordinal: number) {
  const { rows } = await pool.query(
    `select r.id as run, r.outcome, r.capture_id, s.jpeg, s.width, s.height
       from journey j join project x on x.id = j.project_id
       join run r on r.id = (select max(q.id) from run q where q.journey_id = j.id and q.outcome is not null and q.outcome <> 'interrupted')
       left join step_screen s on s.capture_id = r.capture_id and s.ordinal = $3
      where x.name = $1 and j.name = $2`,
    [project, name, ordinal],
  );
  const r = rows[0];
  if (!r) return null;
  if (!r.jpeg) throw new BenchError(`Parcours ${name}, pas ${ordinal} : son dernier rejeu (${r.run}, ${r.outcome}) n'a pas d'écran à ce pas ; rejouez le parcours (ctb replay ${name}), ou désignez le rejeu regardé (--run).`);
  return { run: r.run as number, capture: r.capture_id as number, jpeg: r.jpeg as Buffer, width: r.width as number, height: r.height as number };
}

/** Écran d'un pas : copie de la fenêtre au format JPEG, avec le rejeu et la capture d'où elle vient. */
export type StepScreen = { run: number; capture: number; journey: string; project: string; step: number; jpeg: Buffer; width: number; height: number };

/**
 * Écran d'un pas d'un rejeu. Le banc garde les écrans du dernier rejeu propre de chaque parcours de navigateur et de
 * ses derniers rejeux non propres : un rejeu sans écran est refusé avec sa raison et le rejeu qui a l'écran, quand il y en a un.
 */
export async function runScreen(pool: Pick<pg.Pool, 'query'>, run: number, ordinal: number, width?: number): Promise<StepScreen> {
  if (width !== undefined) return runScreenAt(pool, run, ordinal, width);
  const { rows } = await pool.query(
    `select r.capture_id, r.outcome, r.journey_id, j.name as journey, x.name as project,
            (select count(*)::int from capture_step c where c.capture_id = r.capture_id and c.ordinal > 0) as steps,
            s.jpeg, s.width, s.height
       from run r join journey j on j.id = r.journey_id join project x on x.id = r.project_id
       left join step_screen s on s.capture_id = r.capture_id and s.ordinal = $2
      where r.id = $1`,
    [run, ordinal],
  );
  const r = rows[0];
  if (!r) throw new BenchError(`Rejeu inconnu : ${run}.`);
  if (r.jpeg) return { run, capture: r.capture_id, journey: r.journey, project: r.project, step: ordinal, jpeg: r.jpeg, width: r.width, height: r.height };
  if (ordinal < 1 || ordinal > r.steps) throw new BenchError(`Rejeu ${run} : pas ${ordinal} hors du rejeu, qui a ${r.steps} pas joués.`);
  const { rows: last } = await pool.query(`select max(q.id) as run from run q where q.capture_id = (${lastCleanCapture('$1')})`, [r.journey_id]);
  const other = last[0]?.run && last[0].run !== run ? ` ; le rejeu propre ${last[0].run}, ${last[0].run < run ? 'antérieur' : 'plus récent'}, a ses écrans : ctb run ${last[0].run} --screen ${ordinal}` : '';
  const why =
    r.outcome === null ? 'rejeu en cours, écran pas encore enregistré'
    : r.outcome !== 'clean' ? `rejeu ${r.outcome} ; le banc garde les écrans des ${deviatingRunsKept} derniers rejeux non propres du parcours, celui-ci est plus ancien ou sa copie d'écran a manqué`
    : last[0]?.run && last[0].run !== run ? 'écrans remplacés par ceux d\'un rejeu propre plus récent'
    : 'aucun écran pour ce pas (pas HTTP, ou copie manquée)';
  throw new BenchError(`Rejeu ${run} (${r.journey}), pas ${ordinal} : pas d'écran ; ${why}${other}.`);
}
