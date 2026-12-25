// Bandeau d'état : banc, base, instances, rejeux en cours.
import { baseName } from './kind.ts';
import { state } from './state.ts';
import { time, esc, byId, initials, plural } from './format.ts';
import { href } from './links.ts';
import { scoped, liveStatus, probeState, BASE, projectsOf, chosen, FEMININE } from './scope.ts';
import { simulated, SIMULATED } from './outage.ts';
import { currentRuns } from './components.ts';

function renderLive(ls: any) {
  const ok = !ls.stale;
  const text = ok ? 'direct' : ls.reason;
  const sub = ls.dataAt ? `données de ${time(ls.dataAt)}` : '';
  const dot = `<span class="dot ${ok ? 'ok pulse' : 'bad'}" data-tip="${esc(`${text}${sub ? `, ${sub}` : ''}`)}"></span>`;
  byId('live').innerHTML = `${dot}<span class="live-text"><b class="${ok ? '' : 'bad'}">${esc(text)}</b><span>${esc(sub)}</span></span>`;
  byId('topbar-live').innerHTML = `${dot}<span>${esc(ok ? 'direct' : ls.reason)}</span>`;
}

/** Bandeau d'état supérieur : application supervisée, exécution en cours, dernière détection. */
export function renderBand() {
  const s = scoped(state.snap);
  const band = byId('band');
  const ls = liveStatus();
  renderLive(ls);
  if (!s) {
    band.innerHTML = '';
    return;
  }
  const b = s.bench || {};
  const stale = ls.stale;
  const benchState = probeState(ls.probes.bench) || 'inconnu';
  const benchOk = benchState === 'en marche';
  const baseOk = ls.base === 'en marche';
  const dc = (ok: any, extra = 'ok') => (stale ? 'hollow' : ok ? extra : 'bad');
  const items: string[] = [];

  if (!benchOk || !baseOk) {
    const benchValue = !benchOk ? `Banc ${benchState}` : BASE[ls.base] || `Base ${ls.base}`;
    items.push(
      `<span class="bd-item bd-bench bad" data-tip="${esc(['banc', benchState, b.phase, b.phase_since ? `depuis ${time(b.phase_since)}` : ''].filter(Boolean).join(', '))}"><span class="dot ${dc(false)}"></span><b>${esc(benchValue)}</b></span>`,
    );
  }

  // Un seul projet montré : son application en toutes lettres, avec le bouton qui l'ouvre. Plusieurs : une pastille et
  // un nom par application, qui passent à la ligne dans la largeur ; l'état en toutes lettres pour celles qui ne répondent pas.
  const apps = projectsOf(state.snap)
    .filter((p) => !chosen() || p.name === chosen())
    .map((p, _i, shown) => {
      const st = probeState(ls.probes.apps?.[p.name]) || 'inconnue';
      const online = st === 'en marche';
      const label = online ? 'en ligne' : (FEMININE[st] || st);
      const one = shown.length === 1;
      const inst = `<a class="bd-inst ${online ? '' : 'bad'} ${one ? 'one' : 'many'}" tabindex="-1" href="${esc(href('synthese', '', p.name))}" data-card="projet|${esc(p.name)}"${one ? '' : ` aria-label="${esc(`${p.label || p.name}, ${label}`)}"`}><span class="dot ${dc(online)}"></span>${one ? '<span class="bd-inst-label">Application</span>' : ''}<span class="bd-inst-name ${p.label ? '' : 'mono'}">${esc(p.label || p.name)}</span><span class="bd-inst-init mono">${esc(initials(p.name))}</span>${one || !online ? `<span class="bd-inst-state">${esc(label)}</span>` : ''}</a>`;
      if (!one) return inst;
      return `${inst}${p.url ? `<a class="bd-open" href="${esc(p.url + (p.home || ''))}" target="_blank" rel="noopener" aria-label="Ouvrir ${esc(p.name)}" data-tip="Ouvrir l'application"><svg viewBox="0 0 20 20" aria-hidden="true"><path d="M11 4h5v5M16 4l-7 7M14 11.5V15a1.5 1.5 0 0 1-1.5 1.5H5A1.5 1.5 0 0 1 3.5 15V7.500A1.5 1.5 0 0 1 5 6h3.500"/></svg><span>Ouvrir</span></a>` : ''}`;
    });
  if (apps.length) items.push(`<span class="bd-item bd-insts">${apps.join('')}</span>`);

  const known = benchOk && baseOk && !stale;
  const runs = known ? currentRuns(s) : [];
  if (!known) items.push(`<span class="bd-item bd-run stale"><span class="dot hollow"></span>État des rejeux inconnu</span>`);
  else if (runs.length) {
    const r = runs[0];
    const total = r.steps || 0;
    const list = runs.map((x: any) => `${x.project ? `${x.project} ` : ''}${x.journey}, pas ${x.step}${x.steps ? ` sur ${x.steps}` : ''}`).join(' ; ');
    const bar = total && runs.length === 1 ? `<span class="stepbar">${Array.from({ length: total }, (_, i) => `<i class="${i + 1 < r.step ? 'done' : i + 1 === r.step ? 'now' : ''}"></i>`).join('')}</span>` : '';
    const text =
      runs.length > 1
        ? `<b>Rejeux en cours : ${runs.length}</b>`
        : `<b>Rejeu en cours</b><span class="num bd-step">${r.step}${total ? `/${total}` : ''}</span><span class="mono bd-run-name">${esc(baseName(r.journey))}</span>`;
    items.push(`<a class="bd-item bd-run run" href="${esc(href('direct', runs.length === 1 ? runs[0].key : ''))}" aria-label="${esc(list)}"><span class="dot busy pulse"></span>${text}${bar}</a>`);
  } else items.push(`<span class="bd-item bd-run faint"><span class="dot"></span>Au repos</span>`);

  const lc = s.lastChange;
  if (lc) {
    const fileCount = (lc.files || []).length;
    const filesInfo = fileCount ? ` (${plural(fileCount, 'fichier', 'fichiers')})` : '';
    const atShort = time(lc.at).slice(0, 5) || time(lc.at);
    items.push(
      `<a class="bd-item bd-change ${stale ? 'stale' : ''}" href="${esc(href('boucle', `changement-${lc.id}`, lc.project && chosen() ? lc.project : null))}" data-card="change|${lc.id}"><span class="dot ${stale ? 'hollow' : !lc.responded ? 'busy pulse' : ''}"></span><span>Dernière détection à <span class="num">${esc(atShort)}</span>${esc(filesInfo)}</span></a>`,
    );
  }

  const sim = simulated ? `<span class="tag sim-tag" data-tip="?panne=${esc(simulated)}">simulé : ${esc(SIMULATED[simulated])}</span>` : '';
  const staleRow = stale
    ? `<div class="stale-row"><span class="dot bad"></span><b>${esc(ls.reason)}</b><span>${ls.dataAt ? `état daté de ${time(ls.dataAt)}, périmé` : 'aucun état reçu'}</span>${sim}</div>`
    : sim
      ? `<div class="stale-row sim">${sim}</div>`
      : '';
  const html = staleRow + `<div class="band-row">${items.join('')}</div>`;
  if (band.innerHTML !== html) band.innerHTML = html;
}
