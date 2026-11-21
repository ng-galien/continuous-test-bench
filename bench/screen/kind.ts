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
  return `<span class="kd" role="img" aria-label="${name}"><svg viewBox="0 0 20 20" aria-hidden="true">${GLYPH[kind] || OTHER}</svg></span>`;
}

/* Compte d'un parcours : un couple parcours@compte se lit par le nom du parcours et l'étiquette de son compte. */

const ACCOUNT = '<circle cx="10" cy="6.8" r="3.2"/><path d="M3.8 17c.7-3.4 3.1-5.3 6.2-5.3s5.5 1.9 6.2 5.3"/>';
const escText = (v: string) => v.replace(/[&<>"']/g, (c) => (({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }) as Record<string, string>)[c]);

/** Nom du parcours d'un couple parcours@compte ; le nom tel quel sans compte. */
export const baseName = (name: string) => String(name ?? '').split('@')[0];

/** Étiquette du compte d'un couple : glyphe et nom du compte ; vide sans compte. */
export function accountTag(name: string) {
  const at = String(name ?? '').indexOf('@');
  if (at < 0) return '';
  const account = escText(name.slice(at + 1));
  return `<span class="tag acct"><span class="kd" role="img" aria-label="compte"><svg viewBox="0 0 20 20" aria-hidden="true">${ACCOUNT}</svg></span>${account}</span>`;
}
