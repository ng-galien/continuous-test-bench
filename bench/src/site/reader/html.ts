import type { Box, Shot } from '../checks/model.ts';

/** Briques du rapport destiné au lecteur : texte échappé, tableaux, replis, captures qui s'ouvrent en grand. */

/** Espaces insécables de la typographie française, hors adresses et code. */
const spaced = (text: string): string => text.replace(/« /g, '«\u00a0').replace(/ (?=[»:;?!%])/g, '\u00a0');
export const escaped = (text: unknown): string => spaced(String(text ?? '')).replace(/[&<>"]/g, (letter) => `&#${letter.charCodeAt(0)};`);
export const plural = (n: number, one: string, many: string): string => `${n.toLocaleString('fr-FR')} ${n > 1 ? many : one}`;
export const paragraphs = (lines: readonly string[]): string => lines.map((line) => `<p>${escaped(line)}</p>`).join('');
export const items = (lines: readonly string[]): string => (lines.length ? `<ul>${lines.map((line) => `<li>${escaped(line)}</li>`).join('')}</ul>` : '<p class="quiet">Aucun.</p>');
export const fold = (title: string, body: string): string => `<details><summary>${escaped(title)}</summary>${body}</details>`;

/** Tableau : chaque cellule est du HTML déjà échappé ; sur téléphone, une ligne devient une fiche dont `data-of` nomme les valeurs. */
export function table(heads: readonly string[], rows: readonly (readonly string[])[]): string {
  if (!rows.length) return '<p class="quiet">Aucun.</p>';
  const head = heads.map((title) => `<th scope="col">${escaped(title)}</th>`).join('');
  return `<table><thead><tr>${head}</tr></thead><tbody>${rows.map((row) => `<tr>${row.map((cell, i) => `<td data-of="${escaped(heads[i])}">${cell}</td>`).join('')}</tr>`).join('')}</tbody></table>`;
}

const share = (part: number, whole: number): string => `${Math.max(0, Math.min(100, (part / whole) * 100)).toFixed(2)}%`;
type Frame = { box: Box; mark?: string };

/** Capture entière, ses zones encadrées ; elle s'ouvre en grand dans la page, sans être répétée dans le fichier. */
export function picture({ jpeg, width, height }: Shot, frames: readonly Frame[], caption: string): string {
  const zones = frames.filter(({ box }) => box.x < width && box.y < height && box.x + box.w > 0 && box.y + box.h > 0).map(({ box, mark }) => {
    const [left, top] = [Math.max(0, box.x), Math.max(0, box.y)];
    return `<i style="left:${share(left, width)};top:${share(top, height)};width:${share(Math.min(width, box.x + box.w) - left, width)};height:${share(Math.min(height, box.y + box.h) - top, height)}">${mark ? `<b>${escaped(mark)}</b>` : ''}</i>`;
  });
  return `<figure class="${width > height ? 'wide' : 'tall'}"><button type="button" class="shot" aria-label="Agrandir : ${escaped(caption)}"><img loading="lazy" width="${width}" height="${height}" alt="${escaped(caption)}" src="data:image/jpeg;base64,${jpeg}">${zones.join('')}</button><figcaption>${escaped(caption)}</figcaption></figure>`;
}
