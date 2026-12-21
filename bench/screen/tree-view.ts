/* Dessin des arbres de l'écran : icônes au trait, lignes virtualisées de hauteur fixe, clavier des rôles tree/treeitem.
 Sert à l'arbre des sources (Couverture, Code du pas) et à l'arbre des traces. */

/** Icônes au trait, 20 × 20 : dossiers, types de fichier, natures de span, outils. */
export const ICON: Record<string, string> = {
  fold: '<path d="M2.5 5.5v10h15V7.5H9.5L8 5.5z"/>',
  foldOpen: '<path d="M2.5 15.5v-10H8l1.5 2h6v2"/><path d="M2.5 15.5 5 9.5h13l-2.5 6z"/>',
  file: '<path d="M5 2.5h6.5L15 6v11.5H5z"/><path d="M11.5 2.5V6H15"/>',
  fn: '<path d="M7.2 16.5c1.8 0 2.3-1.6 2.8-6s1-6.5 2.9-6.5"/><path d="M6.8 9h6.4"/>',
  search: '<circle cx="8.5" cy="8.5" r="5"/><path d="m12.3 12.3 4.2 4.2"/>',
  collapse: '<path d="M2.5 6.5v9h11V8.5H8L6.8 6.5z"/><path d="M6.5 4.5V3.5h4.2l1.2 2h5.6v8h-2.5"/>',
  clear: '<path d="m6 6 8 8M14 6l-8 8"/>',
  target: '<circle cx="10" cy="10" r="5.5"/><circle cx="10" cy="10" r="1.6"/><path d="M10 2v2.5M10 15.5V18M2 10h2.5M15.5 10H18"/>',
  /* Types de fichier : la page du fichier et la marque de son type. */
  'file-ts': '<path d="M4.5 2.5h7L15.5 6.5v11h-11z"/><path d="M7 10.5h3.4M8.7 10.5v4.5"/><path d="M14 11c-.4-.5-1-.6-1.4-.5-1.2.3-.9 1.6.2 1.8 1.2.3 1.3 1.9-.1 2-.5 0-1-.2-1.3-.5"/>',
  'file-js': '<path d="M4.5 2.5h7L15.5 6.5v11h-11z"/><path d="M9.2 10.5v3.4c0 1-1.3 1.4-2 .6"/><path d="M14 11c-.4-.5-1-.6-1.4-.5-1.2.3-.9 1.6.2 1.8 1.2.3 1.3 1.9-.1 2-.5 0-1-.2-1.3-.5"/>',
  'file-sql': '<ellipse cx="10" cy="5" rx="5.5" ry="2.2"/><path d="M4.5 5v10c0 1.2 2.5 2.2 5.5 2.2s5.5-1 5.5-2.2V5"/><path d="M4.5 10c0 1.2 2.5 2.2 5.5 2.2s5.5-1 5.5-2.2"/>',
  'file-html': '<path d="M4.5 2.5h7L15.5 6.5v11h-11z"/><path d="m8.5 10-2 2 2 2M11.5 10l2 2-2 2"/>',
  'file-css': '<path d="M4.5 2.5h7L15.5 6.5v11h-11z"/><path d="M8 9.5c-1 0-1 1.2-1 2s-.5 1-1 1c.5 0 1 .2 1 1s0 2 1 2M12 9.5c1 0 1 1.2 1 2s.5 1 1 1c-.5 0-1 .2-1 1s0 2-1 2"/>',
  'file-json': '<path d="M4.5 2.5h7L15.5 6.5v11h-11z"/><path d="M8.5 9.5c-.8 0-1 .5-1 1.2v.6c0 .5-.3.8-.8.8.5 0 .8.3.8.8v.6c0 .7.2 1.2 1 1.2M11.5 9.5c.8 0 1 .5 1 1.2v.6c0 .5.3.8.8.8-.5 0-.8.3-.8.8v.6c0 .7-.2 1.2-1 1.2"/>',
  'file-md': '<path d="M4.5 2.5h7L15.5 6.5v11h-11z"/><path d="M6.8 15v-4l1.6 2 1.6-2v4M12.5 10.5v4.2M11.2 13.4l1.3 1.3 1.3-1.3"/>',
  'file-test': '<path d="M4.5 2.5h7L15.5 6.5v11h-11z"/><path d="m7 12.3 2 2 4-4.3"/>',
  'file-config': '<path d="M4.5 2.5h7L15.5 6.5v11h-11z"/><circle cx="10" cy="12.5" r="1.6"/><path d="M10 9.2v1.2M10 14.6v1.2M6.8 12.5H8M12 12.5h1.2M7.7 10.2l.9.9M11.4 13.9l.9.9M12.3 10.2l-.9.9M8.6 13.9l-.9.9"/>',
  'file-other': '<path d="M5 2.5h6.5L15 6v11.5H5z"/><path d="M11.5 2.5V6H15"/>',
  /* Natures de span : banc, requête du navigateur, serveur, SQL ; pas, après la réponse. */
  bench: '<circle cx="10" cy="10" r="6.5"/><path d="M10 6.2V10l2.6 1.7"/>',
  browser: '<rect x="2.5" y="3.5" width="15" height="13" rx="1.5"/><path d="M2.5 7.3h15"/><path d="M5 5.4h.01M7.2 5.4h.01"/>',
  server: '<rect x="3" y="3.5" width="14" height="5" rx="1"/><rect x="3" y="11.5" width="14" height="5" rx="1"/><path d="M6 6h.01M6 14h.01"/>',
  sql: '<ellipse cx="10" cy="5" rx="5.5" ry="2.2"/><path d="M4.5 5v10c0 1.2 2.5 2.2 5.5 2.2s5.5-1 5.5-2.2V5"/><path d="M4.5 10c0 1.2 2.5 2.2 5.5 2.2s5.5-1 5.5-2.2"/>',
  step: '<rect x="3" y="3" width="14" height="14" rx="1.5"/><path d="M6.5 7.5h7M6.5 10.5h7M6.5 13.5h4"/>',
  stepOpen: '<rect x="3" y="3" width="14" height="14" rx="1.5"/><path d="M3 7h14"/><path d="M6.5 10.2h7M6.5 13.4h4"/>',
  after: '<path d="M4 4v6.5a2.5 2.5 0 0 0 2.5 2.5H16"/><path d="m13 10 3 3-3 3"/>',
  error: '<circle cx="10" cy="10" r="6.5"/><path d="M10 6.5v4.2M10 13.4h.01"/>',
  /* Panneau : sections et fermeture. */
  close: '<path d="m5 5 10 10M15 5 5 15"/>',
  exchange: '<path d="M3 7.5h13.5"/><path d="m13.5 4.5 3 3-3 3"/><path d="M17 12.5H3.5"/><path d="m6.5 9.5-3 3 3 3"/>',
  attrs: '<path d="M4 5.5h12M4 10h12M4 14.5h8"/>',
  code: '<path d="m7 5.5-4.5 4.5L7 14.5M13 5.5l4.5 4.5-4.5 4.5"/>',
  trace: '<path d="M3 4.5h6M6 8.5h7M9 12.5h8M5 16.5h5"/><path d="M3 4.5v12"/>',
};

export const svg = (name: string, cls = '') => `<svg class="${cls}" viewBox="0 0 20 20" aria-hidden="true">${ICON[name] ?? ICON.file}</svg>`;
/** Icône d'un fichier selon son type (ts, js, sql, html, css, json, md, test, config, other). */
export const fileIcon = (kind: string | undefined, cls = '') => svg(ICON[`file-${kind}`] ? `file-${kind}` : 'file-other', `${cls} k-${kind || 'other'}`);

/** Ligne d'arbre : profondeur, dépliable, ouverte, indice du parent (-1 à la racine) ; null pour une liste à plat. */
export type TreeShape = { expandable: boolean; open: boolean; parent: number } | null;

export type TreeViewOptions = {
  /** Conteneur défilant ; il reçoit le focus et les rôles. */
  list: HTMLElement;
  spacer: HTMLElement;
  rows: HTMLElement;
  rowHeight: number;
  idPrefix: string;
  count: () => number;
  /** Ligne i ; `at` donne ses attributs de position et d'identité. */
  row: (i: number, active: boolean, at: string) => string;
  shape: (i: number) => TreeShape;
  onActivate: (i: number, keyboard: boolean) => void;
  onToggle: (i: number, open: boolean) => void;
  /** Touche propre à l'arbre, avant le clavier commun ; true quand elle est prise. */
  onKey?: (ev: KeyboardEvent, active: number) => boolean;
  /** Après chaque dessin : la ligne active est connue. */
  onPaint?: (active: number) => void;
};

export type TreeView = ReturnType<typeof createTreeView>;

/** Lignes virtualisées d'un arbre : seules les lignes visibles sont dessinées, la position est gardée d'un dessin à l'autre. */
export function createTreeView(o: TreeViewOptions) {
  const st = { active: -1, scrollTop: 0, painted: '' };
  const { list, rowHeight: ROW } = o;
  const at = (i: number) => `id="${o.idPrefix}-${i}" data-i="${i}" style="top:${i * ROW}px"`;

  function paint() {
    const n = o.count();
    o.spacer.style.height = `${n * ROW}px`;
    const h = list.clientHeight || 400;
    const first = Math.max(0, Math.floor(list.scrollTop / ROW) - 8);
    const last = Math.min(n, Math.ceil((list.scrollTop + h) / ROW) + 8);
    let html = '';
    for (let i = first; i < last; i++) html += o.row(i, i === st.active, at(i));
    if (html !== st.painted) {
      o.rows.innerHTML = html;
      st.painted = html;
    }
    if (st.active >= first && st.active < last) list.setAttribute('aria-activedescendant', `${o.idPrefix}-${st.active}`);
    else list.removeAttribute('aria-activedescendant');
    o.onPaint?.(st.active);
  }

  let frame = 0;
  list.addEventListener('scroll', () => {
    st.scrollTop = list.scrollTop;
    if (!frame)
      frame = requestAnimationFrame(() => {
        frame = 0;
        paint();
      });
  });

  function scrollTo(i: number, center = false) {
    if (i < 0) return;
    const h = list.clientHeight;
    const top = i * ROW;
    if (center && (top < list.scrollTop || top + ROW > list.scrollTop + h)) list.scrollTop = Math.max(0, top - h / 2 + ROW / 2);
    else if (top < list.scrollTop) list.scrollTop = top;
    else if (top + ROW > list.scrollTop + h) list.scrollTop = top + ROW - h;
    st.scrollTop = list.scrollTop;
  }

  function setActive(i: number, center = false) {
    const n = o.count();
    if (!n) return;
    st.active = Math.max(0, Math.min(n - 1, i));
    scrollTo(st.active, center);
    paint();
  }

  list.addEventListener('keydown', (ev) => {
    if (o.onKey?.(ev, st.active)) return;
    const n = o.count();
    const page = Math.max(1, Math.floor(list.clientHeight / ROW) - 1);
    const shape = st.active >= 0 ? o.shape(st.active) : null;
    const k = ev.key;
    if (k === 'ArrowDown') setActive(st.active < 0 ? 0 : st.active + 1);
    else if (k === 'ArrowUp') setActive(st.active < 0 ? 0 : st.active - 1);
    else if (k === 'PageDown') setActive(st.active + page);
    else if (k === 'PageUp') setActive(st.active - page);
    else if (k === 'Home') setActive(0);
    else if (k === 'End') setActive(n - 1);
    else if (k === 'ArrowRight' && shape?.expandable) {
      if (!shape.open) o.onToggle(st.active, true);
      else setActive(st.active + 1);
    } else if (k === 'ArrowLeft' && shape) {
      if (shape.expandable && shape.open) o.onToggle(st.active, false);
      else if (shape.parent >= 0) setActive(shape.parent);
    } else if (k === 'Enter' || k === ' ') o.onActivate(st.active, true);
    else return;
    ev.preventDefault();
  });
  list.addEventListener('focus', () => {
    if (st.active < 0 && o.count()) setActive(0);
  });
  list.addEventListener('click', (ev) => {
    const row = (ev.target as HTMLElement).closest<HTMLElement>('[data-i]');
    if (!row || !list.contains(row)) return;
    const i = Number(row.dataset.i);
    st.active = i;
    o.onActivate(i, false);
    list.focus({ preventScroll: true });
  });

  return {
    paint,
    setActive,
    scrollTo,
    get active() {
      return st.active;
    },
    set active(i: number) {
      st.active = i;
    },
    /** Rattachement après un rendu : la position de défilement est rendue. */
    restore() {
      list.scrollTop = st.scrollTop;
      paint();
    },
    /** Défilement remis en haut. */
    top() {
      list.scrollTop = 0;
      st.scrollTop = 0;
    },
  };
}
