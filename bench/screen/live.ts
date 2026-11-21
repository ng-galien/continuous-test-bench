/* Rubrique Direct : exécutions en cours et récentes, image de la page pilotée, traces de l'application par pas.
 Le fil vient du banc par /api/live ; il n'est ouvert que pendant que la rubrique est affichée. */

type Span = { id: string; parent: string | null; name: string; detail: string; kind: number | null; status: number | null; startMs: number; durationMs: number };
import type { HttpView, ThreadStep } from './thread.ts';
import type { Defect } from './display.ts';
import { accountTag, baseName, kindGlyph } from './kind.ts';

type Step = { step: number; action: string; startedAt: string; durationMs: number | null; state: string; error: string | null; place: string | null; deviations: number; spans: Span[]; http?: HttpView; display?: Defect[] };
type Execution = {
  id: string;
  project: string | null;
  kind: 'change' | 'agent' | 'session' | 'rehearsal';
  journey: string;
  by: string | null;
  change: number | null;
  run: number | null;
  total: number | null;
  startedAt: string;
  finishedAt: string | null;
  outcome: string | null;
  error: string | null;
  steps: Step[];
};

export type LiveHelpers = {
  esc: (v: unknown) => string;
  time: (t: unknown) => string;
  dur: (ms: number | null | undefined) => string;
  tag: (text: unknown, color?: string) => string;
  plural: (n: number, one: string, many: string) => string;
  thread: { html: (scope: string, steps: ThreadStep[]) => string };
  defects: (list: Defect[]) => string;
  /** Sorte du parcours d'une exécution : celle du parcours inscrit, sinon celle de ses pas. */
  kindOf: (project: string | null, journey: string, http: boolean) => string;
  /** Nom d'agent sans le préfixe commun. */
  agent: (name: string) => string;
  onChange: () => void;
};

/** Options de la rubrique : état du banc en panne, projet montré, sorte filtrée, filtre affiché en tête, lien d'une exécution. */
export type LiveView = { benchDown: string | null; project: string | null; named: boolean; kind: string; filter: string; link: (key: string) => string };

const TRIGGER: Record<Execution['kind'], string> = { change: 'changement', agent: 'demandé', session: 'enregistrement', rehearsal: 'essai' };
const OUTCOME: Record<string, [string, string]> = {
  clean: ['propre', 'green'],
  deviations: ['écarts', 'red'],
  failed: ['pas impossible', 'red'],
  interrupted: ['interrompu', ''],
  error: ['erreur', 'red'],
  proposée: ['proposé', 'blue'],
  fermée: ['fermé', ''],
  'arrêt du banc': ['arrêt du banc', ''],
};
/** Une reconnexion plus courte ne compte pas comme une liaison perdue. */
const lostAfterMs = 4000;
const STEP_DOT: Record<string, string> = { 'en cours': 'busy pulse', fait: 'ok', écarts: 'bad', impossible: 'bad', 'non enregistré': 'hollow' };

function spanLabel(s: Span): string {
  if (s.name.startsWith('pg.query')) return 'SQL';
  if (s.name.startsWith('pg-pool.connect') || s.name.startsWith('pg.connect')) return 'connexion';
  if (s.kind === 2) return 'requête';
  if (s.kind === 3) return 'appel';
  return 'traitement';
}

/** Spans d'un pas dans l'ordre de leur début, chacun avec sa profondeur sous son parent. */
function spanTree(spans: Span[]): { span: Span; depth: number }[] {
  const byId = new Map(spans.map((s) => [s.id, s]));
  const depth = (s: Span, seen = 0): number => {
    const p = s.parent ? byId.get(s.parent) : undefined;
    return p && seen < 8 ? 1 + depth(p, seen + 1) : 0;
  };
  const children = new Map<string | null, Span[]>();
  for (const s of spans) {
    const key = s.parent && byId.has(s.parent) ? s.parent : null;
    children.set(key, [...(children.get(key) || []), s]);
  }
  const out: { span: Span; depth: number }[] = [];
  const walk = (key: string | null) => {
    for (const s of (children.get(key) || []).sort((a, b) => a.startMs - b.startMs)) {
      out.push({ span: s, depth: depth(s) });
      walk(s.id);
    }
  };
  walk(null);
  return out;
}

export function createLive(h: LiveHelpers) {
  const { esc, time, dur, tag, plural } = h;
  const state = {
    executions: new Map<string, Execution>(),
    frames: new Map<string, string>(),
    painted: '',
    source: null as EventSource | null,
    retry: null as ReturnType<typeof setTimeout> | null,
    linked: false,
    heard: false,
    lostAt: 0,
    pinned: null as string | null,
    step: null as { exec: string; step: number } | null,
    wanted: false,
    pending: false,
  };

  const changed = () => {
    if (state.pending) return;
    state.pending = true;
    setTimeout(() => {
      state.pending = false;
      h.onChange();
    }, 40);
  };

  function connect() {
    state.wanted = true;
    if (state.source || state.retry) return;
    const es = new EventSource('/api/live');
    state.source = es;
    state.lostAt = Date.now();
    es.addEventListener('hello', (ev) => {
      const body = JSON.parse((ev as MessageEvent).data);
      state.executions = new Map(body.executions.map((e: Execution) => [e.id, e]));
      for (const [id, jpeg] of Object.entries(body.frames as Record<string, string>)) state.frames.set(id, jpeg);
      for (const id of [...state.frames.keys()]) if (!state.executions.has(id)) state.frames.delete(id);
      if (state.pinned && !state.executions.has(state.pinned)) state.pinned = null;
      state.linked = true;
      state.heard = true;
      changed();
    });
    es.addEventListener('execution', (ev) => {
      const e: Execution = JSON.parse((ev as MessageEvent).data);
      state.executions.set(e.id, e);
      const ids = [...state.executions.keys()];
      for (const id of ids.slice(0, Math.max(0, ids.length - 12))) {
        state.executions.delete(id);
        state.frames.delete(id);
      }
      changed();
    });
    es.addEventListener('frame', (ev) => {
      const f = JSON.parse((ev as MessageEvent).data);
      state.frames.set(f.exec, f.jpeg);
      paint();
    });
    es.onerror = () => {
      if (state.linked) state.lostAt = Date.now();
      state.linked = false;
      setTimeout(changed, lostAfterMs + 100);
      changed();
      if (es.readyState === EventSource.CLOSED) {
        state.source = null;
        if (state.wanted) state.retry = setTimeout(() => {
          state.retry = null;
          if (state.wanted) connect();
        }, 2000);
      }
    };
    es.onopen = () => {
      state.linked = true;
      changed();
    };
  }

  function disconnect() {
    state.wanted = false;
    if (state.retry) clearTimeout(state.retry);
    state.retry = null;
    state.source?.close();
    state.source = null;
    state.linked = false;
  }

  /** Projet montré : null pour tous ; `named` : chaque exécution nomme son projet ; `kind` : sorte filtrée, '' pour toutes. */
  const scope = { project: null as string | null, named: false, kind: '' };
  const kindOf = (e: Execution) => h.kindOf(e.project, e.journey, e.steps.some((s) => s.http));
  const inProject = () => [...state.executions.values()].filter((e) => !scope.project || e.project === scope.project);
  const visible = () => inProject().filter((e) => !scope.kind || kindOf(e) === scope.kind);
  const running = () => visible().filter((e) => !e.finishedAt);
  const activity = (e: Execution) =>
    Math.max(new Date(e.startedAt).getTime(), e.finishedAt ? new Date(e.finishedAt).getTime() : 0, ...e.steps.map((s) => new Date(s.startedAt).getTime()));

  /** Exécution affichée : celle choisie, sinon celle dont le dernier événement (début, pas, fin) est le plus récent. */
  function shown(): Execution | null {
    const pinned = state.pinned ? state.executions.get(state.pinned) : undefined;
    if (pinned && visible().includes(pinned)) return pinned;
    return visible().sort((a, b) => activity(b) - activity(a))[0] ?? null;
  }

  const outcomeTag = (e: Execution) => {
    if (!e.finishedAt) return tag('en cours', 'blue');
    if (e.outcome === 'clean') return `<span class="oc"><span class="dot ok"></span>propre</span>`;
    const [t, c] = OUTCOME[e.outcome || ''] || [e.outcome || 'close', ''];
    return tag(t, c);
  };
  const elapsed = (e: Execution) => dur((e.finishedAt ? new Date(e.finishedAt).getTime() : Date.now()) - new Date(e.startedAt).getTime());
  const trigger = (e: Execution) => `${TRIGGER[e.kind]}${e.kind === 'change' && e.change ? ` ${e.change}` : ''}`;
  const by = (e: Execution) => (e.by ? `<span class="faint" data-tip="${esc(e.by)}">${esc(h.agent(e.by))}</span>` : '');
  const key = (e: Execution) => (e.run ? String(e.run) : e.id);
  const named = (e: Execution) => `${kindGlyph(kindOf(e))}<strong class="mono">${esc(baseName(e.journey))}</strong>${accountTag(e.journey)}`;
  const proj = (e: Execution) => (scope.named && e.project ? `<span class="proj">${esc(e.project)}</span>` : '');
  const current = (e: Execution) => e.steps.at(-1) ?? null;

  function progress(e: Execution) {
    const total = e.total || 0;
    if (!total) return '';
    const states = new Map(e.steps.map((s) => [s.step, s.state]));
    const cells = Array.from({ length: total }, (_, i) => {
      const st = states.get(i + 1);
      const cls = !st ? '' : st === 'en cours' ? 'now' : st === 'fait' ? 'done' : st === 'non enregistré' ? 'skip' : 'bad';
      return `<i class="${cls}"></i>`;
    });
    return `<div class="lv-bar" aria-hidden="true">${cells.join('')}</div>`;
  }

  function spansHtml(step: Step | null) {
    if (!step) return '';
    if (!step.spans.length) return `<div class="lv-traces-empty faint">${step.state === 'en cours' ? 'aucune trace reçue' : 'aucune trace'}</div>`;
    const t0 = Math.min(...step.spans.map((s) => s.startMs));
    const t1 = Math.max(...step.spans.map((s) => s.startMs + s.durationMs));
    const range = Math.max(1, t1 - t0);
    const rows = spanTree(step.spans).map(({ span: s, depth }) => {
      const left = ((s.startMs - t0) / range) * 100;
      const width = Math.max(0.8, (s.durationMs / range) * 100);
      const bad = s.status === 2;
      return `<div class="lv-span ${bad ? 'bad' : ''}" style="--depth:${Math.min(depth, 4)}">
        <span class="lv-span-kind">${esc(spanLabel(s))}</span>
        <span class="lv-span-text mono" data-tip="${esc(s.detail || s.name)}">${esc(s.detail || s.name)}</span>
        <span class="lv-span-bar"><i style="left:${left.toFixed(2)}%;width:${Math.min(100 - left, width).toFixed(2)}%"></i></span>
        <span class="lv-span-ms num">${esc(s.durationMs < 10 ? `${s.durationMs.toFixed(1).replace('.', ',')} ms` : dur(s.durationMs))}</span>
      </div>`;
    });
    return `<div class="lv-spans">${rows.join('')}</div>`;
  }

  function stepRow(e: Execution, s: Step, selected: boolean, now: boolean) {
    const server = s.spans.filter((x) => x.kind === 2);
    const sql = s.spans.filter((x) => x.name.startsWith('pg.query')).length;
    const facts = [server.length ? plural(server.length, 'requête', 'requêtes') : '', sql ? `${sql} SQL` : ''].filter(Boolean).join(', ');
    return `<div class="lv-step ${now ? 'now' : ''}" role="button" tabindex="0" data-live-step="${esc(e.id)}|${s.step}" ${selected ? 'aria-current="true"' : ''}>
      <span class="step-n num">${s.step}</span>
      <span class="lv-step-action">${esc(s.action)}</span>
      <span class="lv-step-side">${s.display?.length ? tag(plural(s.display.length, 'défaut', 'défauts'), 'red') : ''}<span class="faint">${esc(facts)}</span><span class="num faint">${s.durationMs === null ? '' : dur(s.durationMs)}</span><span class="dot ${STEP_DOT[s.state] || ''}" data-tip="${esc(s.state)}"></span></span>
      ${s.place || s.error ? `<span class="lv-step-place">${s.place ? `<span class="mono">${esc(s.place)}</span>` : ''}${s.error ? `<span class="warn">${esc(s.error)}</span>` : ''}</span>` : ''}
    </div>`;
  }

  function card(e: Execution) {
    const cur = current(e);
    const pick = state.step && state.step.exec === e.id ? e.steps.find((s) => s.step === state.step!.step) ?? null : null;
    const traced = pick ?? cur;
    const total = e.total ? ` sur ${e.total}` : '';
    const nowLine = cur
      ? `<span class="lv-now-step">Pas ${cur.step}${total}</span><span class="lv-now-action">${esc(cur.action)}</span>`
      : `<span class="faint">${e.finishedAt ? 'aucun pas' : 'ouverture du navigateur'}</span>`;
    const steps = e.steps.map((s) => stepRow(e, s, traced === s, s.state === 'en cours')).join('');
    const place = esc([...e.steps].reverse().find((s) => s.place)?.place ?? '');
    return `<article class="lv-card ${e.finishedAt ? '' : 'running'}">
      <header class="lv-head">
        <div class="lv-title">${named(e)}${proj(e)}<span class="faint">${esc(trigger(e))}</span>${by(e)}</div>
        <div class="lv-side">${outcomeTag(e)}<span class="num faint">${elapsed(e)}</span></div>
        <div class="lv-now">${nowLine}</div>
        ${e.error ? `<div class="lv-error warn">${esc(e.error)}</div>` : ''}
        ${progress(e)}
      </header>
      ${e.steps.some((s) => s.http) ? `<div class="lv-thread">${h.thread.html(`live-${e.id}`, e.steps.filter((s) => s.http) as ThreadStep[])}</div>` : `<div class="lv-body">
        <div class="lv-screen">
          <div class="lv-place mono" data-tip="${place}">${place || '&nbsp;'}</div>
          <div class="lv-frame"><img id="live-frame" alt="Page pilotée par le banc" hidden><span class="lv-frame-empty faint" id="live-frame-empty">${e.finishedAt ? 'image non conservée' : 'aucune image'}</span></div>
        </div>
        <section class="lv-traces" aria-label="Traces du pas">
          ${traced?.display?.length ? `<div class="block-title">Affichage du pas ${traced.step}</div>${h.defects(traced.display)}` : ''}
          <div class="block-title">${traced ? `Traces du pas ${traced.step}<span class="faint">${esc(traced.action)}</span>` : 'Traces'}</div>
          ${spansHtml(traced)}
        </section>
        <section class="lv-steps" aria-label="Pas">
          <div class="block-title">${plural(e.steps.length, 'pas', 'pas')}${e.total ? `<span class="faint">sur ${e.total}</span>` : ''}</div>
          <div class="steps">${steps || '<div class="lv-traces-empty faint">aucun pas</div>'}</div>
        </section>
      </div>`}
    </article>`;
  }

  function recentRow(e: Execution, isShown: boolean) {
    const cur = current(e);
    const stepText = !e.finishedAt && cur ? `pas ${cur.step}${e.total ? ` sur ${e.total}` : ''}` : plural(e.steps.length, 'pas', 'pas');
    return `<div class="row lv-row ${isShown ? 'open' : ''}">
      <div class="row-head" role="button" tabindex="0" data-live-pick="${esc(e.id)}" ${isShown ? 'aria-current="true"' : ''}>
        <span class="row-time">${time(e.startedAt)}</span>
        <span class="row-title" data-card="exec|${esc(e.id)}">${named(e)}${proj(e)}<span class="faint">${esc(trigger(e))}</span>${by(e)}</span>
        <span class="row-side">${outcomeTag(e)}<span class="faint lv-steps-n">${esc(stepText)}</span><span class="num lv-dur">${elapsed(e)}</span></span>
      </div>
    </div>`;
  }

  /** Vignette d'un parcours HTTP : la dernière requête du fil, son statut et sa durée. */
  function httpFrame(e: Execution) {
    const last = [...e.steps].reverse().find((s) => s.http);
    if (!last?.http) return `<span class="lv-tile-kind">${kindGlyph('http')}</span>`;
    const x = last.http;
    const bad = (x.status ?? 0) >= 500 || last.state === 'écarts' || last.state === 'impossible';
    return `<div class="lv-tile-http"><span class="lv-th-alias">${esc(x.alias)}</span><span class="lv-th-req mono"><b>${esc(x.method)}</b> ${esc(x.path)}</span><span class="lv-th-status mono ${bad ? 'bad' : ''}">${x.status ?? '—'}<span class="faint">${last.durationMs === null ? '' : dur(last.durationMs)}</span></span></div>`;
  }

  /** Exécution en cours : parcours, pas courant, image ; un clic l'affiche en détail, ou suit `href`. */
  function tile(e: Execution, isShown: boolean, href = '') {
    const cur = current(e);
    const kind = kindOf(e);
    const attrs = href ? `href="${esc(href)}"` : `role="button" tabindex="0" data-live-pick="${esc(e.id)}" ${isShown ? 'aria-current="true"' : ''}`;
    const tagName = href ? 'a' : 'div';
    return `<${tagName} class="lv-tile" ${attrs}>
      <div class="lv-tile-frame">${kind === 'browser' ? `<img data-live-frame="${esc(e.id)}" alt="" hidden><span class="lv-tile-kind">${kindGlyph(kind)}</span>` : httpFrame(e)}</div>
      <div class="lv-tile-text">
        <span class="lv-tile-title" data-card="exec|${esc(e.id)}">${kindGlyph(kind)}<span class="mono">${esc(baseName(e.journey))}</span>${accountTag(e.journey)}<span class="num faint">${elapsed(e)}</span></span>
        <span class="lv-tile-now">${proj(e)}${cur ? `<span class="num">${cur.step}${e.total ? `/${e.total}` : ''}</span> ${esc(cur.action)}` : '<span class="faint">ouverture</span>'}</span>
        ${e.by ? `<span class="lv-tile-by faint" data-tip="${esc(e.by)}">${esc(trigger(e))} · ${esc(h.agent(e.by))}</span>` : `<span class="lv-tile-by faint">${esc(trigger(e))}</span>`}
      </div>
      ${progress(e)}
    </${tagName}>`;
  }

  function setScope(project: string | null, isNamed: boolean, kind = '') {
    scope.project = project;
    scope.named = isNamed;
    scope.kind = kind;
  }

  /** Rubrique entière. */
  function html(v: LiveView) {
    const benchDown = v.benchDown;
    setScope(v.project, v.named, v.kind);
    const live = running();
    const e = shown();
    const status = benchDown
      ? `<span class="lv-state"><span class="dot bad"></span>${esc(benchDown)}</span>`
      : !state.linked && state.heard && Date.now() - state.lostAt > lostAfterMs
        ? `<span class="lv-state"><span class="dot bad"></span>liaison perdue</span>`
        : !state.heard
          ? ''
          : live.length
            ? `<span class="lv-state"><span class="dot busy pulse"></span>${plural(live.length, 'exécution en cours', 'exécutions en cours')}</span>`
            : `<span class="lv-state"><span class="dot"></span>au repos</span>`;
    const follow = state.pinned ? `<a class="btn sm" href="${esc(v.link(''))}">Suivre le direct</a>` : '';
    const head = `<div class="view-head"><h1>Direct</h1><div class="lv-head-side">${status}${follow}</div></div>${v.filter}`;
    if (!state.heard) return `${head}<div class="loading">chargement</div>`;
    if (!e) return `${head}<div class="empty"><strong>Aucune exécution</strong></div>`;
    const recent = visible().sort((a, b) => new Date(b.startedAt).getTime() - new Date(a.startedAt).getTime());
    const together = live.length > 1 ? `<div class="lv-tiles">${[...live].sort((a, b) => a.startedAt.localeCompare(b.startedAt)).map((x) => tile(x, x === e)).join('')}</div>` : '';
    return `${head}${together}${card(e)}<h2>Exécutions récentes</h2><div class="list">${recent.map((x) => recentRow(x, x === e)).join('')}</div>`;
  }

  /** Pose les images des exécutions sans refaire la rubrique. */
  function paint() {
    for (const tileImg of document.querySelectorAll<HTMLImageElement>('img[data-live-frame]')) {
      const jpeg = state.frames.get(tileImg.dataset.liveFrame!);
      if (!jpeg) continue;
      if (tileImg.dataset.painted !== String(jpeg.length) + jpeg.slice(-16)) {
        tileImg.src = `data:image/jpeg;base64,${jpeg}`;
        tileImg.dataset.painted = String(jpeg.length) + jpeg.slice(-16);
      }
      tileImg.hidden = false;
    }
    const img = document.getElementById('live-frame') as HTMLImageElement | null;
    if (!img) return;
    const e = shown();
    const jpeg = e ? state.frames.get(e.id) : undefined;
    const empty = document.getElementById('live-frame-empty');
    if (!jpeg) {
      img.hidden = true;
      if (empty) empty.hidden = false;
      state.painted = '';
      return;
    }
    if (state.painted !== jpeg || img.hidden) {
      img.src = `data:image/jpeg;base64,${jpeg}`;
      state.painted = jpeg;
    }
    img.hidden = false;
    if (empty) empty.hidden = true;
  }

  /** Exécution suivie, désignée par l'adresse : numéro d'exécution ou identifiant du direct ; '' suit le direct. */
  function pin(obj: string) {
    const e = obj ? [...state.executions.values()].find((x) => key(x) === obj || x.id === obj) : undefined;
    const next = e ? e.id : null;
    if (next === state.pinned) return;
    state.pinned = next;
    state.step = null;
    state.painted = '';
  }

  /** Objet de l'adresse après un clic sur une exécution : la suivre, ou revenir au direct si elle l'était déjà. */
  function pickTarget(id: string): string {
    const e = state.executions.get(id);
    if (!e) return '';
    const auto = !state.pinned && shown()?.id === id;
    if (auto || state.pinned === id) return '';
    return key(e);
  }

  /** Exécutions en cours et dernière close, pour la Synthèse. */
  function summary() {
    const list = inProject();
    const closed = list.filter((e) => e.finishedAt).sort((a, b) => new Date(b.finishedAt!).getTime() - new Date(a.finishedAt!).getTime());
    return {
      heard: state.heard,
      linked: state.wanted && state.linked && state.heard,
      running: list.filter((e) => !e.finishedAt).sort((a, b) => a.startedAt.localeCompare(b.startedAt)),
      last: closed[0] ?? null,
      kindOf: (e: Execution) => kindOf(e),
      trigger: (e: Execution) => trigger(e),
      key,
    };
  }

  /** Gestes de la rubrique ; rend true quand le clic la concerne. */
  function click(target: HTMLElement): boolean {
    const step = target.closest<HTMLElement>('[data-live-step]');
    if (step) {
      const [exec, n] = step.dataset.liveStep!.split('|');
      const same = state.step && state.step.exec === exec && state.step.step === Number(n);
      state.step = same ? null : { exec, step: Number(n) };
      changed();
      return true;
    }
    if (target.closest('[data-live-follow]')) {
      state.pinned = null;
      state.step = null;
      state.painted = '';
      changed();
      return true;
    }
    return false;
  }

  /** Exécution du fil par son identifiant, pour sa fiche. */
  function info(id: string) {
    const e = state.executions.get(id);
    if (!e) return null;
    const cur = current(e);
    return { e, kind: kindOf(e), trigger: trigger(e), step: cur?.step ?? 0, total: e.total, elapsed: elapsed(e), outcome: outcomeTag(e), key: key(e), action: cur?.action ?? '' };
  }

  return { connect, disconnect, html, paint, click, pin, pickTarget, summary, setScope, tile, outcomeTag, elapsed, info, running: () => running().length };
}
