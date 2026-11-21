/* Sorte d'un parcours : un glyphe au trait, le même dans toutes les rubriques ; une sorte inconnue reçoit un glyphe neutre et son nom. */

const GLYPH: Record<string, string> = {
  browser: '<rect x="2.5" y="3.5" width="15" height="13" rx="1.5"/><path d="M2.5 7.3h15"/><path d="M5 5.4h.01M7.2 5.4h.01"/>',
  http: '<path d="M3 7.5h13.5"/><path d="m13.5 4.5 3 3-3 3"/><path d="M17 12.5H3.5"/><path d="m6.5 9.5-3 3 3 3"/>',
};
const OTHER = '<circle cx="10" cy="10" r="6.5"/>';

export const KIND_NAME: Record<string, string> = { browser: 'navigateur', http: 'HTTP' };
export const KINDS = ['browser', 'http'];

export const kindName = (kind: string) => KIND_NAME[kind] || kind;

export function kindGlyph(kind: string) {
  const name = kindName(kind);
  return `<span class="kd" role="img" aria-label="${name}" title="${name}"><svg viewBox="0 0 20 20" aria-hidden="true">${GLYPH[kind] || OTHER}</svg></span>`;
}
