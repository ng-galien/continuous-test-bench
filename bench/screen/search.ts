/* Recherche générale de l'écran : Ctrl K ou Cmd K, ou la loupe du menu. Champ et liste flottante du banc, résultats
 groupés par sorte d'objet, cinq lignes par groupe et le reste à la demande ; Entrée va à l'adresse de l'objet. */

export type SearchItem = { group: string; glyph: string; title: string; detail?: string; num?: string; href: string; text: string };
export type SearchSource = {
  /** Objets cherchables ; `all` : tous les projets plutôt que le projet choisi. */
  items: (all: boolean) => SearchItem[];
  /** Objets ouverts récemment, du plus récent au plus ancien. */
  recent: () => SearchItem[];
  /** Projet choisi, s'il y en a un : la portée se choisit alors. */
  project: () => string;
  /** Appelée à l'ouverture : charge ce qui manque (arbre des fichiers). */
  prepare?: () => Promise<void>;
};

export const GROUPS = ['Parcours', 'Exécutions', 'Changements', 'Fichiers', 'Fonctions', 'Agents', 'Retours', 'Rubriques'];
const PER_GROUP = 5;

const esc = (v: unknown) => String(v ?? '').replace(/[&<>"']/g, (c) => (({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }) as Record<string, string>)[c]);
const fold = (t: string) => t.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');

function mark(title: string, q: string) {
  const i = q ? fold(title).indexOf(q) : -1;
  return i < 0 ? esc(title) : `${esc(title.slice(0, i))}<b>${esc(title.slice(i, i + q.length))}</b>${esc(title.slice(i + q.length))}`;
}

type Row = { kind: 'item'; item: SearchItem } | { kind: 'more'; group: string; count: number };

export function createSearch(src: SearchSource) {
  const st = { ready: null as Promise<void> | null, open: false, all: false, query: '', active: 0, expanded: new Set<string>(), rows: [] as Row[], back: null as HTMLElement | null };
  let root: HTMLElement | null = null;

  function rowsFor(): { group: string; rows: Row[] }[] {
    const q = fold(st.query.trim());
    if (!q) {
      const recent = src.recent();
      return recent.length ? [{ group: 'Récents', rows: recent.map((item) => ({ kind: 'item' as const, item })) }] : [];
    }
    const items = src.items(st.all || !src.project());
    const out: { group: string; rows: Row[] }[] = [];
    /* Un groupe dont un nom ou un chemin correspond en entier passe en tête ; « / » ou « . » met Fichiers en premier. */
    const whole = (x: SearchItem) => fold(x.title) === q || (x.group === 'Fichiers' && (fold(x.text) === q || fold(x.text).endsWith('/' + q)));
    const pathLike = /[/.]/.test(q);
    const rank = (g: string) => (items.some((x) => x.group === g && whole(x)) ? 0 : pathLike && g === 'Fichiers' ? 1 : 2);
    const order = [...GROUPS].sort((a, b) => rank(a) - rank(b) || GROUPS.indexOf(a) - GROUPS.indexOf(b));
    for (const group of order) {
      const found = items
        .filter((x) => x.group === group && fold(x.text).includes(q))
        .sort((a, b) => Number(!whole(a)) - Number(!whole(b)) || Number(!fold(a.title).startsWith(q)) - Number(!fold(b.title).startsWith(q)));
      if (!found.length) continue;
      const shown = st.expanded.has(group) ? found : found.slice(0, PER_GROUP);
      const rows: Row[] = shown.map((item) => ({ kind: 'item', item }));
      if (found.length > shown.length) rows.push({ kind: 'more', group, count: found.length - shown.length });
      out.push({ group, rows });
    }
    return out;
  }

  function paint() {
    if (!root) return;
    const groups = rowsFor();
    st.rows = groups.flatMap((g) => g.rows);
    st.active = Math.max(0, Math.min(st.active, st.rows.length - 1));
    const q = fold(st.query.trim());
    let i = 0;
    const list = root.querySelector<HTMLElement>('.sr-list')!;
    list.innerHTML = groups.length
      ? groups
          .map(
            (g) =>
              `<div class="sr-group" role="group" aria-label="${esc(g.group)}"><div class="sr-head">${esc(g.group)}</div>${g.rows
                .map((r) => {
                  const n = i++;
                  const cls = `sr-row ${n === st.active ? 'active' : ''}`;
                  if (r.kind === 'more') return `<div class="${cls} sr-more" role="option" id="sr-${n}" data-sr="${n}">${r.count} de plus</div>`;
                  const x = r.item;
                  return `<a class="${cls}" role="option" id="sr-${n}" data-sr="${n}" href="${esc(x.href)}" tabindex="-1"><span class="sr-glyph">${x.glyph}</span><span class="sr-title">${mark(x.title, q)}</span><span class="sr-detail">${x.detail ?? ''}</span>${x.num ? `<span class="sr-num num">${esc(x.num)}</span>` : ''}</a>`;
                })
                .join('')}</div>`,
          )
          .join('')
      : `<div class="sr-none">${q ? 'aucun résultat' : 'aucun objet récent'}</div>`;
    const input = root.querySelector<HTMLInputElement>('.sr-input')!;
    input.setAttribute('aria-activedescendant', st.rows.length ? `sr-${st.active}` : '');
    list.querySelector('.active')?.scrollIntoView({ block: 'nearest' });
    const scope = root.querySelector<HTMLElement>('.sr-scope')!;
    const p = src.project();
    scope.hidden = !p;
    scope.innerHTML = p ? `<button type="button" data-sr-scope="0" aria-pressed="${!st.all}">Ce projet</button><button type="button" data-sr-scope="1" aria-pressed="${st.all}">Tous les projets</button>` : '';
  }

  /** Ouvre la recherche ; `from` reçoit le focus à la fermeture (la loupe, ou l'élément actif avant le raccourci). */
  function open(from?: HTMLElement | null) {
    if (st.open) return;
    const active = document.activeElement as HTMLElement | null;
    st.back = from || (active && active !== document.body ? active : null);
    st.open = true;
    st.query = '';
    st.active = 0;
    st.expanded.clear();
    root = document.createElement('div');
    root.className = 'sr-scrim';
    root.innerHTML = `<div class="sr" role="dialog" aria-modal="true" aria-label="Recherche">
      <div class="sr-bar"><svg viewBox="0 0 20 20" aria-hidden="true"><circle cx="8.5" cy="8.5" r="5"/><path d="m12.3 12.3 4.2 4.2"/></svg><input class="sr-input field-input" role="combobox" aria-expanded="true" aria-controls="sr-list" aria-label="Rechercher" placeholder="Rechercher" autocomplete="off" spellcheck="false"><span class="seg sr-scope" role="group" aria-label="Portée"></span><button type="button" class="sr-close" data-sr-close aria-label="Fermer"><svg viewBox="0 0 20 20" aria-hidden="true"><path d="m6 6 8 8M14 6l-8 8"/></svg></button></div>
      <div class="sr-list" id="sr-list" role="listbox" aria-label="Résultats"></div></div>`;
    document.body.appendChild(root);
    const input = root.querySelector<HTMLInputElement>('.sr-input')!;
    input.addEventListener('input', () => {
      st.query = input.value;
      st.active = 0;
      st.expanded.clear();
      paint();
    });
    root.addEventListener('mousedown', (ev) => {
      if (ev.target === root) close();
    });
    root.addEventListener('click', (ev) => {
      const t = ev.target as HTMLElement;
      if (t.closest('[data-sr-close]')) return close();
      const scope = t.closest<HTMLElement>('[data-sr-scope]');
      if (scope) {
        st.all = scope.dataset.srScope === '1';
        paint();
        input.focus();
        return;
      }
      const row = t.closest<HTMLElement>('[data-sr]');
      if (row) {
        ev.preventDefault();
        choose(Number(row.dataset.sr));
      }
    });
    root.addEventListener('mousemove', (ev) => {
      const row = (ev.target as HTMLElement).closest<HTMLElement>('[data-sr]');
      if (row && Number(row.dataset.sr) !== st.active) {
        st.active = Number(row.dataset.sr);
        for (const r of root!.querySelectorAll('.sr-row')) r.classList.toggle('active', r === row);
      }
    });
    paint();
    input.focus();
    st.ready = (src.prepare?.() ?? Promise.resolve()).then(() => {
      if (st.open) paint();
    });
  }

  function close() {
    if (!st.open) return;
    st.open = false;
    root?.remove();
    root = null;
    const back = st.back;
    if (back && back.isConnected) back.focus({ preventScroll: true });
    else if (back?.id) document.getElementById(back.id)?.focus({ preventScroll: true });
  }

  function choose(i: number) {
    const r = st.rows[i];
    if (!r) return;
    if (r.kind === 'more') {
      st.expanded.add(r.group);
      paint();
      return;
    }
    st.back = null;
    close();
    location.hash = r.item.href;
  }

  function move(delta: number) {
    if (!st.rows.length) return;
    st.active = (st.active + delta + st.rows.length) % st.rows.length;
    paint();
  }

  /** Premier rang du groupe suivant (ou précédent). */
  function jumpGroup(dir: number) {
    if (!root) return;
    const starts = [...root.querySelectorAll<HTMLElement>('.sr-group')].map((g) => Number(g.querySelector<HTMLElement>('[data-sr]')?.dataset.sr ?? 0));
    if (!starts.length) return;
    const cur = starts.filter((s) => s <= st.active).length - 1;
    st.active = starts[(cur + dir + starts.length) % starts.length];
    paint();
  }

  document.addEventListener(
    'keydown',
    (ev) => {
      if ((ev.metaKey || ev.ctrlKey) && !ev.shiftKey && !ev.altKey && ev.key.toLowerCase() === 'k') {
        ev.preventDefault();
        ev.stopImmediatePropagation();
        if (st.open) close();
        else open();
        return;
      }
      if (!st.open) return;
      if (ev.key === 'Escape') {
        ev.preventDefault();
        ev.stopImmediatePropagation();
        close();
      } else if (ev.key === 'ArrowDown' || ev.key === 'ArrowUp') {
        ev.preventDefault();
        move(ev.key === 'ArrowDown' ? 1 : -1);
      } else if (ev.key === 'Tab') {
        ev.preventDefault();
        jumpGroup(ev.shiftKey ? -1 : 1);
      } else if (ev.key === 'Enter') {
        ev.preventDefault();
        /* Les fichiers arrivent après l'ouverture : Entrée attend qu'ils soient classés, pour ouvrir la ligne qui sera en tête. */
        const ready = st.ready;
        if (ready) ready.then(() => st.open && choose(st.active));
        else choose(st.active);
      }
    },
    true,
  );
  document.addEventListener('click', (ev) => {
    const btn = (ev.target as HTMLElement).closest?.<HTMLElement>('[data-search-open]');
    if (btn) {
      ev.preventDefault();
      open(btn);
    }
  });

  return { open, close };
}
