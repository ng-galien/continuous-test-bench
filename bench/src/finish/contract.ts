import fs from 'node:fs';
import path from 'node:path';
import * as z from 'zod';
import { readJson, schemaField, versionField, zodFaults, type Fault } from '../settings/versions.ts';

/** Contrat de finition d'un jeu, référentiel de son genre et réponses aux points jugés. */

export const levels = ['essential', 'expected', 'polish'] as const;
export type Level = (typeof levels)[number];
export const levelLabels: Record<Level, string> = { essential: 'Essentiel au contrôle', expected: 'Attendu', polish: 'Finition' };

export const answerVerdicts = ['present', 'absent', 'defective'] as const;
export type AnswerVerdict = (typeof answerVerdicts)[number];

export const slug = z.string().regex(/^[a-z0-9][a-z0-9-]*$/, { error: 'minuscules, chiffres et tirets' });
export const label = z.string().trim().refine((text) => /^\S+(\s+\S+){1,3}$/.test(text), { message: 'libellé de deux à quatre mots attendu' });
export const level = z.enum(levels);
const share = z.number().min(0).max(1);
const point3 = z.tuple([z.number(), z.number(), z.number()]);

export const bounds = z
  .strictObject({ atLeast: z.number().optional(), atMost: z.number().optional() })
  .refine((b) => b.atLeast !== undefined || b.atMost !== undefined, { message: 'atLeast ou atMost attendu' });
export type Bounds = z.infer<typeof bounds>;

const condition = z
  .strictObject({
    path: z.string().min(1).describe("Chemin dans l'état lu du jeu : vehicle.up.1"),
    equals: z.union([z.string(), z.number(), z.boolean()]).optional(),
    atLeast: z.number().optional(),
    atMost: z.number().optional(),
  })
  .refine((c) => c.equals !== undefined || c.atLeast !== undefined || c.atMost !== undefined, { message: 'equals, atLeast ou atMost attendu' });
export type Condition = z.infer<typeof condition>;

const command = z
  .strictObject({
    release: z.array(z.string().min(1)).optional(),
    press: z.array(z.string().min(1)).optional().describe('Touches tenues jusqu’à release ou la fin de la vue'),
    step: z.number().int().min(0).max(3600).optional().describe('Pas de simulation'),
    until: condition.optional().describe('Arrête step dès que l’état lu la satisfait'),
  })
  .refine((c) => c.until === undefined || c.step !== undefined, { message: 'until demande step, nombre de pas au plus' });
export type Command = z.infer<typeof command>;

const look = z.strictObject({
  from: point3.describe('Mètres dans le repère de l’objet suivi : droite, haut, arrière'),
  to: point3,
  fov: z.number().min(5).max(120),
});

const zone = z.union(
  [
    z.strictObject({ rect: z.tuple([share, share, share, share]).describe('Gauche, haut, droite, bas, en parts de l’image') }),
    z.strictObject({ around: point3, radius: share.describe('Part de la hauteur de l’image') }),
    z.strictObject({ outline: z.array(point3).min(3).describe('Contour en points du repère de l’objet suivi') }),
  ],
  { error: 'rect, around et radius, ou outline attendu' },
);
export type Zone = z.infer<typeof zone>;

const scene = {
  pose: z.record(z.string(), z.unknown()).optional().describe('Arguments de pose de la prise, posés sur ceux du contrat'),
  play: z.array(command).optional(),
  look: look.optional(),
  only: z.array(z.string().min(1)).min(1).optional().describe('Parties dessinées seules'),
  without: z.array(z.string().min(1)).min(1).optional().describe('Parties retirées de l’image'),
  expect: z.array(condition).optional().describe('État qui dit la situation établie'),
};

const view = z.strictObject({
  label: z.string().min(1).optional(),
  ...scene,
  zone: zone.optional(),
  screen: z.string().min(1).optional().describe('Élément de la page capturé à la place du canvas (sélecteur CSS)'),
  margin: z.number().min(0).max(10).optional().describe('Contexte montré autour de la zone, en parts de sa taille'),
  burst: z.strictObject({ frames: z.number().int().min(2).max(60), every: z.number().int().min(1).max(120) }).optional(),
  control: z
    .strictObject({
      ...scene,
      poseFrom: z.record(z.string(), z.string().min(1)).optional().describe('Arguments de pose lus dans l’état atteint par la capture : même place, sans le passage'),
    })
    .optional()
    .describe('Témoin : la même vue sans l’élément attendu'),
  inverse: z.strictObject(scene).optional().describe('Contre-épreuve : la même vue, élément retiré ou état contraire ; jouée par --inverse'),
  present: bounds.optional().describe('Seuil de cette vue, à la place de celui du point'),
  absent: bounds.optional(),
});
export type View = z.infer<typeof view>;

/** Ce qu'une mesure de son lit. */
export const soundRead = {
  read: z.enum(['level', 'peak', 'centroid', 'band']).describe('Niveau moyen ou plus fort depuis la pose (dB sous la pleine échelle), fréquence moyenne (Hz), part de la puissance dans band'),
  band: z.tuple([z.number().min(0), z.number().min(0)]).optional().describe('Fréquences basse et haute, en Hz'),
  during: z.number().int().min(100).max(10_000).optional().describe('Durée écoutée en ms ; 600 par défaut'),
};

const over = z.enum(['max', 'min', 'mean']).optional().describe('Image retenue d’une rafale ; max par défaut');
const delta = z.number().int().min(1).max(255);

const measure = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('gap') }).describe('Part de la zone où rien n’est dessiné : fond visible à travers les parties seules'),
  z.strictObject({ kind: z.literal('change'), toward: z.enum(['any', 'lighter', 'darker', 'redder']), delta, over }).describe('Part de la zone qui diffère du témoin'),
  z.strictObject({ kind: z.literal('motion'), delta, over }).describe('Part de la zone qui change entre la première image d’une rafale et les suivantes'),
  z.strictObject({ kind: z.literal('state'), path: z.string().min(1), against: z.literal('control').optional() }).describe('Valeur de l’état lu, ou son écart avec le témoin'),
  z.strictObject({ kind: z.literal('distance'), from: z.string().min(1), to: z.string().min(1) }).describe('Distance entre deux points de l’état lu, donnés par leur chemin'),
  z.strictObject({ kind: z.literal('render'), read: z.enum(['calls', 'triangles', 'frame-ms']) }).describe('Compteur de rendu que donne la prise : appels de dessin, triangles, temps d’une image'),
  z
    .strictObject({ kind: z.literal('sound'), ...soundRead, against: z.literal('control').optional() })
    .describe('Son du jeu relevé dans la page, ou son écart avec le témoin'),
  z.strictObject({ kind: z.literal('text'), pattern: z.string().min(1).optional() }).describe('Taille en pixels du texte affiché ; 0 quand il manque'),
  z.strictObject({ kind: z.literal('contrast') }).describe('Contraste du texte sur son fond, tel qu’affiché'),
]);
export type Measure = z.infer<typeof measure>;

const pointBase = {
  id: slug,
  label,
  level,
  covers: z.array(slug).min(1).describe('Entrées du référentiel couvertes'),
  views: z.array(view).min(1),
};
const measuredPoint = z.strictObject({ ...pointBase, measure, present: bounds, absent: bounds });
const judgedPoint = z.strictObject({ ...pointBase, question: z.string().min(1) });
export type MeasuredPoint = z.infer<typeof measuredPoint>;
export type JudgedPoint = z.infer<typeof judgedPoint>;
export type Point = MeasuredPoint | JudgedPoint;
export const isMeasured = (point: Point): point is MeasuredPoint => 'measure' in point;

export const finishSchema = z
  .strictObject({
    $schema: schemaField,
    version: versionField('finish', true),
    game: slug,
    label: z.string().min(1),
    genre: z.string().min(1).describe('Référentiel du genre, chemin relatif au contrat'),
    page: z.strictObject({
      url: z.url(),
      viewport: z.strictObject({ width: z.number().int().min(200), height: z.number().int().min(200) }),
      canvas: z.string().min(1),
      probe: z.string().regex(/^[A-Za-z_$][\w$]*$/, { error: 'nom de variable globale attendu' }).describe('Nom global de la prise de mise au point'),
      engine: z.string().min(1).optional().describe('Moteur d’image attendu, tel que la prise le dit'),
      storage: z.record(z.string(), z.string()).optional(),
      blocked: z.array(z.string().min(1)).optional().describe('Adresses refusées à la page (motifs glob)'),
    }),
    seed: z.number().int().describe('Graine du hasard, reprise après chaque pose'),
    stepsPerSecond: z.number().int().min(10).max(1000),
    pose: z.record(z.string(), z.unknown()).describe('Arguments de pose par défaut'),
    tolerance: z.strictObject({ level: z.number().int().min(0).max(255), share }).describe('Écart admis entre deux captures de la même situation'),
    points: z.array(z.union([measuredPoint, judgedPoint], { error: 'point mesuré (measure, present, absent) ou jugé (question) attendu' })).min(1),
    notApplicable: z.record(slug, z.string().min(1)).optional().describe('Entrées du référentiel sans objet, avec leur raison'),
  })
  .meta({ title: "Contrat de finition d'un jeu", description: 'points attendus, situations, captures ciblées et vérifications' });
export type FinishContract = z.infer<typeof finishSchema>;

export const genreSchema = z
  .strictObject({
    $schema: schemaField,
    version: versionField('genre', true),
    genre: slug,
    label: z.string().min(1),
    entries: z.array(z.strictObject({ id: slug, label, level, description: z.string().min(1) })).min(1),
  })
  .meta({ title: 'Référentiel de finition d’un genre de jeu', description: 'ce que contient un jeu fini de ce genre' });
export type Genre = z.infer<typeof genreSchema>;

const answer = z.strictObject({
  verdict: z.enum(answerVerdicts),
  reason: z.string().min(1),
  by: z.string().min(1),
  capture: z.string().min(1).describe('Empreinte des captures jugées'),
});
export type Answer = z.infer<typeof answer>;

export const answersSchema = z
  .strictObject({ $schema: schemaField, version: versionField('answers', true), answers: z.record(slug, answer) })
  .meta({ title: 'Réponses d’un relecteur', description: 'verdict et raison de chaque point jugé d’un contrat de finition' });
export type Answers = z.infer<typeof answersSchema>;

export type FinishFiles = { contract: FinishContract; genre: Genre; answers: Answers; contractFile: string; genreFile: string; answersFile: string; reportFile: string };

const read = (file: string): string => fs.readFileSync(file, 'utf8');

export function parsed<T>(file: string, shape: z.ZodType<T>, faults: Fault[]): T | undefined {
  const shown = path.basename(file);
  const text = readJson(file, shown, read);
  if ('fault' in text) {
    faults.push(text.fault);
    return undefined;
  }
  const result = shape.safeParse(text.raw);
  if (result.success) return result.data;
  faults.push(...zodFaults(shown, text.raw, result.error));
  return undefined;
}

export const repeated = (names: readonly string[]): string[] => [...new Set(names.filter((name, i) => names.indexOf(name) !== i))];

/** Fautes qu'un schéma ne voit pas : doublons, entrées inconnues du référentiel, mesure sans sa capture. */
function crossFaults(contract: FinishContract, genre: Genre, file: string): Fault[] {
  const faults: Fault[] = [];
  const known = new Set(genre.entries.map((entry) => entry.id));
  for (const id of repeated(contract.points.map((point) => point.id))) faults.push({ file, key: 'points', message: `identifiant en double : ${id}` });
  contract.points.forEach((point, i) => {
    const key = `points[${i}]`;
    for (const id of point.covers) if (!known.has(id)) faults.push({ file, key: `${key}.covers`, message: `entrée absente du référentiel : ${id}` });
    if (!isMeasured(point)) return;
    const { measure: asked } = point;
    const compared = asked.kind === 'change' || ((asked.kind === 'state' || asked.kind === 'sound') && asked.against === 'control');
    if (asked.kind === 'sound' && asked.read === 'band' && !asked.band) faults.push({ file, key: `${key}.measure.band`, message: 'band attendu par la lecture band' });
    point.views.forEach((shown, j) => {
      const at = `${key}.views[${j}]`;
      if (compared && !shown.control) faults.push({ file, key: `${at}.control`, message: `témoin attendu par la mesure ${asked.kind}` });
      if (asked.kind === 'motion' && !shown.burst) faults.push({ file, key: `${at}.burst`, message: 'rafale attendue par la mesure motion' });
      if (asked.kind === 'gap' && !shown.only) faults.push({ file, key: `${at}.only`, message: 'parties seules attendues par la mesure gap' });
      const onScreen = asked.kind === 'text' || asked.kind === 'contrast';
      if (onScreen && !shown.screen) faults.push({ file, key: `${at}.screen`, message: `élément de la page attendu par la mesure ${asked.kind}` });
      if (['gap', 'change', 'motion'].includes(asked.kind) && shown.screen) faults.push({ file, key: `${at}.screen`, message: `la mesure ${asked.kind} porte sur le canvas` });
    });
  });
  const covered = new Set(contract.points.flatMap((point) => point.covers));
  for (const id of Object.keys(contract.notApplicable ?? {})) {
    if (!known.has(id)) faults.push({ file, key: `notApplicable.${id}`, message: 'entrée absente du référentiel' });
    else if (covered.has(id)) faults.push({ file, key: `notApplicable.${id}`, message: 'entrée couverte par un point' });
  }
  return faults;
}

/** Fichiers d'un contrat : `<jeu>.json`, et à côté `<jeu>.answers.json` et `<jeu>.report.json`. */
export function loadFinish(file: string): FinishFiles | { faults: Fault[] } {
  const faults: Fault[] = [];
  const beside = (kind: string): string => file.replace(/\.json$/, `.${kind}.json`);
  const answersFile = beside('answers');
  const contract = parsed(file, finishSchema, faults);
  const genreFile = contract ? path.resolve(path.dirname(file), contract.genre) : '';
  const genre = contract && parsed(genreFile, genreSchema, faults);
  const answers = fs.existsSync(answersFile) ? parsed(answersFile, answersSchema, faults) : { version: 1 as const, answers: {} };
  if (contract && genre) faults.push(...crossFaults(contract, genre, path.basename(file)));
  if (contract && answers) {
    const judged = new Set(contract.points.filter((point) => !isMeasured(point)).map((point) => point.id));
    for (const id of Object.keys(answers.answers)) if (!judged.has(id)) faults.push({ file: path.basename(answersFile), key: `answers.${id}`, message: 'aucun point jugé de ce nom' });
  }
  if (!contract || !genre || !answers || faults.length) return { faults };
  return { contract, genre, answers, contractFile: file, genreFile, answersFile, reportFile: beside('report') };
}
