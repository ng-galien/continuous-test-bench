import fs from 'node:fs';
import type pg from 'pg';
import * as z from 'zod';
import { BenchError } from './common.ts';
import { loadCriteria, type Contract } from './config.ts';
import {
  followJudgment, followUps, isFollowUp, judgeRoles, judgmentStates, listJudgments, pendingStates, recheckJudgment, recordJudgment, severities, verdicts, type Shown,
} from './judgment.ts';

/** Outils MCP des jugements qualitatifs : forme de leurs arguments, texte et travail ; mcp.ts les inscrit. */

export type JudgedProject = { id: number; name: string; pool: pg.Pool; contract: Contract };

const states = Object.keys(followUps).join(', ');
const zone = z.strictObject({ x: z.number(), y: z.number(), width: z.number(), height: z.number() });
const shown = z.strictObject({
  run: z.number().int().optional(),
  journey: z.string().optional(),
  step: z.number().int().optional(),
  zone: zone.optional(),
  image: z.string().optional().describe('Chemin absolu du fichier PNG ou JPEG'),
  note: z.string().optional().describe('Ce qui se voit sur cet écran'),
});

export const judgmentToolShapes = {
  criteria: {},
  judgments: { all: z.boolean().optional(), id: z.number().int().optional(), criterion: z.string().optional(), state: z.enum(judgmentStates).optional() },
  judge: {
    by: z.string().describe("Nom de l'auteur du jugement"),
    role: z.enum(judgeRoles),
    verdict: z.enum(verdicts),
    observation: z.string().describe("Ce que l'utilisateur constate, en une phrase"),
    criterion: z.string().optional().describe('Critère du projet ; inutile avec recheck'),
    severity: z.enum(severities).optional(),
    priority: z.number().int().min(1).max(4).optional(),
    evidence: z.string().optional().describe('Preuve'),
    measure: z.string().optional().describe('Mesure proposée'),
    measuredBy: z.string().optional().describe('point:<jeu>/<point>, règle:<id>, affichage:<règle> ou parcours:<nom>'),
    ownerWords: z.string().optional().describe('Mots du propriétaire, tels quels'),
    run: z.number().int().optional(),
    journey: z.string().optional(),
    step: z.number().int().optional(),
    zone: zone.optional().describe("Zone jugée, en pixels de l'image"),
    more: z.array(shown).optional().describe('Autres écrans du même défaut : un défaut vu sur plusieurs écrans ou plusieurs parcours est un seul jugement'),
    image: z.string().optional().describe('Chemin absolu du fichier PNG ou JPEG'),
    unit: z.string().optional().describe('Unité du produit'),
    recheck: z.number().int().optional().describe('Jugement corrigé à revérifier'),
  },
  judgment_follow_up: {
    judgment: z.number().int(),
    status: z.string().optional().describe(states),
    note: z.string().optional().describe('Commit ou changement pour corrigé ; raison pour non retenu'),
    measuredBy: z.string().optional().describe('point:<jeu>/<point>, règle:<id>, affichage:<règle> ou parcours:<nom>'),
    by: z.string(),
  },
} as const;

type Args<K extends keyof typeof judgmentToolShapes> = z.infer<z.ZodObject<(typeof judgmentToolShapes)[K]>>;

export const judgmentToolTexts = {
  criteria: {
    title: 'Critères qualitatifs',
    description: "Critères au regard desquels le produit du projet est jugé, par famille, avec ce qu'on regarde pour chacun. À lire avant judge. Aucun argument.",
  },
  judgments: {
    title: 'Jugements',
    description:
      "Jugements qualitatifs sur le produit, du plus prioritaire au moins prioritaire : critère, gravité, constat, preuve, écrans et zones jugés, état et suite. Par défaut les ouverts, puis les corrigés à revérifier. " +
      "À lire avant judge : un constat déjà enregistré ne s'enregistre pas deux fois. Arguments : all (tous), id, criterion, state.",
  },
  judge: {
    title: 'Juger',
    description:
      "Enregistre un jugement qualitatif après avoir regardé le produit : verdict au regard d'un critère du projet (criteria), ce que l'utilisateur constate en une phrase, sa preuve, et la mesure qui permettrait au banc de l'attraper. " +
      "Il référence ce qu'il juge : run et step, ou journey et step (écran du dernier rejeu du parcours), avec zone en pixels de l'écran ; ou image (fichier de la machine du banc) ; ou unit. " +
      "Le même défaut vu sur d'autres écrans ou d'autres parcours va dans more, pas dans un autre jugement. " +
      "Un défaut ou une insuffisance porte severity et priority (1 d'abord). recheck : revérifie un jugement qu'un autre a corrigé, sur un rejeu ou une image postérieurs à la correction ; satisfaisant, il le clôt, sinon il le rouvre.",
  },
  judgment_follow_up: {
    title: "Suite d'un jugement",
    description:
      `Consigne la suite d'un jugement (status : ${states}). corrigé porte dans note le commit ou le changement ; non retenu, la raison. ` +
      "measuredBy relie le jugement à ce qui le mesure désormais. « revérifié » vient d'un nouveau jugement (judge avec recheck), par un autre auteur que la correction.",
  },
} as const;

const criteriaOf = (project: JudgedProject) => {
  const criteria = loadCriteria(project.contract);
  if (!criteria) throw new BenchError(`${project.name} ne déclare aucun critère qualitatif : clé criteria de bench/contract.json.`);
  return criteria;
};

async function imageAt(file: string): Promise<{ image: Buffer; imageAt: Date }> {
  try {
    return { image: await fs.promises.readFile(file), imageAt: (await fs.promises.stat(file)).mtime };
  } catch {
    throw new BenchError(`Image absente : ${file}.`);
  }
}

/** Écran désigné par un outil : son image jointe est lue, avec la date de son fichier. */
const shownOf = async ({ image, ...screen }: z.infer<typeof shown>): Promise<Shown> => ({ ...screen, ...(image === undefined ? {} : await imageAt(image)) });

export const judgmentTools = {
  criteria: async (project: JudgedProject) => ({ project: project.name, families: criteriaOf(project).families }),

  judgments: (project: JudgedProject, { all, id, criterion, state }: Args<'judgments'>) =>
    listJudgments(project.pool, { project: project.id, criterion, ...(id === undefined ? { states: state ? [state] : all ? undefined : pendingStates } : { ids: [id] }) }),

  judge: async (project: JudgedProject, { by, image, recheck, criterion, more, ...args }: Args<'judge'>, mission: number | null) => {
    const told = { ...args, author: by, mission, ...(image === undefined ? {} : await imageAt(image)), more: await Promise.all((more ?? []).map(shownOf)) };
    const judged = { project: { id: project.id, name: project.name }, criteria: criteriaOf(project) };
    if (recheck !== undefined) return recheckJudgment(project.pool, judged, { ...told, judgment: recheck });
    if (criterion === undefined) throw new BenchError('Critère attendu (criterion) : outil criteria.');
    return recordJudgment(project.pool, judged, { ...told, criterion });
  },

  judgment_follow_up: async (project: JudgedProject, { status, ...args }: Args<'judgment_follow_up'>, mission: number | null) => {
    if (status !== undefined && !isFollowUp(status)) throw new BenchError(`Suite attendue (status) : ${states}.`);
    return followJudgment(project.pool, project.id, { ...args, status, mission });
  },
};
