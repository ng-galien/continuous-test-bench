// Rubrique Retours sur le banc : retours des agents, envoi et suite donnée.
import { choice } from './ui.ts';
import { state, readName, refreshButtons, render } from './state.ts';
import { byId, nf, esc, tag, time, dur, empty } from './format.ts';
import { route, href } from './links.ts';
import { fbStatusOf, projCol, agentHtml, agentName, chosen } from './scope.ts';

const NATURES = ['lent', 'pénible', 'ambigu', 'manquant', 'utile'];

const FB_STATUS: Record<string, [string, string]> = { ouvert: ['ouvert', 'blue'], corrigé: ['corrigé', 'green'], 'non retenu': ['non retenu', ''] };
const FB_FILTERS: [string, string][] = [['ouvert', 'ouverts'], ['corrigé', 'corrigés'], ['non retenu', 'non retenus'], ['utile', 'utiles'], ['', 'tous']];

function feedbackChart(all: any[]) {
  const settled = all.filter((f) => f.nature !== 'utile');
  if (!settled.length) return '';
  const events: { t: number; open: number; fixed: number }[] = [];
  for (const f of settled) {
    events.push({ t: new Date(f.at).getTime(), open: 1, fixed: 0 });
    if (f.status === 'corrigé' && f.settled_at) events.push({ t: new Date(f.settled_at).getTime(), open: -1, fixed: 1 });
    else if (f.status === 'non retenu' && f.settled_at) events.push({ t: new Date(f.settled_at).getTime(), open: -1, fixed: 0 });
  }
  events.sort((a, b) => a.t - b.t);
  const now = Date.now();
  const t0 = events[0].t;
  const t1 = Math.max(now, t0 + 3600 * 1000);
  const width = Math.max(320, (byId('main').clientWidth || 900) - 26);
  const height = 190;
  const left = 34;
  const bottom = 22;
  const plotW = width - left - 8;
  const plotH = height - bottom - 10;
  let open = 0;
  let fixed = 0;
  const openPts: [number, number][] = [[t0, 0]];
  const fixedPts: [number, number][] = [[t0, 0]];
  let peak = 1;
  for (const e of events) {
    openPts.push([e.t, open]);
    fixedPts.push([e.t, fixed]);
    open += e.open;
    fixed += e.fixed;
    openPts.push([e.t, open]);
    fixedPts.push([e.t, fixed]);
    peak = Math.max(peak, open, fixed);
  }
  openPts.push([t1, open]);
  fixedPts.push([t1, fixed]);
  const top = Math.max(5, Math.ceil(peak / 5) * 5);
  const x = (t: number) => left + ((t - t0) / (t1 - t0)) * plotW;
  const y = (v: number) => 10 + plotH - (v / top) * plotH;
  let svg = '';
  for (let i = 0; i <= 5; i++) {
    const v = (top * i) / 5;
    svg += `<line class="grid" x1="${left}" x2="${width - 8}" y1="${y(v)}" y2="${y(v)}"/><text x="${left - 6}" y="${y(v) + 4}" text-anchor="end">${nf.format(v)}</text>`;
  }
  const days = t1 - t0 > 24 * 3600 * 1000;
  for (let i = 0; i <= 4; i++) {
    const t = t0 + ((t1 - t0) * i) / 4;
    const label = days ? new Date(t).toLocaleDateString('fr-FR', { day: 'numeric', month: 'short' }) : new Date(t).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' });
    svg += `<text x="${left + (plotW * i) / 4}" y="${height - 5}" text-anchor="${i === 0 ? 'start' : i === 4 ? 'end' : 'middle'}">${esc(label)}</text>`;
  }
  const path = (pts: [number, number][]) => pts.map(([t, v], i) => `${i ? 'L' : 'M'}${x(t).toFixed(1)} ${y(v).toFixed(1)}`).join(' ');
  svg += `<path d="${path(fixedPts)}" fill="none" stroke="var(--green)" stroke-width="2"/>`;
  svg += `<path d="${path(openPts)}" fill="none" stroke="var(--red)" stroke-width="2"/>`;
  svg += `<text x="${(width - 10).toFixed(1)}" y="${(y(open) - 6).toFixed(1)}" text-anchor="end" style="fill:var(--red)">${open}</text>`;
  svg += `<text x="${(width - 10).toFixed(1)}" y="${(y(fixed) - 6).toFixed(1)}" text-anchor="end" style="fill:var(--green)">${fixed}</text>`;
  const legend = `<div class="legend"><span><i style="background:var(--red)"></i>ouverts</span><span><i style="background:var(--green)"></i>corrigés, en cumul</span></div>`;
  return `<div class="chart"><svg viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" role="img" aria-label="Retours ouverts et corrigés dans le temps">${svg}</svg>${legend}</div>`;
}

function feedbackNewForm() {
  if (!state.open.has('fb-new')) return '';
  const d = state.fbNew;
  const name = readName();
  const busy = state.busy.has(-1);
  const err = state.formErrors.get(-1);
  const can = !busy && name.trim() && d.text.trim() && d.nature;
  return `<form class="form fb-form" autocomplete="off">
      <div class="field"><span class="field-label">Nature</span>${choice({ id: 'fb-new-nature', label: 'Nature', value: d.nature, options: [{ value: '', label: 'à choisir' }, ...NATURES.map((n) => ({ value: n, label: n }))], onPick: (v) => { state.fbNew.nature = v; refreshButtons(); } })}
        <label for="fb-new-by">Nom</label><input id="fb-new-by" name="by" data-name value="${esc(name)}" maxlength="120"></div>
      <div class="field"><label for="fb-new-text">Retour</label><textarea id="fb-new-text" data-fb-text maxlength="4000">${esc(d.text)}</textarea></div>
      <div class="actions"><button type="button" class="btn primary" data-fb-send ${can ? '' : 'disabled'}>Déposer</button>${err ? `<span class="form-error">${esc(err)}</span>` : ''}</div>
    </form>`;
}

function feedbackRow(f: any) {
  const status = fbStatusOf(f);
  const [label, color] = FB_STATUS[status] || [status, 'green'];
  const settle =
    status === 'corrigé'
      ? `<span class="mono" data-tip="${esc(f.fix_commit)}">${esc(String(f.fix_commit || '').slice(0, 7))}</span>`
      : '';
  const history = (f.history || []) as { at: string; by: string; status: string; commit: string | null; reason: string | null }[];
  const historyHtml = history.length
    ? `<div class="fb-history" aria-label="Suites">${history
        .map((h) => {
          const [l, c] = FB_STATUS[h.status] || [h.status, ''];
          return `<div class="fb-step"><span class="faint">suite</span>${tag(h.status === 'ouvert' ? 'rouvert' : l, h.status === 'ouvert' ? 'blue' : c)}${h.commit ? `<span class="mono" data-tip="${esc(h.commit)}">${esc(h.commit.slice(0, 7))}</span>` : ''}<span><span class="faint">consignée par</span> ${esc(h.by)}</span><span class="faint num">${time(h.at)}</span>${h.reason ? `<span class="fb-step-reason">${esc(h.reason)}</span>` : ''}</div>`;
        })
        .join('')}</div>`
    : '';
  const key = `fb-${f.id}`;
  const open = state.open.has(key) || (route().view === 'retours' && route().obj === String(f.id));
  let form = '';
  if (open && status !== 'utile') {
    const reason = state.fbReasons.get(f.id) || '';
    const name = readName();
    const busy = state.busy.has(f.id);
    const err = state.formErrors.get(f.id);
    form = `<form class="form fb-form fb-settle" autocomplete="off">
        <div class="field"><label for="fb-by-${f.id}">Nom</label><input id="fb-by-${f.id}" name="by" data-name value="${esc(name)}" maxlength="120"></div>
        ${status === 'ouvert' ? `<div class="field"><label for="fb-reason-${f.id}">Raison</label><textarea id="fb-reason-${f.id}" data-fb-reason="${f.id}" maxlength="4000">${esc(reason)}</textarea></div>` : '<div></div>'}
        <div class="actions">${
          status === 'ouvert'
            ? `<button type="button" class="btn" data-fb-settle="non retenu" data-id="${f.id}" ${!busy && name.trim() && reason.trim() ? '' : 'disabled'}>Non retenu</button>`
            : `<button type="button" class="btn" data-fb-settle="ouvert" data-id="${f.id}" ${!busy && name.trim() ? '' : 'disabled'}>Rouvrir</button>`
        }${err ? `<span class="form-error">${esc(err)}</span>` : ''}</div>
      </form>`;
  }
  return `<div class="feedback ${open ? 'open' : ''}" id="feedback-${f.id}"><div class="fb-head" role="button" tabindex="0" aria-expanded="${open}" data-go="${esc(href('retours', open ? '' : String(f.id)))}"><div class="row-time">${time(f.at)}</div>
    <div class="feedback-meta"><b class="num">Retour ${f.id}</b><span class="tag nature-${f.nature}">${esc(f.nature)}</span>${status === 'utile' ? '' : tag(label, color)}${settle}${projCol(f.project)}${agentHtml(f.agent)}${f.source === 'humain' ? tag('humain') : ''}${f.about ? `<span class="muted">${esc(f.about)}</span>` : ''}${f.delay_ms ? `<span class="faint num">${dur(f.delay_ms)}</span>` : ''}</div>
    <div class="feedback-text">${esc(f.text)}${historyHtml}</div></div>${form ? `<div class="fb-form-wrap">${form}</div>` : ''}</div>`;
}

export function viewRetours(s: any) {
  const all = s.feedback || [];
  const count = (st: string) => all.filter((f: any) => fbStatusOf(f) === st).length;
  const counts: Record<string, number> = { ouvert: count('ouvert'), corrigé: count('corrigé'), 'non retenu': count('non retenu'), utile: count('utile'), '': all.length };
  const agents = [...new Set(all.map((f: any) => f.agent))].sort();
  const list = all.filter(
    (f: any) => (!state.feedbackStatus || fbStatusOf(f) === state.feedbackStatus) && (!state.feedbackNature || f.nature === state.feedbackNature) && (!state.feedbackAgent || f.agent === state.feedbackAgent),
  );
  const figures = `<div class="figures">
    <div class="figure"><div class="figure-value num ${counts.ouvert ? 'red' : 'green'}">${counts.ouvert}</div><div class="figure-name">ouverts</div></div>
    <div class="figure"><div class="figure-value num">${counts['corrigé']}</div><div class="figure-name">corrigés</div></div>
    <div class="figure"><div class="figure-value num">${counts['non retenu']}</div><div class="figure-name">non retenus</div></div>
    <div class="figure"><div class="figure-value num">${counts.utile}</div><div class="figure-name">utiles</div></div>
  </div>`;
  const byNature = `<div class="table-wrap"><table><thead><tr><th class="sticky">Nature</th><th class="n">ouverts</th><th class="n">corrigés</th><th class="n">non retenus</th><th class="n">total</th></tr></thead><tbody>
    ${NATURES.map((n) => {
      const of = all.filter((f: any) => f.nature === n);
      const k = (st: string) => of.filter((f: any) => fbStatusOf(f) === st).length;
      const cell = (v: number, cls = '') => `<td class="n ${v ? cls : 'zero'}">${n === 'utile' && cls !== 'total' ? '' : v}</td>`;
      return `<tr><td class="sticky"><span class="tag nature-${n}">${n}</span></td>${cell(k('ouvert'), 'red-text')}${cell(k('corrigé'))}${cell(k('non retenu'))}<td class="n"><b>${of.length}</b></td></tr>`;
    }).join('')}
    </tbody></table></div>`;
  const matrix = agents.length
    ? `<div class="table-wrap"><table><thead><tr><th class="sticky">Agent</th>${NATURES.map((n) => `<th class="n">${n}</th>`).join('')}<th class="n">ouverts</th><th class="n">total</th></tr></thead><tbody>
      ${agents.map((a) => `<tr><td class="mono sticky">${agentHtml(a)}</td>${NATURES.map((n) => {
        const k = all.filter((f: any) => f.agent === a && f.nature === n).length;
        return `<td class="n ${k ? '' : 'zero'}">${k}</td>`;
      }).join('')}<td class="n ${all.some((f: any) => f.agent === a && fbStatusOf(f) === 'ouvert') ? 'red-text' : 'zero'}">${all.filter((f: any) => f.agent === a && fbStatusOf(f) === 'ouvert').length}</td><td class="n"><b>${all.filter((f: any) => f.agent === a).length}</b></td></tr>`).join('')}
      </tbody></table></div>`
    : '';
  const statusSeg = `<span class="seg" role="group" aria-label="État">${FB_FILTERS.map(([v, l]) => `<button type="button" data-fb-status="${v}" aria-pressed="${state.feedbackStatus === v}">${l} ${counts[v]}</button>`).join('')}</span>`;
  const natureSel = choice({
    id: 'fb-nature',
    label: 'Nature',
    value: state.feedbackNature,
    options: [{ value: '', label: 'toutes natures', count: all.length }, ...NATURES.map((n) => ({ value: n, label: n, count: all.filter((f: any) => f.nature === n).length }))],
    onPick: (v) => {
      state.feedbackNature = v;
      render();
    },
  });
  const sel = choice({
    id: 'fb-agent',
    label: 'Auteur',
    value: state.feedbackAgent,
    options: [{ value: '', label: 'tous auteurs', count: all.length }, ...agents.map((a: any) => ({ value: a, label: agentName(a), count: all.filter((f: any) => f.agent === a).length }))],
    onPick: (v) => {
      state.feedbackAgent = v;
      render();
    },
  });
  const rows = list.map(feedbackRow).join('');
  const newOpen = state.open.has('fb-new');
  return `<div class="view-head"><h1>Retours sur le banc</h1></div><div class="filters"><button type="button" class="btn" data-toggle="fb-new" aria-expanded="${newOpen}">Nouveau retour</button></div>
    ${feedbackNewForm() ? `<div class="list fb-new">${feedbackNewForm()}</div>` : ''}
    ${figures}
    <h2>Dans le temps</h2>${feedbackChart(all) || empty('Aucun retour à suivre', '')}
    <h2>Par nature</h2>${byNature}
    <h2>Retours</h2><div class="filters">${statusSeg}${natureSel}${sel}</div>${rows ? `<div class="list">${rows}</div>` : empty('Aucun retour', '')}
    ${matrix ? `<h2>Par auteur</h2>${matrix}` : ''}`;
}

export async function sendFeedback() {
  const d = state.fbNew;
  state.busy.add(-1);
  state.formErrors.delete(-1);
  render();
  try {
    const res = await fetch('/api/feedback', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ nature: d.nature, text: d.text.trim(), by: readName().trim(), project: chosen() || undefined }) });
    const body = await res.json();
    if (!res.ok) state.formErrors.set(-1, res.status >= 500 ? 'Base du banc injoignable : retour non enregistré.' : body.error || 'Retour refusé.');
    else {
      state.fbNew = { nature: '', text: '' };
      state.open.delete('fb-new');
      state.feedbackStatus = d.nature === 'utile' ? 'utile' : 'ouvert';
    }
  } catch {
    state.formErrors.set(-1, 'Écran de suivi injoignable : retour non transmis.');
  } finally {
    state.busy.delete(-1);
    state.rendered = '';
    render();
  }
}

export async function settleFeedback(id: number, status: string) {
  state.busy.add(id);
  state.formErrors.delete(id);
  render();
  try {
    const res = await fetch(`/api/feedback/${id}/follow-up`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ status, reason: (state.fbReasons.get(id) || '').trim(), by: readName().trim() }),
    });
    const body = await res.json();
    if (!res.ok) state.formErrors.set(id, res.status >= 500 ? 'Base du banc injoignable : suite non enregistrée.' : body.error || 'Suite refusée.');
    else {
      state.fbReasons.delete(id);
      state.open.delete(`fb-${id}`);
    }
  } catch {
    state.formErrors.set(id, 'Écran de suivi injoignable : suite non transmise.');
  } finally {
    state.busy.delete(id);
    state.rendered = '';
    render();
  }
}
