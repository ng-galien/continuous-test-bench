/* Composants du banc partagés par tout l'écran : choix dans une liste (combo dès huit options) et fiche flottante
 d'information ancrée à un objet. Ils remplacent les listes déroulantes et les info-bulles du navigateur. */

const esc = (v: unknown) => String(v ?? '').replace(/[&<>"']/g, (c) => (({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }) as Record<string, string>)[c]);
const narrow = () => window.innerWidth < 640;

/* Choix dans une liste */

export type ChoiceOption = { value: string; label: string; count?: number; glyph?: string };
export type ChoiceSpec = { id: string; label: string; value: string; options: ChoiceOption[]; onPick: (value: string) => void };

const specs = new Map<string, ChoiceSpec>();
const LIST_ICON = '<svg class="ch-ico" viewBox="0 0 20 20" aria-hidden="true"><path d="M4 6.5h12M4 10h12M4 13.5h7"/></svg>';

/** Bouton d'un choix ; la liste s'ouvre au clic, à Entrée ou à la flèche bas. */
export function choice(spec: ChoiceSpec): string {
  specs.set(spec.id, spec);
  const cur = spec.options.find((o) => o.value === spec.value) ?? spec.options[0];
  return `<button type="button" id="ch-${esc(spec.id)}" class="ch ${spec.value ? 'on' : ''}" data-choice="${esc(spec.id)}" aria-haspopup="listbox" aria-expanded="false" aria-label="${esc(spec.label)}">${cur?.glyph ?? ''}<span class="ch-value">${esc(cur?.label ?? '')}</span>${cur?.count !== undefined ? `<span class="num ch-count">${cur.count}</span>` : ''}${LIST_ICON}</button>`;
}

type Open = { spec: ChoiceSpec; pop: HTMLElement; active: number; filter: string };
let openChoice: Open | null = null;

const shownOptions = (o: Open) => {
  const f = o.filter.trim().toLowerCase();
  return f ? o.spec.options.filter((x) => x.label.toLowerCase().includes(f)) : o.spec.options;
};

function mark(label: string, filter: string) {
  const f = filter.trim().toLowerCase();
  const i = f ? label.toLowerCase().indexOf(f) : -1;
  return i < 0 ? esc(label) : `${esc(label.slice(0, i))}<b>${esc(label.slice(i, i + f.length))}</b>${esc(label.slice(i + f.length))}`;
}

function paintChoice() {
  const o = openChoice;
  if (!o) return;
  const list = o.pop.querySelector<HTMLElement>('.ch-list')!;
  const items = shownOptions(o);
  o.active = Math.max(0, Math.min(o.active, items.length - 1));
  list.innerHTML = items.length
    ? items
        .map(
          (x, i) =>
            `<div class="ch-opt ${x.value === o.spec.value ? 'cur' : ''} ${i === o.active ? 'active' : ''}" role="option" id="ch-opt-${i}" aria-selected="${x.value === o.spec.value}" data-pick="${esc(x.value)}">${x.glyph ?? ''}<span class="ch-opt-label">${mark(x.label, o.filter)}</span>${x.count !== undefined ? `<span class="num faint">${x.count}</span>` : ''}</div>`,
        )
        .join('')
    : '<div class="ch-none">aucune option</div>';
  list.setAttribute('aria-activedescendant', items.length ? `ch-opt-${o.active}` : '');
  list.querySelector('.active')?.scrollIntoView({ block: 'nearest' });
}

function buttonOf(id: string) {
  return document.querySelector<HTMLElement>(`[data-choice="${CSS.escape(id)}"]`);
}

function closeChoice(focus = false) {
  const o = openChoice;
  if (!o) return;
  openChoice = null;
  o.pop.remove();
  const b = buttonOf(o.spec.id);
  b?.setAttribute('aria-expanded', 'false');
  if (focus) b?.focus();
}

function placeChoice(btn: HTMLElement, pop: HTMLElement) {
  if (narrow()) {
    pop.classList.add('sheet');
    return;
  }
  const r = btn.getBoundingClientRect();
  const w = Math.max(r.width, 200);
  pop.style.minWidth = `${w}px`;
  const h = pop.offsetHeight;
  const below = window.innerHeight - r.bottom - 8;
  pop.style.top = `${below >= h || below > r.top ? r.bottom + 4 : Math.max(8, r.top - h - 4)}px`;
  pop.style.left = `${Math.max(8, Math.min(r.left, window.innerWidth - pop.offsetWidth - 8))}px`;
}

function showChoice(btn: HTMLElement) {
  const spec = specs.get(btn.dataset.choice || '');
  if (!spec) return;
  closeChoice();
  hideCard();
  const pop = document.createElement('div');
  pop.className = 'pop ch-pop';
  const withFilter = spec.options.length >= 8;
  pop.innerHTML = `${narrow() ? `<div class="ch-title">${esc(spec.label)}</div>` : ''}${withFilter ? `<div class="ch-filter-row"><svg viewBox="0 0 20 20" aria-hidden="true"><circle cx="8.5" cy="8.5" r="5"/><path d="m12.3 12.3 4.2 4.2"/></svg><input class="ch-filter field-input" aria-label="Filtrer" placeholder="Filtrer" autocomplete="off" spellcheck="false"></div>` : ''}<div class="ch-list" role="listbox" tabindex="-1" aria-label="${esc(spec.label)}"></div>`;
  document.body.appendChild(pop);
  openChoice = { spec, pop, active: Math.max(0, spec.options.findIndex((o) => o.value === spec.value)), filter: '' };
  btn.setAttribute('aria-expanded', 'true');
  paintChoice();
  placeChoice(btn, pop);
  const filter = pop.querySelector<HTMLInputElement>('.ch-filter');
  (filter || pop.querySelector<HTMLElement>('.ch-list'))!.focus();
  filter?.addEventListener('input', () => {
    if (!openChoice) return;
    openChoice.filter = filter.value;
    openChoice.active = 0;
    paintChoice();
  });
}

function pick(value: string) {
  const o = openChoice;
  if (!o) return;
  closeChoice(true);
  o.spec.onPick(value);
}

/* Fiche flottante */

export type Card = { glyph?: string; title: string; status?: string; rows?: [string, string][]; href?: string; text?: string };
type Provider = (kind: string, key: string) => Card | null;

let provider: Provider = () => null;
let card: HTMLElement | null = null;
let anchor: HTMLElement | null = null;
let anchorKey = '';
let showTimer: ReturnType<typeof setTimeout> | undefined;
let hideTimer: ReturnType<typeof setTimeout> | undefined;
let pressTimer: ReturnType<typeof setTimeout> | undefined;
let swallowClick = false;

const ANCHOR = '[data-card],[data-tip]';
const keyOf = (el: HTMLElement) => el.dataset.card || `tip|${el.dataset.tip || ''}`;

function cardHtml(c: Card) {
  if (c.text !== undefined && !c.rows?.length && !c.title) return `<div class="cd-text">${esc(c.text)}</div>`;
  const rows = (c.rows || []).filter(([, v]) => v !== '' && v !== undefined && v !== null);
  return `<div class="cd-head">${c.glyph ?? ''}<b>${esc(c.title)}</b>${c.status ?? ''}</div>${c.text ? `<div class="cd-text">${esc(c.text)}</div>` : ''}${rows.length ? `<dl class="cd-rows">${rows.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${v}</dd>`).join('')}</dl>` : ''}${c.href ? `<a class="cd-open" href="${esc(c.href)}">Ouvrir</a>` : ''}`;
}

function contentFor(el: HTMLElement): Card | null {
  if (el.dataset.tip !== undefined) return { title: '', text: el.dataset.tip };
  const [kind, ...rest] = (el.dataset.card || '').split('|');
  return provider(kind, rest.join('|'));
}

function place() {
  if (!card || !anchor) return;
  card.classList.toggle('sheet', narrow());
  if (narrow()) {
    card.style.top = card.style.left = '';
    return;
  }
  const r = anchor.getBoundingClientRect();
  const h = card.offsetHeight;
  const w = card.offsetWidth;
  const below = window.innerHeight - r.bottom - 8;
  card.style.top = `${below >= h || below > r.top ? r.bottom + 6 : Math.max(8, r.top - h - 6)}px`;
  card.style.left = `${Math.max(8, Math.min(r.left, window.innerWidth - w - 8))}px`;
}

function showCard(el: HTMLElement) {
  const c = contentFor(el);
  if (!c) return;
  clearTimeout(hideTimer);
  if (!card) {
    card = document.createElement('div');
    card.className = 'pop card';
    card.setAttribute('role', 'tooltip');
    card.id = 'ctb-card';
    card.addEventListener('pointerenter', () => clearTimeout(hideTimer));
    card.addEventListener('pointerleave', (ev) => {
      if ((ev as PointerEvent).pointerType === 'mouse') scheduleHide();
    });
    document.body.appendChild(card);
  }
  card.classList.toggle('tip', c.text !== undefined && !c.title);
  card.innerHTML = cardHtml(c);
  anchor?.removeAttribute('aria-describedby');
  anchor = el;
  anchorKey = keyOf(el);
  el.setAttribute('aria-describedby', 'ctb-card');
  card.hidden = false;
  place();
}

export function hideCard() {
  clearTimeout(showTimer);
  clearTimeout(hideTimer);
  if (card) card.hidden = true;
  anchor?.removeAttribute('aria-describedby');
  anchor = null;
  anchorKey = '';
}

function scheduleHide() {
  clearTimeout(hideTimer);
  hideTimer = setTimeout(hideCard, 150);
}

/** Refait la fiche ouverte quand ses données arrivent (détail d'une exécution chargé). */
export function refreshCard() {
  if (!card || card.hidden || !anchorKey) return;
  const el = anchor && anchor.isConnected ? anchor : [...document.querySelectorAll<HTMLElement>(ANCHOR)].find((x) => keyOf(x) === anchorKey);
  if (!el) return;
  const c = contentFor(el);
  if (!c) return;
  anchor = el;
  const html = cardHtml(c);
  if (card.innerHTML !== html) {
    card.innerHTML = html;
    place();
  }
}

export function initUi(p: Provider) {
  provider = p;

  document.addEventListener('click', (ev) => {
    const t = ev.target as HTMLElement;
    if (swallowClick) {
      swallowClick = false;
      ev.preventDefault();
      ev.stopImmediatePropagation();
      return;
    }
    if (openChoice) {
      const opt = t.closest<HTMLElement>('[data-pick]');
      if (opt && openChoice.pop.contains(opt)) {
        pick(opt.dataset.pick || '');
        ev.stopImmediatePropagation();
        return;
      }
      if (openChoice.pop.contains(t)) return;
      const same = t.closest<HTMLElement>('[data-choice]')?.dataset.choice === openChoice.spec.id;
      closeChoice();
      if (same) {
        ev.stopImmediatePropagation();
        return;
      }
    }
    const btn = t.closest<HTMLElement>('[data-choice]');
    if (btn) {
      showChoice(btn);
      ev.stopImmediatePropagation();
    }
  }, true);

  document.addEventListener('keydown', (ev) => {
    const t = ev.target as HTMLElement;
    if (openChoice && openChoice.pop.contains(t)) {
      const items = shownOptions(openChoice);
      if (ev.key === 'ArrowDown' || ev.key === 'ArrowUp') {
        ev.preventDefault();
        openChoice.active = (openChoice.active + (ev.key === 'ArrowDown' ? 1 : -1) + items.length) % Math.max(1, items.length);
        paintChoice();
      } else if (ev.key === 'Enter') {
        ev.preventDefault();
        if (items[openChoice.active]) pick(items[openChoice.active].value);
      } else if (ev.key === 'Escape') {
        ev.preventDefault();
        ev.stopImmediatePropagation();
        closeChoice(true);
      } else if (ev.key === 'Tab') closeChoice(true);
      return;
    }
    const btn = t.closest?.<HTMLElement>('[data-choice]');
    if (btn && (ev.key === 'ArrowDown' || ev.key === 'Enter' || ev.key === ' ')) {
      ev.preventDefault();
      ev.stopImmediatePropagation();
      showChoice(btn);
      return;
    }
    if (ev.key === 'Escape' && card && !card.hidden) hideCard();
  }, true);

  /* Bande de carrés : un seul arrêt de tabulation, les flèches passent d'un carré à l'autre et la fiche suit. */
  document.addEventListener('keydown', (ev) => {
    const t = ev.target as HTMLElement;
    const strip = t.closest?.<HTMLElement>('[data-strip]');
    if (!strip || !['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(ev.key)) return;
    const cells = [...strip.querySelectorAll<HTMLElement>('[data-card]')];
    const i = cells.indexOf(t);
    if (i < 0) return;
    ev.preventDefault();
    const next = ev.key === 'Home' ? 0 : ev.key === 'End' ? cells.length - 1 : Math.max(0, Math.min(cells.length - 1, i + (ev.key === 'ArrowRight' ? 1 : -1)));
    for (const c of cells) c.tabIndex = -1;
    cells[next].tabIndex = 0;
    cells[next].focus();
    showCard(cells[next]);
  });

  document.addEventListener('pointerover', (ev) => {
    if (ev.pointerType !== 'mouse') return;
    const el = (ev.target as HTMLElement).closest?.<HTMLElement>(ANCHOR);
    if (card && card.contains(ev.target as Node)) return;
    if (!el) return;
    clearTimeout(hideTimer);
    if (anchorKey === keyOf(el) && card && !card.hidden) {
      anchor = el;
      return;
    }
    clearTimeout(showTimer);
    showTimer = setTimeout(() => el.isConnected && showCard(el), card && !card.hidden ? 80 : 300);
  });
  document.addEventListener('pointerout', (ev) => {
    if (ev.pointerType !== 'mouse') return;
    const el = (ev.target as HTMLElement).closest?.<HTMLElement>(ANCHOR);
    if (!el) return;
    const to = ev.relatedTarget as Node | null;
    if (to && (el.contains(to) || card?.contains(to))) return;
    clearTimeout(showTimer);
    if (card && !card.hidden) scheduleHide();
  });
  document.addEventListener('focusin', (ev) => {
    const el = (ev.target as HTMLElement).closest?.<HTMLElement>(ANCHOR);
    if (el && el === ev.target && el.matches(':focus-visible')) showCard(el);
  });
  document.addEventListener('focusout', (ev) => {
    const el = (ev.target as HTMLElement).closest?.<HTMLElement>(ANCHOR);
    if (el && el === anchor && !card?.contains(ev.relatedTarget as Node)) hideCard();
  });

  /* Doigt : appui long ouvre la fiche sans suivre le lien ; un toucher ailleurs la ferme. */
  document.addEventListener('pointerdown', (ev) => {
    if (ev.pointerType === 'mouse') {
      if (card && !card.hidden && !card.contains(ev.target as Node)) hideCard();
      return;
    }
    if (card && !card.hidden && !card.contains(ev.target as Node)) hideCard();
    const el = (ev.target as HTMLElement).closest?.<HTMLElement>(ANCHOR);
    if (!el) return;
    clearTimeout(pressTimer);
    pressTimer = setTimeout(() => {
      swallowClick = true;
      showCard(el);
    }, 400);
  });
  const cancelPress = () => clearTimeout(pressTimer);
  document.addEventListener('pointerup', cancelPress);
  document.addEventListener('pointercancel', cancelPress);
  document.addEventListener('pointermove', (ev) => {
    if (ev.pointerType !== 'mouse' && (Math.abs(ev.movementX) > 4 || Math.abs(ev.movementY) > 4)) cancelPress();
  });
  document.addEventListener('contextmenu', (ev) => {
    if ((ev.target as HTMLElement).closest?.(ANCHOR) && swallowClick) ev.preventDefault();
  });
  window.addEventListener('scroll', (ev) => {
    const t = ev.target as Node;
    if ((openChoice && openChoice.pop.contains(t)) || (card && card.contains(t))) return;
    if (card && !card.hidden && !narrow()) hideCard();
    if (openChoice && !narrow()) closeChoice();
  }, true);
  window.addEventListener('resize', () => {
    hideCard();
    closeChoice();
  });
}
