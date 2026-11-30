import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as z from 'zod';
import { browserInputSchema } from '../driver.ts';
import { displayRules } from '../display/rules.ts';
import * as productSpec from '../product-spec.ts';
import { contractSchema } from './contract.ts';
import { invariantsSchema, rulesSchema } from './rules.ts';
import { schemaField, settingVersions } from './versions.ts';

/**
 * Schémas JSON publiés dans bench/schemas/, produits depuis le code. Le contrat, les règles et les invariants sont validés
 * par leur schéma zod ; l'affichage et les comptes par leurs validateurs (bench/src/display/config.ts,
 * bench/src/accounts.ts), dont la forme est décrite ici pour la seule publication.
 */

export const schemasDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'schemas');

const input = z.enum(['all', 'touch', 'pointer']);
const paramValue = z.union([z.number(), z.string(), z.strictObject({ touch: z.union([z.number(), z.string()]), pointer: z.union([z.number(), z.string()]) })]);
const ruleSetting = z.strictObject({ enabled: z.boolean().optional(), input: input.optional(), params: z.record(z.string(), paramValue).optional() });

export const displayShape = z
  .strictObject({
    $schema: schemaField,
    version: z.literal(settingVersions.display),
    description: z.string().optional(),
    widths: z.array(z.number().int().min(200).max(4000)).min(1),
    heights: z.strictObject({ touch: z.number().int(), pointer: z.number().int() }),
    touchBelow: z.number().int(),
    thresholds: z.boolean().optional(),
    keyAttribute: z.string().optional(),
    rules: z.strictObject(Object.fromEntries(displayRules.map((r) => [r.id, ruleSetting.optional()]))).optional(),
    design: z.array(z.looseObject({ name: z.string().min(1), selector: z.string().min(1), property: z.string().min(1), expected: z.string().min(1), input: input.optional() })).optional(),
    exceptions: z.array(z.looseObject({ rule: z.enum(displayRules.map((r) => r.id) as [string, ...string[]]), selector: z.string().min(1), reason: z.string().min(1) })).optional(),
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

/** Schéma zod d'une déclaration de produit, exporté par bench/src/product-spec.ts quand il l'est. */
export function productShape(): z.ZodType | null {
  const exported = Object.values(productSpec as Record<string, unknown>).find((v) => v instanceof z.ZodType);
  return (exported as z.ZodType | undefined) ?? null;
}

/** Schémas publiés : nom de fichier dans bench/schemas/ → schéma zod. */
export function publishedShapes(): Record<string, z.ZodType> {
  const product = productShape();
  return {
    'contract.schema.json': contractSchema,
    'rules.schema.json': rulesSchema,
    'invariants.schema.json': invariantsSchema,
    'display.schema.json': displayShape,
    'accounts.schema.json': accountsShape,
    ...(product ? { 'product.schema.json': product } : {}),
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
