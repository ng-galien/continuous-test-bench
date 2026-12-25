import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as z from 'zod';
import { browserInputSchema } from '../driver.ts';
import { displayRules } from '../display/rules.ts';
import { answersSchema, finishSchema, genreSchema } from '../finish/contract.ts';
import { gameSchema, rulesSchema as finishRulesSchema } from '../finish/rules.ts';
import { productSpecSchema } from '../product-spec.ts';
import { contractSchema } from './contract.ts';
import { criteriaSchema } from './criteria.ts';
import { doublesSchema } from './doubles.ts';
import { invariantsSchema, rulesSchema } from './rules.ts';
import { statesSchema } from './states.ts';
import { schemaField, settingVersions } from './versions.ts';

/**
 * Schémas JSON publiés dans bench/schemas/, produits depuis le code. Le contrat, les règles et les invariants sont validés
 * par leur schéma zod ; l'affichage et les comptes par leurs validateurs (bench/src/display/config.ts,
 * bench/src/accounts.ts), dont la forme est décrite ici pour la seule publication.
 */

export const schemasDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'schemas');

const input = z.enum(['all', 'touch', 'pointer']);
const designWhen = z.enum(['all', 'touch', 'pointer', 'finger', 'mouse', 'pointer-wide']);
const severity = z.enum(['error', 'indicator']);
const scalarParam = z.union([z.number(), z.string(), z.boolean()]);
const paramValue = z.union([
  scalarParam,
  z.strictObject({ touch: scalarParam, pointer: scalarParam }),
  z.array(z.unknown()),
  z.record(z.string(), z.unknown()),
]);
const ruleSetting = z.strictObject({
  enabled: z.boolean().optional(),
  input: input.optional(),
  severity: severity.optional(),
  params: z.record(z.string(), paramValue).optional(),
});
const borderRule = z.strictObject({ color: z.string().min(1), width: z.number().min(0) }).nullable();

export const displayShape = z
  .strictObject({
    $schema: schemaField,
    version: z.literal(settingVersions.display),
    description: z.string().optional(),
    widths: z.array(z.number().int().min(200).max(4000)).min(1),
    heights: z.strictObject({ touch: z.number().int(), pointer: z.number().int(), at: z.record(z.string().regex(/^\d+$/), z.number().int().min(200)).optional().meta({ description: 'Hauteur d’une largeur précise de widths : téléphone couché, { "844": 390 }' }) }),
    touchBelow: z.number().int(),
    phoneBelow: z.number().int().optional(),
    measure: z.literal('apart').optional(),
    thresholds: z.boolean().optional(),
    keyAttribute: z.string().optional(),
    ignoreSelectors: z.array(z.string().min(1)).optional(),
    transientSelectors: z
      .array(z.string().min(1))
      .optional()
      .meta({ description: 'Zones passagères (notifications qui se retirent seules) : texte relevé et comparé, zone hors de l’arbre comparé, attendue vide avant la mesure.' }),
    transientWaitMs: z.number().int().min(0).max(60000).optional().meta({ description: 'Attente au plus de zones passagères vides ; défaut 5000.' }),
    stateLabelSelector: z.string().optional(),
    fieldSelector: z.string().optional(),
    horizontalScrollSelector: z.string().optional(),
    flowSelector: z.string().optional(),
    trailingPillSelector: z.string().optional(),
    secondarySelector: z.string().optional(),
    itemSelector: z.string().optional(),
    stressText: z
      .strictObject({
        selector: z.string().min(1),
        samples: z.array(z.string().min(1)).min(1),
        excludeSelector: z.string().optional(),
        minLength: z.number().optional(),
        maxLength: z.number().optional(),
        numericPattern: z.string().optional(),
      })
      .optional(),
    formField: z
      .strictObject({
        boxSelector: z.string().min(1),
        controlSelector: z.string().min(1),
        readOnlySelector: z.string().optional(),
        invalidSelector: z.string().optional(),
        labelSelector: z.string().optional(),
        emptySelector: z.string().optional(),
        compositeSelector: z.string().optional(),
        inputSelector: z.string().optional(),
        rest: borderRule,
        focus: borderRule,
        error: borderRule,
        labelColor: z.string().optional(),
        empty: z.strictObject({ text: z.string().min(1), color: z.string().min(1), fontStyle: z.string().optional() }).optional(),
        allowBackground: z.boolean().optional(),
        maxTransitionMs: z.number().optional(),
      })
      .optional(),
    iconRules: z
      .strictObject({
        fingerprints: z.record(z.string(), z.string()).optional(),
        filledWeights: z.array(z.string().min(1)).optional(),
        disallowedWeights: z.array(z.string().min(1)).optional(),
        weightExemptSelector: z.string().optional(),
        chevronPattern: z.string().optional(),
        menuToggleSelector: z.string().optional(),
        plusPattern: z.string().optional(),
        commandSelector: z.string().optional(),
      })
      .optional(),
    unityComponents: z
      .record(
        z.string(),
        z.looseObject({
          selector: z.string().min(1),
        }),
      )
      .optional(),
    explanations: z
      .strictObject({
        entries: z.array(z.strictObject({ key: z.string().min(1), pattern: z.string().min(1) })),
        excludeSelector: z.string().optional(),
        excludePaths: z.array(z.string().min(1)).optional(),
        minLength: z.number().optional(),
      })
      .optional(),
    rules: z.strictObject(Object.fromEntries(displayRules.map((r) => [r.id, ruleSetting.optional()]))).optional(),
    design: z
      .array(
        z.looseObject({
          name: z.string().min(1),
          component: z.string().optional(),
          selector: z.string().min(1),
          pseudo: z.string().optional(),
          property: z.string().min(1),
          expected: z.string().min(1),
          input: input.optional(),
          when: designWhen.optional(),
          status: z.enum(['retenu', 'contradiction']).optional(),
          variants: z.array(z.strictObject({ name: z.string().min(1), label: z.string().min(1), expected: z.string().min(1), source: z.string().optional() })).optional(),
          source: z.strictObject({ doc: z.string().min(1), page: z.union([z.string(), z.number()]).optional(), element: z.string().optional() }).optional(),
          decision: z.strictObject({ date: z.string().min(1), words: z.string().min(1) }).optional(),
        }),
      )
      .optional(),
    exceptions: z
      .array(
        z.looseObject({
          rule: z.enum(displayRules.map((r) => r.id) as [string, ...string[]]),
          selector: z.string().min(1),
          reason: z.string().min(1),
          views: z.array(z.string().min(1)).optional(),
        }),
      )
      .optional(),
  })
  .meta({ title: "Configuration d'affichage d'un projet du banc", description: 'largeurs, règles, valeurs de référence, exceptions' });

const browserAction = z.unknown();
const header = z.string().regex(/^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/).optional();
const oauth = z.strictObject({
  token: z.string().optional(),
  issuer: z.string().optional(),
  grant: z.enum(['client_credentials', 'password']),
  client: z.string().min(1),
  secret: z.string().optional(),
  user: z.string().optional(),
  password: z.string().optional(),
  scope: z.string().optional(),
});
const account = z.union([
  z.strictObject({ oauth, header }),
  z.strictObject({ token: z.string().min(1), header }),
  z.strictObject({ hurl: z.string().regex(/\.hurl$/), header }),
  z.strictObject({ browser: z.array(browserAction).min(1) }),
  z.strictObject({}),
]);

export const accountsShape = z
  .object({ $schema: schemaField, version: z.literal(settingVersions.accounts).optional() })
  .catchall(account)
  .meta({ title: "Comptes d'un projet du banc", description: '{"nom": façon d\'obtenir la session} ; valeurs secrètes écrites {{nom}}' });

/** Schémas publiés : nom de fichier dans bench/schemas/ → schéma zod. */
export function publishedShapes(): Record<string, z.ZodType> {
  return {
    'contract.schema.json': contractSchema,
    'rules.schema.json': rulesSchema,
    'invariants.schema.json': invariantsSchema,
    'states.schema.json': statesSchema,
    'doubles.schema.json': doublesSchema,
    'criteria.schema.json': criteriaSchema,
    'display.schema.json': displayShape,
    'accounts.schema.json': accountsShape,
    'product.schema.json': productSpecSchema,
    'finish.schema.json': finishSchema,
    'finish-genre.schema.json': genreSchema,
    'finish-answers.schema.json': answersSchema,
    'finish-rules.schema.json': finishRulesSchema,
    'finish-game.schema.json': gameSchema,
  };
}

/** Schéma JSON d'un schéma zod, texte stable terminé par un saut de ligne. */
export function jsonSchemaText(name: string, shape: z.ZodType): string {
  const json = z.toJSONSchema(shape, {
    target: 'draft-2020-12',
    io: 'input',
    unrepresentable: 'any',
    override: (ctx) => {
      if (ctx.zodSchema === browserAction) Object.assign(ctx.jsonSchema, structuredClone(browserInputSchema));
    },
  }) as Record<string, unknown>;
  return JSON.stringify({ $schema: json.$schema, $id: name, ...json }, null, 2) + '\n';
}

/** Écrit les schémas publiés ; rend les fichiers écrits. */
export function writeSchemas(dir = schemasDir): string[] {
  fs.mkdirSync(dir, { recursive: true });
  return Object.entries(publishedShapes()).map(([name, shape]) => {
    const file = path.join(dir, name);
    fs.writeFileSync(file, jsonSchemaText(name, shape));
    return file;
  });
}

/** Schémas publiés différents de ceux que produit le code. */
export function staleSchemas(dir = schemasDir): string[] {
  return Object.entries(publishedShapes())
    .filter(([name, shape]) => {
      try {
        return fs.readFileSync(path.join(dir, name), 'utf8') !== jsonSchemaText(name, shape);
      } catch {
        return true;
      }
    })
    .map(([name]) => name);
}
