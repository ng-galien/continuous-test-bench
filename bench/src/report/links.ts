/** Adresses du détail des objets d'un rapport à l'écran du banc, bâties sur son adresse publique. */

const segment = (value: string) => value.split('/').map(encodeURIComponent).join('/');

export function screenBase(publicUrl: string): string {
  return publicUrl.replace(/\/+$/, '') + '/';
}

const at = (publicUrl: string, project: string, tail: string) => `${screenBase(publicUrl)}#/${encodeURIComponent(project || 'tous')}/${tail}`;

export const runLink = (publicUrl: string, project: string, run: number) => at(publicUrl, project, `boucle/rejeu-${run}`);

export const changeLink = (publicUrl: string, project: string, change: number) => at(publicUrl, project, `boucle/changement-${change}`);

export const journeyLink = (publicUrl: string, project: string, journey: string) => at(publicUrl, project, `parcours/${segment(journey)}`);

export const judgmentLink = (publicUrl: string, project: string, judgment: number) => at(publicUrl, project, `jugements/${judgment}`);

/** Écart : l'exécution qui le porte, l'écart nommé en paramètre. */
export const deviationLink = (publicUrl: string, project: string, run: number, deviation: number) => `${runLink(publicUrl, project, run)}?ecart=${deviation}`;

/** Fichier ouvert dans Couverture, chemin sans le nom du projet, ligne facultative. */
export function fileLink(publicUrl: string, project: string, file: string, line?: number): string {
  const rel = project && file.startsWith(project + '/') ? file.slice(project.length + 1) : file;
  return at(publicUrl, project, `couverture/${segment(rel)}${line ? `:${line}` : ''}`);
}

export const productLink = (publicUrl: string) => `${screenBase(publicUrl)}#/tous/synthese`;
