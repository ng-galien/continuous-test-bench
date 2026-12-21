/* Rubrique Direct : exécutions en cours et récentes, image de la page pilotée, traces de l'application par pas.
 Le fil vient du banc par /api/live ; il n'est ouvert que pendant que la rubrique est affichée. */

type Span = { id: string; parent: string | null; name: string; detail: string; kind: number | null; status: number | null; startMs: number; durationMs: number };
import type { HttpView, ThreadStep } from './thread.ts';
import type { Defect } from './display.ts';
import { accountTag, baseName, kindGlyph, kindTag } from './kind.ts';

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
  thread: { html: (scope: string, steps: ThreadStep[], trace?: (step: number) => string) => string };
  defects: (list: Defect[]) => string;
  /** Sorte du parcours d'une exécution : celle du parcours inscrit, sinon celle de ses pas. */
  kindOf: (project: string | null, journey: string, http: boolean) => string;
  /** Nom d'agent sans le préfixe commun. */
  agent: (name: string) => string;
  /** Détail complet des écarts d'une exécution (groupes Avant/Après, erreurs, propositions). */
  runDetail: (runId: number) => string;
  /** Entrée « Trace » d'un rejeu, ouverte sur un pas. */
  trace: (runId: number, step: number | null) => string;
  onChange: () => void;
};

/** Options de la rubrique : état du banc en panne, projet montré, sorte filtrée, filtre affiché en tête, lien d'une exécution. */
export type LiveView = { benchDown: string | null; project: string | null; named: boolean; kind: string; filter: string; link: (key: string) => string };

const TRIGGER: Record<Execution['kind'], string> = { change: 'changement', agent: 'demandé', session: 'enregistrement', rehearsal: 'essai' };
const OUTCOME: Record<string, [string, string]> = {
  clean: ['Conforme', 'green'],
  deviations: ['Écart', 'amber'],
  failed: ['Échec', 'red'],
  interrupted: ['Interrompu', ''],
  error: ['Erreur', 'red'],
  proposée: ['Proposé', 'blue'],
  fermée: ['Fermé', ''],
  'arrêt du banc': ['Arrêt du banc', ''],
};
/** Une reconnexion plus courte ne compte pas comme une liaison perdue. */
const lostAfterMs = 4000;
const STEP_DOT: Record<string, string> = { 'en cours': 'busy pulse', fait: 'ok', écarts: 'bad', impossible: 'bad', 'non enregistré': 'hollow' };

export function createLive(h: LiveHelpers) {
  const { esc, time, dur, tag, plural } = h;
  const state = {
    executions: new Map<string, Execution>(),
    frames: new Map<string, string>(),
    stepFrames: new Map<string, string>(),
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
    drawerOpen: false,
    /** Signature du dernier dessin de chaque tuile : pas et états, pour marquer celle qui vient d'avancer. */
    tileSig: new Map<string, string>(),
  };

  const changed = () => {
    if (state.pending) return;
    state.pending = true;
    setTimeout(() => {
      state.pending = false;
      h.onChange();
      syncTiles();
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
        for (const k of [...state.stepFrames.keys()]) if (k.startsWith(id + '|')) state.stepFrames.delete(k);
      }
      changed();
    });
    es.addEventListener('frame', (ev) => {
      const f = JSON.parse((ev as MessageEvent).data);
      state.frames.set(f.exec, f.jpeg);
      const ex = state.executions.get(f.exec);
      const curStep = ex?.steps.at(-1)?.step;
      if (curStep) state.stepFrames.set(`${f.exec}|${curStep}`, f.jpeg);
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
  const activity = (e: Execution) =>
    Math.max(new Date(e.startedAt).getTime(), e.finishedAt ? new Date(e.finishedAt).getTime() : 0, ...e.steps.map((s) => new Date(s.startedAt).getTime()));
  /** Une session d'enregistrement sans pas en cours et inactive depuis >15 s n'est pas un rejeu bloqué. */
  const isIdleSession = (e: Execution) =>
    e.kind === 'session' && !e.finishedAt && !e.steps.some((s) => s.state === 'en cours') && Date.now() - activity(e) > 15000;
  const running = () => visible().filter((e) => !e.finishedAt && !isIdleSession(e));

  /** Temps pendant lequel une exécution close garde la mise en avant avant qu'elle passe à une autre. */
  const HELD_AFTER_END_MS = 1200;
  let held: string | null = null;
  /**
   * Exécution affichée : celle choisie ; sinon celle déjà mise en avant tant qu'elle court (et un instant après sa fin),
   * puis celle en cours dont le dernier événement est le plus récent. La mise en avant suit un parcours, pas chaque pas.
   */
  function shown(): Execution | null {
    const seen = visible();
    const pinned = state.pinned ? state.executions.get(state.pinned) : undefined;
    if (pinned && seen.includes(pinned)) return pinned;
    const kept = held ? seen.find((e) => e.id === held) : undefined;
    if (kept && !isIdleSession(kept) && (!kept.finishedAt || Date.now() - new Date(kept.finishedAt).getTime() < HELD_AFTER_END_MS)) return kept;
    const byActivity = (list: Execution[]) => [...list].sort((x, y) => activity(y) - activity(x))[0];
    const next = byActivity(seen.filter((e) => !e.finishedAt && !isIdleSession(e))) ?? kept ?? byActivity(seen) ?? null;
    held = next ? next.id : null;
    return next;
  }

  const outcomeTag = (e: Execution) => {
    if (!e.finishedAt) return isIdleSession(e) ? tag('session en attente', '') : tag('en cours', 'blue');
    if (e.outcome === 'clean') return `<span class="oc"><span class="dot ok"></span>propre</span>`;
    const [t, c] = OUTCOME[e.outcome || ''] || [e.outcome || 'close', ''];
    return tag(t, c);
  };
  const elapsed = (e: Execution) => dur((e.finishedAt ? new Date(e.finishedAt).getTime() : Date.now()) - new Date(e.startedAt).getTime());
  /** Durée écoulée : figée une fois l'exécution close, sinon tenue à jour chaque seconde sans refaire la rubrique. */
  const clock = (e: Execution, cls = '') =>
    e.finishedAt ? `<span class="num ${cls}">${elapsed(e)}</span>` : `<span class="num ${cls}" data-clock="${new Date(e.startedAt).getTime()}"></span>`;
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

  /** Requêtes servies et SQL d'un pas, en une ligne. */
  function stepFacts(s: Step) {
    const server = s.spans.filter((x) => x.kind === 2).length;
    const sql = s.spans.filter((x) => x.name.startsWith('pg.query')).length;
    return [server ? plural(server, 'requête', 'requêtes') : '', sql ? `${sql} SQL` : ''].filter(Boolean).join(', ');
  }

  function stepRow(e: Execution, s: Step, selected: boolean, now: boolean) {
    const facts = stepFacts(s);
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
    const kind = kindOf(e);
    const isHttp = kind === 'http' || e.steps.some((s) => s.http);
    const kindBadge = kindTag(isHttp ? 'http' : 'browser');
    const doneDot = e.outcome === 'clean' ? 'ok' : e.outcome === 'deviations' ? 'amber' : e.outcome === 'interrupted' ? '' : 'bad';
    const finishedMsg = e.finishedAt
      ? `<div class="lv-frame-done"><span class="dot ${doneDot}"></span><strong>Exécution terminée · ${esc(e.outcome === 'clean' ? 'conforme' : (OUTCOME[e.outcome || '']?.[0] || e.outcome || 'close'))}</strong><span class="faint">${plural(e.steps.length, 'pas', 'pas')} en ${elapsed(e)}</span><span class="faint lv-frame-note">Captures archivées uniquement pour la dernière exécution propre (consultables dans Parcours de test).</span></div>`
      : `<span class="lv-frame-empty faint">En attente de capture du navigateur…</span>`;
    const screenTitle = traced
      ? `${e.finishedAt ? 'Capture réelle du navigateur' : 'Flux en direct'} · Étape ${traced.step}${e.total ? `/${e.total}` : ''} : ${traced.action}`
      : e.finishedAt ? 'Capture réelle du navigateur' : 'Flux en direct · ouverture du navigateur';
    const filmThumbs = e.steps
      .map((s) => {
        const jpeg = state.stepFrames.get(`${e.id}|${s.step}`);
        if (!jpeg) return '';
        const sel = traced === s;
        return `<button type="button" class="lv-thumb ${sel ? 'on' : ''}" data-live-step="${esc(e.id)}|${s.step}" aria-label="Étape ${s.step} : ${esc(s.action)}"><img src="data:image/jpeg;base64,${jpeg}" alt=""><span>${s.step}</span></button>`;
      })
      .filter(Boolean)
      .join('');
    const filmstrip = filmThumbs
      ? `<div class="lv-filmstrip" aria-label="Pellicule des captures de l'exécution">${filmThumbs}</div>`
      : '';
    const hasBad = Boolean(e.outcome && ['deviations', 'failed', 'error'].includes(e.outcome)) || e.steps.some((s) => s.deviations > 0 || (s.display && s.display.length > 0));
    const allDefects = e.steps.flatMap((s) => s.display ?? []);
    const showDevPanel = hasBad && (Boolean(e.run) || allDefects.length > 0);
    const devPanel = showDevPanel
      ? `<section class="lv-deviations" id="lv-deviations" aria-label="Écarts constatés et captures">
          <div class="lv-dev-head"><h3>Écarts constatés & captures</h3>${e.run ? `<span class="faint num">Exécution #${e.run}</span>` : ''}</div>
          ${allDefects.length ? `<div class="block-title">Défauts d’affichage (${allDefects.length})</div>${h.defects(allDefects)}` : ''}
          ${e.run ? h.runDetail(e.run) : ''}
        </section>`
      : '';
    const outcomeHtml = showDevPanel
      ? `<button type="button" class="lv-outcome-btn" data-scroll-to="lv-deviations" title="Voir les écarts constatés">${outcomeTag(e)}</button>`
      : outcomeTag(e);
    return `<article class="lv-card ${e.finishedAt ? '' : 'running'} ${isHttp ? 'is-http' : 'is-browser'}">
      <header class="lv-head">
        <div class="lv-title">${kindBadge}<strong class="mono">${esc(baseName(e.journey))}</strong>${accountTag(e.journey)}${proj(e)}<span class="faint">${esc(trigger(e))}</span>${by(e)}</div>
        <div class="lv-side">${outcomeHtml}${clock(e, 'faint')}${isHttp && e.run ? h.trace(e.run, null) : ''}</div>
        <div class="lv-now">${nowLine}</div>
        ${e.error ? `<div class="lv-error warn">${esc(e.error)}</div>` : ''}
        ${progress(e)}
      </header>
      ${devPanel}
      ${isHttp ? `<div class="lv-thread">${h.thread.html(`live-${e.id}`, e.steps.filter((s) => s.http) as ThreadStep[], e.run ? (n) => h.trace(e.run!, n) : undefined)}</div>` : `<div class="lv-body">
        <div class="lv-screen">
          <div class="lv-screen-head"><span class="lv-screen-title">${esc(screenTitle)}</span>${place ? `<span class="lv-place mono" data-tip="${place}">${place}</span>` : ''}</div>
          <div class="lv-frame"><img id="live-frame" alt="${esc(screenTitle)}" hidden><div class="lv-frame-empty" id="live-frame-empty">${finishedMsg}</div></div>
          ${filmstrip}
        </div>
        <section class="lv-traces" aria-label="Pas choisi">
          ${traced?.display?.length ? `<div class="block-title">Affichage du pas ${traced.step}</div>${h.defects(traced.display)}` : ''}
          <div class="block-title lv-trace-title">${traced ? `Pas ${traced.step}<span class="faint">${esc(traced.action)}</span>` : 'Pas'}${e.run ? h.trace(e.run, traced?.step ?? null) : ''}</div>
          ${traced ? `<div class="lv-trace-facts faint">${esc(stepFacts(traced) || (traced.state === 'en cours' ? 'aucune trace reçue' : 'aucune trace'))}</div>` : ''}
        </section>
        <section class="lv-steps" aria-label="Pas">
          <div class="block-title">${plural(e.steps.length, 'pas', 'pas')}${e.total ? `<span class="faint">sur ${e.total}</span>` : ''}</div>
          <div class="steps">${steps || '<div class="lv-none faint">aucun pas</div>'}</div>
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
        <span class="row-side">${outcomeTag(e)}<span class="faint lv-steps-n">${esc(stepText)}</span>${clock(e, 'lv-dur')}</span>
      </div>
    </div>`;
  }

  /** Échange HTTP compact et lisible (jamais dans un cadre aspect-ratio qui rogne le texte). */
  function httpFrame(e: Execution) {
    const last = [...e.steps].reverse().find((s) => s.http);
    if (!last?.http) return `<div class="lv-http-box faint">En attente de requête HTTP…</div>`;
    const x = last.http;
    const code = x.status ?? null;
    const statusCls = code === null ? '' : code >= 500 ? 's5xx' : code >= 400 ? 's4xx' : code >= 300 ? 's3xx' : code >= 200 ? 's2xx' : '';
    const m = String(x.method || '').toUpperCase();
    const methCls = m === 'GET' || m === 'HEAD' ? 'm-get' : m === 'POST' ? 'm-post' : m === 'PUT' || m === 'PATCH' ? 'm-put' : m === 'DELETE' ? 'm-delete' : '';
    return `<div class="lv-http-box">
      <div class="lv-http-line"><span class="http-meth ${methCls}">${esc(x.method)}</span><span class="lv-http-path mono" title="${esc(x.path)}">${esc(x.path)}</span><span class="http-status num ${statusCls}">${code ?? '—'}</span>${last.durationMs === null ? '' : `<span class="num faint">${dur(last.durationMs)}</span>`}</div>
      ${x.alias ? `<div class="lv-http-alias faint" title="${esc(x.alias)}">${esc(x.alias)}</div>` : ''}
    </div>`;
  }

  /** Pas de la tuile : numéro sur le total et action, ou ouverture. */
  function tileNow(e: Execution) {
    const cur = current(e);
    return cur
      ? `<span class="lv-tile-step num">${cur.step}${e.total ? `<span class="faint">/${e.total}</span>` : ''}</span><span class="lv-tile-act">${esc(cur.action)}</span>`
      : `<span class="faint">${kindOf(e) === 'http' ? 'démarrage' : 'ouverture du navigateur'}</span>`;
  }
  const tileHttp = (e: Execution) => kindOf(e) === 'http' || e.steps.some((s) => s.http);
  const tileLabel = (e: Execution) => {
    const cur = current(e);
    const statusText = !e.finishedAt ? 'en cours' : e.outcome === 'clean' ? 'propre' : (OUTCOME[e.outcome || '']?.[0] || e.outcome || 'terminé');
    return `${e.journey} (${tileHttp(e) ? 'HTTP' : 'Navigateur'}) — ${statusText}${cur ? `, pas ${cur.step}${e.total ? ` sur ${e.total}` : ''}` : ''}`;
  };

  /**
   * Tuile d'une exécution, même en-tête pour les deux sortes : nature (icône et libellé), compte, durée écoulée ;
   * puis le nom, l'échange HTTP ou la capture du navigateur, le pas courant, la progression des pas.
   */
  function tile(e: Execution, isShown: boolean, href = '') {
    const isHttp = tileHttp(e);
    const attrs = href
      ? `href="${esc(href)}" aria-label="${esc(tileLabel(e))}"`
      : `role="button" tabindex="0" data-live-pick="${esc(e.id)}" data-tile="${esc(e.id)}" aria-label="${esc(tileLabel(e))}" ${isShown ? 'aria-current="true"' : ''}`;
    const tagName = href ? 'a' : 'div';
    const body = isHttp
      ? `<div class="lv-tile-body">${httpFrame(e)}</div>`
      : `<div class="lv-tile-body lv-tile-frame" aria-hidden="true"><img data-live-frame="${esc(e.id)}" alt="" hidden><span class="lv-tile-kind">${kindGlyph(kindOf(e))}</span></div>`;
    return `<${tagName} class="lv-tile ${isHttp ? 'is-http' : 'is-browser'}${e.finishedAt ? ' closed' : ''}" ${attrs}>
      <div class="lv-tile-meta">${kindTag(isHttp ? 'http' : 'browser')}${accountTag(e.journey)}<span class="lv-tile-dur">${clock(e, 'faint')}</span></div>
      <div class="lv-tile-name mono" data-card="exec|${esc(e.id)}" title="${esc(e.journey)}">${proj(e)}${esc(baseName(e.journey))}</div>
      ${body}
      <div class="lv-tile-now">${tileNow(e)}</div>
      <div class="lv-tile-by faint">${esc(trigger(e))}${e.by ? ` · ${esc(h.agent(e.by))}` : ''}</div>
      ${progress(e)}
    </${tagName}>`;
  }

  /* Tuiles des exécutions simultanées : des éléments gardés d'un rendu à l'autre, mis à jour en place, pour que la
   progression, le pas courant et la mise en avant passent d'un état à l'autre par transition, sans saut ni réordre. */

  const tilesEl = document.createElement('div');
  tilesEl.className = 'lv-tiles';
  const spot = document.createElement('div');
  spot.className = 'lv-spot';
  spot.setAttribute('aria-hidden', 'true');
  tilesEl.appendChild(spot);
  const tileEls = new Map<string, HTMLElement>();
  /** Une exécution close reste un instant à sa place avant de quitter la rangée. */
  const lingerMs = 6000;

  function tileList() {
    const now = Date.now();
    return visible()
      .filter((e) => (!e.finishedAt && !isIdleSession(e)) || (e.finishedAt && tileEls.has(e.id) && now - new Date(e.finishedAt).getTime() < lingerMs))
      .sort((a, b) => a.startedAt.localeCompare(b.startedAt));
  }

  const setHtml = (el: Element | null, html: string) => {
    if (el && el.innerHTML !== html) el.innerHTML = html;
  };
  const tileSig = (e: Execution) => `${e.steps.length}|${e.steps.map((s) => s.state).join(',')}|${e.finishedAt ? e.outcome : ''}`;

  function syncBar(el: HTMLElement, e: Execution) {
    let bar = el.querySelector<HTMLElement>(':scope > .lv-bar');
    const total = e.total || 0;
    if (!total) {
      bar?.remove();
      return;
    }
    if (!bar) {
      bar = document.createElement('div');
      bar.className = 'lv-bar';
      bar.setAttribute('aria-hidden', 'true');
      el.appendChild(bar);
    }
    while (bar.children.length < total) bar.appendChild(document.createElement('i'));
    while (bar.children.length > total) bar.lastElementChild!.remove();
    const states = new Map(e.steps.map((s) => [s.step, s.state]));
    for (let i = 0; i < total; i++) {
      const st = states.get(i + 1);
      const cls = !st ? '' : st === 'en cours' ? 'now' : st === 'fait' ? 'done' : st === 'non enregistré' ? 'skip' : 'bad';
      const cell = bar.children[i] as HTMLElement;
      if (cell.className !== cls) cell.className = cls;
    }
  }

  function syncTile(e: Execution, isShown: boolean) {
    let el = tileEls.get(e.id);
    const fresh = !el;
    if (!el) {
      const box = document.createElement('div');
      box.innerHTML = tile(e, isShown);
      el = box.firstElementChild as HTMLElement;
      el.classList.add('enter');
      tileEls.set(e.id, el);
    }
    const isHttp = tileHttp(e);
    el.classList.toggle('is-http', isHttp);
    el.classList.toggle('is-browser', !isHttp);
    el.classList.toggle('closed', Boolean(e.finishedAt));
    el.classList.toggle('failed', Boolean(e.finishedAt && e.outcome && e.outcome !== 'clean'));
    el.setAttribute('aria-label', tileLabel(e));
    if (isShown) el.setAttribute('aria-current', 'true');
    else el.removeAttribute('aria-current');
    if (isHttp) setHtml(el.querySelector('.lv-tile-body'), httpFrame(e));
    setHtml(el.querySelector('.lv-tile-now'), tileNow(e));
    const took = el.querySelector('.lv-tile-dur');
    if (e.finishedAt && took?.querySelector('[data-clock]')) setHtml(took, clock(e, 'faint'));
    syncBar(el, e);
    const sig = tileSig(e);
    state.tileSig.set(e.id, sig);
    return el;
  }

  /** Cadre de mise en avant posé sur la tuile de l'exécution montrée ; d'une tuile à l'autre il apparaît en fondu, sans traverser la grille. */
  function placeSpot(target: HTMLElement | undefined) {
    if (!target || !target.isConnected) {
      spot.classList.remove('on');
      return;
    }
    const first = !spot.classList.contains('on');
    if (first) spot.classList.add('instant');
    spot.style.width = `${target.offsetWidth}px`;
    spot.style.height = `${target.offsetHeight}px`;
    spot.style.transform = `translate(${target.offsetLeft}px, ${target.offsetTop}px)`;
    spot.classList.add('on');
    if (first) {
      void spot.offsetWidth;
      spot.classList.remove('instant');
    }
  }

  /** Places de la grille : identifiant de l'exécution qui l'occupe, null pour une place libre. */
  const places: (string | null)[] = [];
  const holes: HTMLElement[] = [];
  /** Depuis quand chaque place est libre (0 : occupée), et temps qu'une place libre attend une nouvelle exécution avant d'être comblée. */
  const freeSince: number[] = [];
  const FREE_PLACE_HELD_MS = 2500;
  const hole = () => {
    const el = document.createElement('div');
    el.className = 'lv-tile-hole';
    el.setAttribute('aria-hidden', 'true');
    return el;
  };
  /** Tuiles posées dans leur place de la rubrique, mises à jour en place. */
  function syncTiles() {
    const slot = document.getElementById('lv-tiles-slot');
    if (!slot) return;
    if (tilesEl.parentElement !== slot) slot.appendChild(tilesEl);
    const list = tileList();
    const shownId = shown()?.id;
    const keep = new Set(list.map((e) => e.id));
    for (const [id, el] of tileEls)
      if (!keep.has(id)) {
        el.remove();
        tileEls.delete(id);
        state.tileSig.delete(id);
      }
    // Chaque exécution garde sa place : une place libérée reste vide jusqu'à ce qu'une nouvelle exécution la prenne.
    for (let i = 0; i < places.length; i++) if (places[i] && !keep.has(places[i]!)) places[i] = null;
    for (const e of list)
      if (!places.includes(e.id)) {
        const free = places.indexOf(null);
        if (free < 0) places.push(e.id);
        else places[free] = e.id;
      }
    while (places.length && places[places.length - 1] === null) places.pop();
    // Une place restée libre un moment reçoit la dernière carte de la grille : une seule carte bouge, celle mise en avant en dernier recours.
    const at = Date.now();
    for (let i = 0; i < places.length; i++) {
      if (places[i] !== null) {
        freeSince[i] = 0;
        continue;
      }
      freeSince[i] ||= at;
      if (at - freeSince[i]! < FREE_PLACE_HELD_MS) continue;
      let last = places.length - 1;
      while (last > i && (places[last] === null || places[last] === shownId)) last--;
      // Seule la carte mise en avant reste après la place libre : elle la prend, la grille ne garde pas de trou.
      if (last <= i) {
        last = places.length - 1;
        while (last > i && places[last] === null) last--;
      }
      if (last <= i) continue;
      places[i] = places[last]!;
      places[last] = null;
      freeSince[i] = 0;
      while (places.length && places[places.length - 1] === null) places.pop();
      break;
    }
    freeSince.length = places.length;
    const byId = new Map(list.map((e) => [e.id, e]));
    let prev: Element = spot;
    places.forEach((id, i) => {
      const e = id ? byId.get(id) : undefined;
      const el = e ? syncTile(e, e.id === shownId) : (holes[i] ??= hole());
      if (prev.nextElementSibling !== el) prev.after(el);
      prev = el;
    });
    while (prev.nextElementSibling) prev.nextElementSibling.remove();
    requestAnimationFrame(() => {
      placeSpot(shownId ? tileEls.get(shownId) : undefined);
      for (const el of tileEls.values()) el.classList.remove('enter');
    });
  }

  /** Durées écoulées des exécutions en cours, chaque seconde ; une tuile close qui a fini de rester à sa place s'en va. */
  function tickClocks() {
    const now = Date.now();
    for (const c of document.querySelectorAll<HTMLElement>('[data-clock]')) {
      const text = dur(now - Number(c.dataset.clock));
      if (c.textContent !== text) c.textContent = text;
    }
    if (tilesEl.isConnected) for (const id of tileEls.keys()) {
      const e = state.executions.get(id);
      if (e?.finishedAt && now - new Date(e.finishedAt).getTime() >= lingerMs) {
        changed();
        break;
      }
    }
    if (tilesEl.isConnected && freeSince.some((t) => t && now - t >= FREE_PLACE_HELD_MS)) changed();
  }
  setInterval(tickClocks, 1000);
  window.addEventListener('resize', () => {
    if (!tilesEl.isConnected) return;
    const id = shown()?.id;
    spot.classList.add('instant');
    placeSpot(id ? tileEls.get(id) : undefined);
    void spot.offsetWidth;
    spot.classList.remove('instant');
  });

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
    const recent = visible().sort((a, b) => new Date(b.startedAt).getTime() - new Date(a.startedAt).getTime());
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
    const histBtn = state.heard && recent.length
      ? `<button type="button" class="btn sm lv-hist-btn" data-live-drawer="toggle" aria-expanded="${state.drawerOpen}" aria-controls="lv-drawer">Exécutions récentes <span class="num faint">(${recent.length})</span>${live.length > 1 ? `<span class="count blue">${live.length}</span>` : ''}</button>`
      : '';
    const head = `<div class="view-head"><h1>Exécutions en direct</h1><div class="lv-head-side">${status}${follow}${histBtn}</div></div>${v.filter}`;
    if (!state.heard) return `${head}<div class="loading">chargement</div>`;
    if (!e) return `${head}<div class="empty"><strong>Aucune exécution</strong></div>`;
    const together = tileList().length > 1 ? '<div class="lv-tiles-slot" id="lv-tiles-slot"></div>' : '';
    const drawer = state.drawerOpen
      ? `<div class="lv-backdrop" data-live-drawer="close" aria-hidden="true"></div>
         <aside class="lv-drawer" id="lv-drawer" role="dialog" aria-label="Exécutions récentes">
           <header class="lv-drawer-head"><h2>Exécutions récentes <span class="num faint">${recent.length}</span></h2><button type="button" class="icon-btn lv-drawer-close" data-live-drawer="close" aria-label="Fermer">✕</button></header>
           <div class="lv-drawer-filters">${v.filter}</div>
           <div class="lv-drawer-list">${recent.map((x) => recentRow(x, x === e)).join('')}</div>
         </aside>`
      : '';
    return `${head}${together}${card(e)}${drawer}`;
  }

  /** Pose les images des exécutions sans refaire la rubrique. */
  function paint() {
    syncTiles();
    tickClocks();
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
    const stepKey = e && state.step && state.step.exec === e.id ? `${e.id}|${state.step.step}` : null;
    const jpeg = e ? ((stepKey ? state.stepFrames.get(stepKey) : undefined) ?? state.frames.get(e.id)) : undefined;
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
      running: list.filter((e) => !e.finishedAt && !isIdleSession(e)).sort((a, b) => a.startedAt.localeCompare(b.startedAt)),
      last: closed[0] ?? null,
      kindOf: (e: Execution) => kindOf(e),
      trigger: (e: Execution) => trigger(e),
      key,
    };
  }

  function setDrawer(open: boolean) {
    if (state.drawerOpen === open) return;
    state.drawerOpen = open;
    h.onChange();
  }

  /** Gestes de la rubrique ; rend true quand le clic la concerne. */
  function click(target: HTMLElement): boolean {
    const drawer = target.closest<HTMLElement>('[data-live-drawer]');
    if (drawer) {
      const action = drawer.dataset.liveDrawer;
      setDrawer(action === 'close' ? false : !state.drawerOpen);
      return true;
    }
    const step = target.closest<HTMLElement>('[data-live-step]');
    if (step) {
      const [exec, n] = step.dataset.liveStep!.split('|');
      state.step = { exec, step: Number(n) };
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

  /** Exécution en cours (ou la plus récente terminée) pour un parcours donné. */
  function forJourney(project: string | null, journey: string) {
    const matches = [...state.executions.values()].filter((e) => e.journey === journey && (!project || !e.project || e.project === project));
    const active = matches.filter((e) => !e.finishedAt).sort((a, b) => b.startedAt.localeCompare(a.startedAt))[0];
    if (active) return active;
    return matches.sort((a, b) => (b.finishedAt || b.startedAt).localeCompare(a.finishedAt || a.startedAt))[0] ?? null;
  }

  /** Bandeau compact de suivi en direct dans la fiche d'un parcours. */
  function journeyLiveHtml(e: Execution, directHref: string) {
    const cur = current(e);
    const kind = kindOf(e);
    const total = e.total || 0;
    const stepText = cur ? `Pas ${cur.step}${total ? ` / ${total}` : ''}` : 'Démarrage…';
    const actionText = cur ? cur.action : 'Ouverture du navigateur';
    const preview = kind === 'browser'
      ? `<div class="jr-live-frame"><img data-live-frame="${esc(e.id)}" alt="Aperçu en direct du rejeu" hidden><span class="jr-live-empty faint">Aperçu en direct…</span></div>`
      : `<div class="jr-live-http">${httpFrame(e)}</div>`;
    return `<div class="jr-live running" role="status" aria-live="polite">
      <div class="jr-live-head">
        <span class="dot busy pulse"></span>
        <strong>Rejeu en cours</strong>
        <span class="num">${esc(stepText)}</span>
        <span class="jr-live-action faint">${esc(actionText)}</span>
        <span class="jr-live-side">${clock(e, 'faint')}<a class="jr-live-link" href="${esc(directHref)}">Voir en direct</a></span>
      </div>
      ${progress(e)}
      ${preview}
    </div>`;
  }

  return { connect, disconnect, html, paint, click, pin, pickTarget, summary, setScope, tile, outcomeTag, elapsed, info, forJourney, journeyLiveHtml, key, setDrawer, drawerOpen: () => state.drawerOpen, running: () => running().length };
}
