import type pg from 'pg';
import { BenchError, insertEvent } from './common.ts';
import { describeAction, type Action } from './driver.ts';
import { imageSize, type ImageSize } from './image-size.ts';
import { lastRunScreen, runScreen } from './journey-description.ts';
import type { CriteriaFile } from './settings/criteria.ts';

/**
 * Jugements sur le produit observé : un relecteur regarde un écran et dit, au regard d'un critère que le projet déclare,
 * ce qui ne va pas. Les retours (feedback.ts) portent sur le banc ; les jugements suivent le même mécanisme, une ligne et
 * son histoire dans loop_event, et portent sur ce que le banc observe.
 */

export const verdicts = ['défaut', 'insuffisant', 'satisfaisant'] as const;
export type Verdict = (typeof verdicts)[number];
export const severities = ['bloquant', 'majeur', 'mineur'] as const;
export type Severity = (typeof severities)[number];
export const judgeRoles = ['critique', 'relecteur', 'propriétaire'] as const;
export type JudgeRole = (typeof judgeRoles)[number];
export const judgmentStates = ['ouvert', 'correction lancée', 'corrigé', 'revérifié', 'non retenu'] as const;
export type JudgmentState = (typeof judgmentStates)[number];
/** Jugement ouvert : rien ne le corrige encore. Un jugement corrigé attend sa revérification, il n'est plus ouvert. */
export const openStates = ['ouvert', 'correction lancée'] as const satisfies readonly JudgmentState[];
export const fixedState = 'corrigé' satisfies JudgmentState;
/** Jugements à traiter : ouverts, puis corrigés à revérifier. */
export const pendingStates = [...openStates, fixedState] as const satisfies readonly JudgmentState[];
export const priorities = [1, 2, 3, 4] as const;

/** États d'où chaque suite se consigne ; « revérifié » ne se consigne que par un nouveau jugement (recheck). */
export const followUps = {
  'correction lancée': ['ouvert'],
  corrigé: ['ouvert', 'correction lancée'],
  'non retenu': ['ouvert', 'correction lancée'],
  ouvert: ['correction lancée', 'corrigé', 'revérifié', 'non retenu'],
} as const satisfies Partial<Record<JudgmentState, readonly JudgmentState[]>>;
export type FollowUpState = keyof typeof followUps;
export const isFollowUp = (value: string): value is FollowUpState => value in followUps;

export type Zone = { x: number; y: number; width: number; height: number };

/** Ce qu'un jugement montre : l'écran d'un pas d'un rejeu ou du dernier rejeu d'un parcours, ou une image jointe. */
export type Shown = {
  run?: number;
  step?: number;
  journey?: string;
  zone?: Zone;
  /** Image jointe, PNG ou JPEG, quand le jugement ne porte pas sur l'écran d'un pas. */
  image?: Buffer;
  /** Date de l'image jointe : celle de son fichier. */
  imageAt?: Date;
  /** Ce qui se voit sur cet écran, quand il le précise. */
  note?: string;
};

type Told = Shown & {
  verdict: Verdict;
  observation: string;
  evidence?: string;
  measure?: string;
  ownerWords?: string;
  author: string;
  role: JudgeRole;
  /** Autres écrans du même constat : un défaut vu sur plusieurs écrans ou plusieurs parcours est un seul jugement. */
  more?: Shown[];
  mission?: number | null;
};
export type NewJudgment = Told & { criterion: string; severity?: Severity; priority?: number; unit?: string; measuredBy?: string };
export type Recheck = Told & { judgment: number };

type Db = Pick<pg.Pool, 'query'>;
type Judged = { project: { id: number; name: string }; criteria: CriteriaFile | null };
type Picture = ImageSize & { bytes: Buffer };
type Target = { journey: number | null; unit: number | null; run: number | null; step: number | null; picture: Picture | null; zone: Zone | null; note: string | null; seenAt: Date | null };

const trimmed = (text: string | undefined): string | null => text?.trim() || null;
const imageBytes = 6 * 1024 * 1024;
const measuredForm = /^(point|règle|affichage|parcours):\S+$/;

/** Premier refus d'un écran tel qu'il est désigné. */
export function shownFault(input: Shown): string | undefined {
  if (input.step !== undefined && input.run === undefined && !input.journey) return 'Un pas se désigne avec son rejeu ou son parcours.';
  if (input.step !== undefined && input.image) return "Un écran est celui d'un pas ou une image jointe, pas les deux.";
  if (input.zone && input.step === undefined && !input.image) return "Une zone se désigne sur l'écran d'un pas ou sur une image jointe.";
  return undefined;
}

/** Premier refus d'un écran de plus : il montre quelque chose. */
const moreFault = (input: Shown): string | undefined =>
  input.run === undefined && !input.journey && !input.image ? 'Un écran de plus se désigne par un rejeu ou un parcours et son pas, ou par une image jointe.' : shownFault(input);

/** Premier refus d'un jugement tel qu'il est écrit, avant toute lecture de la base. */
export function toldFault(input: Told): string | undefined {
  if (!input.author.trim()) return "Le nom de l'auteur du jugement est obligatoire.";
  if (!input.observation.trim()) return "Le constat est obligatoire : ce que l'utilisateur constate, en une phrase.";
  return shownFault(input) ?? (input.more ?? []).map(moreFault).find((fault) => fault !== undefined);
}

/** Premier refus propre à un constat nouveau. */
export function judgmentFault(input: NewJudgment, criteria: CriteriaFile | null): string | undefined {
  const known = criteria?.families.flatMap((f) => f.criteria.map((c) => c.id)) ?? [];
  if (!criteria) return 'Le projet ne déclare aucun critère qualitatif : clé criteria de bench/contract.json.';
  if (!known.includes(input.criterion)) return `Critère inconnu : ${input.criterion} ; critères du projet : ${known.join(', ')}.`;
  if (input.verdict !== 'satisfaisant' && (!input.severity || !input.priority)) return `Un constat « ${input.verdict} » porte sa gravité (${severities.join(', ')}) et sa priorité (1 d'abord, 4 en dernier).`;
  if (input.run === undefined && !input.journey && !input.image && !input.unit) return 'Un jugement référence ce qu\'il juge : un rejeu ou un parcours et son pas, une image jointe, ou une unité du produit.';
  return input.measuredBy === undefined ? undefined : measureFault(input.measuredBy);
}

export const measureFault = (ref: string): string | undefined =>
  measuredForm.test(ref) ? undefined : `Mesure « ${ref} » : point:<jeu>/<point>, règle:<id>, affichage:<règle> ou parcours:<nom> attendu.`;

export const zoneFault = (zone: Zone, image: { width: number; height: number }): string | undefined =>
  [zone.x, zone.y, zone.width, zone.height].every(Number.isFinite) && zone.x >= 0 && zone.y >= 0 && zone.width > 0 && zone.height > 0 && zone.x + zone.width <= image.width && zone.y + zone.height <= image.height
    ? undefined
    : `Zone ${zone.x},${zone.y},${zone.width},${zone.height} hors de l'image jugée, qui fait ${image.width}×${image.height} pixels.`;

const refuse = (fault: string | undefined): void => {
  if (fault) throw new BenchError(fault);
};

function attached(bytes: Buffer): Picture {
  const size = imageSize(bytes);
  if (!size) throw new BenchError('Image jointe illisible : PNG ou JPEG attendu.');
  if (bytes.length > imageBytes) throw new BenchError(`Image jointe de ${Math.ceil(bytes.length / 1048576)} Mo : 6 Mo au plus.`);
  return { ...size, bytes };
}

/** Écran jugé : celui du pas d'un rejeu, ou du dernier rejeu fini du parcours, jamais d'un rejeu plus ancien. */
async function judgedScreen(db: Db, project: Judged['project'], input: Shown): Promise<{ run: number; picture: Picture } | null> {
  if (input.step === undefined) return null;
  const shot = input.run !== undefined ? await runScreen(db, input.run, input.step) : await lastRunScreen(db, project.name, input.journey ?? '', input.step);
  if (!shot) throw new BenchError(`Parcours ${input.journey}, pas ${input.step} : parcours jamais rejoué ; rejouez-le, ou joignez une image.`);
  return { run: shot.run, picture: { mime: 'image/jpeg', width: shot.width, height: shot.height, bytes: shot.jpeg } };
}

/** Date de ce qui est montré : début du rejeu regardé, sinon date de l'image jointe. */
async function seenAt(db: Db, run: number | null, input: Shown): Promise<Date | null> {
  if (run === null) return input.image ? (input.imageAt ?? null) : null;
  return (await db.query<{ at: Date }>('select started_at as at from run where id = $1', [run])).rows[0]?.at ?? null;
}

async function targetOf(db: Db, project: Judged['project'], input: Shown, unit?: string): Promise<Target> {
  const byRun = input.run === undefined ? undefined : (await db.query<{ id: number; name: string; unit_id: number | null; project_id: number }>(
    'select j.id, j.name, j.unit_id, r.project_id from run r join journey j on j.id = r.journey_id where r.id = $1', [input.run])).rows[0];
  if (input.run !== undefined && !byRun) throw new BenchError(`Rejeu inconnu : ${input.run}.`);
  if (byRun && byRun.project_id !== project.id) throw new BenchError(`Le rejeu ${input.run} n'est pas du projet ${project.name}.`);
  if (byRun && input.journey && byRun.name !== input.journey) throw new BenchError(`Le rejeu ${input.run} est celui de ${byRun.name}, pas de ${input.journey}.`);
  const byName = byRun || !input.journey ? undefined : (await db.query<{ id: number; unit_id: number | null }>('select id, unit_id from journey where project_id = $1 and name = $2', [project.id, input.journey])).rows[0];
  if (input.journey && !byRun && !byName) throw new BenchError(`Parcours inconnu : ${input.journey}.`);
  const units = (await db.query<{ id: number; name: string }>(
    'select u.id, u.name from product_unit u join product_project p on p.product_id = u.product_id where p.project_id = $1 order by u.id', [project.id])).rows;
  const named = unit === undefined ? undefined : units.find((u) => u.name === unit);
  if (unit !== undefined && !named) throw new BenchError(`Unité inconnue : ${unit} ; unités du projet : ${units.map((u) => u.name).join(', ') || 'aucune'}.`);
  const screen = await judgedScreen(db, project, input);
  const picture = screen?.picture ?? (input.image ? attached(input.image) : null);
  if (input.zone && picture) refuse(zoneFault(input.zone, picture));
  const journey = byRun ?? byName;
  const run = screen?.run ?? input.run ?? null;
  return { journey: journey?.id ?? null, unit: named?.id ?? journey?.unit_id ?? null, run, step: input.step ?? null, picture, zone: input.zone ?? null, note: trimmed(input.note), seenAt: await seenAt(db, run, input) };
}

/** Écran de plus d'un jugement. */
async function insertScreen(db: Db, judgment: number, by: string, target: Target, at?: Date): Promise<number> {
  const { rows } = await db.query<{ id: number }>(
    `insert into judgment_screen (judgment_id, at, added_by, note, journey_id, run_id, step, zone, mime, content, width, height)
     values ($1, coalesce($2, now()), $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) returning id`,
    [
      judgment, at ?? null, by.trim(), target.note, target.journey, target.run, target.step, target.zone ? JSON.stringify(target.zone) : null,
      target.picture?.mime ?? null, target.picture?.bytes ?? null, target.picture?.width ?? null, target.picture?.height ?? null,
    ],
  );
  const id = rows[0]?.id;
  if (id === undefined) throw new BenchError('Écran non enregistré.');
  return id;
}

/** Enregistre les écrans de plus d'un jugement ; rend ce qu'ils montrent. */
async function insertMore(db: Db, project: Judged['project'], judgment: number, by: string, more: Shown[] | undefined): Promise<Target[]> {
  const targets: Target[] = [];
  for (const shown of more ?? []) {
    const target = await targetOf(db, project, shown);
    await insertScreen(db, judgment, by, target);
    targets.push(target);
  }
  return targets;
}

type Row = { criterion: string; severity: Severity | null; priority: number | null; status: JudgmentState | null; measuredBy: string | null; rechecks: number | null };

async function insert(db: Db, project: number, input: Told, target: Target, row: Row): Promise<number> {
  const { rows } = await db.query<{ id: number }>(
    `insert into judgment (project_id, unit_id, criterion, verdict, severity, priority, observation, evidence, measure, owner_words, author, role,
                           journey_id, run_id, step, zone, status, measured_by, rechecks_id, mission_id)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20) returning id`,
    [
      project, target.unit, row.criterion, input.verdict, row.severity, row.priority, input.observation.trim(), trimmed(input.evidence), trimmed(input.measure), trimmed(input.ownerWords),
      input.author.trim(), input.role, target.journey, target.run, target.step, input.zone ? JSON.stringify(input.zone) : null, row.status, row.measuredBy, row.rechecks, input.mission ?? null,
    ],
  );
  const id = rows[0]?.id;
  if (id === undefined) throw new BenchError('Jugement non enregistré.');
  if (target.picture) {
    const { mime, width, height, bytes } = target.picture;
    await db.query('insert into judgment_image (judgment_id, mime, content, width, height) values ($1, $2, $3, $4, $5)', [id, mime, bytes, width, height]);
  }
  return id;
}

/** Joue un travail d'un seul tenant : tout est écrit, ou rien. */
async function whole<T>(pool: pg.Pool, work: (db: Db) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('begin');
    const done = await work(client);
    await client.query('commit');
    return done;
  } catch (error) {
    await client.query('rollback').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/** Enregistre un jugement ; un constat naît ouvert, un jugement satisfaisant n'attend pas de suite. */
export async function recordJudgment(pool: pg.Pool, judged: Judged, input: NewJudgment): Promise<{ judgment: number; status: JudgmentState | null }> {
  refuse(toldFault(input) ?? judgmentFault(input, judged.criteria));
  const status = input.verdict === 'satisfaisant' ? null : 'ouvert';
  return whole(pool, async (db) => {
    const target = await targetOf(db, judged.project, input, input.unit);
    const ranked = input.verdict === 'satisfaisant' ? { severity: null, priority: null } : { severity: input.severity ?? null, priority: input.priority ?? null };
    const id = await insert(db, judged.project.id, input, target, { criterion: input.criterion, ...ranked, status, measuredBy: input.measuredBy ?? null, rechecks: null });
    await insertMore(db, judged.project, id, input.author, input.more);
    await insertEvent(db, judged.project.id, 'judgment', { run: target.run ?? undefined, actor: input.author.trim(), detail: { judgment: id, criterion: input.criterion, verdict: input.verdict }, mission: input.mission });
    return { judgment: id, status };
  });
}

type Current = {
  id: number; project_id: number; author: string; status: JudgmentState | null; criterion: string; severity: Severity | null; priority: number | null; fixed_by: string | null; rechecks_id: number | null;
  at: Date; observation: string; evidence: string | null; fix: string | null; measured_by: string | null;
};

async function current(db: Db, id: number, project: number | null): Promise<Current> {
  const { rows } = await db.query<Current>(
    'select id, project_id, author, status, criterion, severity, priority, fixed_by, rechecks_id, at, observation, evidence, fix, measured_by from judgment where id = $1 and ($2::int is null or project_id = $2) for update', [id, project]);
  if (!rows[0]) throw new BenchError(`Aucun jugement ${id}${project === null ? '' : ' dans ce projet'}.`);
  return rows[0];
}

const sameName = (a: string, b: string): boolean => a.trim().toLowerCase() === b.trim().toLowerCase();

/** Suite qui consigne une correction : ni un écran ajouté ni une réunion, qui redisent l'état sans le changer. */
const fixEvent = "detail->'screen' is null and detail->'merged' is null";

/** Date de la dernière correction consignée d'un jugement. */
async function fixedAt(db: Db, judgment: number): Promise<Date | null> {
  const { rows } = await db.query<{ at: Date | null }>(
    `select max(at) as at from loop_event where kind = 'judgment-follow-up' and detail->>'judgment' = $1 and detail->>'status' = 'corrigé' and ${fixEvent}`, [String(judgment)]);
  return rows[0]?.at ?? null;
}

const dayTime = (at: Date): string => at.toLocaleString('fr-FR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });

/** Refus d'une revérification qui ne montre rien de postérieur à la correction : rejeu commencé avant elle, image plus ancienne, ou rien de daté. */
export function staleFault(judgment: number, fixed: Date | null, shown: readonly Pick<Target, 'run' | 'seenAt'>[]): string | undefined {
  if (!fixed) return undefined;
  const what = (t: Pick<Target, 'run' | 'seenAt'>): string => (t.run === null ? 'image jointe' : `rejeu ${t.run}`);
  const undated = shown.find((t) => !t.seenAt);
  if (undated) return `Revérification du jugement ${judgment} : ${what(undated)} sans date ; elle montre un rejeu ou une image postérieurs à la correction du ${dayTime(fixed)}.`;
  const old = shown.find((t) => t.seenAt && t.seenAt.getTime() <= fixed.getTime());
  return old?.seenAt
    ? `Revérification du jugement ${judgment} : ${what(old)} du ${dayTime(old.seenAt)}, antérieur à la correction du ${dayTime(fixed)} ; rejouez le parcours, ou joignez une image prise depuis.`
    : undefined;
}

/** Revérifie un jugement corrigé par un nouveau jugement : satisfaisant, il clôt le premier ; sinon il le rouvre. */
export async function recheckJudgment(pool: pg.Pool, judged: Judged, input: Recheck): Promise<{ judgment: number; rechecks: number; status: JudgmentState }> {
  refuse(toldFault(input));
  return whole(pool, async (db) => {
    const first = await current(db, input.judgment, judged.project.id);
    if (first.status !== 'corrigé') throw new BenchError(`Le jugement ${first.id} est ${first.status ? `« ${first.status} »` : 'sans suite attendue'} : seul un jugement corrigé se revérifie.`);
    if (first.fixed_by && sameName(first.fixed_by, input.author)) throw new BenchError(`${first.fixed_by} a corrigé le jugement ${first.id} : un autre auteur le revérifie.`);
    if (input.run === undefined && !input.journey && !input.image) throw new BenchError("Une revérification référence ce qu'elle a regardé : un rejeu ou un parcours et son pas, ou une image jointe.");
    const target = await targetOf(db, judged.project, input);
    const more: Target[] = [];
    for (const shown of input.more ?? []) more.push(await targetOf(db, judged.project, shown));
    refuse(staleFault(first.id, await fixedAt(db, first.id), [target, ...more]));
    const held = input.verdict === 'satisfaisant' ? { severity: null, priority: null } : { severity: first.severity, priority: first.priority };
    const id = await insert(db, judged.project.id, input, target, { criterion: first.criterion, ...held, status: null, measuredBy: null, rechecks: first.id });
    for (const screen of more) await insertScreen(db, id, input.author, screen);
    const status: JudgmentState = input.verdict === 'satisfaisant' ? 'revérifié' : 'ouvert';
    await db.query('update judgment set status = $2 where id = $1', [first.id, status]);
    await insertEvent(db, judged.project.id, 'judgment-follow-up', { run: target.run ?? undefined, actor: input.author.trim(), detail: { judgment: first.id, status, by: id, note: input.observation.trim() }, mission: input.mission });
    return { judgment: id, rechecks: first.id, status };
  });
}

export type FollowUp = { judgment: number; status?: FollowUpState; note?: string; measuredBy?: string; by: string; mission?: number | null };

/** Consigne la suite d'un jugement, ou ce qui le mesure désormais. */
export async function followJudgment(pool: pg.Pool, project: number | null, input: FollowUp): Promise<{ judgment: number; status: JudgmentState | null; measuredBy?: string }> {
  const { status, measuredBy } = input;
  if (!input.by.trim()) throw new BenchError('Le nom de qui consigne la suite est obligatoire (by).');
  if (!status && !measuredBy) throw new BenchError(`Suite attendue : ${Object.keys(followUps).join(', ')}, ou ce qui mesure désormais le constat (measuredBy).`);
  refuse(measuredBy === undefined ? undefined : measureFault(measuredBy));
  const note = trimmed(input.note);
  if (status === 'corrigé' && !note) throw new BenchError('Un jugement corrigé dit ce qui le corrige (note) : commit, ou changement fait.');
  if (status === 'non retenu' && !note) throw new BenchError('Un jugement non retenu porte sa raison (note).');
  return whole(pool, async (db) => {
    const now = await current(db, input.judgment, project);
    if (!now.status) throw new BenchError(`Le jugement ${now.id} n'attend pas de suite.`);
    const from: readonly JudgmentState[] = status ? followUps[status] : [now.status];
    if (!from.includes(now.status)) throw new BenchError(`Le jugement ${now.id} est « ${now.status} » : « ${status} » se consigne depuis ${from.map((s) => `« ${s} »`).join(', ')}.`);
    await db.query(
      `update judgment set status = coalesce($2, status), measured_by = coalesce($3, measured_by),
              fix = case when $2 = 'corrigé' then $4 when $2 = 'ouvert' then null else fix end,
              fixed_by = case when $2 = 'corrigé' then $5 when $2 = 'ouvert' then null else fixed_by end
        where id = $1`,
      [now.id, status ?? null, measuredBy ?? null, note, input.by.trim()],
    );
    await insertEvent(db, now.project_id, 'judgment-follow-up', {
      actor: input.by.trim(),
      detail: { judgment: now.id, status: status ?? now.status, ...(note ? { note } : {}), ...(measuredBy ? { measuredBy } : {}) },
      mission: input.mission,
    });
    return { judgment: now.id, status: status ?? now.status, ...(measuredBy ? { measuredBy } : {}) };
  });
}

/** Rattache des écrans de plus à un jugement : le même défaut vu ailleurs reste un seul jugement. */
export async function attachScreens(pool: pg.Pool, project: number | null, input: { judgment: number; by: string; screens: Shown[]; mission?: number | null }): Promise<{ judgment: number; screens: number[] }> {
  if (!input.by.trim()) throw new BenchError("Le nom de qui rattache l'écran est obligatoire (by).");
  if (!input.screens.length) throw new BenchError('Écran attendu : un rejeu ou un parcours et son pas, ou une image jointe.');
  refuse(input.screens.map(moreFault).find((fault) => fault !== undefined));
  return whole(pool, async (db) => {
    const now = await current(db, input.judgment, project);
    const { rows } = await db.query<{ id: number; name: string }>('select id, name from project where id = $1', [now.project_id]);
    if (!rows[0]) throw new BenchError(`Projet du jugement ${now.id} inconnu.`);
    const screens: number[] = [];
    for (const shown of input.screens) {
      const target = await targetOf(db, rows[0], shown);
      const screen = await insertScreen(db, now.id, input.by, target);
      screens.push(screen);
      await insertEvent(db, now.project_id, 'judgment-follow-up', {
        run: target.run ?? undefined, actor: input.by.trim(), detail: { judgment: now.id, status: now.status, screen, ...(target.note ? { note: target.note } : {}) }, mission: input.mission,
      });
    }
    return { judgment: now.id, screens };
  });
}

const stateRank = (status: JudgmentState): number => judgmentStates.indexOf(status);

/**
 * Réunit des jugements du même défaut en un seul : ce que chacun montrait devient un écran du jugement gardé, sa suite
 * et ses revérifications le rejoignent, puis il disparaît. Le jugement gardé prend l'état le moins avancé, la gravité la
 * plus forte et la priorité la plus haute.
 */
export async function mergeJudgments(
  pool: pg.Pool,
  project: number | null,
  input: { judgment: number; merged: number[]; by: string; observation?: string; mission?: number | null },
): Promise<{ judgment: number; merged: number[]; status: JudgmentState }> {
  if (!input.by.trim()) throw new BenchError('Le nom de qui réunit les jugements est obligatoire (by).');
  const ids = [...new Set(input.merged)].sort((a, b) => a - b);
  if (!ids.length || ids.includes(input.judgment)) throw new BenchError('Jugements à réunir attendus : le jugement gardé, puis au moins un autre.');
  return whole(pool, async (db) => {
    const kept = await current(db, input.judgment, project);
    const others: Current[] = [];
    for (const id of ids) others.push(await current(db, id, kept.project_id));
    const all = [kept, ...others];
    const odd = all.find((g) => g.status === null);
    if (odd) throw new BenchError(`Le jugement ${odd.id} ${odd.rechecks_id === null ? "n'attend pas de suite" : `revérifie le jugement ${odd.rechecks_id}`} : seuls des constats se réunissent.`);
    const apart = others.find((g) => g.criterion !== kept.criterion);
    if (apart) throw new BenchError(`Le jugement ${apart.id} porte sur ${apart.criterion}, le jugement ${kept.id} sur ${kept.criterion} : un même défaut relève d'un même critère.`);
    for (const g of others) {
      await db.query(
        `insert into judgment_screen (judgment_id, at, added_by, note, journey_id, run_id, step, zone, mime, content, width, height)
         select $2, g.at, g.author, $3, g.journey_id, g.run_id, g.step, g.zone, i.mime, i.content, i.width, i.height
           from judgment g left join judgment_image i on i.judgment_id = g.id where g.id = $1`,
        [g.id, kept.id, [g.observation, g.evidence ? `Preuve : ${g.evidence}` : null].filter((part) => part !== null).join(' ')],
      );
      await db.query('update judgment_screen set judgment_id = $2 where judgment_id = $1', [g.id, kept.id]);
      await db.query('update judgment set rechecks_id = $2 where rechecks_id = $1', [g.id, kept.id]);
      await db.query(
        `update loop_event set detail = detail || jsonb_build_object('judgment', $2::int, 'from', $1::int)
          where kind in ('judgment', 'judgment-follow-up') and detail->>'judgment' = $1::text`, [g.id, kept.id]);
    }
    const least = all.reduce((a, b) => (stateRank(b.status ?? 'ouvert') < stateRank(a.status ?? 'ouvert') ? b : a));
    const status = least.status ?? 'ouvert';
    const fixed = status === fixedState ? await db.query<{ note: string | null; actor: string | null }>(
      `select detail->>'note' as note, actor from loop_event where kind = 'judgment-follow-up' and detail->>'judgment' = $1 and detail->>'status' = 'corrigé' and ${fixEvent} order by id desc limit 1`, [String(kept.id)]) : null;
    const worst = severities.find((sev) => all.some((g) => g.severity === sev)) ?? null;
    const first = Math.min(...all.map((g) => g.priority ?? 4));
    await db.query(
      `update judgment set status = $2, severity = $3, priority = $4, observation = coalesce($5, observation), measured_by = coalesce(measured_by, $6),
              fix = case when $2 = 'corrigé' then coalesce($7, fix) else fix end, fixed_by = case when $2 = 'corrigé' then coalesce($8, fixed_by) else fixed_by end
        where id = $1`,
      [kept.id, status, worst, first, trimmed(input.observation), others.find((g) => g.measured_by)?.measured_by ?? null, fixed?.rows[0]?.note ?? least.fix, fixed?.rows[0]?.actor ?? least.fixed_by],
    );
    await db.query('delete from judgment where id = any($1::int[])', [ids]);
    await insertEvent(db, kept.project_id, 'judgment-follow-up', {
      actor: input.by.trim(),
      detail: { judgment: kept.id, status, merged: ids, note: `Réunit ${ids.length > 1 ? 'les jugements' : 'le jugement'} ${ids.join(', ')} : même défaut vu sur plusieurs écrans.` },
      mission: input.mission,
    });
    return { judgment: kept.id, merged: ids, status };
  });
}

/** Retire un jugement déposé pour un essai, avec ses revérifications et ses événements ; seul son auteur le retire, avant toute suite d'un autre. */
export async function withdrawJudgment(pool: pg.Pool, project: number | null, input: { judgment: number; by: string }): Promise<{ judgment: number; withdrawn: true }> {
  return whole(pool, async (db) => {
    const now = await current(db, input.judgment, project);
    if (!sameName(now.author, input.by)) throw new BenchError(`Le jugement ${now.id} est de ${now.author} : seul son auteur le retire.`);
    if (now.rechecks_id !== null) throw new BenchError(`Le jugement ${now.id} revérifie le jugement ${now.rechecks_id} : il reste avec lui.`);
    await db.query(
      `delete from loop_event where kind in ('judgment', 'judgment-follow-up') and detail->>'judgment' in (select id::text from judgment where id = $1 or rechecks_id = $1)`, [now.id]);
    await db.query('delete from judgment where id = $1', [now.id]);
    return { judgment: now.id, withdrawn: true };
  });
}

export type JudgmentStep = {
  at: Date; by: string; status: JudgmentState | null; note: string | null; measuredBy: string | null; recheck: number | null;
  /** Écran rattaché par cette suite. */
  screen: number | null;
  /** Jugement réuni à celui-ci, d'où vient cette suite. */
  from: number | null;
};
/** Écran d'un jugement ; ref 0 : son premier écran, sinon le numéro de l'écran de plus. */
export type JudgmentScreen = {
  ref: number; at: Date; by: string; note: string | null; journey: string | null; run: number | null; step: number | null; stepLabel: string | null;
  zone: Zone | null; image: { width: number; height: number } | null;
};
export type Judgment = {
  id: number;
  at: Date;
  project: string;
  unit: string | null;
  unitLabel: string | null;
  criterion: string;
  verdict: Verdict;
  severity: Severity | null;
  priority: number | null;
  observation: string;
  evidence: string | null;
  measure: string | null;
  ownerWords: string | null;
  author: string;
  role: JudgeRole;
  journey: string | null;
  run: number | null;
  step: number | null;
  stepLabel: string | null;
  zone: Zone | null;
  image: { width: number; height: number } | null;
  status: JudgmentState | null;
  fix: string | null;
  measuredBy: string | null;
  rechecks: number | null;
  /** Tous ses écrans, le premier d'abord ; vide pour un jugement qui ne désigne qu'une unité du produit. */
  screens: JudgmentScreen[];
  history: JudgmentStep[];
};

type ScreenRow = Omit<JudgmentScreen, 'stepLabel' | 'at'> & { at: string; label: string | null; action: Action | null };
type ReadRow = Omit<Judgment, 'stepLabel' | 'history' | 'screens'> & { label: string | null; action: Action | null; screens: ScreenRow[]; history: (Omit<JudgmentStep, 'at'> & { at: string })[] };

export type JudgmentFilter = { project?: number; projects?: number[]; ids?: number[]; runs?: number[]; criterion?: string; states?: readonly JudgmentState[] };

/** Jugements, les ouverts avant les corrigés puis les clos, du plus prioritaire au moins prioritaire ; chacun avec ses écrans et son histoire. */
export async function listJudgments(db: Db, filter: JudgmentFilter = {}): Promise<Judgment[]> {
  const { rows } = await db.query<ReadRow>(
    `select g.id, g.at, p.name as project, u.name as unit, u.label as "unitLabel", g.criterion, g.verdict, g.severity, g.priority, g.observation, g.evidence, g.measure,
            g.owner_words as "ownerWords", g.author, g.role, j.name as journey, g.run_id as run, g.step, j.step_labels->>(g.step - 1) as label, j.definition->'actions'->(g.step - 1) as action, g.zone,
            case when i.judgment_id is null then null else jsonb_build_object('width', i.width, 'height', i.height) end as image,
            g.status, g.fix, g.measured_by as "measuredBy", g.rechecks_id as rechecks,
            (select coalesce(jsonb_agg(to_jsonb(x) - 'pos' order by x.pos), '[]') from (
               select 0 as pos, 0 as ref, g.at, g.author as by, null::text as note, j.name as journey, g.run_id as run, g.step, j.step_labels->>(g.step - 1) as label,
                      j.definition->'actions'->(g.step - 1) as action, g.zone,
                      case when i.judgment_id is null then null else jsonb_build_object('width', i.width, 'height', i.height) end as image
                where g.journey_id is not null or g.run_id is not null or i.judgment_id is not null
               union all
               select s.id, s.id, s.at, s.added_by, s.note, sj.name, s.run_id, s.step, sj.step_labels->>(s.step - 1), sj.definition->'actions'->(s.step - 1), s.zone,
                      case when s.content is null then null else jsonb_build_object('width', s.width, 'height', s.height) end
                 from judgment_screen s left join journey sj on sj.id = s.journey_id where s.judgment_id = g.id) x) as screens,
            coalesce((select jsonb_agg(jsonb_build_object('at', e.at, 'by', e.actor, 'status', e.detail->>'status', 'note', e.detail->>'note', 'measuredBy', e.detail->>'measuredBy', 'recheck', (e.detail->>'by')::int,
                                                          'screen', (e.detail->>'screen')::int, 'from', (e.detail->>'from')::int) order by e.id)
                        from loop_event e where e.kind = 'judgment-follow-up' and e.detail->>'judgment' = g.id::text), '[]') as history
       from judgment g join project p on p.id = g.project_id
       left join product_unit u on u.id = g.unit_id left join journey j on j.id = g.journey_id left join judgment_image i on i.judgment_id = g.id
      where ($1::int[] is null or g.project_id = any($1)) and ($2::int[] is null or g.id = any($2))
        and ($3::int[] is null or g.run_id = any($3) or exists (select 1 from judgment_screen s where s.judgment_id = g.id and s.run_id = any($3)))
        and ($4::text is null or g.criterion = $4) and ($5::text[] is null or g.status = any($5))
      order by case when g.status = any($6::text[]) then 0 when g.status = 'corrigé' then 1 else 2 end, g.priority nulls last, array_position(array['bloquant', 'majeur', 'mineur'], g.severity) nulls last, g.id`,
    [filter.project !== undefined ? [filter.project] : (filter.projects ?? null), filter.ids ?? null, filter.runs ?? null, filter.criterion ?? null, filter.states ?? null, openStates],
  );
  const stepLabel = (step: number | null, label: string | null, action: Action | null): string | null => (step === null ? null : (label ?? (action ? describeAction(action) : null)));
  return rows.map(({ label, action, history, screens, ...row }) => ({
    ...row,
    stepLabel: stepLabel(row.step, label, action),
    screens: screens.map(({ label: named, action: done, at, ...screen }) => ({ ...screen, at: new Date(at), stepLabel: stepLabel(screen.step, named, done) })),
    history: history.map((h) => ({ ...h, at: new Date(h.at) })),
  }));
}

/** Image jugée : celle du premier écran du jugement, ou d'un de ses écrans de plus (ref). */
export async function judgmentImage(db: Db, id: number, ref = 0): Promise<{ mime: string; content: Buffer } | undefined> {
  if (!ref) return (await db.query<{ mime: string; content: Buffer }>('select mime, content from judgment_image where judgment_id = $1', [id])).rows[0];
  return (await db.query<{ mime: string; content: Buffer }>('select mime, content from judgment_screen where judgment_id = $1 and id = $2 and content is not null', [id, ref])).rows[0];
}

export type OpenJudgments = {
  open: number;
  /** Corrigés à revérifier : comptés à part, jamais parmi les ouverts. */
  fixed: number;
  bySeverity: Record<Severity, number>;
  worst: { id: number; severity: Severity; priority: number; criterion: string; observation: string } | null;
};

/** Décompte des jugements ouverts et le plus grave d'entre eux ; à part, les corrigés à revérifier. */
export function openJudgments(list: readonly Judgment[]): OpenJudgments {
  const open = list.filter((g) => g.status !== null && openStates.some((s) => s === g.status));
  const of = (severity: Severity): Judgment[] => open.filter((g) => g.severity === severity).sort((a, b) => (a.priority ?? 9) - (b.priority ?? 9) || a.id - b.id);
  const worst = severities.flatMap(of)[0];
  return {
    open: open.length,
    fixed: list.filter((g) => g.status === fixedState).length,
    bySeverity: { bloquant: of('bloquant').length, majeur: of('majeur').length, mineur: of('mineur').length },
    worst: worst?.severity && worst.priority ? { id: worst.id, severity: worst.severity, priority: worst.priority, criterion: worst.criterion, observation: worst.observation } : null,
  };
}
