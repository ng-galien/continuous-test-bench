/* Rubrique Direct : exécutions en cours et récentes, image de la page pilotée, traces de l'application par pas.
 Le fil vient du banc par /api/live ; il n'est ouvert que pendant que la rubrique est affichée. */

type Span = { id: string; parent: string | null; name: string; detail: string; kind: number | null; status: number | null; startMs: number; durationMs: number };
import type { HttpView, ThreadStep } from './thread.ts';
import type { Defect } from './display.ts';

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
  onChange: () => void;
};

const KIND: Record<Execution['kind'], string> = { change: 'Rejeu après changement', agent: 'Rejeu demandé', session: 'Enregistrement', rehearsal: "Rejeu d'essai" };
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
    requestAnimationFrame(() => {
      state.pending = false;
      h.onChange();
    });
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

  /** Projet montré : null pour tous ; `named` : chaque exécution nomme son projet. */
  const scope = { project: null as string | null, named: false };
  const visible = () => [...state.executions.values()].filter((e) => !scope.project || e.project === scope.project);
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
    const [t, c] = OUTCOME[e.outcome || ''] || [e.outcome || 'close', ''];
    return tag(t, c);
  };
  const elapsed = (e: Execution) => dur((e.finishedAt ? new Date(e.finishedAt).getTime() : Date.now()) - new Date(e.startedAt).getTime());
  const title = (e: Execution) => `${KIND[e.kind]}${e.kind === 'change' && e.change ? ` ${e.change}` : ''}`;
  const by = (e: Execution) => (e.by ? `<span class="muted">par ${esc(e.by)}</span>` : '');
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
        <span class="lv-span-text mono" title="${esc(s.detail || s.name)}">${esc(s.detail || s.name)}</span>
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
      <span class="lv-step-side">${s.display?.length ? tag(plural(s.display.length, 'défaut', 'défauts'), 'red') : ''}<span class="faint">${esc(facts)}</span><span class="num faint">${s.durationMs === null ? '' : dur(s.durationMs)}</span><span class="dot ${STEP_DOT[s.state] || ''}" title="${esc(s.state)}"></span></span>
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
        <div class="lv-title">${proj(e)}<strong>${esc(title(e))}</strong><span class="mono">${esc(e.journey)}</span>${by(e)}</div>
        <div class="lv-side">${outcomeTag(e)}<span class="num faint">${elapsed(e)}</span></div>
        <div class="lv-now">${nowLine}</div>
        ${e.error ? `<div class="lv-error warn">${esc(e.error)}</div>` : ''}
        ${progress(e)}
      </header>
      ${e.steps.some((s) => s.http) ? `<div class="lv-thread">${h.thread.html(`live-${e.id}`, e.steps.filter((s) => s.http) as ThreadStep[])}</div>` : `<div class="lv-body">
        <div class="lv-screen">
          <div class="lv-place mono" title="${place}">${place || '&nbsp;'}</div>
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
        <span class="row-title">${proj(e)}<strong>${esc(title(e))}</strong><span class="mono">${esc(e.journey)}</span>${by(e)}</span>
        <span class="row-side">${outcomeTag(e)}<span class="faint">${esc(stepText)}</span><span class="num">${elapsed(e)}</span></span>
      </div>
    </div>`;
  }

  /** Exécution en cours parmi plusieurs : parcours, pas courant, image ; un clic l'affiche en détail. */
  function tile(e: Execution, isShown: boolean) {
    const cur = current(e);
    const http = e.steps.some((s) => s.http);
    return `<div class="lv-tile" role="button" tabindex="0" data-live-pick="${esc(e.id)}" ${isShown ? 'aria-current="true"' : ''}>
      <div class="lv-tile-frame">${http ? '<span class="faint">HTTP</span>' : `<img data-live-frame="${esc(e.id)}" alt="" hidden>`}</div>
      <div class="lv-tile-text">
        <span class="lv-tile-title">${proj(e)}<span class="mono">${esc(e.journey)}</span><span class="num faint">${elapsed(e)}</span></span>
        <span class="lv-tile-now">${cur ? `<span class="num">${cur.step}${e.total ? `/${e.total}` : ''}</span> ${esc(cur.action)}` : '<span class="faint">ouverture</span>'}</span>
      </div>
      ${progress(e)}
    </div>`;
  }

  /** Rubrique entière ; benchDown nomme l'état du banc quand il ne répond pas ; project réduit le fil à un projet. */
  function html(benchDown: string | null, project: string | null = null, named = false) {
    scope.project = project;
    scope.named = named;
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
    const follow = state.pinned ? `<button type="button" class="btn" data-live-follow>Suivre le direct</button>` : '';
    const head = `<div class="view-head"><h1>Direct</h1><div class="lv-head-side">${status}${follow}</div></div>`;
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

  /** Gestes de la rubrique ; rend true quand le clic la concerne. */
  function click(target: HTMLElement): boolean {
    const pick = target.closest<HTMLElement>('[data-live-pick]');
    if (pick) {
      const id = pick.dataset.livePick!;
      const auto = !state.pinned && shown()?.id === id;
      state.pinned = auto ? null : state.pinned === id ? null : id;
      state.step = null;
      state.painted = '';
      changed();
      return true;
    }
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

  return { connect, disconnect, html, paint, click, running: () => running().length };
}
