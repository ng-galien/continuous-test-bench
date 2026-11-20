'use strict';

const views = [
  { id: 'boucle', name: 'Boucle' },
  { id: 'validations', name: 'Validations' },
  { id: 'parcours', name: 'Parcours' },
  { id: 'couverture', name: 'Couverture' },
  { id: 'agents', name: 'Agents' },
  { id: 'retours', name: 'Retours' },
  { id: 'delais', name: 'Délais' },
];

const state = {
  snap: null,
  error: null,
  connected: false,
  receivedAt: 0,
  pulse: null,
  pulseAt: 0,
  open: new Set(),
  runs: new Map(),
  runsLoading: new Set(),
  drafts: new Map(),
  busy: new Set(),
  formErrors: new Map(),
  agentRange: 0,
  loopLimit: 40,
  feedbackNature: '',
  feedbackAgent: '',
  rendered: '',
};

const OUTCOME = {
  clean: ['propre', 'green'],
  deviations: ['écarts', 'red'],
  failed: ['pas impossible', 'red'],
  interrupted: ['interrompu', ''],
  error: ['erreur', 'red'],
  null: ['en cours', 'blue'],
};
const MEASURE = { aria: "arbre d'accessibilité", text: 'texte', network: 'réseau', action: 'action', latencyMs: 'durée du pas', requests: 'requêtes', pageHeight: 'hauteur de page', console: 'console' };
const CLASS = { strict: 'invariant strict', budget: 'budget', invariant: 'invariant global' };
const KIND = { added: 'ajouté', removed: 'manquant', changed: 'changé', impossible: 'impossible', exceeded: 'dépassé', budget: 'dépassé' };
const PROPOSAL_STATUS = { pending: ['en attente', 'blue'], validated: ['validée', 'green'], rejected: ['refusée', ''] };
const KINDP = { reference: 'référence', replacement: 'remplacement' };
const NATURES = ['lent', 'pénible', 'ambigu', 'manquant', 'utile'];
const EVENT = {
  action: ['action', 'var(--slate-mark)'],
  'session-opened': ['session', 'var(--ink)'],
  'replay-started': ['rejeu demandé', 'var(--blue)'],
  proposal: ['proposition', 'var(--blue)'],
  validation: ['validation', 'var(--green)'],
  rejection: ['refus', 'var(--red)'],
  feedback: ['retour', 'var(--ink-3)'],
};

const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const nf = new Intl.NumberFormat('fr-FR', { maximumFractionDigits: 1 });

function sameDay(a, b) {
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
}
function time(t) {
  if (!t) return '';
  const d = new Date(t);
  const hm = d.toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  return sameDay(d, new Date()) ? hm : `${d.toLocaleDateString('fr-FR', { day: 'numeric', month: 'short' })} ${hm.slice(0, 5)}`;
}
function dur(ms) {
  if (ms === null || ms === undefined) return '';
  if (ms < 1000) return `${Math.round(ms)} ms`;
  if (ms < 60000) return `${nf.format(ms / 1000)} s`;
  const m = Math.floor(ms / 60000);
  const s = Math.round((ms % 60000) / 1000);
  if (m < 60) return `${m} min ${String(s).padStart(2, '0')} s`;
  return `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, '0')} min`;
}
const since = (t) => dur(Date.now() - new Date(t).getTime());
const plural = (n, one, many) => `${n} ${n > 1 ? many : one}`;
const tag = (text, color = '') => `<span class="tag ${color}">${esc(text)}</span>`;
const outcomeTag = (o) => {
  const [t, c] = OUTCOME[o ?? 'null'] || [o, ''];
  return tag(t, c);
};
const info = (text) => `<span class="info" tabindex="0" role="note" aria-label="${esc(text)}">i<span class="tip">${esc(text)}</span></span>`;
const short = (p) => String(p).replace(/^sample-app\//, '');
const empty = (title, sub = '') => `<div class="empty"><strong>${esc(title)}</strong>${sub ? esc(sub) : ''}</div>`;

/* Rendu du bandeau */

function renderBand() {
  const s = state.snap;
  const band = document.getElementById('band');
  const live = document.getElementById('live');
  const heard = Math.max(state.pulseAt, state.receivedAt);
  const dataAt = state.pulse?.dataAt || s?.now;
  const dataAge = state.pulse && dataAt ? new Date(state.pulse.now) - new Date(dataAt) : 0;
  const stale = !state.connected || Date.now() - heard > 6000 || dataAge > 6000;
  const loopError = !stale && state.pulse?.loopError;
  live.innerHTML = stale
    ? `<span class="dot bad"></span><span>${Date.now() - heard > 6000 || !state.connected ? 'liaison perdue' : 'base du banc illisible'}${dataAt ? `, état du banc daté de ${time(dataAt)}, périmé` : ''}</span>`
    : loopError
      ? `<span class="dot bad"></span><span>lecture de la base en erreur : ${esc(loopError.message)}${dataAt ? `, données de ${time(dataAt)}` : ''}</span>`
      : `<span class="dot ok pulse"></span><span>direct${dataAt ? `, données de ${time(dataAt)}` : ''}</span>`;
  if (!s) {
    band.innerHTML = '';
    return;
  }
  if (stale) {
    band.innerHTML = `<div class="cell stale"><div class="cell-name">État périmé</div><div class="cell-main"><span class="dot"></span><span>${dataAge > 6000 && Date.now() - heard <= 6000 ? `base du banc non lue depuis ${time(dataAt)}` : `aucune donnée de l'écran depuis ${time(heard)}`}</span></div><div class="cell-sub">dernier état connu, daté de ${time(dataAt)} : banc ${esc(s.probes.bench.process)}, instance ${esc(s.probes.app.process)}</div></div>`;
    return;
  }
  const liveProbes = state.pulse?.probes || s.probes;
  document.getElementById('brand-app').textContent = `${s.app.name} ${s.app.url}`;
  const b = s.bench || {};
  const benchProc = liveProbes.bench.process;
  const agentRun = b.phase === 'au repos' && (s.activeRuns || []).find((r) => r.trigger === 'agent');
  const phase = agentRun ? `rejeu demandé de ${agentRun.journey}` : b.phase ? `${b.phase} depuis ${time(b.phase_since)}` : 'aucun état publié';
  const benchCell = `<div class="cell ${benchProc === 'en marche' ? '' : 'alert'}">
      <div class="cell-name">Banc</div>
      <div class="cell-main"><span class="dot ${benchProc === 'en marche' ? 'ok' : 'bad'}"></span><span>${esc(benchProc)}</span></div>
      <div class="cell-sub">${benchProc === 'en marche' ? esc(phase) : b.phase ? `dernier état : ${esc(phase)}` : ''}</div>
    </div>`;
  const appProc = liveProbes.app.process;
  const appOk = appProc === 'en marche';
  const appCell = `<div class="cell ${appOk ? '' : 'alert'}">
      <div class="cell-name">Instance vivante</div>
      <div class="cell-main"><span class="dot ${appOk ? 'ok' : 'bad'}"></span><span>${esc(appOk ? 'en marche' : appProc)}</span></div>
      <div class="cell-sub">${b.app_since ? `${b.app_reachable ? 'joignable' : 'injoignable'} depuis ${time(b.app_since)}` : ''}${b.app_pid ? `, processus ${b.app_pid}` : ''}</div>
    </div>`;
  const runs = benchProc === 'en marche' ? s.activeRuns || [] : [];
  let runCell;
  if (runs.length) {
    const r = runs[0];
    const elapsed = Date.now() - new Date(r.startedAt).getTime();
    const total = r.steps || 0;
    const bar = total ? `<div class="stepbar">${Array.from({ length: total }, (_, i) => `<i class="${i + 1 < r.step ? 'done' : i + 1 === r.step ? 'now' : ''}"></i>`).join('')}</div>` : '';
    runCell = `<div class="cell running">
      <div class="cell-name">Rejeu en cours</div>
      <div class="cell-main"><span class="dot busy pulse"></span><span class="mono">${esc(r.journey)}</span></div>
      <div class="cell-sub">exécution ${r.run}, pas ${r.step}${total ? ` sur ${total}` : ''}, ${dur(elapsed)}${r.trigger === 'agent' && r.by ? `, par ${esc(r.by)}` : ''}</div>${bar}
    </div>`;
  } else {
    runCell = `<div class="cell"><div class="cell-name">Rejeu en cours</div><div class="cell-main"><span class="dot"></span><span>aucun</span></div><div class="cell-sub">&nbsp;</div></div>`;
  }
  const sessions = benchProc === 'en marche' ? b.sessions || [] : [];
  const sessionCell = `<div class="cell">
      <div class="cell-name">Sessions ouvertes</div>
      <div class="cell-main"><span class="dot ${sessions.length ? 'busy' : ''}"></span><span>${sessions.length ? plural(sessions.length, 'session', 'sessions') : 'aucune'}</span></div>
      <div class="cell-sub">${sessions.length ? sessions.map((x) => `${esc(x.agent)} sur ${esc(x.journey)}, ${plural(x.steps, 'pas', 'pas')}`).join(' ; ') : '&nbsp;'}</div>
    </div>`;
  const lc = s.lastChange;
  const changeCell = `<div class="cell">
      <div class="cell-name">Dernier changement de code</div>
      <div class="cell-main"><span class="dot ${lc && !lc.responded ? 'busy pulse' : ''}"></span><span>${lc ? `n° ${lc.id} à ${time(lc.at)}` : 'aucun'}</span></div>
      <div class="cell-sub mono">${lc ? esc(lc.files.map(short).join(', ')) : ''}</div>
    </div>`;
  band.innerHTML = benchCell + appCell + runCell + sessionCell + changeCell;
  const err = document.getElementById('error-banner');
  if (s.error) {
    err.hidden = false;
    err.textContent = `Base du banc injoignable : ${s.detail || ''}`;
  } else err.hidden = true;
}

function renderNav() {
  const current = currentView();
  const s = state.snap;
  const pending = s?.pending?.length || 0;
  const uncovered = s?.coverage?.uncovered?.length || 0;
  const counts = { validations: pending ? `<span class="count blue">${pending}</span>` : '', couverture: uncovered ? `<span class="count red">${uncovered}</span>` : '' };
  document.getElementById('nav').innerHTML = views
    .map((v) => `<a href="#${v.id}" ${v.id === current ? 'aria-current="page"' : ''}><span>${v.name}</span>${counts[v.id] || ''}</a>`)
    .join('');
}

function currentView() {
  const id = location.hash.slice(1);
  return views.some((v) => v.id === id) ? id : 'boucle';
}

/* Écarts regroupés */

function value(v) {
  if (v === null || v === undefined) return '<span class="absent">absent</span>';
  const text = typeof v === 'string' ? v : JSON.stringify(v, null, 1);
  return `<pre>${esc(text.replace(/^\s+/, ''))}</pre>`;
}

function blame(fns) {
  if (!fns?.length) return '<span class="faint">aucune fonction modifiée exécutée dans ce pas</span>';
  return fns
    .map((f) => `<span class="blame">${esc(short(f.file))} <b>${esc(f.function)}</b>${f.lines?.length ? ` <span class="faint">lignes ${esc(f.lines.join(', '))}</span>` : ''}${f.inEarlierStep ? ` <span class="faint">exécutée au pas ${f.inEarlierStep}</span>` : ''}</span>`)
    .join('<br>');
}

function groupHtml(g, explanation) {
  const steps = g.steps.length > 1 ? `pas ${g.steps.join(', ')}` : `pas ${g.steps[0]}`;
  return `<div class="group">
    <div class="group-head"><strong>${esc(MEASURE[g.measure] || g.measure)} ${esc(KIND[g.kind] || g.kind)}</strong>
      <span>${esc(steps)}</span><span class="faint">${esc(CLASS[g.class] || g.class)}</span>
      ${g.ids.length > 1 ? `<span class="faint">${g.ids.length} écarts</span>` : ''}
      ${g.firstAction ? `<span class="muted">${esc(g.firstAction)}</span>` : ''}</div>
    <div class="diff"><div><div class="diff-name">Avant</div>${value(g.reference ?? g.before)}</div><div><div class="diff-name">Après</div>${value(g.observed ?? g.after)}</div></div>
    <div class="group-foot"><div><span class="explain-name">Fonction désignée</span><br>${blame(g.changedFunctions || g.functions)}</div>
    ${explanation !== undefined ? `<div><span class="explain-name">Explication de l'agent</span><br><span class="explain">${explanation ? esc(explanation) : '<span class="warn">aucune</span>'}</span></div>` : ''}</div>
  </div>`;
}

function decisionHtml(p) {
  const [t, c] = PROPOSAL_STATUS[p.status] || [p.status, ''];
  return `<div class="decision">
    <strong>Proposition ${p.proposal}</strong>${tag(KINDP[p.kind] || p.kind)}${tag(t, c)}
    <span class="muted">par ${esc(p.proposedBy)} à ${time(p.createdAt)}</span>
    ${p.decision ? `<span class="muted">${p.decision.decision === 'validated' ? 'validée' : 'refusée'} par <b>${esc(p.decision.by)}</b> à ${time(p.decision.at)}</span><span class="why">${esc(p.decision.reason)}</span>` : p.status === 'pending' ? `<a href="#validations">validation</a>` : ''}
  </div>`;
}

function runDetailHtml(runId) {
  const d = state.runs.get(runId);
  if (!d) {
    loadRun(runId);
    return '<div class="loading">chargement</div>';
  }
  if (d.error) return `<div class="warn">${esc(d.error)}</div>`;
  const explain = new Map();
  for (const p of d.proposals) for (const e of p.explanations || []) explain.set(Number(e.deviation), e.explanation);
  const hasExplain = explain.size > 0;
  let html = '';
  if (d.run.error) html += `<div class="block-title">Erreur</div><div class="warn">${esc(d.run.error)}</div>`;
  if (d.groups.length) {
    html += `<div class="block-title">${plural(d.groups.length, "groupe d'écarts", "groupes d'écarts")}<span>${plural(d.groups.reduce((n, g) => n + g.ids.length, 0), 'écart', 'écarts')}</span></div>`;
    html += d.groups.map((g) => groupHtml(g, hasExplain ? explain.get(g.ids[0]) ?? null : undefined)).join('');
  } else if (d.run.outcome === 'clean') html += `<div class="block-title">Aucun écart, ${plural(d.run.steps, 'pas rejoué', 'pas rejoués')}</div>`;
  if (d.volatileIgnored.length) {
    html += `<div class="block-title">Valeurs ignorées au rejeu ${info('Valeurs désignées par les règles volatiles : remplacées avant la comparaison, présence de l\'élément vérifiée.')}</div>
      <ul class="plain-list">${d.volatileIgnored.slice(0, 12).map((v) => `<li class="ignored">pas ${v.step}, ${esc(MEASURE[v.measure] || v.measure)} : ${esc(v.reference)} → ${esc(v.observed)} <span class="faint">${esc((v.rules || []).join(', '))}</span></li>`).join('')}${d.volatileIgnored.length > 12 ? `<li class="faint">et ${d.volatileIgnored.length - 12} autres</li>` : ''}</ul>`;
  }
  if (d.proposals.length) html += `<div class="block-title">Suite</div>${d.proposals.map(decisionHtml).join('')}`;
  return html;
}

async function loadRun(id) {
  if (state.runsLoading.has(id)) return;
  state.runsLoading.add(id);
  try {
    const res = await fetch(`/api/run/${id}`);
    const body = await res.json();
    state.runs.set(id, res.ok ? body : { error: body.error || 'exécution illisible' });
  } catch {
    state.runs.set(id, { error: 'écran de suivi injoignable' });
  } finally {
    state.runsLoading.delete(id);
    render();
  }
}

/* Boucle */

function changeRow(c) {
  const key = `change-${c.id}`;
  const open = state.open.has(key);
  const files = c.files.map((f) => `<span class="file">${esc(short(f.path))}${f.functions?.length ? ` <span class="fn">${esc(f.functions.join(', '))}</span>` : ''}</span>`).join('');
  const side = [];
  if (!c.responded) side.push(tag('rejeu en cours', 'blue'));
  else if (c.interrupted) side.push(tag('interrompu, repris au suivant'));
  if (c.appDown) side.push(tag('application en panne', 'red'));
  else side.push(`<span class="num">${dur(c.delayMs)}</span>`);
  const runs = c.runs.map((r) => {
    const devs = r.outcome === 'deviations' ? ` <span class="faint">${plural(r.groups, 'groupe', 'groupes')}</span>` : '';
    const props = r.proposals.map((p) => tag(`proposition ${p.proposal} ${(PROPOSAL_STATUS[p.status] || [p.status])[0]}`, (PROPOSAL_STATUS[p.status] || [])[1] || '')).join(' ');
    return `<span class="run-chip"><span class="mono">${esc(r.journey)}</span>${outcomeTag(r.outcome)}${devs}${props}</span>`;
  });
  const lines = [`<div class="files">${files}</div>`];
  if (runs.length) lines.push(`<div class="runs">${runs.join('')}</div>`);
  else if (c.responded && !c.interrupted) lines.push(`<div class="faint">aucun parcours rejoué</div>`);
  const fnBlamed = c.runs.flatMap((r) => r.functions).filter((f, i, a) => a.findIndex((x) => x.file === f.file && x.function === f.function) === i);
  if (fnBlamed.length) lines.push(`<div class="blame"><span class="faint">désignée</span> ${fnBlamed.map((f) => `${esc(short(f.file))} <b>${esc(f.function)}</b>`).join(', ')}</div>`);
  if (c.appDown) lines.push(`<div class="warn">${esc(c.appDown.message)}${c.appDown.cause ? ` : ${esc(c.appDown.cause.split('\n').pop())}` : ''}</div>`);
  if (c.uncovered.length) lines.push(`<div class="warn">${plural(c.uncovered.length, 'fonction modifiée non exercée', 'fonctions modifiées non exercées')}</div>`);
  let body = '';
  if (open) {
    body += `<div class="block-title">Fichiers modifiés</div><ul class="plain-list">${c.files.map((f) => `<li class="file">${esc(f.path)} ${f.functions?.length ? `<span class="fn">${esc(f.functions.join(', '))}</span>` : ''} <span class="faint">${f.lines?.length ? `lignes ${esc(f.lines.join(', '))}` : 'aucune ligne'}</span></li>`).join('')}</ul>`;
    if (c.includes?.length) body += `<div class="block-title">Reprend les changements</div><div>${esc(c.includes.join(', '))}</div>`;
    if (c.interrupted) body += `<div class="block-title">Interruption</div><div>${esc(c.interrupted)}</div>`;
    if (c.appDown) body += `<div class="block-title">Application en panne</div><div class="warn">${esc(c.appDown.message)}</div>${c.appDown.cause ? `<pre class="mono">${esc(c.appDown.cause)}</pre>` : ''}`;
    for (const r of c.runs.filter((x) => x.error)) body += `<div class="faint">exécution ${r.run} (${esc(r.journey)}) : ${esc(r.error)}</div>`;
    if (c.responded) body += `<div class="block-title">Réponse</div><div>${time(c.responseAt)}, ${dur(c.delayMs)} après la détection${c.notReplayed.length ? `<span class="muted">, non rejoués : ${esc(c.notReplayed.join(', '))}</span>` : ''}</div>`;
    for (const r of c.runs) {
      body += `<h3 style="margin-top:16px" class="run-chip"><span>Exécution ${r.run}</span><span class="mono">${esc(r.journey)}</span>${outcomeTag(r.outcome)}</h3>`;
      body += r.outcome === null ? '<div class="loading">rejeu en cours</div>' : runDetailHtml(r.run);
    }
    if (c.uncovered.length) body += `<div class="block-title">Code modifié non exercé</div><ul class="plain-list">${c.uncovered.map((u) => `<li class="blame">${esc(short(u.file))} <b>${esc(u.function)}</b> <span class="faint">lignes ${esc(u.lines.join(', '))}</span></li>`).join('')}</ul>`;
    if (c.unlinked.length) body += `<div class="block-title">Fichiers reliés à aucun parcours</div><ul class="plain-list">${c.unlinked.map((u) => `<li><span class="file">${esc(short(u.file))}</span> <span class="faint">${esc(u.reason)}</span></li>`).join('')}</ul>`;
  }
  return `<div class="row ${open ? 'open' : ''}">
    <div class="row-head" role="button" tabindex="0" aria-expanded="${open}" data-toggle="${key}">
      <span class="row-time">${time(c.at)}</span>
      <span class="row-title"><strong>Changement ${c.id}</strong>${c.origin === 'startup' ? tag('au démarrage du banc') : ''}${c.includes?.length ? `<span class="faint">reprend ${esc(c.includes.join(', '))}</span>` : ''}</span>
      <span class="row-side">${side.join('')}</span>
      <span class="row-lines">${lines.join('')}</span>
    </div>
    ${open ? `<div class="row-body">${body}</div>` : ''}
  </div>`;
}

function replayRow(r) {
  const key = `replay-${r.id}`;
  const open = state.open.has(key);
  return `<div class="row ${open ? 'open' : ''}">
    <div class="row-head" role="button" tabindex="0" aria-expanded="${open}" data-toggle="${key}">
      <span class="row-time">${time(r.at)}</span>
      <span class="row-title"><strong>Rejeu demandé</strong><span class="mono">${esc(r.journey)}</span><span class="muted">par ${esc(r.by || 'inconnu')}</span></span>
      <span class="row-side">${outcomeTag(r.outcome)}${r.finishedAt ? `<span class="num">${dur(new Date(r.finishedAt) - new Date(r.at))}</span>` : ''}</span>
      <span class="row-lines">${r.outcome === 'deviations' ? `<span class="faint">${plural(r.deviations, 'écart', 'écarts')}</span>` : ''}${r.error ? `<span class="warn">${esc(r.error)}</span>` : ''}${r.proposals.length ? `<span class="runs">${r.proposals.map((p) => tag(`proposition ${p.proposal} ${PROPOSAL_STATUS[p.status][0]}`, PROPOSAL_STATUS[p.status][1])).join('')}</span>` : ''}</span>
    </div>
    ${open ? `<div class="row-body"><h3 class="run-chip"><span>Exécution ${r.id}</span></h3>${r.outcome === null ? '<div class="loading">rejeu en cours</div>' : runDetailHtml(r.id)}</div>` : ''}
  </div>`;
}

function proposalRow(p) {
  const key = `proposal-${p.proposal}`;
  const open = state.open.has(key);
  const [t, c] = PROPOSAL_STATUS[p.status];
  return `<div class="row ${open ? 'open' : ''}">
    <div class="row-head" role="button" tabindex="0" aria-expanded="${open}" data-toggle="${key}">
      <span class="row-time">${time(p.at)}</span>
      <span class="row-title"><strong>Proposition ${p.proposal}</strong>${tag('référence')}<span class="mono">${esc(p.journey)}</span><span class="muted">par ${esc(p.proposedBy)}</span></span>
      <span class="row-side">${tag(t, c)}</span>
    </div>
    ${open ? `<div class="row-body"><div class="block-title">Raison</div><div class="reason">${esc(p.reason)}</div>${decisionHtml(p)}</div>` : ''}
  </div>`;
}

function viewBoucle(s) {
  const loop = s.loop || [];
  const responded = (s.delays || []).filter((d) => !d.interrupted);
  const lastDelay = responded.length ? responded[responded.length - 1].delayMs : null;
  const med = median(responded.map((d) => d.delayMs));
  const changes = loop.filter((x) => x.type === 'change');
  const devs = changes.slice(0, 20).filter((c) => c.runs.some((r) => r.outcome && r.outcome !== 'clean' && r.outcome !== 'interrupted')).length;
  const figures = `<div class="figures">
    <div class="figure"><div class="figure-value num">${changes.length}</div><div class="figure-name">changements de code</div></div>
    <div class="figure"><div class="figure-value num">${lastDelay === null ? '—' : dur(lastDelay)}</div><div class="figure-name">dernière réponse</div></div>
    <div class="figure"><div class="figure-value num">${med === null ? '—' : dur(med)}</div><div class="figure-name">réponse médiane</div></div>
    <div class="figure"><div class="figure-value num ${devs ? 'red' : 'green'}">${devs}</div><div class="figure-name">en écart sur les 20 derniers ${info('Changements dont au moins un rejeu s\'écarte de la référence, échoue ou se termine en erreur.')}</div></div>
    <div class="figure"><div class="figure-value num ${s.pending.length ? '' : 'green'}">${s.pending.length}</div><div class="figure-name">propositions en attente</div></div>
  </div>`;
  const rows = loop.slice(0, state.loopLimit).map((x) => (x.type === 'change' ? changeRow(x) : x.type === 'replay' ? replayRow(x) : proposalRow(x))).join('');
  return `<div class="view-head"><h1>Boucle</h1><span class="faint">${plural(loop.length, 'événement', 'événements')}</span></div>${figures}
    ${rows ? `<div class="list">${rows}</div>${loop.length > state.loopLimit ? `<div style="margin-top:10px"><button type="button" class="btn" data-more>${Math.min(40, loop.length - state.loopLimit)} événements plus anciens</button></div>` : ''}` : empty('Aucun changement de code', 'Le banc consigne ici chaque enregistrement de fichier de l\'application.')}`;
}

/* Validations */

function stepHtml(p, st) {
  const key = `step-${p.id}-${st.step}`;
  const open = state.open.has(key);
  const breaches = Array.isArray(st.invariants) ? st.invariants : [];
  const inv = breaches.length ? tag(plural(breaches.length, 'invariant enfreint', 'invariants enfreints'), 'red') : tag('invariants respectés', 'green');
  return `<div class="step">
    <div class="step-head" role="button" tabindex="0" aria-expanded="${open}" data-toggle="${key}">
      <span class="step-n">${st.step}</span><span>${esc(st.action)}</span>
      <span class="row-side">${st.ignoredAtReplay.length ? `<span class="faint">${plural(st.ignoredAtReplay.length, 'valeur ignorée', 'valeurs ignorées')}</span>` : ''}${inv}<span class="num faint">${dur(st.durationMs)}</span></span>
      <span class="step-url">${esc(st.url)}</span>
    </div>
    ${open ? `<div class="step-body">
      ${breaches.length ? `<div class="block-title">Invariants enfreints</div><ul class="plain-list">${breaches.map((b) => `<li class="warn">${esc(MEASURE[b.measure] || b.measure)} ${esc(KIND[b.kind] || b.kind)} : ${esc(JSON.stringify(b.observed))}</li>`).join('')}</ul>` : ''}
      ${st.ignoredAtReplay.length ? `<div class="block-title">Ignoré au rejeu ${info('Valeur remplacée avant comparaison ; la présence de l\'élément reste vérifiée.')}</div><ul class="plain-list">${st.ignoredAtReplay.map((i) => `<li class="ignored">${esc(MEASURE[i.measure] || i.measure)} « ${esc(i.value.trim())} » comparé comme « ${esc(i.asCompared.trim())} » <span class="faint">${esc(i.rules.join(', '))}</span></li>`).join('')}</ul>` : ''}
      <div class="block-title">Réseau</div><ul class="plain-list">${st.network.length ? st.network.map((n) => `<li class="ignored">${esc(n)}</li>`).join('') : '<li class="faint">aucune requête</li>'}</ul>
      <div class="block-title">Console</div><div>${st.console.length ? st.console.map((c) => `<div class="warn">${esc(c)}</div>`).join('') : '<span class="faint">aucune erreur</span>'}</div>
      <div class="block-title">Arbre d'accessibilité<span class="faint">hauteur ${st.pageHeight} px, trace ${esc(st.traceId)}</span></div><pre class="aria">${esc(st.aria.join('\n'))}</pre>
    </div>` : ''}
  </div>`;
}

function proposalCard(p) {
  const draft = state.drafts.get(p.id) || { reason: '' };
  const name = readName();
  const err = state.formErrors.get(p.id);
  const busy = state.busy.has(p.id);
  const stale = p.comparedTo && p.comparedTo.reference !== p.comparedTo.active;
  const canAct = !busy && name.trim() && draft.reason.trim();
  const selfName = name.trim() && name.trim() === p.proposedBy.trim();
  const vars = Object.entries(p.variables || {});
  return `<article class="proposal" id="proposal-${p.id}">
    <div class="proposal-head"><h3>Proposition ${p.id}</h3>${tag(KINDP[p.kind] || p.kind, 'blue')}<span class="mono">${esc(p.journey)}</span>
      <span class="muted">par ${esc(p.proposedBy)} à ${time(p.createdAt)}</span>${p.run ? `<span class="muted">exécution ${p.run}</span>` : ''}</div>
    <div class="proposal-section"><div class="block-title">Raison du proposant</div><div class="reason">${esc(p.reason)}</div>
      ${vars.length ? `<div class="block-title">Variables de l'exécution</div><div class="ignored">${vars.map(([k, v]) => `\${${esc(k)}} = ${esc(v)}`).join(', ')}</div>` : ''}
      ${p.comparedTo ? `<div class="block-title">Référence comparée</div><div>${stale ? `<span class="warn">référence ${p.comparedTo.reference}, remplacée depuis par la référence ${p.comparedTo.active}</span>` : `référence ${p.comparedTo.reference}, active`}</div>` : ''}
    </div>
    ${p.kind === 'replacement' ? `<div class="proposal-section"><div class="block-title">${plural(p.groups.length, "groupe d'écarts", "groupes d'écarts")}<span>${plural(p.groups.reduce((n, g) => n + g.ids.length, 0), 'écart', 'écarts')}</span></div>${p.groups.map((g) => groupHtml(g, g.explanation)).join('')}</div>` : ''}
    <div class="proposal-section"><div class="block-title">${p.kind === 'reference' ? 'Pas enregistrés' : 'Pas observés, futurs pas de référence'}<span>${plural(p.steps.length, 'pas', 'pas')}</span></div>
      <div class="steps">${p.steps.map((st) => stepHtml(p, st)).join('')}</div></div>
    <form class="form" data-proposal="${p.id}" autocomplete="off">
      <div class="field"><label for="by-${p.id}">Nom de celui qui décide</label><input id="by-${p.id}" name="by" data-name value="${esc(name)}" maxlength="120"></div>
      <div class="field"><label for="reason-${p.id}">Raison</label><textarea id="reason-${p.id}" name="reason" data-reason="${p.id}" maxlength="4000">${esc(draft.reason)}</textarea></div>
      <div class="actions">
        <button type="button" class="btn primary" data-decide="validated" data-id="${p.id}" ${canAct && !stale && !selfName ? '' : 'disabled'}>Valider</button>
        <button type="button" class="btn danger" data-decide="rejected" data-id="${p.id}" ${canAct && !selfName ? '' : 'disabled'}>Refuser</button>
        ${selfName ? `<span class="warn">nom du proposant</span>` : ''}
        ${err ? `<span class="form-error">${esc(err)}</span>` : ''}
      </div>
    </form>
  </article>`;
}

function viewValidations(s) {
  const pending = s.pending || [];
  const decisions = s.decisions || [];
  const list = pending.length ? pending.map(proposalCard).join('') : empty('Aucune proposition en attente', '');
  const table = decisions.length
    ? `<div class="table-wrap"><table><thead><tr><th>Date</th><th>Proposition</th><th>Parcours</th><th>Proposant</th><th>Décision</th><th>Par</th><th>Raison</th></tr></thead><tbody>
      ${decisions.map((d) => `<tr><td class="num nowrap">${time(d.at)}</td><td class="nowrap">${d.proposal_id} <span class="faint">${esc(KINDP[d.kind])}</span></td><td class="mono nowrap">${esc(d.journey_name)}</td><td class="mono">${esc(d.proposed_by)}</td><td>${d.decision === 'validated' ? tag('validée', 'green') : tag('refusée')}</td><td>${esc(d.validated_by)}</td><td>${esc(d.reason)}</td></tr>`).join('')}
      </tbody></table></div>`
    : empty('Aucune décision', '');
  return `<div class="view-head"><h1>Validations</h1><span class="faint">${plural(pending.length, 'proposition en attente', 'propositions en attente')} ${info('La décision enregistre le nom déclaré, la raison et la date. Une décision sous le nom du proposant est refusée, comme la validation d\'un remplacement comparé à une référence qui n\'est plus active.')}</span></div>
    ${list}<h2>Décisions</h2>${table}`;
}

function readName() {
  try {
    return localStorage.getItem('ctb.decider') || '';
  } catch {
    return state.deciderName || '';
  }
}
function writeName(v) {
  state.deciderName = v;
  try {
    localStorage.setItem('ctb.decider', v);
  } catch {}
}

async function decide(id, decision) {
  const draft = state.drafts.get(id) || { reason: '' };
  const by = readName().trim();
  state.busy.add(id);
  state.formErrors.delete(id);
  render();
  try {
    const res = await fetch(`/api/proposal/${id}/decision`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ decision, by, reason: draft.reason.trim() }),
    });
    const body = await res.json();
    if (!res.ok) state.formErrors.set(id, body.error || 'décision refusée');
    else {
      state.drafts.delete(id);
      state.flash = `Proposition ${id} ${decision === 'validated' ? 'validée' : 'refusée'}${body.reference ? `, référence ${body.reference}` : ''}`;
    }
  } catch {
    state.formErrors.set(id, 'Écran de suivi injoignable : décision non transmise.');
  } finally {
    state.busy.delete(id);
    render();
  }
}

/* Parcours */

const JSTATE = { référence: 'green', candidat: 'blue', remplacé: '', 'sans référence': 'red' };

function viewParcours(s) {
  const items = s.journeys || [];
  if (!items.length) return `<div class="view-head"><h1>Parcours</h1></div>${empty('Aucun parcours', 'Un parcours apparaît ici dès qu\'un agent en propose un.')}`;
  const cards = items.map((j) => {
    const key = `journey-${j.name}`;
    const open = state.open.has(key);
    const strip = j.history.map((r) => `<i class="${r.outcome ?? 'running'} ${r.trigger === 'agent' ? 'agent' : ''}" title="exécution ${r.id}, ${OUTCOME[r.outcome ?? 'null'][0]}, ${time(r.at)}"></i>`).join('');
    const facts = [];
    if (j.steps) facts.push(`<span><b>${j.steps}</b> pas</span>`);
    if (j.lastRun) facts.push(`<span>dernière exécution <b>${j.lastRun.id}</b> à ${time(j.lastRun.at)} ${outcomeTag(j.lastRun.outcome)}</span>`);
    const total = Object.values(j.counts).reduce((a, b) => a + b, 0);
    if (total) facts.push(`<span><b>${total}</b> exécutions, ${j.counts.clean || 0} propres, ${(j.counts.deviations || 0) + (j.counts.failed || 0)} en écart, ${j.counts.error || 0} en erreur, ${j.counts.interrupted || 0} interrompues</span>`);
    if (j.pending.length) facts.push(`<span><a href="#validations">${plural(j.pending.length, 'proposition en attente', 'propositions en attente')}</a></span>`);
    return `<article class="journey">
      <div class="journey-head" role="button" tabindex="0" aria-expanded="${open}" data-toggle="${key}">
        <div class="journey-name"><span class="mono">${esc(j.name)}</span>${tag(j.state, JSTATE[j.state])}${j.running ? tag(`rejeu en cours, pas ${j.running.step}`, 'blue') : ''}</div>
        <div class="strip" aria-label="exécutions récentes">${strip}</div>
        ${j.title ? `<div class="journey-title">${esc(j.title)}</div>` : ''}
        <div class="journey-facts">${facts.join('')}</div>
      </div>
      ${open ? `<div class="journey-body"><div class="block-title">Historique des références</div>${j.references.length ? j.references.map((r) => `<div class="ref"><div>${tag(r.state, JSTATE[r.state])}</div><div><b>Référence ${r.id}</b> <span class="muted">du ${time(r.since)}${r.until ? ` au ${time(r.until)}, remplacée par la référence ${r.replacedBy}` : ''}</span><br><span class="muted">proposition ${r.proposal} (${esc(KINDP[r.kind])}) par ${esc(r.proposedBy)}, validée par ${esc(r.validatedBy)}</span></div><div class="why">${esc(r.reason)}</div></div>`).join('') : '<div class="faint">aucune référence validée</div>'}</div>` : ''}
    </article>`;
  });
  return `<div class="view-head"><h1>Parcours</h1><span class="legend"><span><i style="background:var(--green)"></i>propre</span><span><i style="background:var(--red)"></i>écart ou erreur</span><span><i style="background:var(--slate-mark);opacity:.55"></i>interrompu</span><span><i style="background:var(--blue)"></i>en cours</span><span><i style="background:var(--ink-3);height:7px"></i>rejeu demandé par un agent</span></span></div><div class="journeys">${cards.join('')}</div>`;
}

/* Couverture */

function viewCouverture(s) {
  const c = s.coverage;
  if (!c) return `<div class="view-head"><h1>Couverture</h1></div>${empty('Couverture indisponible', '')}`;
  const fnAll = c.files.flatMap((f) => f.functions);
  const fnHit = fnAll.filter((f) => f.exercised > 0).length;
  const lines = c.files.reduce((n, f) => n + f.lines, 0);
  const hit = c.files.reduce((n, f) => n + f.exercised, 0);
  const figures = `<div class="figures">
    <div class="figure"><div class="figure-value num">${nf.format(c.exercisedShare)} %</div><div class="figure-name">part exercée ${info('Lignes significatives exécutées par les dernières exécutions propres des références actives, rapportées à la version courante des fichiers. Les lignes de niveau module du serveur, exécutées au démarrage, comptent comme exercées.')}</div></div>
    <div class="figure"><div class="figure-value num">${hit} / ${lines}</div><div class="figure-name">lignes exercées</div></div>
    <div class="figure"><div class="figure-value num">${fnHit} / ${fnAll.length}</div><div class="figure-name">fonctions exercées</div></div>
    <div class="figure"><div class="figure-value num">${c.journeys.length}</div><div class="figure-name">références actives</div></div>
    <div class="figure"><div class="figure-value num ${c.uncovered.length ? 'red' : 'green'}">${c.uncovered.length}</div><div class="figure-name">fonctions modifiées non exercées</div></div>
  </div>`;
  const unc = c.uncovered.length
    ? `<div class="table-wrap"><table><thead><tr><th>Fichier</th><th>Fonction</th><th>Lignes modifiées</th><th>Changement</th></tr></thead><tbody>${c.uncovered.map((u) => `<tr><td class="mono">${esc(short(u.file))}</td><td class="mono warn">${esc(u.function)}</td><td class="num">${esc(u.lines.join(', '))}</td><td class="num">${u.change} <span class="faint">${time(u.at)}</span></td></tr>`).join('')}</tbody></table></div>`
    : empty('Tout code modifié est exercé', '');
  const files = c.files
    .slice()
    .sort((a, b) => a.exercised / (a.lines || 1) - b.exercised / (b.lines || 1))
    .map((f) => {
      const key = `file-${f.file}`;
      const open = state.open.has(key);
      const share = f.lines ? f.exercised / f.lines : 0;
      const row = `<tr class="click" data-toggle="${key}" aria-expanded="${open}" tabindex="0"><td class="mono">${esc(short(f.file))}</td><td>${f.side === 'server' ? 'serveur' : 'navigateur'}</td>
        <td class="n">${f.functions.filter((x) => x.exercised > 0).length} / ${f.functions.length}</td><td class="n">${f.exercised} / ${f.lines}</td>
        <td style="min-width:120px"><div class="bar ${share < 0.5 ? 'low' : ''}"><i style="width:${Math.round(share * 100)}%"></i></div></td><td class="n">${Math.round(share * 100)} %</td></tr>`;
      const detail = open
        ? `<tr><td colspan="6"><div class="fn-list">${f.functions.length ? f.functions.map((fn) => `<div class="fn-name"><span class="dot ${fn.exercised ? 'ok' : 'bad'}"></span>${esc(fn.name)} <span class="faint">lignes ${fn.start} à ${fn.end}</span></div><div class="num">${fn.exercised} / ${fn.lines}</div><div class="faint">${esc(fn.journeys.join(', ') || 'aucun parcours')}</div>`).join('') : '<div class="faint">aucune fonction</div><div></div><div></div>'}</div></td></tr>`
        : '';
      return row + detail;
    })
    .join('');
  return `<div class="view-head"><h1>Couverture</h1><span class="faint">références ${esc(c.journeys.join(', ') || 'aucune')}</span></div>${figures}
    <h2>Code modifié non exercé</h2>${unc}
    <h2>Fichiers</h2><div class="table-wrap"><table><thead><tr><th>Fichier</th><th>Côté</th><th class="n">Fonctions</th><th class="n">Lignes</th><th></th><th class="n">Part</th></tr></thead><tbody>${files}</tbody></table></div>
    ${(c.otherFiles || []).length ? `<h2>Autres fichiers ${info('Fichiers sans code exécutable : ils ne comptent pas dans la part exercée.')}</h2><div class="table-wrap"><table><thead><tr><th>Fichier</th><th>Côté</th><th>Lien aux parcours</th></tr></thead><tbody>${c.otherFiles.map((f) => `<tr><td class="mono">${esc(short(f.file))}</td><td>${f.side === 'server' ? 'serveur' : 'navigateur'}</td><td>${esc(f.kind)}${f.journeys.length ? ` <span class="faint">${esc(f.journeys.join(', '))}</span>` : ''}</td></tr>`).join('')}</tbody></table></div>` : ''}`;
}

/* Agents */

function viewAgents(s) {
  const agents = s.agents || [];
  const range = state.agentRange;
  const seg = `<span class="seg">${[1, 6, 24, 0].map((h) => `<button type="button" data-range="${h}" aria-pressed="${h === range}">${h === 0 ? 'tout' : `${h} h`}</button>`).join('')}</span>`;
  const now = Date.now();
  const first = Math.min(...(s.timeline || []).map((e) => new Date(e.at).getTime()), now - 3600 * 1000);
  const from = range ? now - range * 3600 * 1000 : first - Math.max(60000, (now - first) * 0.02);
  const events = (s.timeline || []).filter((e) => new Date(e.at).getTime() >= from);
  const lanes = [...new Set(agents.map((a) => a.agent))].filter((a) => events.some((e) => e.agent === a));
  const width = Math.max(320, (document.getElementById('main').clientWidth || 900) - 26);
  const labelW = width < 560 ? 0 : 230;
  const laneH = width < 560 ? 38 : 26;
  const top = 8;
  const plotW = width - labelW - 8;
  const height = top + lanes.length * laneH + 24;
  const x = (t) => labelW + ((new Date(t).getTime() - from) / (now - from)) * plotW;
  let svg = '';
  const ticks = 6;
  for (let i = 0; i <= ticks; i++) {
    const t = from + ((now - from) * i) / ticks;
    const xx = labelW + (plotW * i) / ticks;
    svg += `<line class="grid" x1="${xx}" x2="${xx}" y1="${top}" y2="${height - 20}"/><text x="${xx}" y="${height - 6}" text-anchor="${i === 0 ? 'start' : i === ticks ? 'end' : 'middle'}">${esc(now - from > 24 * 3600 * 1000 ? new Date(t).toLocaleDateString('fr-FR', { day: 'numeric', month: 'short' }) : new Date(t).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' }))}</text>`;
  }
  lanes.forEach((a, i) => {
    const y = top + i * laneH;
    const mid = width < 560 ? y + 26 : y + laneH / 2;
    svg += `<line class="axis" x1="${labelW}" x2="${width - 8}" y1="${mid}" y2="${mid}"/>`;
    svg += width < 560 ? `<text class="lane-name" x="0" y="${y + 11}">${esc(a)}</text>` : `<text class="lane-name" x="0" y="${mid + 4}">${esc(a.length > 32 ? a.slice(0, 31) + '…' : a)}</text>`;
    for (const e of events.filter((e) => e.agent === a)) {
      const [label, color] = EVENT[e.kind] || [e.kind, 'var(--ink-3)'];
      const xx = x(e.at).toFixed(1);
      if (e.kind === 'replay-started') svg += `<rect x="${(x(e.at) - 1.5).toFixed(1)}" y="${mid - 8}" width="3" height="16" fill="${color}"><title>${esc(a)}, ${label}, ${time(e.at)}</title></rect>`;
      else if (e.kind === 'proposal') svg += `<path d="M${xx} ${mid - 7} L${(x(e.at) + 7).toFixed(1)} ${mid} L${xx} ${mid + 7} L${(x(e.at) - 7).toFixed(1)} ${mid} Z" fill="${color}"><title>${esc(a)}, ${label}, ${time(e.at)}</title></path>`;
      else if (e.kind === 'action') svg += `<rect x="${xx}" y="${mid - 4}" width="2" height="8" fill="${color}"><title>${esc(a)}, ${label}, ${time(e.at)}</title></rect>`;
      else if (e.kind === 'feedback') svg += `<circle cx="${xx}" cy="${mid}" r="4" fill="var(--surface)" stroke="${color}" stroke-width="1.5"><title>${esc(a)}, ${label}, ${time(e.at)}</title></circle>`;
      else svg += `<rect x="${(x(e.at) - 4).toFixed(1)}" y="${mid - 5}" width="8" height="10" rx="1" fill="${color}"><title>${esc(a)}, ${label}, ${time(e.at)}</title></rect>`;
    }
  });
  const shape = (k, c) => (k === 'feedback' ? `border:1.5px solid ${c};background:var(--surface);border-radius:50%` : k === 'proposal' ? `background:${c};transform:rotate(45deg) scale(.8)` : k === 'replay-started' ? `background:${c};width:3px;height:12px` : k === 'action' ? `background:${c};width:2px;height:9px` : `background:${c}`);
  const legend = `<div class="legend">${Object.entries(EVENT).map(([k, [l, c]]) => `<span><i style="${shape(k, c)}"></i>${l}</span>`).join('')}</div>`;
  const chart = lanes.length ? `<div class="chart"><svg viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" role="img" aria-label="Activité des agents dans le temps">${svg}</svg>${legend}</div>` : empty('Aucune activité sur cette période', '');
  const table = agents.length
    ? `<div class="table-wrap"><table><thead><tr><th>Agent</th><th>Session ouverte</th><th class="n">Sessions</th><th class="n">Actions</th><th class="n">Propositions</th><th class="n">Rejeux demandés</th><th class="n">Décisions</th><th class="n">Retours</th><th>Dernière activité</th></tr></thead><tbody>
      ${agents.map((a) => `<tr><td class="mono">${esc(a.agent)}</td><td>${a.open.length ? a.open.map((o) => `${tag(o.journey, 'blue')} <span class="faint">${plural(o.steps, 'pas', 'pas')}, depuis ${time(o.startedAt)}</span>`).join('<br>') : '<span class="faint">aucune</span>'}</td><td class="n">${a.sessions}</td><td class="n">${a.actions}</td><td class="n">${a.proposals}</td><td class="n">${a.replays}</td><td class="n">${a.decisions}</td><td class="n">${a.feedback}</td><td class="num">${time(a.last)}</td></tr>`).join('')}
      </tbody></table></div>`
    : empty('Aucune activité d\'agent', '');
  return `<div class="view-head"><h1>Agents</h1>${seg}</div>${chart}<h2>Par agent</h2>${table}`;
}

/* Retours */

function viewRetours(s) {
  const all = s.feedback || [];
  const agents = [...new Set(all.map((f) => f.agent))].sort();
  const list = all.filter((f) => (!state.feedbackNature || f.nature === state.feedbackNature) && (!state.feedbackAgent || f.agent === state.feedbackAgent));
  const matrix = agents.length
    ? `<div class="table-wrap"><table><thead><tr><th>Agent</th>${NATURES.map((n) => `<th class="n">${n}</th>`).join('')}<th class="n">total</th></tr></thead><tbody>
      ${agents.map((a) => `<tr><td class="mono">${esc(a)}</td>${NATURES.map((n) => {
        const k = all.filter((f) => f.agent === a && f.nature === n).length;
        return `<td class="n ${k ? '' : 'faint'}">${k}</td>`;
      }).join('')}<td class="n">${all.filter((f) => f.agent === a).length}</td></tr>`).join('')}
      </tbody></table></div>`
    : '';
  const seg = `<span class="seg"><button type="button" data-nature="" aria-pressed="${!state.feedbackNature}">toutes</button>${NATURES.map((n) => `<button type="button" data-nature="${n}" aria-pressed="${state.feedbackNature === n}">${n} ${all.filter((f) => f.nature === n).length}</button>`).join('')}</span>`;
  const sel = `<select data-agent-filter aria-label="Agent" class="btn"><option value="">tous les agents</option>${agents.map((a) => `<option value="${esc(a)}" ${state.feedbackAgent === a ? 'selected' : ''}>${esc(a)}</option>`).join('')}</select>`;
  const rows = list
    .map((f) => `<div class="feedback"><div class="row-time">${time(f.at)}</div><div class="feedback-meta"><span class="tag nature-${f.nature}">${esc(f.nature)}</span><span class="mono">${esc(f.agent)}</span>${f.about ? `<span class="muted">${esc(f.about)}</span>` : ''}${f.delay_ms ? `<span class="faint num">${dur(f.delay_ms)}</span>` : ''}</div><div class="feedback-text">${esc(f.text)}</div></div>`)
    .join('');
  return `<div class="view-head"><h1>Retours d'expérience</h1><span class="faint">${plural(all.length, 'retour', 'retours')}</span></div>
    ${matrix}<h2>Retours</h2><div class="filters">${seg}${sel}</div>${rows ? `<div class="list">${rows}</div>` : empty('Aucun retour', state.feedbackNature || state.feedbackAgent ? 'Aucun retour pour ce filtre.' : '')}`;
}

/* Délais */

function median(xs) {
  const v = xs.filter((x) => x !== null && x !== undefined).sort((a, b) => a - b);
  if (!v.length) return null;
  const m = Math.floor(v.length / 2);
  return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2;
}
function quantile(xs, q) {
  const v = xs.filter((x) => x !== null && x !== undefined).sort((a, b) => a - b);
  if (!v.length) return null;
  return v[Math.min(v.length - 1, Math.ceil(q * v.length) - 1)];
}

function viewDelais(s) {
  const all = s.delays || [];
  const ok = all.filter((d) => !d.interrupted);
  const vals = ok.map((d) => d.delayMs);
  const med = median(vals);
  const figures = `<div class="figures">
    <div class="figure"><div class="figure-value num">${vals.length ? dur(vals[vals.length - 1]) : '—'}</div><div class="figure-name">dernière réponse</div></div>
    <div class="figure"><div class="figure-value num">${med === null ? '—' : dur(med)}</div><div class="figure-name">médiane</div></div>
    <div class="figure"><div class="figure-value num">${vals.length ? dur(quantile(vals, 0.9)) : '—'}</div><div class="figure-name">9 réponses sur 10 sous</div></div>
    <div class="figure"><div class="figure-value num">${vals.length ? dur(Math.max(...vals)) : '—'}</div><div class="figure-name">la plus longue</div></div>
    <div class="figure"><div class="figure-value num">${all.length - ok.length}</div><div class="figure-name">réponses interrompues</div></div>
  </div>`;
  if (!all.length) return `<div class="view-head"><h1>Délais</h1></div>${empty('Aucune réponse du banc', '')}`;
  const width = Math.max(320, (document.getElementById('main').clientWidth || 900) - 26);
  const height = 220;
  const left = 46;
  const bottom = 22;
  const cap = Math.max(quantile(all.map((d) => d.delayMs), 0.95) * 1.4, 5000);
  const maxV = Math.min(Math.max(...all.map((d) => d.delayMs), 1000), cap);
  const niceMax = Math.ceil(maxV / 1000 / 5) * 5 * 1000 || 5000;
  const plotW = width - left - 6;
  const plotH = height - bottom - 8;
  const t0 = new Date(all[0].at).getTime();
  const t1 = Math.max(new Date(all[all.length - 1].at).getTime(), t0 + 60000);
  const x = (t) => left + ((new Date(t).getTime() - t0) / (t1 - t0)) * plotW;
  const y = (v) => 8 + plotH - (Math.min(v, niceMax) / niceMax) * plotH;
  let svg = '';
  for (let i = 0; i <= 5; i++) {
    const v = (niceMax * i) / 5;
    svg += `<line class="grid" x1="${left}" x2="${width - 6}" y1="${y(v)}" y2="${y(v)}"/><text x="${left - 6}" y="${y(v) + 4}" text-anchor="end">${nf.format(v / 1000)} s</text>`;
  }
  for (let i = 0; i <= 4; i++) {
    const t = t0 + ((t1 - t0) * i) / 4;
    svg += `<text x="${left + (plotW * i) / 4}" y="${height - 5}" text-anchor="${i === 0 ? 'start' : i === 4 ? 'end' : 'middle'}">${esc(time(t).slice(0, -3) || time(t))}</text>`;
  }
  if (med !== null) svg += `<line x1="${left}" x2="${width - 6}" y1="${y(med)}" y2="${y(med)}" stroke="var(--blue)" stroke-dasharray="5 4" stroke-width="1"/><text x="${left + 6}" y="${y(med) - 6}" style="fill:var(--blue)">médiane ${dur(med)}</text>`;
  for (const d of all) {
    if (d.delayMs > niceMax) {
      const xx = x(d.at);
      svg += `<path d="M${(xx - 5).toFixed(1)} ${y(niceMax) + 7} L${xx.toFixed(1)} ${y(niceMax) - 1} L${(xx + 5).toFixed(1)} ${y(niceMax) + 7} Z" fill="var(--red)"><title>changement ${d.change}, ${time(d.at)}, ${dur(d.delayMs)}, hors échelle</title></path><text x="${(xx + 8).toFixed(1)}" y="${y(niceMax) + 7}" style="fill:var(--red)">${dur(d.delayMs)}</text>`;
      continue;
    }
    const color = d.interrupted ? 'var(--slate-mark)' : d.deviations ? 'var(--red)' : 'var(--green)';
    svg += `<circle cx="${x(d.at).toFixed(1)}" cy="${y(d.delayMs).toFixed(1)}" r="${d.interrupted ? 3 : 4}" fill="${d.interrupted ? 'var(--surface)' : color}" stroke="${color}" stroke-width="1.5"><title>changement ${d.change}, ${time(d.at)}, ${dur(d.delayMs)}, ${plural(d.replayed, 'parcours rejoué', 'parcours rejoués')}${d.interrupted ? ', interrompu' : ''}</title></circle>`;
  }
  const legend = `<div class="legend"><span><i style="background:var(--green)"></i>rejeux propres ou aucun rejeu</span><span><i style="background:var(--red)"></i>au moins un rejeu en écart</span><span><i style="border:1.5px solid var(--slate-mark);background:var(--surface)"></i>interrompu</span>${all.some((d) => d.delayMs > niceMax) ? '<span><i style="background:var(--red);clip-path:polygon(50% 0,100% 100%,0 100%)"></i>hors échelle</span>' : ''}</div>`;
  const recent = all.slice(-30).reverse();
  const table = `<div class="table-wrap"><table><thead><tr><th>Changement</th><th>Détecté</th><th class="n">Délai</th><th class="n">Parcours rejoués</th><th>Issue</th></tr></thead><tbody>
    ${recent.map((d) => `<tr><td class="num">${d.change}</td><td class="num">${time(d.at)}</td><td class="n">${dur(d.delayMs)}</td><td class="n">${d.replayed}</td><td>${d.interrupted ? tag('interrompu') : d.deviations ? tag('écarts', 'red') : tag('propre', 'green')}</td></tr>`).join('')}
    </tbody></table></div>`;
  return `<div class="view-head"><h1>Délais</h1><span class="faint">${plural(all.length, 'réponse', 'réponses')} ${info('Délai : temps entre la détection du changement de code et la réponse du banc, rejeux compris.')}</span></div>${figures}
    <div class="chart"><svg viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" role="img" aria-label="Délai de réponse par changement de code">${svg}</svg>${legend}</div>
    <h2>Dernières réponses</h2>${table}`;
}

/* Cycle de rendu */

function render() {
  renderBand();
  renderNav();
  const main = document.getElementById('main');
  const s = state.snap;
  let html;
  if (!s) html = state.connected ? '<div class="loading">chargement</div>' : empty('Écran de suivi injoignable', 'Le serveur de l\'écran ne répond pas ; nouvelle tentative en cours.');
  else if (s.error && !s.loop) html = empty('Base du banc injoignable', s.detail || '');
  else {
    const v = currentView();
    html = { boucle: viewBoucle, validations: viewValidations, parcours: viewParcours, couverture: viewCouverture, agents: viewAgents, retours: viewRetours, delais: viewDelais }[v](s);
    if (state.flash && v === 'validations') html = `<div class="decision" style="margin-bottom:12px"><span class="dot ok"></span><strong>${esc(state.flash)}</strong></div>` + html;
  }
  if (html === state.rendered) return;
  const active = document.activeElement;
  const activeId = active && active.id;
  const sel = active && 'selectionStart' in active ? [active.selectionStart, active.selectionEnd] : null;
  const scroll = window.scrollY;
  main.innerHTML = html;
  state.rendered = html;
  if (activeId) {
    const el = document.getElementById(activeId);
    if (el) {
      el.focus({ preventScroll: true });
      if (sel && el.setSelectionRange) {
        try {
          el.setSelectionRange(sel[0], sel[1]);
        } catch {}
      }
    }
  }
  window.scrollTo(0, scroll);
}

function connect() {
  const es = new EventSource('/api/events');
  es.addEventListener('pulse', (ev) => {
    state.pulse = JSON.parse(ev.data);
    state.pulseAt = Date.now();
    state.connected = true;
    renderBand();
  });
  es.addEventListener('snapshot', (ev) => {
    const snap = JSON.parse(ev.data);
    state.connected = true;
    state.receivedAt = Date.now();
    if (snap.error && state.snap) {
      state.snap = { ...state.snap, error: snap.error, detail: snap.detail, probes: snap.probes };
    } else state.snap = snap;
    if (!snap.error) {
      const outcomes = new Map();
      for (const x of snap.loop || []) {
        if (x.type === 'change') for (const r of x.runs) outcomes.set(r.run, r.outcome);
        if (x.type === 'replay') outcomes.set(x.id, x.outcome);
      }
      for (const [id, d] of state.runs) if (!d.error && outcomes.has(id) && d.run.outcome !== outcomes.get(id)) state.runs.delete(id);
      for (const [id, d] of state.runs) if (d.error) state.runs.delete(id);
    }
    render();
  });
  es.onopen = () => {
    state.connected = true;
    renderBand();
  };
  es.onerror = () => {
    state.connected = false;
    renderBand();
  };
}

document.addEventListener('click', (ev) => {
  const t = ev.target.closest('[data-toggle],[data-decide],[data-range],[data-nature],[data-more]');
  if (!t || ev.target.closest('a')) return;
  if (t.dataset.more !== undefined) {
    state.loopLimit += 40;
    render();
  } else if (t.dataset.toggle) {
    const k = t.dataset.toggle;
    if (state.open.has(k)) state.open.delete(k);
    else state.open.add(k);
    render();
  } else if (t.dataset.decide) {
    if (!t.disabled) decide(Number(t.dataset.id), t.dataset.decide);
  } else if (t.dataset.range) {
    state.agentRange = Number(t.dataset.range);
    render();
  } else if (t.dataset.nature !== undefined) {
    state.feedbackNature = t.dataset.nature;
    render();
  }
});
document.addEventListener('keydown', (ev) => {
  if ((ev.key === 'Enter' || ev.key === ' ') && ev.target.matches('[data-toggle]')) {
    ev.preventDefault();
    ev.target.click();
  }
});
document.addEventListener('input', (ev) => {
  const t = ev.target;
  if (t.matches('[data-name]')) {
    writeName(t.value);
    for (const el of document.querySelectorAll('[data-name]')) if (el !== t) el.value = t.value;
    refreshButtons();
  } else if (t.matches('[data-reason]')) {
    const id = Number(t.dataset.reason);
    state.drafts.set(id, { reason: t.value });
    state.formErrors.delete(id);
    refreshButtons();
  }
});
document.addEventListener('change', (ev) => {
  if (ev.target.matches('[data-agent-filter]')) {
    state.feedbackAgent = ev.target.value;
    render();
  }
});

function refreshButtons() {
  state.rendered = '';
  render();
}

window.addEventListener('hashchange', () => {
  state.flash = null;
  render();
  window.scrollTo(0, 0);
});
let resizeTimer;
window.addEventListener('resize', () => {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => {
    state.rendered = '';
    render();
  }, 150);
});
setInterval(renderBand, 1000);

render();
connect();
