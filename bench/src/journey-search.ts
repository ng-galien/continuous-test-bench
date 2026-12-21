import type { Project } from './project.ts';
import { all } from './db.ts';
import { BenchError, type JourneyDefinition } from './common.ts';
import { describeAction, journeyKind, kindOf, type Action } from './driver.ts';
import { renderHurl, type HurlEntry } from './hurl.ts';

type Reading = Pick<Project, 'id' | 'pool' | 'contract'>;

/** Texte d'un pas : bloc Hurl d'un pas HTTP (méthode, chemin, en-têtes, corps, assertions), action décrite d'un pas de navigateur. */
export function stepLines(action: Action, baseUrl: string): string[] {
  return kindOf(action) === 'http' ? renderHurl([action as HurlEntry], baseUrl).trimEnd().split('\n') : [describeAction(action)];
}

/** Parcours à référence active d'un projet, avec leur définition, par nom. */
async function activeJourneys(b: Reading) {
  return all<{ name: string; definition: JourneyDefinition }>(
    b.pool,
    'select j.name, j.definition from journey j join reference r on r.journey_id = j.id and r.replaced_at is null where j.project_id = $1 order by j.name',
    [b.id],
  );
}

/** Texte d'un parcours : HTTP en Hurl, pas séparés par une ligne vide ; navigateur, un pas numéroté par ligne. */
export function journeyText(definition: JourneyDefinition, baseUrl: string): { kind: 'http' | 'browser'; text: string } {
  const actions = definition.actions as Action[];
  // Parcours de navigateur : un pas HTTP sous un autre compte s'y lit sur sa ligne, compte nommé.
  const http = actions.length > 0 && journeyKind(actions) === 'http';
  const text = http
    ? actions.map((a) => stepLines(a, baseUrl).join('\n')).join('\n\n') + '\n'
    : actions.map((a, i) => `${i + 1}. ${kindOf(a) === 'http' ? describeAction(a) : stepLines(a, baseUrl).join(' ')}`).join('\n') + '\n';
  return { kind: http ? 'http' : 'browser', text };
}

/**
 * Recherche plein texte, sans casse, dans les pas des parcours actifs d'un projet : pour chaque ligne trouvée, son
 * parcours, son pas et la ligne.
 */
export async function searchJourneys(b: Reading, text: string) {
  const needle = text.trim().toLowerCase();
  if (!needle) throw new BenchError('Recherche : texte vide.');
  const found: { journey: string; step: number; line: string }[] = [];
  const journeys = await activeJourneys(b);
  for (const j of journeys) {
    (j.definition.actions as Action[]).forEach((action, i) => {
      for (const line of stepLines(action, b.contract.baseUrl)) if (line.toLowerCase().includes(needle)) found.push({ journey: j.name, step: i + 1, line });
    });
  }
  return { text, searched: journeys.length, journeys: new Set(found.map((f) => f.journey)).size, found };
}

/** Texte de chaque parcours actif d'un projet. */
export async function journeyTexts(b: Reading) {
  return {
    journeys: (await activeJourneys(b)).map((j) => ({ journey: j.name, ...journeyText(j.definition, b.contract.baseUrl) })),
    note: 'Texte des pas enregistrés du parcours (HTTP en Hurl, navigateur décrit) ; ctb hurl <parcours> rend le texte Hurl rejouable seul, connexion comprise.',
  };
}
