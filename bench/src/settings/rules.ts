import * as z from 'zod';
import { schemaField, versionField } from './versions.ts';

/** Règles de comparaison et invariants d'un projet, fichiers que nomment `rules` et `invariants` de son contrat. */

const tolerance = z.strictObject({ ratio: z.number().min(0), absolute: z.number().min(0) });

const pattern = z.string().min(1).superRefine((value, ctx) => {
  try {
    new RegExp(value, 'g');
  } catch (e) {
    ctx.addIssue({ code: 'custom', message: `expression régulière invalide : ${(e as Error).message}` });
  }
});

export const rulesSchema = z
  .strictObject({
    $schema: schemaField,
    version: versionField('rules', true),
    volatile: z.array(
      z.strictObject({
        name: z.string().regex(/^[a-z0-9][a-z0-9-]*$/, { error: 'minuscules, chiffres et tirets' }),
        description: z.string().optional(),
        pattern,
        measures: z.array(z.string().min(1)).min(1),
        whole: z
          .boolean()
          .optional()
          .describe("true : la ligne, le message ou la requête où le motif se trouve est vivant ; il n'est ni comparé, ni attendu, ni compté par les invariants ; dans l'arbre, ses descendants non plus"),
      }),
    ),
    budgets: z.strictObject({ requests: tolerance, latencyMs: tolerance, pageHeight: tolerance }),
  })
  .meta({ title: "Règles de comparaison d'un projet du banc", description: 'valeurs volatiles et budgets' });

const max = z.strictObject({ max: z.number().min(0) });

export const invariantsSchema = z
  .strictObject({
    $schema: schemaField,
    version: versionField('invariants', true),
    consoleErrors: z.strictObject({ max: z.number().int().min(0) }),
    failedRequests: z.strictObject({ minStatus: z.number().int().min(100).max(599) }),
    requestsPerStep: max,
    latencyPerStepMs: max,
  })
  .meta({ title: "Invariants d'un projet du banc", description: 'seuils vérifiés à chaque pas' });

export type RulesSettings = z.infer<typeof rulesSchema>;
export type InvariantsSettings = z.infer<typeof invariantsSchema>;
