// Composants communs aux rubriques : détail d'une exécution, écarts groupés, compte, filtre de sorte, fil et direct.
import { openLink, runScreensHtml } from './judged.ts';
import { createLive } from './live.ts';
import { createThread } from './thread.ts';
import { defectsHtml, type Defect } from './display.ts';
import { accountTag, kindGlyph, kindName, KINDS } from './kind.ts';
import { refreshCard } from './ui.ts';
import { state, render } from './state.ts';
import { esc, fnLabel, MEASURE, KIND, CLASS, value, PROPOSAL_STATUS, tag, KINDP, time, clean, plural, info, dur } from './format.ts';
import { covHref, namedDeviation, traceLink, propHref, route } from './links.ts';
import { short, journeyKind, agentName } from './scope.ts';

/** Rejeux en cours, d'une seule source : le fil du direct quand il est ouvert, sinon l'état du banc. */
export function currentRuns(s: any): { project: string; journey: string; step: number; steps: number; key: string }[] {
  const sum = live.summary();
  if (sum.linked)
    return sum.running.map((e) => {
      const x = live.info(e.id)!;
      return { project: e.project || '', journey: e.journey, step: x.step, steps: e.total || 0, key: x.key };
    });
  return (s?.activeRuns || []).map((r: any) => ({ project: r.project, journey: r.journey, step: r.step, steps: r.steps || 0, key: r.run ? String(r.run) : '' }));
}
export function causeHtml(cause: any) {
  if (!cause) return '';
  const [where, ...rest] = String(cause).split('\n');
  const msg = rest.filter(Boolean).pop() || '';
  const located = /:\d+$/.test(where);
  return `<div class="cause"><span class="cause-label">Cause</span>${located ? `<span class="mono">${esc(short(where))}</span>` : ''}<span>${esc(located ? msg : String(cause).split('\n').filter(Boolean).pop())}</span></div>`;
}

/** Fonction désignée : lien vers sa source dans Couverture, fiche au survol. */
export const fnLink = (f: any) =>
  `<a href="${esc(covHref(f.file))}" class="src-link fn-link" data-source="${esc(f.file)}|${f.lines?.[0] || 1}" data-card="fn|${esc(f.file)}|${esc(f.function)}|${f.lines?.[0] || ''}">${(() => {
    const path = short(f.file);
    const cut = path.lastIndexOf('/') + 1;
    return `${cut ? `<span class="fn-dir">&lrm;${esc(path.slice(0, cut))}&lrm;</span>` : ''}<span class="fn-file">${esc(path.slice(cut))}</span>`;
  })()}<span class="fn-name">${fnLabel(f.function)}</span></a>`;

function blame(fns: any) {
  if (!fns?.length) return '<span class="faint">aucune fonction modifiée exécutée dans ce pas</span>';
  return fns
    .map((f: any) => `<span class="blame">${fnLink(f)}${f.lines?.length ? ` <span class="faint">lignes ${esc(f.lines.join(', '))}</span>` : ''}${f.inEarlierStep ? ` <span class="faint">exécutée au pas ${f.inEarlierStep}</span>` : ''}</span>`)
    .join('<br>');
}

export function groupHtml(g: any, explanation: any, runId?: number) {
  const steps = g.steps.length > 1 ? `pas ${g.steps.join(', ')}` : `pas ${g.steps[0]}`;
  const named = namedDeviation();
  const hit = named && (g.ids || []).includes(named);
  return `<div class="group ${hit ? 'designated' : ''}" ${hit ? `id="ecart-${named}"` : ''}>
    <div class="group-head"><strong>${esc(MEASURE[g.measure] || g.measure)} ${esc(KIND[g.kind] || g.kind)}</strong>
      <span>${esc(steps)}</span><span class="faint">${esc(CLASS[g.class] || g.class)}</span>
      ${g.ids.length > 1 ? `<span class="faint">${g.ids.length} écarts</span>` : ''}
      ${g.firstAction ? `<span class="muted">${esc(g.firstAction)}</span>` : ''}${runId ? traceLink(String(runId), null, g.steps[0]) : ''}</div>
    <div class="diff"><div><div class="diff-name">Avant</div>${value(g.reference ?? g.before)}</div><div><div class="diff-name">Après</div>${value(g.observed ?? g.after)}</div></div>
    <div class="group-foot"><div><span class="explain-name">Fonction désignée</span><br>${blame(g.changedFunctions || g.functions)}</div>
    ${explanation !== undefined ? `<div><span class="explain-name">Explication de l'agent</span><br><span class="explain">${explanation ? esc(explanation) : '<span class="warn">aucune</span>'}</span></div>` : ''}</div>
  </div>`;
}

function decisionHtml(p: any) {
  const [t, c] = PROPOSAL_STATUS[p.status] || [p.status, ''];
  return `<div class="decision">
    <strong>Proposition ${p.proposal}</strong>${tag(KINDP[p.kind] || p.kind)}${tag(t, c)}
    <span class="muted">par ${esc(p.proposedBy)} à ${time(p.createdAt)}</span>
    ${p.decision ? `<span class="muted">${p.decision.decision === 'validated' ? 'validée' : 'refusée'} par <b>${esc(p.decision.by)}</b> à ${time(p.decision.at)}</span><span class="why">${esc(p.decision.reason)}</span>` : p.withdrawal ? `<span class="muted">retirée par <b>${esc(p.withdrawal.by)}</b> à ${time(p.withdrawal.at)}</span>` : p.status === 'pending' ? `<a href="${esc(propHref(String(p.proposal)))}">carte de la proposition</a>` : ''}
  </div>`;
}

export function runDetailHtml(runId: any) {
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
  if (d.run.error) html += `<div class="block-title">Erreur${traceLink(String(runId))}</div><div class="warn">${esc(clean(d.run.error))}</div>`;
  if (d.groups.length) {
    html += `<div class="block-title">${plural(d.groups.length, "groupe d'écarts", "groupes d'écarts")}<span>${plural(d.groups.reduce((n: any, g: any) => n + g.ids.length, 0), 'écart', 'écarts')}</span></div>`;
    html += d.groups.map((g: any) => groupHtml(g, hasExplain ? explain.get(g.ids[0]) ?? null : undefined, Number(runId))).join('');
  } else if (d.run.outcome === 'clean') html += `<div class="block-title">Aucun écart, ${plural(d.run.steps, 'pas rejoué', 'pas rejoués')}${openLink(d.run.project ?? null)}${traceLink(String(runId))}</div>`;
  html += runScreensHtml({ id: Number(runId), project: d.run.project ?? null, journey: d.run.journey }, d.screens || []);
  if (d.volatileIgnored.length) {
    html += `<div class="block-title">Valeurs ignorées au rejeu ${info('Valeurs désignées par les règles volatiles : remplacées avant la comparaison, présence de l\'élément vérifiée.')}</div>
      <ul class="plain-list">${d.volatileIgnored.slice(0, 12).map((v: any) => `<li class="ignored">pas ${v.step}, ${esc(MEASURE[v.measure] || v.measure)} : ${esc(v.reference)} → ${esc(v.observed)} <span class="faint">${esc((v.rules || []).join(', '))}</span></li>`).join('')}${d.volatileIgnored.length > 12 ? `<li class="faint">et ${d.volatileIgnored.length - 12} autres</li>` : ''}</ul>`;
  }
  if (d.proposals.length) html += `<div class="block-title">Suite</div>${d.proposals.map(decisionHtml).join('')}`;
  return html;
}

export async function loadRun(id: any) {
  if (state.runsLoading.has(id)) return;
  state.runsLoading.add(id);
  try {
    const res = await fetch(`/api/run/${id}`);
    const body = await res.json();
    state.runs.set(id, res.ok ? body : { error: res.status >= 500 ? 'Base du banc injoignable' : body.error || 'Exécution illisible' });
  } catch {
    state.runs.set(id, { error: 'Écran de suivi injoignable' });
  } finally {
    state.runsLoading.delete(id);
    render();
    refreshCard();
  }
}

/** Ligne Compte : compte, façon de connexion, adresse réduite, session obtenue ; vide sans compte. */
export function accountLine(a: any, name: string, account?: string | null) {
  const label = accountTag(name, a?.name ?? account);
  if (!label) return '';
  const parts = [label];
  if (a?.label) parts.push(`<span>${esc(a.label)}</span>`);
  if (a?.address) parts.push(`<span class="mono">${esc(a.address)}</span>`);
  else if (a?.masked) parts.push('<span class="faint">adresse masquée</span>');
  if (a?.address && a.masked) parts.push('<span class="faint">paramètres masqués</span>');
  const ss = a?.session;
  if (ss) parts.push(`<span>session ${ss.kept ? `gardée depuis ${time(ss.at)}` : `obtenue à ${time(ss.at)}${ss.renewed ? ', renouvelée' : ''}`}</span>`);
  return `<div class="block-title">Compte</div><div class="jr-facts acct-line">${parts.join('')}</div>`;
}

/** Filtre de sorte en tête de Parcours et de Direct : toutes, puis chaque sorte présente, avec son nombre. */
export function kindFilter(counts: Record<string, number>) {
  const cur = route().q.get('sorte') || '';
  const total = Object.values(counts).reduce((a, b) => a + b, 0);
  const kinds = [...KINDS.filter((k) => counts[k] !== undefined), ...Object.keys(counts).filter((k) => !KINDS.includes(k))];
  const btn = (k: string, label: string, n: number) => `<button type="button" data-sorte="${esc(k)}" aria-pressed="${cur === k}">${k ? kindGlyph(k) : ''}<span>${esc(label)}</span><span class="num faint">${n}</span></button>`;
  return `<span class="seg kinds" role="group" aria-label="Sorte">${btn('', 'Toutes sortes', total)}${kinds.map((k) => btn(k, kindName(k) === 'navigateur' ? 'Navigateur' : kindName(k), counts[k])).join('')}</span>`;
}

export const thread = createThread({ esc, dur, tag, short, onChange: () => render() });
export const live = createLive({
  esc,
  time,
  dur,
  tag,
  plural,
  thread,
  defects: (list: Defect[]) => defectsHtml(list, { esc, tag }),
  kindOf: (project, journey, http) => journeyKind(project, journey, http),
  agent: agentName,
  runDetail: (runId: number) => runDetailHtml(runId),
  trace: (runId: number, step: number | null) => traceLink(String(runId), null, step),
  onChange: () => render(),
});
