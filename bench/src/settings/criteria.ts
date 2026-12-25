import * as z from 'zod';
import { schemaField, versionField } from './versions.ts';

/** Critères qualitatifs d'un projet, fichier que nomme `criteria` du contrat : des familles, et sous chacune ce qu'un relecteur regarde. */

const slug = z.string().regex(/^[a-z0-9][a-z0-9-]*$/, { error: 'minuscules, chiffres et tirets' });
const label = z.string().trim().min(3).max(60);

const repeated = (ids: readonly string[]): string | undefined => ids.find((id, i) => ids.indexOf(id) !== i);

export const criteriaSchema = z
  .strictObject({
    $schema: schemaField,
    version: versionField('criteria', true),
    families: z
      .array(
        z.strictObject({
          id: slug,
          label,
          criteria: z.array(z.strictObject({ id: slug, label, look: z.string().trim().min(10).describe("Ce qu'on regarde, en une phrase") })).min(1),
        }),
      )
      .min(1),
  })
  .superRefine((file, ctx) => {
    const family = repeated(file.families.map((f) => f.id));
    if (family) ctx.addIssue({ code: 'custom', path: ['families'], message: `famille en double : ${family}` });
    const criterion = repeated(file.families.flatMap((f) => f.criteria.map((c) => c.id)));
    if (criterion) ctx.addIssue({ code: 'custom', path: ['families'], message: `critère en double : ${criterion}` });
  })
  .meta({ title: "Critères qualitatifs d'un projet", description: 'familles de critères au regard desquels un relecteur juge le produit' });

export type CriteriaFile = z.infer<typeof criteriaSchema>;
export type CriterionFamily = CriteriaFile['families'][number];
export type Criterion = CriterionFamily['criteria'][number];
