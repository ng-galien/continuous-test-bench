import * as z from 'zod';

/** Clé `site` du contrat : le projet est un site public externe, observé en lecture seule, sans code, ni processus, ni base. */

const sitePath = z.string().regex(/^\/\S*$/, { error: 'chemin commençant par / attendu' });

/** Écart entre deux pages demandées au site, en ms. */
export const pageDelayDefaultMs = 2000;

export const siteSchema = z
  .strictObject({
    sitemap: sitePath.optional().describe('Plan du site ; sinon celui que nomme robots.txt, sinon /sitemap.xml'),
    pages: z.array(sitePath).optional().describe("Pages à contrôler en plus de celles du plan du site : adresses à paramètres, pages qu'il ne liste pas"),
    maxPages: z.number().int().min(1).max(500).optional().describe('Pages contrôlées au plus ; 50 par défaut'),
    pageDelayMs: z.number().int().min(1000).max(60000).optional().describe(`Écart minimal entre deux pages demandées au site ; ${pageDelayDefaultMs} ms par défaut`),
    ready: z
      .strictObject({
        gone: z.array(z.string().min(1)).min(1).describe("Témoins d'attente de la page, en sélecteurs CSS : la scène est prête quand aucun n'est visible"),
        maxMs: z.number().int().min(1000).max(45000).optional().describe('Attente au plus, en ms ; 10000 par défaut'),
      })
      .optional()
      .describe('Signal « scène prête », à la place du silence du réseau : un flux ouvert ne se tait jamais'),
    checks: z.string().min(1).optional().describe('Fichier TypeScript des contrôles mesurés du site, chacun avec son seuil, joués par ctb site audit et ctb site checks'),
    allowWrites: z
      .array(z.strictObject({ method: z.enum(['POST', 'PUT', 'PATCH', 'DELETE']), path: sitePath }))
      .optional()
      .describe('Seules requêtes d’écriture admises vers le site ; toute autre est refusée avant de partir'),
    controls: z
      .array(z.strictObject({ name: z.string().min(1), role: z.string().min(1).optional(), pattern: z.string().min(1), leftOut: z.string().min(10).optional() }))
      .optional()
      .describe('Familles de commandes comptées pour une seule dans la couverture fonctionnelle : les cartes d’une liste, par leur nom accessible ; leftOut : motif pour lequel aucun parcours ne les actionne, écrit dans le rapport'),
  })
  .describe('Site public externe : lecture seule, une page à la fois, robots.txt respecté');

export type SiteSettings = z.infer<typeof siteSchema>;

/** Expressions fautives des familles de commandes, avec leur clé. */
export function siteFaults(site: SiteSettings): { key: string; message: string }[] {
  return (site.controls ?? []).flatMap((family, i) => {
    try {
      new RegExp(family.pattern);
      return [];
    } catch (error) {
      return [{ key: `site.controls[${i}].pattern`, message: `expression régulière invalide : ${error instanceof Error ? error.message : String(error)}` }];
    }
  });
}
