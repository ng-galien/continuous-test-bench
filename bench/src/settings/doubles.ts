import * as z from 'zod';
import { schemaField, versionField } from './versions.ts';

/** Réponses doublées d'un projet, fichier que nomme `browser.doubles` du contrat : un parcours en choisit un jeu, les autres n'en savent rien. */

const pattern = z.string().min(1).refine((source) => {
  try {
    return Boolean(new RegExp(source));
  } catch {
    return false;
  }
}, { error: 'expression régulière invalide' });

const response = z
  .strictObject({
    url: pattern.describe("Expression régulière cherchée dans l'adresse entière de la requête"),
    method: z.string().regex(/^[A-Z]+$/, { error: 'méthode en majuscules attendue' }).optional().describe('Méthode ; toutes par défaut'),
    status: z.number().int().min(200).max(599).optional().describe('Statut rendu ; 200 par défaut'),
    json: z.json().optional().describe('Corps rendu, en JSON'),
    text: z.string().optional().describe('Corps rendu, en texte'),
    contentType: z.string().min(1).optional().describe('Type du corps ; application/json pour json, text/plain pour text'),
    failure: z.enum(['refused', 'offline', 'timeout', 'pending']).optional().describe('À la place d’une réponse : connexion refusée, réseau coupé, délai dépassé, ou réponse qui ne vient jamais'),
  })
  .refine((given) => [given.json, given.text, given.failure].filter((value) => value !== undefined).length <= 1, { error: 'une seule clé attendue parmi json, text et failure' });

export const doublesSchema = z
  .strictObject({
    $schema: schemaField,
    version: versionField('doubles', true),
    doubles: z.record(
      z.string().trim().min(3).max(80),
      z.strictObject({
        description: z.string().min(1).describe('Situation jouée'),
        responses: z.array(response).min(1).describe('Réponses rendues à la place de celles du service ; la première qui convient est prise'),
      }),
    ),
  })
  .meta({ title: "Réponses doublées d'un projet", description: 'réponses inventées qu’un pas { "double": "<nom>" } pose pour la suite de son parcours' });

export type DoubledResponse = z.infer<typeof response>;
export type DoublesSettings = { doubles: Record<string, { description: string; responses: DoubledResponse[] }> };
