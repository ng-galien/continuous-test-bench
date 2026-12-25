// Rubrique Parcours de test : parcours inscrits, fil de la dernière exécution, rejeu demandé, explorateur pas à pas.
import { isPending, judgedAt, judgedShot, judgmentsOf, noteHtml, screensOn, shotHtml, zonesOn, type Judgment } from './judged.ts';
import { type ThreadStep } from './thread.ts';
import { defectsHtml, mergeSteps } from './display.ts';
import { accountTag, baseName, kindGlyph, kindTag } from './kind.ts';
import { choice } from './ui.ts';
import { render, state } from './state.ts';
import { okMark, tag, plural, esc, dur, outcomeTag, clean, deviant, svg, OUTCOME, time, KINDP, midName, empty } from './format.ts';
import { traceLink, href, route, propHref, traceHref } from './links.ts';
import { short, agentHtml, chosen, watched } from './scope.ts';
import { thread, live, runDetailHtml, accountLine, kindFilter } from './components.ts';

const JSTATE: Record<string, any> = { référence: 'green', candidat: 'blue', remplacé: '', 'sans référence': 'red' };

const threads = new Map<string, { key: string; data?: any; error?: string }>();

/** Fil d'un parcours : sa dernière exécution close, relue quand une autre exécution ou proposition arrive ; null pendant le chargement. */
function threadData(j: any): { data?: any; error?: string } {
  const key = `${j.lastRun?.id ?? ''}|${j.pending.join(',')}|${j.references[0]?.id ?? ''}`;
  const t = threads.get(j.name);
  if (!t || t.key !== key) {
    threads.set(j.name, { key, ...(t?.data ? { data: t.data } : {}) });
    loadThread(j.name, key);
  }
  return threads.get(j.name)!;
}

/** Affichage de la dernière exécution d'un parcours de navigateur : défauts sur leur pas, image de la largeur fautive. */
function displaySection(j: any) {
  const d = threadData(j);
  if (d.error || !d.data?.display || d.data.source.kind !== 'run') return '';
  const steps = d.data.display;
  if (!steps.length) return `<div class="block-title">Affichage</div><div>${okMark('sans défaut')}</div>`;
  const merged = mergeSteps(steps);
  return `<div class="block-title">Affichage<span class="faint">exécution ${d.data.source.run}</span>${tag(plural(merged.length, 'défaut', 'défauts'), 'red')}</div>${defectsHtml(merged, { esc, tag })}`;
}

/** Fil du parcours HTTP : sa dernière exécution close, relue quand une autre exécution ou proposition arrive. */
function threadSection(j: any) {
  const d = threadData(j);
  if (d.error) return `<div class="warn">${esc(d.error)}</div>`;
  if (!d.data) return '<div class="loading">chargement</div>';
  const x = d.data;
  const src = x.source;
  const title =
    src.kind === 'run' ? (src.trigger === 'change' && src.change ? `Changement ${src.change}` : 'Rejeu demandé') : src.kind === 'reference' ? 'Référence' : 'Proposition';
  const bad = x.steps.reduce((n: number, s: ThreadStep) => n + s.http.diffs.length, 0);
  const head = `<div class="block-title th-line"><span>${esc(title)}</span>${accountTag(j.name, j.account)}<span>${plural(x.steps.length, 'pas', 'pas')}</span><span class="num">${esc(dur(x.durationMs))}</span>${
    src.kind === 'run' ? (bad ? tag(plural(bad, 'écart', 'écarts'), 'gap') : outcomeTag(src.outcome)) : ''
  }${x.designated ? `<span class="mono">${esc(short(x.designated.file))}${x.designated.line ? ` · ligne ${x.designated.line}` : ''}</span>` : ''}</div>`;
  return `${head}${src.error ? `<div class="warn">${esc(clean(src.error))}</div>` : ''}${thread.html(`journey-${j.name}`, x.steps, src.kind === 'run' && src.run ? (n: number) => traceLink(String(src.run), j.project ?? null, n) : undefined)}`;
}

async function loadThread(name: string, key: string) {
  try {
    const res = await fetch(`/api/journey/${encodeURIComponent(name)}/thread`);
    const body = await res.json();
    if (threads.get(name)?.key !== key) return;
    threads.set(name, res.ok ? { key, data: body } : { key, error: body.error || 'Fil illisible' });
  } catch {
    threads.set(name, { key, error: 'Écran de suivi injoignable' });
  } finally {
    render();
  }
}
const VOIR: Record<string, [string, (j: any) => boolean]> = {
  ecart: ['en écart', (j) => deviant(j.lastRun?.outcome)],
  deviations: ['écarts métier', (j) => j.lastRun?.outcome === 'deviations'],
  impossible: ['pas impossibles', (j) => j.lastRun?.outcome === 'failed'],
  erreur: ['erreurs techniques', (j) => j.lastRun?.outcome === 'error'],
  jamais: ['jamais rejoués', (j) => !j.lastRun],
};

/** Demande de rejeu faite depuis cette page : envoi en cours, tâche inscrite, refus de l'écran. */
type ReplayAsk = { busy: boolean; job?: number; error?: string; startedAt?: number; reloaded?: number };
const replayKey = (j: any) => `${j.project || ''}|${j.name}`;

/** Raison d'un refus du banc pour la dernière demande faite depuis cette page. */
function replayRefusal(j: any): string {
  const ask: ReplayAsk | undefined = state.replays.get(replayKey(j));
  if (!ask) return '';
  if (ask.error) return ask.error;
  const r = j.request;
  if (!r || r.job !== ask.job) return '';
  if (r.state === 'failed') return r.error || 'Rejeu refusé.';
  if (r.state === 'succeeded' && r.outcome === 'error' && r.runError) return `Rejeu ${r.run} en erreur : ${r.runError}`;
  return '';
}

function replayButton(j: any) {
  if (j.state === 'candidat') return '';
  const ask: ReplayAsk | undefined = state.replays.get(replayKey(j));
  const liveExec = live.forJourney(j.project || null, j.name);
  const liveRunning = Boolean(liveExec && !liveExec.finishedAt);
  const queued = Boolean(!liveRunning && !j.running && (j.request?.state === 'queued' || (ask?.job && j.request?.job !== ask.job && Date.now() - (ask.startedAt ?? 0) < 15000)));
  const running = Boolean(liveRunning || j.running || j.request?.state === 'running');
  const waiting = Boolean(ask?.busy || queued || running);
  let label = 'Rejouer';
  if (ask?.busy) label = 'Lancement…';
  else if (running) {
    const curStep = liveExec?.steps.at(-1)?.step ?? j.running?.step ?? 0;
    const total = liveExec?.total ?? j.running?.steps ?? j.steps ?? 0;
    label = curStep ? `Rejeu (${curStep}${total ? `/${total}` : ''})…` : 'Rejeu en cours…';
  } else if (queued) label = 'En file d’attente…';
  return `<button type="button" class="btn sm jr-replay${waiting ? ' is-busy' : ''}" data-replay="${esc(j.name)}" data-project="${esc(j.project || '')}" ${waiting ? 'disabled' : ''}>${waiting ? '<span class="spinner" aria-hidden="true"></span>' : svg('rejouer')}<span>${esc(label)}</span></button>`;
}

export async function requestReplay(project: string, name: string) {
  const key = `${project}|${name}`;
  const startedAt = Date.now();
  state.replays.set(key, { busy: true, startedAt });
  render();
  try {
    const res = await fetch(`/api/journey/${encodeURIComponent(name)}/replay`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ project }) });
    const body = await res.json();
    if (!res.ok) state.replays.set(key, { busy: false, startedAt, error: res.status >= 500 ? 'Base du banc injoignable : rejeu non demandé.' : body.error || 'Rejeu refusé.' });
    else state.replays.set(key, { busy: false, startedAt, job: body.job });
  } catch {
    state.replays.set(key, { busy: false, startedAt, error: 'Écran de suivi injoignable : rejeu non demandé.' });
  } finally {
    render();
  }
}

function journeyLivePanel(j: any) {
  const ask: ReplayAsk | undefined = state.replays.get(replayKey(j));
  const liveExec = live.forJourney(j.project || null, j.name);
  if (liveExec && !liveExec.finishedAt) {
    return live.journeyLiveHtml(liveExec, href('direct', live.key(liveExec)));
  }
  if (ask?.busy) {
    return `<div class="jr-live" role="status" aria-live="polite"><div class="jr-live-head"><span class="spinner" aria-hidden="true"></span><strong>Envoi de la demande de rejeu…</strong></div></div>`;
  }
  if (j.running) {
    const stepText = j.running.step ? `Pas ${j.running.step}${j.running.steps ? ` / ${j.running.steps}` : ''}` : 'Démarrage…';
    return `<div class="jr-live running" role="status" aria-live="polite"><div class="jr-live-head"><span class="dot busy pulse"></span><strong>Rejeu en cours</strong><span class="num">${esc(stepText)}</span><span class="jr-live-side"><a class="jr-live-link" href="${esc(href('direct'))}">Voir en direct</a></span></div></div>`;
  }
  const queued = j.request?.state === 'queued' || (ask?.job && j.request?.job !== ask.job && Date.now() - (ask.startedAt ?? 0) < 15000);
  if (queued) {
    return `<div class="jr-live" role="status" aria-live="polite"><div class="jr-live-head"><span class="spinner" aria-hidden="true"></span><strong>Rejeu en file d’attente…</strong><span class="faint">démarrage imminent</span></div></div>`;
  }
  const finishedRecent = Boolean(
    ask?.startedAt &&
    ((liveExec?.finishedAt && new Date(liveExec.finishedAt).getTime() >= ask.startedAt) ||
      (j.request?.state === 'succeeded' && j.request?.job === ask.job)),
  );
  if (finishedRecent) {
    const runId = liveExec?.run ?? j.request?.run ?? j.lastRun?.id ?? null;
    if (runId && ask && ask.reloaded !== runId) {
      ask.reloaded = runId;
      threads.delete(j.name);
    }
    const outcome = liveExec?.outcome ?? j.request?.outcome ?? j.lastRun?.outcome ?? 'clean';
    const ms = liveExec?.finishedAt ? new Date(liveExec.finishedAt).getTime() - new Date(liveExec.startedAt).getTime() : null;
    const ok = outcome === 'clean';
    const summary = ok ? 'propre' : (OUTCOME[outcome]?.[0] || outcome);
    const link = runId ? `<a class="jr-live-link" href="${esc(href('boucle', `rejeu-${runId}`))}">Voir le détail</a>` : '';
    return `<div class="jr-live done ${ok ? 'ok' : 'bad'}" role="status" aria-live="polite"><div class="jr-live-head"><span class="dot ${ok ? 'ok' : 'bad'}"></span><strong>Terminé · ${esc(summary)}</strong>${ms !== null ? `<span class="num faint">en ${esc(dur(ms))}</span>` : ''}<span class="jr-live-side">${link}</span></div></div>`;
  }
  return '';
}

const ACTION_ICON: Record<string, string> = { goto: '↗', click: '◎', fill: '✎', select: '▾', press: '⏎', action: '•' };

/** Explorateur visuel pas-à-pas d'un parcours Playwright : liste des étapes à gauche, capture + pellicule à droite. */
function browserExplorer(j: any, liveSteps: Map<number, string> | null, judgments: Judgment[]) {
  const d = threadData(j);
  if (d.error) return `<div class="warn">${esc(d.error)}</div>`;
  if (!d.data) return '<div class="loading">Chargement des étapes et captures…</div>';
  const steps: any[] = d.data.browserSteps?.length
    ? d.data.browserSteps
    : (j.labels || []).map((l: string | null, idx: number) => ({ step: idx + 1, action: l || `Étape ${idx + 1}`, actionKind: 'action', label: l, state: 'fait', durationMs: null, error: null, url: null, screen: null, defects: 0 }));
  if (!steps.length) return '';
  const withScreens = steps.filter((s) => s.screen);
  const pickedNum = state.vsteps.get(j.name) ?? withScreens[0]?.step ?? steps[0].step;
  const curIdx = Math.max(0, steps.findIndex((s) => s.step === pickedNum));
  const cur = steps[curIdx] ?? steps[0];
  const prevStep = curIdx > 0 ? steps[curIdx - 1].step : null;
  const nextStep = curIdx < steps.length - 1 ? steps[curIdx + 1].step : null;
  const onStep = (step: number) => judgedAt(judgments, j.name, step);
  const curJudged = zonesOn(judgments, j.name, cur.step);
  const listHtml = steps
    .map((s) => {
      const liveSt = liveSteps?.get(s.step);
      const cls = [
        s.step === cur.step ? 'on' : '',
        liveSt === 'en cours' ? 'step-now' : liveSt === 'fait' ? 'step-done' : liveSt === 'écarts' || liveSt === 'impossible' || s.state === 'écarts' || s.state === 'impossible' ? 'step-bad' : '',
      ].filter(Boolean).join(' ');
      const title = s.label || s.action;
      return `<button type="button" class="jr-vstep ${cls}" data-vstep="${esc(j.name)}|${s.step}" aria-current="${s.step === cur.step ? 'true' : 'false'}">
        <span class="jr-vs-num num">${s.step}</span>
        <span class="jr-vs-ico" aria-hidden="true">${ACTION_ICON[s.actionKind] || '•'}</span>
        <span class="jr-vs-text" title="${esc(s.action)}">${esc(title)}</span>
        <span class="jr-vs-meta">${onStep(s.step).length ? `<span class="count red" data-tip="${plural(onStep(s.step).length, 'jugement', 'jugements')}">${onStep(s.step).length}</span>` : ''}${s.screen ? '<span class="jr-vs-cam" title="Capture disponible" aria-label="Capture disponible">📷</span>' : ''}${s.durationMs !== null ? `<span class="num faint">${esc(dur(s.durationMs))}</span>` : ''}</span>
      </button>`;
    })
    .join('');
  const stageBody = cur.screen
    ? `<div class="jr-vimg-wrap">${shotHtml(cur.screen, curJudged, `Capture de l'étape ${cur.step} : ${cur.label || cur.action}`)}</div>`
    : withScreens.length
      ? `<div class="jr-vempty"><p>Aucune capture enregistrée sur cette étape précise.</p><button type="button" class="btn sm" data-vstep="${esc(j.name)}|${withScreens[0].step}">Voir l’étape ${withScreens[0].step} avec capture</button></div>`
      : `<div class="jr-vempty"><p>Aucune capture d’écran enregistrée pour ce parcours pour l’instant.</p><p class="faint">Captures conservées : dernière exécution propre et trois dernières exécutions en écart.</p><button type="button" class="btn sm" data-replay="${esc(j.name)}" data-project="${esc(j.project || '')}">▶ Rejouer pour capturer les écrans</button></div>`;
  const filmstrip = withScreens.length
    ? `<div class="jr-filmstrip" aria-label="Pellicule des captures">${withScreens.map((s) => `<button type="button" class="lv-thumb ${s.step === cur.step ? 'on' : ''}" data-vstep="${esc(j.name)}|${s.step}" aria-label="Étape ${s.step} : ${esc(s.label || s.action)}"><img src="${esc(s.screen.url)}" alt="" loading="lazy"><span>${s.step}</span></button>`).join('')}</div>`
    : '';
  const policyNote = d.data.screensInfo?.fromLastClean
    ? '<span class="faint jr-vpolicy">Captures issues de la dernière exécution propre</span>'
    : withScreens.length
      ? `<span class="faint jr-vpolicy">${plural(withScreens.length, 'capture disponible', 'captures disponibles')}</span>`
      : '';
  return `<div class="jr-visual">
    <div class="jr-vsteps" aria-label="Étapes du parcours">${listHtml}</div>
    <div class="jr-vstage">
      <div class="jr-vstage-head">
        <div class="jr-vstage-title"><strong>Page vue à l’étape ${cur.step} / ${steps.length}</strong><span class="faint">${esc(cur.label || cur.action)}</span></div>
        <div class="jr-vstage-nav">
          ${policyNote}
          <button type="button" class="btn sm" ${prevStep ? `data-vstep="${esc(j.name)}|${prevStep}"` : 'disabled'}>◀ Précédent</button>
          <button type="button" class="btn sm" ${nextStep ? `data-vstep="${esc(j.name)}|${nextStep}"` : 'disabled'}>Suivant ▶</button>
        </div>
      </div>
      ${stageBody}
      ${onStep(cur.step).length ? `<div class="jg-notes">${onStep(cur.step).map(noteHtml).join('')}</div>` : ''}
      ${filmstrip}
    </div>
  </div>`;
}

function journeyRow(j: any, scope: string | null) {
  const open = route().view === 'parcours' && route().obj === j.name;
  const histAll = [...(j.history || [])];
  const prevOutcome = histAll.length >= 2 ? histAll[histAll.length - 2]?.outcome : null;
  const curOutcome = j.lastRun?.outcome ?? null;
  const lastHist = j.lastRun ? j.history.find((h: any) => h.id === j.lastRun.id) : null;
  const lastDurMs = j.lastRun
    ? (j.lastRun.durationMs ?? (lastHist?.at && j.lastRun.at ? Math.max(0, new Date(j.lastRun.at).getTime() - new Date(lastHist.at).getTime()) : null))
    : null;
  const trend =
    curOutcome === 'clean' && prevOutcome && prevOutcome !== 'clean'
      ? '<span class="jr-trend up" title="Était en anomalie au rejeu précédent">↑ Rétabli</span>'
      : curOutcome === 'deviations' && (prevOutcome === 'failed' || prevOutcome === 'error')
        ? '<span class="jr-trend up" title="N’est plus en échec">↑ Plus d’échec</span>'
        : '';
  const marks = [];
  if (trend) marks.push(trend);
  if (j.state !== 'référence') marks.push(tag(j.state, JSTATE[j.state]));
  if (j.pending.length) marks.push(tag(plural(j.pending.length, 'proposition', 'propositions'), 'blue'));
  if (j.running) marks.push(tag(`pas ${j.running.step}`, 'blue'));
  const pillFor = (outcome: string | null, devCount?: number | null) =>
    !outcome
      ? '<span class="faint">jamais rejoué</span>'
      : outcome === 'clean'
        ? tag('✓ Conforme', 'green')
        : outcome === 'deviations'
          ? tag(`⚠ ${devCount ? plural(devCount, 'écart', 'écarts') : 'Écart'}`, 'gap')
          : outcome === 'failed'
            ? tag('✕ Échec', 'red')
            : outcome === 'error'
              ? tag('✕ Erreur', 'red')
              : outcomeTag(outcome);
  const codeNote = j.lastRun && curOutcome !== 'clean' ? ({ uncommitted: ' non commité', stale: ' code changé depuis' } as Record<string, string>)[j.lastRun.code] ?? '' : '';
  const statusPill = j.lastRun ? `${pillFor(curOutcome, j.lastRun.deviations)}${codeNote ? `<span class="faint">${codeNote}</span>` : ''}` : '<span class="faint">jamais rejoué</span>';
  const lastTime = j.lastRun ? time(j.lastRun.at).slice(0, 5) || time(j.lastRun.at) : '';
  const last = j.lastRun ? `<span class="num faint" title="${esc(time(j.lastRun.at))}">${esc(lastTime)}</span>${statusPill}` : statusPill;
  const isHttp = j.kind === 'http';
  const shortTitle = j.title || (j.intent ? j.intent.replace(/^Pour\s+[^,]+,\s*/i, '') : '');
  const stepsCol = j.steps ? plural(j.steps, 'pas', 'pas') : '—';
  const durCol = lastDurMs !== null ? dur(lastDurMs) : '—';
  const judgments = judgmentsOf(j.project || null).filter((g) => isPending(g) && screensOn(g, j.name).length);
  if (judgments.length) marks.push(tag(plural(judgments.length, 'jugement', 'jugements'), judgments.some((g) => g.severity !== 'mineur') ? 'red' : ''));
  let body = '';
  if (open) {
    const livePanel = journeyLivePanel(j);
    const liveExec = live.forJourney(j.project || null, j.name);
    const liveSteps = liveExec && !liveExec.finishedAt ? new Map(liveExec.steps.map((s) => [s.step, s.state])) : null;
    const activeRef = (j.references || []).find((r: any) => r.state === 'référence') ?? null;
    const activeSinceMs = activeRef?.since ? new Date(activeRef.since).getTime() : 0;
    const changeByRun = new Map<number, number>();
    for (const c of state.snap?.changes || []) {
      for (const r of c.runs || []) {
        if (r.run) changeByRun.set(r.run, c.id);
      }
    }
    const refForRun = (at: string) => {
      const t = new Date(at).getTime();
      return (j.references || []).find((r: any) => {
        const s = new Date(r.since).getTime();
        const u = r.until ? new Date(r.until).getTime() : Infinity;
        return t >= s && t <= u;
      });
    };
    const triggerLabel = (r: any) => {
      const ch = changeByRun.get(r.id);
      if (ch) return `Changement #${ch}`;
      const tr = String(r.trigger || '');
      if (tr === 'manual' || tr === 'request' || tr === 'demandé') return 'Rejeu manuel';
      if (tr === 'baseline') return 'Baseline';
      if (tr === 'change') return 'Modification de code';
      if (tr === 'startup' || tr === 'boot') return 'Démarrage';
      return tr || 'Rejeu';
    };
    const runsDesc = [...histAll].reverse();
    const currentRuns = activeSinceMs
      ? runsDesc.filter((r: any) => new Date(r.at).getTime() >= activeSinceMs)
      : runsDesc.slice(0, 5);
    const priorRuns = activeSinceMs
      ? runsDesc.filter((r: any) => new Date(r.at).getTime() < activeSinceMs)
      : runsDesc.slice(5);
    let streakClean = 0;
    for (const r of currentRuns) {
      if (r.outcome === 'clean') streakClean++;
      else break;
    }
    const lastPriorFail = priorRuns.find((r: any) => r.outcome === 'failed' || r.outcome === 'error');
    const stabilityLine = (() => {
      if (!runsDesc.length) return '';
      const refLbl = activeRef ? `référence active #${activeRef.id} (depuis ${time(activeRef.since)})` : 'état courant';
      if (streakClean > 0 && currentRuns.every((r: any) => r.outcome === 'clean' || r.outcome === 'interrupted')) {
        const priorNote = lastPriorFail
          ? ` · dernier échec sur un état antérieur à ${time(lastPriorFail.at)}${changeByRun.get(lastPriorFail.id) ? ` (Changement #${changeByRun.get(lastPriorFail.id)})` : ''}`
          : '';
        return `<div class="jr-stability"><span class="dot ok"></span><span>Sur la ${esc(refLbl)} : <b>${plural(streakClean, 'exécution conforme', 'exécutions conformes')} d’affilée</b></span>${priorNote ? `<span class="faint">${esc(priorNote)}</span>` : ''}</div>`;
      }
      if (currentRuns.length) {
        const curOk = currentRuns.filter((r: any) => r.outcome === 'clean').length;
        const curDev = currentRuns.filter((r: any) => r.outcome === 'deviations').length;
        const curFail = currentRuns.filter((r: any) => r.outcome === 'failed' || r.outcome === 'error').length;
        const bits = [
          curOk ? plural(curOk, 'conforme', 'conformes') : '',
          curDev ? plural(curDev, 'écart', 'écarts') : '',
          curFail ? `${curFail} en échec` : '',
        ].filter(Boolean);
        return `<div class="jr-stability"><span class="dot ${curFail ? 'bad' : curDev ? 'gap' : 'ok'}"></span><span>Sur la ${esc(refLbl)} (${currentRuns.length} exéc.) : ${esc(bits.join(' · '))}</span></div>`;
      }
      return '';
    })();
    const objective = j.intent || j.title || '';
    body += livePanel;
    body += `<div class="jr-summary-card">
      <div class="jr-summary-top">
        ${kindTag(j.kind)}
        ${j.nature === 'nominal' ? tag('Nominal') : ''}
        ${j.steps ? `<span class="faint num">${plural(j.steps, 'étape', 'étapes')}</span>` : ''}
        ${j.lastRun ? `<a class="jr-last-link num" href="${esc(href('boucle', `rejeu-${j.lastRun.id}`))}">Dernière exécution #${j.lastRun.id}</a>${traceLink(`parcours/${j.name}`, scope, null, 'Trace')}` : '<span class="faint">Jamais rejoué</span>'}
        ${statusPill}
        ${lastDurMs !== null ? `<span class="faint num">${esc(dur(lastDurMs))}</span>` : ''}
      </div>
      ${objective ? `<p class="jr-objective">${esc(objective)}</p>` : ''}
      ${stabilityLine}
      ${isHttp ? '<div class="faint jr-api-hint">Contrat d’API vérifié étape par étape (requêtes et réponses HTTP, sans capture d’écran navigateur).</div>' : ''}
    </div>`;
    if (j.pending.length) body += `<div class="block-title">Propositions en attente</div><div class="runs">${j.pending.map((id: number) => `<a class="tag blue" href="${esc(propHref(String(id), scope))}">proposition ${id}</a>`).join('')}</div>`;
    if (j.lastRun && deviant(j.lastRun.outcome)) {
      body += `<section class="jr-deviations-box" aria-label="Écarts de la dernière exécution"><div class="lv-dev-head"><h3>Écarts constatés (exécution #${j.lastRun.id})</h3></div>${runDetailHtml(j.lastRun.id)}</section>`;
    }
    const whole = judgments.filter((g) => !screensOn(g, j.name).some((s) => s.step !== null));
    if (whole.length) body += `<div class="block-title">Jugements du parcours</div><div class="jg-screens">${whole.map((g) => `<figure class="jg-fig judged">${judgedShot(g, 320)}${noteHtml(g)}</figure>`).join('')}</div>`;
    if (isHttp) {
      body += threadSection(j);
    } else {
      body += displaySection(j);
      body += browserExplorer(j, liveSteps, judgments);
    }
    const acctHtml = !isHttp ? accountLine(threadData(j).data?.account, j.name, j.account) : '';
    const refsHtml = j.references.length
      ? j.references.map((r: any) => `<div class="ref"><div>${r.state === 'référence' ? okMark('référence') : tag(r.state)}</div><div><b>Référence ${r.id}</b> <span class="muted">du ${time(r.since)}${r.until ? ` au ${time(r.until)}, remplacée par la référence ${r.replacedBy}` : ''}</span><br><span class="muted">proposition ${r.proposal} (${esc(KINDP[r.kind])}) par ${agentHtml(r.proposedBy)}, validée par ${agentHtml(r.validatedBy)}</span></div><div class="why ${state.open.has(`reason-${r.id}`) ? '' : 'one-line'}" role="button" tabindex="0" aria-expanded="${state.open.has(`reason-${r.id}`)}" data-toggle="reason-${r.id}" data-tip="${state.open.has(`reason-${r.id}`) ? '' : esc(r.reason)}">${esc(r.reason)}</div></div>`).join('')
      : '<div class="faint">Aucune référence validée</div>';
    const renderHistRow = (r: any, muted = false) => {
      const ref = muted ? refForRun(r.at) : null;
      const trig = triggerLabel(r);
      const refTag = ref && ref.id !== activeRef?.id ? ` · Réf. #${ref.id}` : '';
      return `<div class="jr-hist-line"><a class="jr-hist-row ${muted ? 'is-prior' : ''}" href="${esc(href('boucle', `rejeu-${r.id}`, scope))}">
        <span class="num faint jr-hist-time">${esc(time(r.at))}</span>
        <span class="mono num jr-hist-id">#${r.id}</span>
        <span class="jr-hist-trig">${esc(trig)}${refTag ? `<span class="faint">${esc(refTag)}</span>` : ''}</span>
        <span class="num faint jr-hist-dur">${r.durationMs != null ? esc(dur(r.durationMs)) : '—'}</span>
        <span class="jr-hist-st">${pillFor(r.outcome)}</span>
      </a><a class="icon-btn sm jr-hist-trace" href="${esc(traceHref(String(r.id), scope))}" aria-label="Trace du rejeu ${r.id}" data-tip="Trace">${svg('trace')}</a></div>`;
    };
    if (runsDesc.length) {
      const curGroupHtml = currentRuns.length
        ? `<div class="jr-hist-group"><div class="jr-hist-gtitle">${activeRef ? `Référence active #${activeRef.id} · état actuel du code` : 'État actuel du code'} <span class="faint num">(${currentRuns.length})</span></div><div class="jr-hist-list">${currentRuns.slice(0, 15).map((r: any) => renderHistRow(r, false)).join('')}</div></div>`
        : '';
      const priorGroupHtml = priorRuns.length
        ? `<details class="jr-hist-prior"><summary>États de code antérieurs <span class="faint num">(${priorRuns.length} exécutions)</span></summary><div class="jr-hist-list">${priorRuns.slice(0, 20).map((r: any) => renderHistRow(r, true)).join('')}</div></details>`
        : '';
      body += `<details class="jr-fold"><summary>Historique des exécutions (${currentRuns.length} sur l’état actuel${priorRuns.length ? `, ${priorRuns.length} antérieures` : ''})</summary>${curGroupHtml}${priorGroupHtml}</details>`;
    }
    if (acctHtml) body += `<details class="jr-fold"><summary>Détails du compte (${esc(j.account || 'session')})</summary>${acctHtml}</details>`;
    body += `<details class="jr-fold"><summary>Historique des références (${j.references.length})</summary>${refsHtml}</details>`;
  }
  const refusal = replayRefusal(j);
  return `<div class="jr ${open ? 'open' : ''}" id="parcours-${esc(j.name)}">
    <div class="jr-headrow">
    <a class="jr-head" href="${esc(href('parcours', open ? '' : j.name, scope, route().q.toString()))}" aria-expanded="${open}">
      ${kindGlyph(j.kind)}
      <span class="jr-name"><span class="mono" data-card="parcours|${esc(j.project || '')}|${esc(j.name)}">${midName(baseName(j.name))}</span>${shortTitle ? `<span class="jr-title">${esc(shortTitle)}</span>` : ''}</span>
      <span class="jr-acct">${accountTag(j.name, j.account)}</span>
      <span class="jr-steps-col num faint">${esc(stepsCol)}</span>
      <span class="jr-dur-col num faint">${esc(durCol)}</span>
      <span class="jr-marks">${marks.join('')}</span>
      <span class="jr-last">${last}</span>
    </a>
    ${replayButton(j)}
    </div>
    ${refusal ? `<div class="jr-refusal" role="status">${esc(refusal)}</div>` : ''}
    ${open ? `<div class="jr-body">${body}</div>` : ''}
  </div>`;
}

type JourneyProduct = { name: string; label: string; projects: string[]; units: { id: number; label: string; ci: boolean }[] };

export function viewParcours(s: any) {
  const products: JourneyProduct[] = s.products || [];
  const q = route().q;
  const project = chosen();
  const scopedProducts = project ? products.filter((p) => p.projects.includes(project)) : products;
  const showProductPicker = !project && scopedProducts.length > 1;
  const requested = showProductPicker ? (q.get('produit') || '') : '';
  const selected = showProductPicker ? scopedProducts.find((p) => p.name === requested) : (scopedProducts.length === 1 ? scopedProducts[0] : undefined);
  const selection = selected ? [selected] : (scopedProducts.length ? scopedProducts : products);
  const productItems = (s.journeys || []).filter((j: any) =>
    selection.some((p) => p.projects.includes(j.project) && p.units.some((unit) => unit.id === j.unit)),
  );
  const own = (p: JourneyProduct) => (project && p.projects.length > 1 ? p.units.filter((u) => productItems.some((j: any) => j.unit === u.id)) : p.units);
  const allUnits = selection.flatMap(own);
  const unitParam = q.get('unite') || '';
  const selectedUnit = allUnits.find((u) => String(u.id) === unitParam);
  const productSelector = showProductPicker ? choice({
    id: 'journeys-product',
    label: 'Produit',
    value: selected?.name ?? '',
    options: [{ value: '', label: 'Tous les produits' }, ...scopedProducts.map((p) => ({ value: p.name, label: p.label }))],
    onPick: (value) => {
      const next = route().q;
      if (value) next.set('produit', value);
      else next.delete('produit');
      next.delete('unite');
      location.hash = href('parcours', '', null, next.toString());
    },
  }) : '';
  const unitSelector = allUnits.length > 1 ? choice({
    id: 'journeys-unit',
    label: 'Domaine',
    value: selectedUnit ? String(selectedUnit.id) : '',
    options: [
      { value: '', label: 'Tous les domaines', count: productItems.length },
      ...allUnits.map((u) => ({ value: String(u.id), label: u.label, count: productItems.filter((j: any) => j.unit === u.id).length })),
    ],
    onPick: (value) => {
      const next = route().q;
      if (value) next.set('unite', value);
      else next.delete('unite');
      location.hash = href('parcours', '', null, next.toString());
    },
  }) : '';
  const items = selectedUnit ? productItems.filter((j: any) => j.unit === selectedUnit.id) : productItems;
  const sorte = q.get('sorte') || '';
  const voir = VOIR[q.get('voir') || ''] ? q.get('voir')! : '';
  const counts: Record<string, number> = {};
  for (const j of items) counts[j.kind] = (counts[j.kind] || 0) + 1;
  const shown = items.filter((j: any) => (!sorte || j.kind === sorte) && (!voir || VOIR[voir][1](j)));
  const order = (a: any, b: any) => Number(watched(b)) - Number(watched(a)) || a.name.localeCompare(b.name);
  const list = selection.map((product) => {
    const units = own(product)
      .filter((u) => !selectedUnit || u.id === selectedUnit.id)
      .map((unit) => {
        const rows = shown.filter((j: any) => j.unit === unit.id).sort(order);
        if (!rows.length && (sorte || voir)) return '';
        const nominal = rows.filter((j: any) => j.nature === 'nominal');
        const other = rows.filter((j: any) => j.nature !== 'nominal');
        const part = (label: string, list: any[]) => (list.length ? `<div class="jr-nature">${esc(label)}<span class="faint num">${list.length}</span></div>${list.map((j: any) => journeyRow(j, null)).join('')}` : '');
        return `<div class="jr-group"><strong>${esc(unit.label)}</strong><span class="faint num">${rows.length}</span></div>${part('Parcours nominaux', nominal)}${part('Autres parcours', other)}`;
      }).join('');
    return units ? `${selected || project ? '' : `<h2 class="jr-group">${esc(product.label)}</h2>`}${units}` : '';
  }).join('');
  const chip = voir ? `<button type="button" class="tag filter-chip" data-voir="">${esc(VOIR[voir][0])}${svg('close')}</button>` : '';
  return `<div class="view-head"><h1>Parcours de test</h1></div><div class="filters">${productSelector}${unitSelector}${kindFilter(counts)}${chip}</div>${list ? `<div class="jr-list">${list}</div>` : empty('Aucun parcours', '')}`;
}
