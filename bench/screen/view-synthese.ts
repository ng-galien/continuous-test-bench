// Rubrique Vue d'ensemble.
import { criterionLabel, familiesOf, finishOf, fixedText, isFixed, isOpen, isPending, judgmentsOf, openLink, openSummary, severityTag, statusTag, thumbHtml, type Judgment } from './judged.ts';
import { baseName, kindGlyph, KINDS } from './kind.ts';
import { state } from './state.ts';
import { esc, svg, briefNames, median, nf, dur, time, plural, runBad, tag, midName, severityTone, outcomeTag } from './format.ts';
import { href, propHref } from './links.ts';
import { liveStatus, projectsOf, probeState, fbStatusOf, watched, FEMININE, journeyKind, agentHtml, recovery, balance, inProject, projTag, projectLabel } from './scope.ts';
import { live } from './components.ts';
import { isSiteProject, siteOverview } from './site-overview.ts';

/** Vue d'ensemble d'un projet jugé sur critères : par famille, jugements ouverts puis corrigés à revérifier, chacun avec la vignette de son écran ; parcours, finition, couverture du code. */
function judgedOverview(s: any, project: string) {
  const families = familiesOf(project);
  const pending = judgmentsOf(project).filter(isPending);
  const known = new Set(families.flatMap((f) => f.criteria.map((c) => c.id)));
  const row = (g: Judgment) => {
    const thumb = thumbHtml(g);
    return `<a class="pf-row pf-judg ${thumb ? 'shot' : ''} ${isFixed(g) ? 'fixed' : ''}" href="${esc(href('jugements', String(g.id), project))}">${thumb}<span class="pf-jbody"><span class="pf-jhead"><span class="tag num">${g.priority ? `P${g.priority}` : '—'}</span>${severityTag(g)}${g.status ? statusTag(g.status) : ''}<span class="pf-crit">${esc(criterionLabel(project, g.criterion))}</span></span><span class="pf-text" data-tip="${esc(g.observation)}">${esc(g.observation)}</span></span></a>`;
  };
  const block = (label: string, list: Judgment[]) => {
    const open = list.filter(isOpen);
    const fixed = list.filter(isFixed);
    const counts = `<span class="pf-counts"><span class="num ${open.length ? '' : 'faint'}" data-tip="${esc(plural(open.length, 'jugement ouvert', 'jugements ouverts'))}">${open.length}</span>${fixed.length ? tag(fixedText(fixed.length), 'blue') : ''}</span>`;
    return `<section class="sy-block"><div class="sy-bhead"><h2>${esc(label)}</h2>${counts}</div><div class="sy-list">${list.length ? [...open, ...fixed].map(row).join('') : '<div class="sy-line faint">aucun jugement ouvert</div>'}</div></section>`;
  };
  const apart = pending.filter((g) => !known.has(g.criterion));
  const judged = [...families.map((f) => block(f.label, pending.filter((g) => f.criteria.some((c) => c.id === g.criterion)))), ...(apart.length ? [block('Autres critères', apart)] : [])];

  const journeys: any[] = [...(s.journeys || [])].sort((a: any, b: any) => a.name.localeCompare(b.name));
  const journeyRows = journeys.map((j: any) => {
    const outcome = j.lastRun ? outcomeTag(j.lastRun.outcome) : j.running ? tag('en cours', 'blue') : '<span class="faint">jamais rejoué</span>';
    return `<a class="pf-row" href="${esc(href('parcours', j.name, project))}">${kindGlyph(j.kind)}<span class="mono pf-name">${esc(j.name)}</span><span class="pf-text">${esc(j.title || '')}</span>${outcome}<span class="num faint">${j.lastRun ? time(j.lastRun.at) : ''}</span></a>`;
  });

  const finish = finishOf(project);
  const finishRows = (finish?.parts || []).flatMap((part) => [
    `<div class="pf-row pf-part"><span class="pf-name">${esc(part.title)}</span><span class="num pf-score ${part.score >= 100 ? 'green' : ''}">${nf.format(part.score)} / 100</span><span class="num faint">${part.kept} / ${part.total}</span>${part.stale ? tag('rapport périmé', 'gap') : ''}</div>`,
    ...part.unmet.map((u) => `<div class="pf-row"><span class="tag red">${esc(u.verdict)}</span><span class="tag">${esc(u.level)}</span><span class="pf-text">${esc(u.label)}</span><span class="mono faint">${esc(u.id)}</span></div>`),
  ]);

  const share = s.coverage?.exercisedShare;
  const unc = s.coverage?.uncovered || [];
  const product = (state.snap?.products || []).find((p: any) => p.projects.includes(project) && p.projects.length > 1);
  return `<div class="view-head"><h1>${esc(finish?.label || projectLabel(project))}</h1>${product ? `<span class="proj">${esc(product.label)}</span>` : ''}</div>
    <div class="pf">
      <div class="pf-judged">${judged.join('')}</div>
      <section class="sy-block"><div class="sy-bhead"><h2>Parcours</h2><a class="sy-more-link" href="${esc(href('parcours'))}">${plural(journeys.length, 'parcours', 'parcours')}</a></div><div class="sy-list">${journeyRows.length ? journeyRows.join('') : '<div class="sy-line faint">aucun parcours</div>'}</div></section>
      <section class="sy-block"><div class="sy-bhead"><h2>Finition</h2>${finish ? `<span class="num faint">${time(finish.at)}</span>` : ''}</div><div class="sy-list">${finishRows.length ? finishRows.join('') : '<div class="sy-line faint">aucun rapport</div>'}</div></section>
      <section class="sy-block"><div class="sy-bhead"><h2>Couverture du code</h2></div><div class="sy-list"><a class="pf-row" href="${esc(href('couverture'))}"><span class="num pf-score">${share === undefined ? '—' : `${nf.format(share)} %`}</span><span class="pf-text ${unc.length ? '' : 'faint'}">${unc.length ? plural(unc.length, 'fonction modifiée non couverte', 'fonctions modifiées non couvertes') : ''}</span></a></div></section>
    </div>`;
}

export function viewSynthese(s: any) {
  const only = projectsOf(s).length === 1 ? projectsOf(s)[0].name : '';
  if (only && isSiteProject(only)) return siteOverview(s.journeys || [], only);
  if (only && familiesOf(only).length) return judgedOverview(s, only);
  const all = state.snap;
  const journeys = s.journeys || [];
  const ls = liveStatus();
  const line = (cls: string, n: any, label: string, link: string, detail = '', icon = 'parcours') =>
    `<a class="sy-line ${cls}" href="${esc(link)}"><span class="sy-ico">${svg(icon)}</span><span class="sy-n num">${n}</span><span class="sy-label">${esc(label)}</span>${detail ? `<span class="sy-detail mono">${esc(detail)}</span>` : ''}</a>`;

  /* Points ouverts */
  const points = [];
  const kindSplit = (list: any[]) => {
    const nav = list.filter((j: any) => j.kind === 'browser').length;
    const http = list.filter((j: any) => j.kind === 'http').length;
    const parts = [nav ? `${nav} navigateur` : '', http ? `${http} HTTP` : ''].filter(Boolean);
    return parts.join(', ');
  };
  const byDev = journeys.filter((j: any) => j.lastRun?.outcome === 'deviations');
  const byFail = journeys.filter((j: any) => j.lastRun?.outcome === 'failed');
  const byErr = journeys.filter((j: any) => j.lastRun?.outcome === 'error');
  if (byDev.length) {
    const split = kindSplit(byDev);
    points.push(line('gap', byDev.length, byDev.length > 1 ? 'écarts à vérifier' : 'écart à vérifier', href('parcours', '', null, 'voir=deviations'), split ? `${split} · ${briefNames(byDev.map((j: any) => j.name), 2)}` : briefNames(byDev.map((j: any) => j.name), 2)));
  }
  if (byFail.length) {
    const split = kindSplit(byFail);
    points.push(line('red', byFail.length, byFail.length > 1 ? 'parcours à pas impossibles' : 'parcours à pas impossible', href('parcours', '', null, 'voir=impossible'), split ? `${split} · ${briefNames(byFail.map((j: any) => j.name), 2)}` : briefNames(byFail.map((j: any) => j.name), 2)));
  }
  if (byErr.length) {
    const split = kindSplit(byErr);
    points.push(line('red', byErr.length, byErr.length > 1 ? 'parcours en erreur technique' : 'parcours en erreur technique', href('parcours', '', null, 'voir=erreur'), split ? `${split} · ${briefNames(byErr.map((j: any) => j.name), 2)}` : briefNames(byErr.map((j: any) => j.name), 2)));
  }
  const down = projectsOf(s).filter((p) => {
    const st = probeState(ls.probes.apps?.[p.name]);
    return st && st !== 'en marche';
  });
  if (down.length) points.push(line('red', down.length, down.length > 1 ? 'instances arrêtées' : 'instance arrêtée', href('direct'), down.map((p) => p.name).join(', '), 'instance'));
  const unc = s.coverage?.uncovered || [];
  if (unc.length) points.push(line('red', unc.length, unc.length > 1 ? 'fonctions modifiées non couvertes' : 'fonction modifiée non couverte', href('couverture'), briefNames([...new Set<string>(unc.map((u: any) => String(u.function)))], 3), 'couverture'));
  const judged = openSummary(projectsOf(s).length === 1 ? projectsOf(s)[0].name : null);
  if (judged.open) points.push(line(judged.worst?.severity === 'mineur' ? '' : 'red', judged.open, judged.open > 1 ? 'jugements ouverts' : 'jugement ouvert', href('jugements'), judged.worst ? `${judged.worst.severity} · ${judged.worst.observation}` : '', 'jugements'));
  if (judged.fixed) points.push(line('', judged.fixed, judged.fixed > 1 ? 'jugements corrigés à revérifier' : 'jugement corrigé à revérifier', href('jugements', '', null, 'etat=corrig%C3%A9'), '', 'jugements'));
  const never = journeys.filter((j: any) => !j.lastRun);
  if (never.length) points.push(line('', never.length, never.length > 1 ? 'parcours jamais rejoués' : 'parcours jamais rejoué', href('parcours', '', null, 'voir=jamais'), briefNames(never.map((j: any) => j.name), 2)));
  const pending = s.pending || [];
  if (pending.length) points.push(line('blue', pending.length, pending.length > 1 ? 'propositions en attente' : 'proposition en attente', propHref(), briefNames(pending.map((p: any) => p.journey), 2), 'propositions'));
  const fbOpen = (s.feedback || []).filter((f: any) => fbStatusOf(f) === 'ouvert').length;
  if (fbOpen) points.push(line('', fbOpen, fbOpen > 1 ? 'retours ouverts' : 'retour ouvert', href('retours'), '', 'retours'));
  const pointsHtml = points.length ? points.join('') : `<div class="sy-line green"><span class="dot ok"></span><span class="sy-label">Tous les parcours sont propres, aucun jugement ouvert</span></div>`;

  /* Projets / Bandeau KPI */
  const projList = projectsOf(s);
  const singleProj = projList.length === 1 ? projList[0] : null;
  const projects = singleProj
    ? []
    : projList.map((p) => {
        const own = (all?.journeys || []).filter((j: any) => j.project === p.name);
        const st = probeState(ls.probes.apps?.[p.name]);
        const byKind = KINDS.filter((k) => own.some((j: any) => j.kind === k)).map((k) => `<span class="sy-kind">${kindGlyph(k)}<span class="num">${own.filter((j: any) => j.kind === k).length}</span></span>`).join('');
        const squares = [...own]
          .sort((a: any, b: any) => Number(watched(b)) - Number(watched(a)) || a.name.localeCompare(b.name))
          .map((j: any, i: number) => `<a class="${j.lastRun?.outcome ?? (j.running ? 'running' : 'none')}" tabindex="${i ? -1 : 0}" href="${esc(href('parcours', j.name, p.name))}" aria-label="${esc(j.name)}" data-card="parcours|${esc(p.name)}|${esc(j.name)}"></a>`)
          .join('');
        const share = all?.coverage?.byProject?.[p.name]?.exercisedShare;
        const med = median((all?.delays || []).filter((d: any) => d.project === p.name && !d.interrupted).map((d: any) => d.delayMs));
        const lc = all?.lastChanges?.[p.name];
        return `<div class="sy-project">
          <span class="dot ${st === 'en marche' ? 'ok' : st ? 'bad' : 'hollow'}" data-tip="${esc(`instance ${FEMININE[st] || st || 'inconnue'}`)}"></span>
          <a class="sy-pname ${p.label ? '' : 'mono'}" href="${esc(href('synthese', '', p.name))}">${esc(p.label || p.name)}</a>
          <span class="sy-kinds">${byKind}</span>
          <span class="sy-squares" data-strip role="group" aria-label="Parcours">${squares}</span>
          ${openLink(p.name, 'sy-judged')}
          <span class="sy-fig" data-tip="couverture globale"><span class="num">${share === undefined ? '—' : `${nf.format(share)} %`}</span><span class="faint">couvert</span></span>
          <span class="sy-fig" data-tip="réponse médiane"><span class="num">${med === null ? '—' : dur(med)}</span><span class="faint">médiane</span></span>
          ${lc ? `<a class="sy-fig" href="${esc(href('boucle', `changement-${lc.id}`, p.name))}"><span class="num">n° ${lc.id}</span><span class="faint num">${time(lc.at)}</span></a>` : '<span class="sy-fig faint">aucun changement</span>'}
        </div>`;
      });

  /* Rejeu en cours : vignette toujours présente ; au repos, la dernière exécution grisée. */
  const sum = live.summary();
  let runHtml = '';
  if (sum.linked && sum.running.length) runHtml = `<div class="sy-tiles ${sum.running.length > 1 ? 'many' : ''}"><div class="sy-rest"><span class="dot busy pulse"></span>${plural(sum.running.length, 'exécution en cours', 'exécutions en cours')}</div>${sum.running.slice(0, 4).map((e) => live.tile(e, false, href('direct', sum.key(e)))).join('')}</div>`;
  else if (!sum.linked && (s.activeRuns || []).length) {
    runHtml = `<div class="sy-tiles"><a class="lv-tile ghost" href="${esc(href('direct'))}"><div class="lv-tile-frame"></div><div class="lv-tile-text">${(s.activeRuns || []).map((r: any) => `<span class="lv-tile-title">${kindGlyph(journeyKind(r.project, r.journey))}<span class="mono">${esc(r.journey)}</span><span class="num faint">pas ${r.step}${r.steps ? `/${r.steps}` : ''}</span></span>`).join('')}</div></a></div>`;
  } else {
    const e = sum.last;
    runHtml = e
      ? `<div class="sy-tiles rest"><div class="sy-rest"><span class="dot"></span>au repos<span class="num faint">${time(e.finishedAt)}</span></div>${live.tile(e, false, href('direct', sum.key(e)))}</div>`
      : `<div class="sy-tiles rest"><div class="sy-rest"><span class="dot"></span>au repos</div><div class="lv-tile ghost"><div class="lv-tile-frame"></div><div class="lv-tile-text"><span class="faint">aucune exécution</span></div></div></div>`;
  }

  /* Agents actifs : une action dans l'heure, ou une session ouverte */
  const now = Date.now();
  const hour = 3600 * 1000;
  const timeline = all?.timeline || [];
  const active = (all?.agents || []).filter((a: any) => a.open.length || now - new Date(a.last).getTime() < hour);
  const agentsHtml = active.length
    ? active
        .slice(0, 6)
        .map((a: any) => {
          const mins = new Array(30).fill(0);
          for (const e of timeline) {
            if (e.agent !== a.agent) continue;
            const age = now - new Date(e.at).getTime();
            if (age >= 0 && age < hour) mins[29 - Math.floor(age / 120000)]++;
          }
          const bar = `<span class="sy-act" aria-label="activité de la dernière heure">${mins.map((n) => `<i class="${n ? 'on' : ''}"></i>`).join('')}</span>`;
          const sess = a.open.map((o: any) => `${`<span class="mono">${esc(o.journey)}</span>`}<span class="faint num">${plural(o.steps, 'pas', 'pas')}</span>`).join('');
          return `<a class="sy-agent" href="${esc(href('agents'))}">${agentHtml(a.agent)}<span class="sy-sess">${sess}</span>${bar}<span class="num faint">${time(a.last)}</span></a>`;
        })
        .join('')
    : `<div class="sy-line faint"><span class="dot"></span>aucun agent actif</div>`;

  /* Derniers changements */
  const changes = (s.loop || []).filter((x: any) => x.type === 'change').slice(0, 6);
  const changesHtml = changes.length
    ? changes
        .map((c: any) => {
          const rec = recovery(c);
          const devs = rec.all ? [] : c.runs.filter((r: any) => runBad(r.outcome) && !rec.journeys.has(r.journey));
          const state = !c.responded ? tag('rejeu en cours', 'blue') : c.interrupted ? tag('interrompu') : c.appDown && !rec.all ? tag('application en panne', 'red') : c.runs.length ? balance(c.runs, rec) : '<span class="faint">aucun rejeu</span>';
          const fileLabel = c.files[0] ? inProject(c.project, c.files[0].path) : '';
          const stateLabel = !c.responded ? 'rejeu en cours' : c.interrupted ? 'interrompu' : c.appDown && !rec.all ? 'application en panne' : devs.length ? `${devs.length} en écart` : c.runs.length ? `${c.runs.length} propre${c.runs.length > 1 ? 's' : ''}` : 'aucun rejeu';
          const changeAria = `Changement ${c.id}${fileLabel ? ` (${fileLabel})` : ''} — ${stateLabel}`;
          return `<a class="sy-change" href="${esc(href('boucle', `changement-${c.id}`))}" aria-label="${esc(changeAria)}">
            <span class="num faint sy-ctime">${time(c.at)}</span>
            <span class="sy-ctitle" data-card="change|${c.id}">${svg('change')}<b>Changement #${c.id}</b></span>
            <span class="sy-cfile">${projTag(c.project)}<span class="mono">${esc(fileLabel)}</span></span>
            <span class="sy-cstate">${state}</span>
            <span class="sy-cdevs">${devs.slice(0, 1).map((r: any) => `<span class="run-chip">${kindGlyph(journeyKind(c.project, r.journey))}<span class="mono">${midName(baseName(r.journey))}</span></span>`).join('')}${devs.length > 1 ? `<span class="faint num sy-more">+${devs.length - 1}</span>` : ''}</span>
            <span class="num faint sy-cdelay">${c.responded ? dur(c.delayMs) : ''}</span>
          </a>`;
        })
        .join('')
    : `<div class="sy-line faint">aucun changement</div>`;

  /* Bandeau KPI horizontal (en contexte d'un projet sélectionné) */
  let kpisHtml = '';
  if (singleProj) {
    const totalJ = journeys.length;
    const cleanCount = journeys.filter((j: any) => j.lastRun?.outcome === 'clean').length;
    const brokenCount = byFail.length + byErr.length;
    const devCount = byDev.length;
    const otherCount = Math.max(0, totalJ - cleanCount - devCount - brokenCount);
    const healthCls = severityTone(brokenCount, devCount) || 'green';
    const navCount = journeys.filter((j: any) => j.kind === 'browser').length;
    const httpCount = journeys.filter((j: any) => j.kind === 'http').length;
    const pct = (n: number) => (totalJ ? `${((n / totalJ) * 100).toFixed(2)}%` : '0%');
    const healthBar = totalJ
      ? `<div class="sy-health-bar" role="img" aria-label="${cleanCount} conformes, ${devCount} avec écarts, ${brokenCount} en échec sur ${totalJ} parcours">${cleanCount ? `<span class="seg-ok" style="width:${pct(cleanCount)}" title="${plural(cleanCount, 'conforme', 'conformes')}"></span>` : ''}${devCount ? `<span class="seg-gap" style="width:${pct(devCount)}" title="${plural(devCount, 'écart à vérifier', 'écarts à vérifier')}"></span>` : ''}${brokenCount ? `<span class="seg-bad" style="width:${pct(brokenCount)}" title="${brokenCount} en échec"></span>` : ''}${otherCount ? `<span class="seg-muted" style="width:${pct(otherCount)}" title="${otherCount} autre(s)"></span>` : ''}</div>`
      : '';
    const share = all?.coverage?.byProject?.[singleProj.name]?.exercisedShare ?? s.coverage?.exercisedShare;
    const med = median((all?.delays || []).filter((d: any) => d.project === singleProj.name && !d.interrupted).map((d: any) => d.delayMs));
    const lc = all?.lastChanges?.[singleProj.name] ?? s.lastChange;
    const appSt = probeState(ls.probes.apps?.[singleProj.name]) || 'inconnue';
    const appOnline = appSt === 'en marche';
    const runningNow = sum.linked ? sum.running.length : (s.activeRuns || []).length;
    const liveVal = runningNow ? plural(runningNow, 'exécution en cours', 'exécutions en cours') : appOnline ? 'En ligne · Au repos' : `App ${FEMININE[appSt] || appSt}`;
    const liveCls = runningNow ? 'blue' : appOnline ? 'green' : 'red';
    kpisHtml = `<div class="sy-kpis">
      <div class="sy-kpi">
        <a class="sy-kpi-head" href="${esc(href('parcours'))}"><span class="sy-kpi-label">Santé des parcours</span><span class="sy-kpi-val num ${healthCls}">${cleanCount} / ${journeys.length} conformes</span><span class="sy-kpi-sub sy-kpi-kinds"><span class="sy-kind">${kindGlyph('browser')} ${navCount} Navigateur</span><span>·</span><span class="sy-kind">${kindGlyph('http')} ${httpCount} HTTP</span></span></a>
        ${healthBar}
        ${openLink(singleProj.name)}
      </div>
      <a class="sy-kpi" href="${esc(href('couverture'))}">
        <span class="sy-kpi-label">Couverture du code</span>
        <span class="sy-kpi-val num">${share === undefined ? '—' : `${nf.format(share)} %`}</span>
        <span class="sy-kpi-sub ${unc.length ? 'warn' : ''}">${unc.length ? plural(unc.length, 'fonction modifiée non couverte', 'fonctions modifiées non couvertes') : 'Tout le code modifié est couvert'}</span>
      </a>
      <a class="sy-kpi" href="${esc(href('boucle'))}">
        <span class="sy-kpi-label">Temps de rejeu</span>
        <span class="sy-kpi-val num">${med === null ? '—' : `${dur(med)} médiane`}</span>
        <span class="sy-kpi-sub">${lc ? `Dernier changement à ${time(lc.at).slice(0, 5) || time(lc.at)}` : 'Aucun changement détecté'}</span>
      </a>
      <a class="sy-kpi" href="${esc(href('direct'))}">
        <span class="sy-kpi-label">État temps réel</span>
        <span class="sy-kpi-val ${liveCls}"><span class="dot ${runningNow ? 'busy pulse' : appOnline ? 'ok' : 'bad'}"></span>${esc(liveVal)}</span>
        <span class="sy-kpi-sub">${sum.last ? `Dernier rejeu à ${time(sum.last.finishedAt).slice(0, 5) || time(sum.last.finishedAt)}` : 'Aucune exécution récente'}</span>
      </a>
    </div>`;
  }

  return `<div class="view-head"><h1>Vue d’ensemble</h1></div>
    ${kpisHtml}
    ${projects.length ? `<section class="sy-block sy-projects" style="margin-bottom:16px"><h2>Projets</h2><div class="sy-list">${projects.join('')}</div></section>` : ''}
    <div class="sy sy-dash">
      <div class="sy-col">
        <section class="sy-block sy-points"><h2>À traiter</h2><div class="sy-list">${pointsHtml}</div></section>
        <section class="sy-block sy-changes"><div class="sy-bhead"><h2>Derniers changements</h2><a class="sy-more-link" href="${esc(href('boucle'))}">Tout voir →</a></div><div class="sy-list">${changesHtml}</div></section>
      </div>
      <div class="sy-col">
        <section class="sy-block sy-run"><div class="sy-bhead"><h2>Activité en direct</h2><a class="sy-more-link" href="${esc(href('direct'))}">Ouvrir le direct →</a></div>${runHtml}</section>
        <section class="sy-block sy-agents"><div class="sy-bhead"><h2>Agents actifs</h2><a class="sy-more-link" href="${esc(href('agents'))}">Tout voir →</a></div><div class="sy-list">${agentsHtml}</div></section>
      </div>
    </div>`;
}
