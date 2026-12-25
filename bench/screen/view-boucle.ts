// Rubrique Changements & rejeux : changements, rejeux, délais de réponse, propositions.
import { accountTag, baseName, kindGlyph } from './kind.ts';
import { state, readName, render } from './state.ts';
import { esc, PROPOSAL_STATUS, midName, tag, OUTCOME, outcomeTag, plural, runBad, dur, time, clean, svg, byId, quantile, nf, median, deviant, empty, okMark, MEASURE, KIND, info, KINDP } from './format.ts';
import { propHref, boucleOpen, href, goAttr, route } from './links.ts';
import { journeyKind, journeyAccount, inProject, recovery, short, projTag, agentHtml } from './scope.ts';
import { causeHtml, runDetailHtml, fnLink, loadRun, accountLine, groupHtml } from './components.ts';

/** Parcours propres d'un changement en bande : une cellule par parcours, son nom au survol. */
function cleanStrip(project: string, runs: any[]) {
  const clean = runs.filter((r) => r.outcome === 'clean' || r.outcome === null || r.outcome === 'interrupted');
  if (!clean.length) return '';
  return `<span class="strip sm" data-strip role="group" aria-label="parcours propres">${clean.map((r, i) => `<i class="${r.outcome ?? 'running'}" tabindex="${i ? -1 : 0}" data-card="run|${esc(r.project ?? project ?? '')}|${esc(r.journey)}|${r.run}"></i>`).join('')}</span>`;
}

const propTags = (props: any[]) => props.map((p: any) => `<a class="tag ${(PROPOSAL_STATUS[p.status] || [])[1] || ''}" href="${esc(propHref(String(p.proposal)))}">proposition ${p.proposal} ${(PROPOSAL_STATUS[p.status] || [p.status])[0]}</a>`).join('');

const otherRunProject = (project: string | undefined, changed: string) => project && project !== changed ? `<span class="proj">${esc(project)}</span>` : '';

/** Ligne alignée (1 parcours par ligne) d'un parcours en anomalie dans une carte de changement. */
function deviantRunLine(project: string, r: any, back = new Set<string>()) {
  const proj = r.project ?? project ?? '';
  return `<div class="ch-run-row" data-card="run|${esc(proj)}|${esc(r.journey)}|${r.run}">
    <span class="ch-run-main">${kindGlyph(journeyKind(proj, r.journey))}<span class="mono ch-run-name">${midName(baseName(r.journey))}</span>${journeyAccount(proj, r.journey)}${otherRunProject(r.project, project)}</span>
    <span class="ch-run-meta">${back.has(r.journey) ? tag(OUTCOME[r.outcome][0]) : outcomeTag(r.outcome)}${r.groups ? `<span class="faint nowrap">${plural(r.groups, 'groupe', 'groupes')}</span>` : ''}${propTags(r.proposals)}</span>
  </div>`;
}

/** Compteurs ventilés d'un changement : propres, écarts, pas impossibles, erreurs. */
function changeSummaryTags(runs: any[], rec: ReturnType<typeof recovery>) {
  if (!runs.length) return '<span class="faint">Aucun rejeu</span>';
  const clean = runs.filter((r) => r.outcome === 'clean').length;
  const devs = runs.filter((r) => r.outcome === 'deviations').length;
  const failed = runs.filter((r) => r.outcome === 'failed').length;
  const errs = runs.filter((r) => r.outcome === 'error').length;
  const parts: string[] = [];
  if (clean) parts.push(`<span class="ch-stat ok"><span class="dot ok"></span>${plural(clean, 'conforme', 'conformes')}</span>`);
  if (devs) parts.push(tag(plural(devs, 'écart', 'écarts'), rec.all ? '' : 'amber'));
  if (failed) parts.push(tag(plural(failed, 'échec', 'échecs'), rec.all ? '' : 'red'));
  if (errs) parts.push(tag(plural(errs, 'erreur', 'erreurs'), rec.all ? '' : 'red'));
  if (!parts.length) return tag(runs.some((r) => !r.outcome) ? 'rejeu en cours' : 'interrompu', runs.some((r) => !r.outcome) ? 'blue' : '');
  return `<span class="ch-stats">${parts.join('')}</span>`;
}

/** Erreur commune à tous les rejeux en écart d'un changement, dite une fois. */
function sharedError(runs: any[]) {
  const bad = runs.filter((r) => runBad(r.outcome));
  const first = bad[0]?.error;
  return bad.length > 1 && first && bad.every((r) => r.error === first) ? String(first) : '';
}

function changeRow(c: any) {
  const key = `changement-${c.id}`;
  const open = boucleOpen(key) || state.open.has(key);
  const showAllKey = `ch-all-${c.id}`;
  const showCleanKey = `ch-clean-${c.id}`;
  const showAll = open || state.open.has(showAllKey);
  const first = c.files[0] ? inProject(c.project, c.files[0].path) : '';
  const more = c.files.length > 1 ? ` (+${plural(c.files.length - 1, 'fichier', 'fichiers')})` : '';
  const side = [];
  const rec = recovery(c);
  if (c.appDown && !rec.all) side.push(tag('application en panne', 'red'));
  if (!c.responded) side.push(tag('rejeu en cours', 'blue'));
  else if (c.interrupted) side.push(tag('interrompu'));
  else {
    side.push(changeSummaryTags(c.runs, rec));
    side.push(`<span class="num faint">${dur(c.delayMs)}</span>`);
  }
  const severity = (o: string) => (o === 'error' ? 0 : o === 'failed' ? 1 : 2);
  const badRuns = c.runs
    .filter((r: any) => runBad(r.outcome))
    .sort((a: any, b: any) => severity(a.outcome) - severity(b.outcome) || a.journey.localeCompare(b.journey));
  const cleanRuns = c.runs.filter((r: any) => r.outcome === 'clean');
  const lines: string[] = [];
  if (first) {
    lines.push(`<div class="ch-trigger"><span class="faint">Déclencheur : modification de</span> <span class="mono">${esc(first)}</span>${more ? `<span class="faint">${esc(more)}</span>` : ''}${c.uncovered.length ? ` <a class="ch-uncov" href="${esc(href('couverture'))}">${plural(c.uncovered.length, 'fonction modifiée non couverte', 'fonctions modifiées non couvertes')}</a>` : ''}</div>`);
  } else if (c.uncovered.length) {
    lines.push(`<div class="ch-trigger"><a class="ch-uncov" href="${esc(href('couverture'))}">${plural(c.uncovered.length, 'fonction modifiée non couverte', 'fonctions modifiées non couvertes')}</a></div>`);
  }
  if (badRuns.length) {
    const visible = showAll ? badRuns : badRuns.slice(0, 4);
    const hidden = badRuns.length - visible.length;
    const moreBtn = hidden > 0
      ? `<button type="button" class="ch-more-btn" data-toggle="${showAllKey}">Afficher les ${hidden} autres parcours en anomalie…</button>`
      : !open && badRuns.length > 4
        ? `<button type="button" class="ch-more-btn" data-toggle="${showAllKey}">Réduire la liste</button>`
        : '';
    lines.push(`<div class="ch-runs-list">${visible.map((r: any) => deviantRunLine(c.project, r, rec.journeys)).join('')}${moreBtn}</div>`);
  }
  if (cleanRuns.length && open) {
    const cleanOpen = state.open.has(showCleanKey);
    lines.push(
      `<div class="ch-clean-wrap"><button type="button" class="ch-more-btn" data-toggle="${showCleanKey}">${cleanOpen ? 'Masquer' : 'Afficher'} les ${plural(cleanRuns.length, 'parcours propre', 'parcours propres')}</button>${cleanOpen ? `<div class="ch-clean-list">${cleanRuns.map((r: any) => `<span class="ch-clean-item mono" data-card="run|${esc(r.project ?? c.project ?? '')}|${esc(r.journey)}|${r.run}"><span class="dot ok"></span>${esc(baseName(r.journey))}</span>`).join('')}</div>` : ''}</div>`,
    );
  }
  if (c.appDown?.cause) lines.push(causeHtml(c.appDown.cause));
  let body = '';
  if (open) {
    body += `<div class="block-title">Fichiers modifiés</div><ul class="plain-list">${c.files.map((f: any) => `<li class="file">${esc(f.path)} ${f.functions?.length ? `<span class="fn">${esc(f.functions.join(', '))}</span>` : ''} <span class="faint">${f.lines?.length ? `lignes ${esc(f.lines.join(', '))}` : 'aucune ligne'}</span></li>`).join('')}</ul>`;
    if (c.includes?.length) body += `<div class="block-title">Reprend les changements</div><div>${esc(c.includes.join(', '))}</div>`;
    if (c.interrupted) body += `<div class="block-title">Interruption</div><div>${esc(c.interrupted)}</div>`;
    const common = sharedError(c.runs);
    if (c.appDown && (c.appDown.cause || !common)) body += `<div class="block-title">Application en panne</div>${c.appDown.cause ? causeHtml(c.appDown.cause) : '<div class="muted">aucune cause lue</div>'}`;
    if (c.responded) body += `<div class="block-title">Réponse</div><div>${time(c.responseAt)}, ${dur(c.delayMs)} après la détection${c.notReplayed.length ? `<span class="muted">, non rejoués : ${esc(c.notReplayed.join(', '))}</span>` : ''}</div>`;
    if (common) body += `<div class="block-title">Cause commune<span class="faint">${plural(c.runs.filter((r: any) => runBad(r.outcome)).length, 'rejeu', 'rejeux')}</span></div><div class="warn">${esc(clean(common))}</div>`;
    for (const r of badRuns.filter((r: any) => !(common && r.error === common))) {
      body += `<h3 style="margin-top:16px" class="run-chip">${kindGlyph(journeyKind(r.project ?? c.project, r.journey))}<span class="mono">${esc(baseName(r.journey))}</span>${journeyAccount(r.project ?? c.project, r.journey)}${otherRunProject(r.project, c.project)}<span class="faint">exécution ${r.run}</span>${outcomeTag(r.outcome)}</h3>`;
      body += r.outcome === null ? '<div class="loading">rejeu en cours</div>' : runDetailHtml(r.run);
    }
    if (c.uncovered.length) body += `<div class="block-title">Code modifié non couvert</div><ul class="plain-list">${c.uncovered.map((u: any) => `<li class="blame">${fnLink(u)} <span class="faint">lignes ${esc(u.lines.join(', '))}</span></li>`).join('')}</ul>`;
    if (c.unlinked.length) body += `<div class="block-title">Fichiers reliés à aucun parcours</div><ul class="plain-list">${c.unlinked.map((u: any) => `<li><span class="file">${esc(short(u.file))}</span> <span class="faint">${esc(u.reason)}</span></li>`).join('')}</ul>`;
  }
  return `<div class="row ${open ? 'open' : ''}" id="${key}">
    <div class="row-head" role="button" tabindex="0" aria-expanded="${open}" ${goAttr('boucle', key)}>
      <span class="row-time">${time(c.at)}</span>
      <span class="row-title" data-card="change|${c.id}">${svg('change')}<strong>Changement #${c.id}</strong>${projTag(c.project)}${c.origin === 'startup' ? tag('au démarrage') : ''}${c.includes?.length ? `<span class="faint">reprend ${esc(c.includes.join(', '))}</span>` : ''}</span>
      <span class="row-side">${side.join('')}</span>
      ${lines.length ? `<span class="row-lines">${lines.join('')}</span>` : ''}
    </div>
    ${open ? `<div class="row-body">${body}</div>` : ''}
  </div>`;
}

function replayRow(r: any) {
  const key = `rejeu-${r.id}`;
  const open = boucleOpen(key) || state.open.has(key);
  return `<div class="row ${open ? 'open' : ''}" id="${key}">
    <div class="row-head" role="button" tabindex="0" aria-expanded="${open}" ${goAttr('boucle', key)}>
      <span class="row-time">${time(r.at)}</span>
      <span class="row-title">${kindGlyph(journeyKind(r.project, r.journey))}<strong class="mono">${esc(baseName(r.journey))}</strong>${journeyAccount(r.project, r.journey)}${projTag(r.project)}<span class="faint">demandé</span>${r.by ? `<span class="faint">${agentHtml(r.by)}</span>` : ''}</span>
      <span class="row-side">${outcomeTag(r.outcome)}${r.finishedAt ? `<span class="num faint">${dur(new Date(r.finishedAt).getTime() - new Date(r.at).getTime())}</span>` : ''}</span>
      ${r.outcome === 'deviations' || r.error || r.proposals.length ? `<span class="row-lines">${r.outcome === 'deviations' ? `<span class="faint">${plural(r.deviations, 'écart', 'écarts')}</span>` : ''}${r.error ? `<span class="warn">${esc(clean(r.error))}</span>` : ''}${r.proposals.length ? `<span class="runs">${propTags(r.proposals)}</span>` : ''}</span>` : ''}
    </div>
    ${open ? `<div class="row-body"><h3 class="run-chip"><span>Exécution ${r.id}</span></h3>${r.outcome === null ? '<div class="loading">rejeu en cours</div>' : runDetailHtml(r.id)}</div>` : ''}
  </div>`;
}

/** Délais de réponse : nuage des réponses par changement, avec la médiane. */
function delaysChart(all: any[], med: number | null) {
  const width = Math.max(320, (byId('main').clientWidth || 900) - 26 - 48);
  const height = 180;
  const left = 46;
  const top = 20;
  const bottom = 22;
  const cap = Math.max(quantile(all.map((d: any) => d.delayMs), 0.95) * 1.4, 5000);
  const maxV = Math.min(Math.max(...all.map((d: any) => d.delayMs), 1000), cap);
  const niceMax = Math.ceil(maxV / 1000 / 5) * 5 * 1000 || 5000;
  const plotW = width - left - 10;
  const plotH = height - bottom - top;
  const t0 = new Date(all[0].at).getTime();
  const t1 = Math.max(new Date(all[all.length - 1].at).getTime(), t0 + 60000);
  const x = (t: any) => left + ((new Date(t).getTime() - t0) / (t1 - t0)) * plotW;
  const y = (v: any) => top + plotH - (Math.min(v, niceMax) / niceMax) * plotH;
  let svg = '';
  for (let i = 0; i <= 5; i++) {
    const v = (niceMax * i) / 5;
    svg += `<line class="grid" x1="${left}" x2="${width - 10}" y1="${y(v)}" y2="${y(v)}"/><text x="${left - 6}" y="${y(v) + 4}" text-anchor="end">${nf.format(v / 1000)} s</text>`;
  }
  const tickLabel = (t: number) => time(t).slice(0, -3) || time(t);
  const sampleW = Math.max(tickLabel(t0).length, tickLabel(t1).length) * 6.5 + 18;
  const steps = Math.max(1, Math.min(4, Math.floor(plotW / Math.max(84, sampleW))));
  for (let i = 0; i <= steps; i++) {
    const t = t0 + ((t1 - t0) * i) / steps;
    svg += `<text x="${left + (plotW * i) / steps}" y="${height - 5}" text-anchor="${i === 0 ? 'start' : i === steps ? 'end' : 'middle'}">${esc(tickLabel(t))}</text>`;
  }
  const pts = all.map((d: any) => ({ px: x(d.at), py: y(d.delayMs) }));
  if (med !== null) {
    const ym = y(med);
    const label = `médiane ${dur(med)}`;
    const lw = label.length * 6.4 + 10;
    const collides = (lx: number, ly: number, align: 'start' | 'end') => {
      const x0 = align === 'end' ? lx - lw : lx;
      const x1 = align === 'end' ? lx + 4 : lx + lw;
      return pts.some((p) => p.px >= x0 - 6 && p.px <= x1 + 6 && p.py >= ly - 12 && p.py <= ly + 6);
    };
    const rightY = Math.max(top + 11, ym - 6);
    let lx = width - 10;
    let ly = rightY;
    let anchor: 'start' | 'end' = 'end';
    if (collides(lx, ly, 'end')) {
      if (!collides(left + 6, rightY, 'start')) {
        lx = left + 6;
        anchor = 'start';
      } else {
        lx = width - 10;
        ly = 12;
        anchor = 'end';
      }
    }
    svg += `<line x1="${left}" x2="${width - 10}" y1="${ym}" y2="${ym}" stroke="var(--blue)" stroke-dasharray="5 4" stroke-width="1"/><text class="halo" x="${lx}" y="${ly}" text-anchor="${anchor}" style="fill:var(--blue)">${label}</text>`;
  }
  for (const d of all) {
    const link = `data-go="${esc(href('boucle', `changement-${d.change}`))}"`;
    if (d.delayMs > niceMax) {
      const xx = x(d.at);
      svg += `<path data-card="point|${d.change}" ${link} class="pt" d="M${(xx - 5).toFixed(1)} ${y(niceMax) + 7} L${xx.toFixed(1)} ${y(niceMax) - 1} L${(xx + 5).toFixed(1)} ${y(niceMax) + 7} Z" fill="var(--red)"></path><text x="${(xx + 8).toFixed(1)}" y="${y(niceMax) + 7}" style="fill:var(--red)">${dur(d.delayMs)}</text>`;
      continue;
    }
    if (d.appDown) {
      const xx = x(d.at);
      const yy = y(d.delayMs);
      svg += `<rect data-card="point|${d.change}" ${link} class="pt" x="${(xx - 4.5).toFixed(1)}" y="${(yy - 4.5).toFixed(1)}" width="9" height="9" fill="var(--surface)" stroke="var(--red)" stroke-width="1.8"></rect>`;
      continue;
    }
    const color = d.interrupted ? 'var(--slate-mark)' : d.deviations ? 'var(--red)' : 'var(--green)';
    svg += `<circle data-card="point|${d.change}" ${link} class="pt" cx="${x(d.at).toFixed(1)}" cy="${y(d.delayMs).toFixed(1)}" r="${d.interrupted ? 3 : 4}" fill="${d.interrupted ? 'var(--surface)' : color}" stroke="${color}" stroke-width="1.5"></circle>`;
  }
  const legend = `<div class="legend"><span><i style="background:var(--green)"></i>propre</span><span><i style="background:var(--red)"></i>écart</span><span><i style="border:1.5px solid var(--slate-mark);background:var(--surface)"></i>interrompu</span>${all.some((d: any) => d.appDown) ? '<span><i style="border:1.8px solid var(--red);background:var(--surface);border-radius:0"></i>application en panne</span>' : ''}${all.some((d: any) => d.delayMs > niceMax) ? '<span><i style="background:var(--red);clip-path:polygon(50% 0,100% 100%,0 100%)"></i>hors échelle</span>' : ''}</div>`;
  return `<div class="chart delays"><svg viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" role="img" aria-label="Délai de réponse par changement de code">${svg}</svg>${legend}</div>`;
}

const LOOP_TYPES: [string, string][] = [['changements', 'Changements'], ['rejeux', 'Rejeux'], ['propositions', 'Propositions']];

/** Exécution nommée par l'adresse boucle/rejeu-<id> : un rejeu demandé, sinon le changement qui la porte. */
function resolveRunAddress(loop: any[]): number | null {
  const m = /^rejeu-(\d+)$/.exec(route().obj);
  if (!m) return null;
  const id = Number(m[1]);
  const r = route();
  if (loop.some((x: any) => x.type === 'replay' && x.id === id)) {
    if (r.q.get('type') !== 'rejeux') {
      r.q.set('type', 'rejeux');
      history.replaceState(null, '', href('boucle', r.obj, r.project, r.q.toString()));
    }
    const at = loop.filter((x: any) => x.type === 'replay').findIndex((x: any) => x.id === id);
    if (at >= state.loopLimit) state.loopLimit = at + 1;
    return null;
  }
  const changes = loop.filter((x: any) => x.type === 'change');
  const at = changes.findIndex((x: any) => x.runs.some((y: any) => y.run === id));
  if (at >= 0) {
    r.q.delete('type');
    history.replaceState(null, '', href('boucle', `changement-${changes[at].id}`, r.project, r.q.toString()));
    if (at >= state.loopLimit) state.loopLimit = at + 1;
    return null;
  }
  return id;
}

/** Ligne d'une exécution hors du fil de Boucle, lue par son détail. */
function lostRunRow(id: number) {
  const d = state.runs.get(id);
  if (!d) {
    loadRun(id);
    return '<div class="loading">chargement</div>';
  }
  if (d.error) return `<div class="warn">${esc(d.error)}</div>`;
  const x = d.run;
  return replayRow({ id, project: route().project || null, at: x.startedAt, journey: x.journey, by: x.by, outcome: x.outcome, error: x.error, deviations: d.groups.reduce((n: number, g: any) => n + g.ids.length, 0), finishedAt: x.finishedAt, proposals: [] });
}

export function viewBoucle(s: any) {
  const lost = resolveRunAddress(s.loop || []);
  const loop = s.loop || [];
  const all = s.delays || [];
  const ok = all.filter((d: any) => !d.interrupted);
  const vals = ok.map((d: any) => d.delayMs);
  const med = median(vals);
  const q = route().q;
  const type = LOOP_TYPES.some(([k]) => k === q.get('type')) ? q.get('type')! : 'changements';
  const changes = loop.filter((x: any) => x.type === 'change');
  const replays = loop.filter((x: any) => x.type === 'replay');
  const devJ = (s.journeys || []).filter((j: any) => deviant(j.lastRun?.outcome)).length;
  const figures = `<div class="figures tight">
    <div class="figure"><div class="figure-value num">${s.changeCount ?? changes.length}</div><div class="figure-name">changements</div></div>
    <div class="figure"><div class="figure-value num">${vals.length ? dur(vals[vals.length - 1]) : '—'}</div><div class="figure-name">dernière réponse</div></div>
    <div class="figure"><div class="figure-value num">${med === null ? '—' : dur(med)}</div><div class="figure-name">réponse médiane</div></div>
    <div class="figure"><div class="figure-value num">${vals.length ? dur(quantile(vals, 0.9)) : '—'}</div><div class="figure-name">9 sur 10 sous</div></div>
    <div class="figure"><div class="figure-value num">${vals.length ? dur(Math.max(...vals)) : '—'}</div><div class="figure-name">la plus longue</div></div>
    <a class="figure" href="${esc(href('parcours', '', null, 'voir=ecart'))}"><div class="figure-value num ${devJ ? 'red' : ''}">${devJ}</div><div class="figure-name">parcours en écart</div></a>
  </div>`;
  const chart = all.length ? delaysChart(all, med) : '';
  const counts: Record<string, number> = { changements: changes.length, rejeux: replays.length, propositions: (s.pending || []).length };
  /* Un seul compte de changements à l'écran : le chiffre exact ; le filtre ne compte que les propositions en attente. */
  const seg = `<span class="seg" role="group" aria-label="Fil">${LOOP_TYPES.map(([k, l]) => `<button type="button" data-loop-type="${k}" aria-pressed="${type === k}">${l}${k === 'propositions' && counts[k] ? `<span class="num faint">${counts[k]}</span>` : ''}</button>`).join('')}</span>`;
  let list = '';
  if (type === 'propositions') {
    list = viewPropositions(s);
  } else {
    const items = type === 'rejeux' ? replays : changes;
    const rows = (lost ? lostRunRow(lost) : '') + items.slice(0, state.loopLimit).map((x: any) => (x.type === 'change' ? changeRow(x) : replayRow(x))).join('');
    list = rows
      ? `<div class="list">${rows}</div>${items.length > state.loopLimit ? `<div class="more-row"><button type="button" class="btn" data-more>${Math.min(40, items.length - state.loopLimit)} plus anciens</button></div>` : ''}`
      : empty(type === 'rejeux' ? 'Aucun rejeu demandé' : 'Aucun changement');
  }
  return `<div class="view-head"><h1>Changements & rejeux</h1><span class="faint">Historique des modifications de code détectées et des rejeux déclenchés</span></div><div class="filters">${seg}</div>${type === 'changements' ? figures + chart : ''}${list}`;
}

function stepHtml(p: any, st: any) {
  const key = `step-${p.id}-${st.step}`;
  const open = state.open.has(key);
  const breaches = Array.isArray(st.invariants) ? st.invariants : [];
  const inv = breaches.length ? tag(plural(breaches.length, 'invariant enfreint', 'invariants enfreints'), 'red') : okMark('invariants respectés');
  return `<div class="step">
    <div class="step-head" role="button" tabindex="0" aria-expanded="${open}" data-toggle="${key}">
      <span class="step-n">${st.step}</span><span>${esc(st.action)}</span>
      <span class="row-side">${st.ignoredAtReplay.length ? `<span class="faint">${plural(st.ignoredAtReplay.length, 'valeur ignorée', 'valeurs ignorées')}</span>` : ''}${inv}<span class="num faint">${dur(st.durationMs)}</span></span>
      <span class="step-url">${esc(st.url)}</span>
    </div>
    ${open ? `<div class="step-body">
      ${breaches.length ? `<div class="block-title">Invariants enfreints</div><ul class="plain-list">${breaches.map((b: any) => `<li class="warn">${esc(MEASURE[b.measure] || b.measure)} ${esc(KIND[b.kind] || b.kind)} : ${esc(JSON.stringify(b.observed))}</li>`).join('')}</ul>` : ''}
      ${st.ignoredAtReplay.length ? `<div class="block-title">Ignoré au rejeu ${info('Valeur remplacée avant comparaison, ou ligne écartée par une règle.')}</div><ul class="plain-list">${st.ignoredAtReplay.map((i: any) => `<li class="ignored">${esc(MEASURE[i.measure] || i.measure)} « ${esc(i.value.trim())} » ${i.leftOut ? 'écartée de la comparaison' : `comparé comme « ${esc(i.asCompared.trim())} »`} <span class="faint">${esc(i.rules.join(', '))}</span></li>`).join('')}</ul>` : ''}
      <div class="block-title">Réseau</div><ul class="plain-list">${st.network.length ? st.network.map((n: any) => `<li class="ignored">${esc(n)}</li>`).join('') : '<li class="faint">aucune requête</li>'}</ul>
      <div class="block-title">Console</div><div>${st.console.length ? st.console.map((c: any) => `<div class="warn">${esc(c)}</div>`).join('') : '<span class="faint">aucune erreur</span>'}</div>
      <div class="block-title">Arbre d'accessibilité<span class="faint">hauteur ${st.pageHeight} px, trace ${esc(st.traceId)}</span></div><pre class="aria">${esc(st.aria.join('\n'))}</pre>
    </div>` : ''}
  </div>`;
}

function proposalCard(p: any) {
  const draft = state.drafts.get(p.id) || { reason: '' };
  const name = readName();
  const err = state.formErrors.get(p.id);
  const busy = state.busy.has(p.id);
  const stale = p.comparedTo && p.comparedTo.reference !== p.comparedTo.active;
  const canAct = !busy && name.trim() && draft.reason.trim();
  const selfName = name.trim() && name.trim() === p.proposedBy.trim();
  const vars = Object.entries(p.variables || {});
  return `<article class="proposal" id="proposal-${p.id}">
    <div class="proposal-head">${kindGlyph(journeyKind(p.project, p.journey))}<h3 class="mono">${esc(baseName(p.journey))}</h3>${p.account?.name ? accountTag(p.journey, p.account.name) : journeyAccount(p.project, p.journey)}${projTag(p.project)}<span class="faint">proposition ${p.id}</span>${tag(KINDP[p.kind] || p.kind)}
      <span class="muted">${agentHtml(p.proposedBy)} à ${time(p.createdAt)}</span>${p.run ? `<span class="muted">exécution ${p.run}</span>` : ''}</div>
    ${p.account?.name ? `<div class="proposal-section">${accountLine(p.account, p.journey)}</div>` : ''}
    <div class="proposal-section"><div class="block-title">Raison du proposant</div><div class="reason">${esc(p.reason)}</div>
      ${vars.length ? `<div class="block-title">Variables de l'exécution</div><div class="ignored">${vars.map(([k, v]) => `\${${esc(k)}} = ${esc(v)}`).join(', ')}</div>` : ''}
      ${p.comparedTo ? `<div class="block-title">Référence comparée</div><div>${stale ? `<span class="warn">référence ${p.comparedTo.reference}, remplacée depuis par la référence ${p.comparedTo.active}</span>` : `référence ${p.comparedTo.reference}, active`}</div>` : ''}
    </div>
    ${p.kind === 'replacement' ? `<div class="proposal-section"><div class="block-title">${plural(p.groups.length, "groupe d'écarts", "groupes d'écarts")}<span>${plural(p.groups.reduce((n: any, g: any) => n + g.ids.length, 0), 'écart', 'écarts')}</span></div>${p.groups.map((g: any) => groupHtml(g, g.explanation, p.run ? Number(p.run) : undefined)).join('')}</div>` : ''}
    <div class="proposal-section"><div class="block-title">${p.kind === 'reference' ? 'Pas enregistrés' : 'Pas observés, futurs pas de référence'}<span>${plural(p.steps.length, 'pas', 'pas')}</span></div>
      <div class="steps">${p.steps.map((st: any) => stepHtml(p, st)).join('')}</div></div>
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

function viewPropositions(s: any) {
  const pending = s.pending || [];
  const decisions = s.decisions || [];
  const list = pending.length ? pending.map(proposalCard).join('') : empty('Aucune proposition en attente');
  const table = decisions.length
    ? `<div class="table-wrap"><table class="stack"><thead><tr><th class="tight">Date</th><th class="tight">Proposition</th><th class="tight">Parcours</th><th class="tight">Décision</th><th>Proposant</th><th>Par</th><th>Raison</th></tr></thead><tbody>
      ${decisions.map((d: any) => `<tr><td class="time lead">${time(d.at)}</td><td class="tight lead"><b class="num">Proposition ${d.proposal_id}</b> <span class="faint">${esc(KINDP[d.kind])}</span></td><td class="mono tight lead">${kindGlyph(journeyKind(d.project, d.journey_name))} ${esc(baseName(d.journey_name))} ${journeyAccount(d.project, d.journey_name)} ${projTag(d.project)}</td><td class="tight lead">${d.decision === 'validated' ? tag('validée', 'green') : tag('refusée')}</td><td class="mono" data-label="Proposant">${agentHtml(d.proposed_by)}</td><td data-label="Par">${agentHtml(d.validated_by)}</td><td class="full"><div class="clamp" data-tip="${esc(d.reason)}">${esc(d.reason)}</div></td></tr>`).join('')}
      </tbody></table></div>`
    : empty('Aucune décision', '');
  const flash = state.flash ? `<div class="decision flash"><span class="dot ok"></span><strong>${esc(state.flash)}</strong></div>` : '';
  return `${flash}${list}<h2>Décisions</h2>${table}`;
}

export async function decide(id: any, decision: any) {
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
    if (!res.ok) state.formErrors.set(id, res.status >= 500 ? 'Base du banc injoignable : décision non enregistrée.' : body.error || 'Décision refusée.');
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
