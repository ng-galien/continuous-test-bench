// Formatage commun : échappement, nombres, heures, durées, étiquettes, icônes.

export const byId = (id: string) => document.getElementById(id) as HTMLElement;

export const OUTCOME: Record<string, any> = {
  clean: ['Conforme', 'green'],
  deviations: ['Écart', 'gap'],
  failed: ['Échec', 'red'],
  interrupted: ['Interrompu', ''],
  error: ['Erreur', 'red'],
  null: ['En cours', 'blue'],
};
export const MEASURE: Record<string, any> = { status: 'statut', body: 'corps', headers: 'en-têtes', aria: "arbre d'accessibilité", text: 'texte', network: 'réseau', action: 'action', latencyMs: 'durée du pas', requests: 'requêtes', pageHeight: 'hauteur de page', console: 'console' };
export const CLASS: Record<string, any> = { strict: 'invariant strict', budget: 'budget', invariant: 'invariant global' };
export const KIND: Record<string, any> = { added: 'ajouté', removed: 'manquant', changed: 'changé', impossible: 'impossible', exceeded: 'dépassé', budget: 'dépassé' };
export const PROPOSAL_STATUS: Record<string, any> = { pending: ['en attente', 'blue'], validated: ['validée', 'green'], rejected: ['refusée', ''], withdrawn: ['retirée', ''] };
export const KINDP: Record<string, any> = { reference: 'référence', replacement: 'remplacement' };

export const esc = (v: any) => String(v ?? '').replace(/[&<>"']/g, (c) => (({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }) as Record<string, string>)[c]);
export const nf = new Intl.NumberFormat('fr-FR', { maximumFractionDigits: 1 });

function sameDay(a: any, b: any) {
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
}
export function time(t: any) {
  if (!t) return '';
  const d = new Date(t);
  const hm = d.toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  return sameDay(d, new Date()) ? hm : `${d.toLocaleDateString('fr-FR', { day: 'numeric', month: 'short' })} ${hm.slice(0, 5)}`;
}
export function dur(ms: any) {
  if (ms === null || ms === undefined) return '';
  if (ms < 1000) return `${Math.round(ms)} ms`;
  if (ms < 60000) return `${nf.format(ms / 1000)} s`;
  const m = Math.floor(ms / 60000);
  const s = Math.round((ms % 60000) / 1000);
  if (m < 60) return `${m} min ${String(s).padStart(2, '0')} s`;
  return `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, '0')} min`;
}
const since = (t: any) => dur(Date.now() - new Date(t).getTime());
export const plural = (n: any, one: any, many: any) => `${n} ${n > 1 ? many : one}`;
export const tag = (text: any, color = '') => `<span class="tag ${color}">${esc(text)}</span>`;
/** Issue saine : point vert et mot gris, sans fond ; le fond reste aux issues rouges et à « en cours ». */
export const okMark = (text: any) => `<span class="oc"><span class="dot ok"></span>${esc(text)}</span>`;
export const outcomeTag = (o: any) => {
  if (o === 'clean') return okMark('propre');
  const [t, c] = OUTCOME[o ?? 'null'] || [o, ''];
  return tag(t, c);
};
export const info = (text: any) => `<span class="info" tabindex="0" role="note" aria-label="${esc(text)}" data-tip="${esc(text)}">i</span>`;
const DEVIANT = new Set(['deviations', 'failed', 'error']);
export const deviant = (o: any) => DEVIANT.has(o);

/** État vide : une ligne grise. */
export const empty = (title: any, _sub = '') => `<div class="empty">${esc(title)}</div>`;

export const ICON: Record<string, any> = {
  synthese: '<rect x="3" y="3" width="6" height="8" rx="1"/><rect x="11" y="3" width="6" height="5" rx="1"/><rect x="3" y="13" width="6" height="4" rx="1"/><rect x="11" y="10" width="6" height="7" rx="1"/>',
  change: '<path d="M5 2.5h6.5L15 6v11.5H5z"/><path d="M11.5 2.5V6H15"/><path d="M8 11h4M10 9v4"/>',
  instance: '<rect x="3" y="3.5" width="14" height="5" rx="1"/><rect x="3" y="11.5" width="14" height="5" rx="1"/><path d="M6 6h.01M6 14h.01"/>',
  tous: '<path d="m10 3 7 3.5-7 3.5-7-3.5z"/><path d="m3 10 7 3.5 7-3.5"/><path d="m3 13.5 7 3.5 7-3.5"/>',
  propositions: '<rect x="3" y="3" width="14" height="14" rx="2"/><path d="m6.5 10.2 2.4 2.4 4.6-5"/>',
  direct: '<rect x="2.5" y="3.5" width="15" height="10.5" rx="1.5"/><path d="M7 17h6M10 14v3"/><path d="m8.6 6.4 3.6 2.35-3.6 2.35z"/>',
  boucle: '<path d="M4 10a6 6 0 0 1 10.2-4.3L16 7.5"/><path d="M16 3.5v4h-4"/><path d="M16 10a6 6 0 0 1-10.2 4.3L4 12.5"/><path d="M4 16.5v-4h4"/>',
  jugements: '<rect x="2.5" y="3.5" width="15" height="13" rx="1"/><rect x="9" y="8.5" width="5.5" height="4.5"/><path d="M5 6.5h4"/>',
  parcours: '<circle cx="5" cy="5" r="1.8"/><circle cx="15" cy="15" r="1.8"/><path d="M6.8 5H13a2.5 2.5 0 0 1 0 5H7a2.5 2.5 0 0 0 0 5h6.2"/>',
  couverture: '<circle cx="10" cy="10" r="7"/><path d="M10 3v7l5 5"/>',
  agents: '<circle cx="7.5" cy="7" r="2.6"/><path d="M2.8 16.5a4.8 4.8 0 0 1 9.4 0"/><circle cx="14" cy="7.8" r="2.1"/><path d="M13.6 12.1a4 4 0 0 1 3.9 4.4"/>',
  retours: '<path d="M3.5 4.5h13v9h-7l-3.8 3v-3H3.5z"/><path d="M7 8h6M7 10.6h4"/>',
  delais: '<circle cx="10" cy="11" r="6"/><path d="M10 7.8V11l2.2 1.6M8 2.8h4"/>',
  fold: '<path d="M2.5 5.5v10h15V7.5H9.5L8 5.5z"/>',
  foldOpen: '<path d="M2.5 15.5v-10H8l1.5 2h6v2"/><path d="M2.5 15.5 5 9.5h13l-2.5 6z"/>',
  menuOpen: '<rect x="2.5" y="3.5" width="15" height="13" rx="1.5"/><path d="M7.5 3.5v13" /><path d="M4.4 6.5h1.3M4.4 9h1.3M4.4 11.5h1.3"/>',
  menuGutter: '<rect x="2.5" y="3.5" width="15" height="13" rx="1.5"/><path d="M5.5 3.5v13"/>',
  drawer: '<path d="M3.5 5.5h13M3.5 10h13M3.5 14.5h13"/>',
  close: '<path d="m5 5 10 10M15 5 5 15"/>',
  rejouer: '<circle cx="10" cy="10" r="7"/><path d="m8.5 7 4.5 3-4.5 3z"/>',
  trace: '<path d="M3 4.5h6M6 8.5h7M9 12.5h8M5 16.5h5"/><path d="M3 4.5v12"/>',
};
export const svg = (name: any) => `<svg viewBox="0 0 20 20" aria-hidden="true">${ICON[name]}</svg>`;

/** Teinte unique de gravité sur tout l'écran : rouge pour un vrai échec/erreur, violet pour de simples écarts. */
export const severityTone = (hardFailures: number, deviations: number): 'red' | 'gap' | '' =>
  hardFailures > 0 ? 'red' : deviations > 0 ? 'gap' : '';
export const initials = (name: string) =>
  name
    .split(/[-_ ]+/)
    .filter(Boolean)
    .map((w) => w[0])
    .join('')
    .slice(0, 2);

export function value(v: any) {
  if (v === null || v === undefined) return '<span class="absent">absent</span>';
  const text = typeof v === 'string' ? v : JSON.stringify(v, null, 1);
  return `<pre>${esc(text.replace(/^\s+/, ''))}</pre>`;
}

export const clean = (t: any) => String(t ?? '').replace(/\s*\(https?:\/\/[^)]*\)/g, '').replace(/\s+https?:\/\/\S+/g, '');
export const fnLabel = (name: any) => (/^\(.*\)$/.test(name) ? `<span class="fn-state">${esc(name.slice(1, -1))}</span>` : `<b>${esc(name)}</b>`);

export const runBad = (o: any) => Boolean(o) && o !== 'clean' && o !== 'interrupted';
export const reprise = (label: string) => `<span class="tag reprise">${esc(label)}</span>`;

/** Tronque par le milieu un nom long à préfixe commun (ex. api-communautes-et-isolement -> api-comm…-isolement). */
export function midName(name: string): string {
  if (name.length <= 16) return esc(name);
  const tailLen = Math.min(12, Math.max(7, Math.floor(name.length * 0.4)));
  const dash = name.lastIndexOf('-', name.length - 4);
  const split = dash > 6 && name.length - dash <= 14 ? dash : name.length - tailLen;
  return `<span class="mid-name" title="${esc(name)}"><span class="mid-start">${esc(name.slice(0, split))}</span><span class="mid-end">${esc(name.slice(split))}</span></span>`;
}

/** Résumé concis d'une liste de noms (évite un pavé de slugs illisibles). */
export function briefNames(names: string[], max = 3): string {
  if (!names.length) return '';
  if (names.length <= max) return names.join(', ');
  return `${names.slice(0, max).join(', ')} (+${names.length - max})`;
}

export function median(xs: any) {
  const v = xs.filter((x: any) => x !== null && x !== undefined).sort((a: any, b: any) => a - b);
  if (!v.length) return null;
  const m = Math.floor(v.length / 2);
  return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2;
}
export function quantile(xs: any, q: any) {
  const v = xs.filter((x: any) => x !== null && x !== undefined).sort((a: any, b: any) => a - b);
  if (!v.length) return null;
  return v[Math.min(v.length - 1, Math.ceil(q * v.length) - 1)];
}
export const icon = (name: string) => `<svg class="sr-ico" viewBox="0 0 20 20" aria-hidden="true">${ICON[name]}</svg>`;
export const issueText = (o: any) => (o === null || o === undefined ? 'en cours' : OUTCOME[o]?.[0] || o);
