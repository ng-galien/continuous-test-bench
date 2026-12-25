import * as z from 'zod';
import { schemaField, versionField } from './versions.ts';

/** États déclarés d'une application, fichier que nomme `browser.states` du contrat : le parcours les nomme, le fichier dit les appels. */

const call = z.strictObject({
  call: z
    .string()
    .regex(/^[A-Za-z_$][\w$]*(\.[A-Za-z_$][\w$]*)*$/, { error: 'chemin de fonction attendu : sonde.poser' })
    .describe('Fonction de la page, par son chemin depuis window'),
  with: z.array(z.json()).optional().describe('Arguments, en JSON'),
});

export const statesSchema = z
  .strictObject({
    $schema: schemaField,
    version: versionField('states', true),
    states: z.record(
      z.string().trim().min(3).max(80),
      z.strictObject({
        description: z.string().min(1).describe("Ce que l'état montre"),
        calls: z.array(call).min(1).describe('Appels faits dans l’ordre, chacun attendu'),
      }),
    ),
  })
  .meta({ title: "États déclarés d'une application", description: 'fonctions de la page qu’un pas { "state": "<nom>" } appelle' });

/** Appel d'une fonction de la page : son chemin, et ses arguments passés tels quels. */
export type StateCall = { call: string; with?: unknown[] };
export type StatesSettings = { states: Record<string, { description: string; calls: StateCall[] }> };
