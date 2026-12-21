// Fiches d'information : une seule forme, ancrée à l'objet (ui.ts) ; le contenu vient d'ici.
import { kindGlyph, kindName, KINDS } from './kind.ts';
import { refreshCard, type Card } from './ui.ts';
import { ruleCard } from './display.ts';
import { state } from './state.ts';
import { issueText, outcomeTag, tag, esc, plural, time, dur, MEASURE, KIND, clean, svg, okMark, runBad, median, nf } from './format.ts';
import { href, covHref } from './links.ts';
import { journeyOf, projectsOf, agentName, chosen, changeOfRun, journeyKind, recovery, balance, inProject, short, fbStatusOf, probeState, liveStatus, FEMININE } from './scope.ts';
import { src } from './source.ts';
import { loadRun, live } from './components.ts';

const TRIGGER: Record<string, string> = { change: 'changement', agent: 'demandé', session: 'enregistrement', rehearsal: 'essai' };

/** Couverture d'un fichier lue pour une fiche de fonction, gardée tant que la couverture ne change pas. */
const coverageFiles = new Map<string, any>();
function coverageOf(path: string) {
  const k = `${state.snap?.coverage?.key || ''}|${path}`;
  if (coverageFiles.has(k)) return coverageFiles.get(k);
  coverageFiles.set(k, null);
  fetch(`/api/coverage/file?path=${encodeURIComponent(path)}`)
    .then((r) => (r.ok ? r.json() : { current: { functions: [] } }))
    .catch(() => ({ current: { functions: [] } }))
    .then((d) => {
      coverageFiles.set(k, d);
      refreshCard();
    });
  return null;
}

/** Dernier parcours touché par un agent : session ouverte, rejeu demandé ou décision, le plus récent. */
function lastJourneyOf(agent: string) {
  const snap = state.snap;
  const seen: { at: number; journey: string }[] = [];
  for (const o of (snap?.bench?.sessions || []).filter((x: any) => x.agent === agent)) seen.push({ at: Date.now(), journey: o.journey });
  for (const x of (snap?.loop || []).filter((x: any) => x.type === 'replay' && x.by === agent)) seen.push({ at: new Date(x.at).getTime(), journey: x.journey });
  for (const d of (snap?.decisions || []).filter((x: any) => x.validated_by === agent || x.proposed_by === agent)) seen.push({ at: new Date(d.at).getTime(), journey: d.journey_name });
  return seen.sort((a, b) => b.at - a.at)[0] ?? null;
}

export function cardFor(kind: string, key: string): Card | null {
  const s = state.snap;
  if (!s) return null;
  const parts = key.split('|');
  if (kind === 'parcours') {
    const [project, name] = parts;
    const j = journeyOf(project, name);
    if (!j) return null;
    const ref = j.references.find((r: any) => r.state === 'référence');
    const totals = Object.entries(j.counts as Record<string, number>)
      .filter(([, n]) => n)
      .map(([o, n]) => `${n} ${o === 'clean' ? (n > 1 ? 'propres' : 'propre') : o === 'deviations' ? 'en écart' : o === 'error' ? 'en erreur' : o === 'interrupted' ? (n > 1 ? 'interrompues' : 'interrompue') : issueText(o)}`)
      .join(', ');
    return {
      glyph: kindGlyph(j.kind),
      title: j.name,
      status: j.lastRun ? outcomeTag(j.lastRun.outcome) : tag('jamais rejoué'),
      rows: [
        ['Titre', esc(j.title || '')],
        ['Projet', projectsOf(s).length > 1 ? esc(j.project) : ''],
        ['Sorte', `${esc(kindName(j.kind))}, ${plural(j.steps || 0, 'pas', 'pas')}`],
        ['Référence', ref ? `n° ${ref.id}, ${esc(agentName(ref.validatedBy))}, ${time(ref.since)}` : esc(j.state)],
        ['Exécutions', esc(totals)],
        ['Dix dernières', j.history.length ? `<span class="strip sm">${j.history.slice(-10).map((r: any) => `<i class="${r.outcome ?? 'running'}"></i>`).join('')}</span>` : ''],
        ['Dernière', j.lastRun ? `n° ${j.lastRun.id}, ${time(j.lastRun.at)}` : ''],
      ],
      href: href('parcours', j.name, j.project && chosen() ? j.project : null),
    };
  }
  if (kind === 'run') {
    const [project, journey, idText] = parts;
    const id = Number(idText);
    const j = journeyOf(project, journey);
    const h = j?.history.find((x: any) => x.id === id);
    const c = changeOfRun(id);
    const cr = c?.runs.find((r: any) => r.run === id);
    const d = state.runs.get(id);
    if (!d) loadRun(id);
    const outcome = h ? h.outcome : cr ? cr.outcome : d?.run?.outcome;
    const g = d && !d.error ? d.groups : [];
    return {
      glyph: kindGlyph(journeyKind(project, journey)),
      title: journey,
      status: outcomeTag(outcome),
      rows: [
        ['Exécution', `n° ${id}${h ? `, ${time(h.at)}` : ''}`],
        ['Déclencheur', c ? `changement ${c.id}` : h ? esc(TRIGGER[h.trigger] || h.trigger) : ''],
        ['Agent', d?.run?.by ? esc(agentName(d.run.by)) : ''],
        ['Pas', d?.run?.steps ? String(d.run.steps) : ''],
        ['Durée', d?.run?.finishedAt ? esc(dur(new Date(d.run.finishedAt).getTime() - new Date(d.run.startedAt).getTime())) : d ? '' : '…'],
        ['Écarts', g.length ? `${plural(g.reduce((n: number, x: any) => n + x.ids.length, 0), 'écart', 'écarts')}, ${plural(g.length, 'groupe', 'groupes')}` : ''],
        ['Première', g.length ? esc(`${MEASURE[g[0].measure] || g[0].measure} ${KIND[g[0].kind] || g[0].kind}, pas ${g[0].steps[0]}`) : ''],
        ['Erreur', d?.run?.error ? esc(clean(d.run.error)) : cr?.error ? esc(clean(cr.error)) : ''],
      ],
      href: c ? href('boucle', `changement-${c.id}`, c.project && chosen() ? c.project : null) : href('parcours', journey),
    };
  }
  if (kind === 'exec') {
    const x = live.info(key);
    if (!x) return null;
    return {
      glyph: kindGlyph(x.kind),
      title: x.e.journey,
      status: x.outcome,
      rows: [
        ['Projet', projectsOf(s).length > 1 ? esc(x.e.project || '') : ''],
        ['Déclencheur', esc(x.trigger)],
        ['Agent', x.e.by ? esc(agentName(x.e.by)) : ''],
        ['Pas', `${x.step}${x.total ? ` sur ${x.total}` : ''}`],
        ['Action', esc(x.action)],
        ['Durée', esc(x.elapsed)],
      ],
      href: href('direct', x.key),
    };
  }
  if (kind === 'change' || kind === 'point') {
    const id = Number(parts[0]);
    const c = (s.loop || []).find((x: any) => x.type === 'change' && x.id === id);
    const d = (s.delays || []).find((x: any) => x.change === id);
    if (!c && !d) return null;
    const rec = c ? recovery(c) : null;
    return {
      glyph: svg('change'),
      title: `Changement ${id}`,
      status: c ? (c.appDown && !rec!.all ? tag('application en panne', 'red') : !c.responded ? tag('rejeu en cours', 'blue') : balance(c.runs, rec!)) : d.deviations ? tag('écarts', 'amber') : okMark('conforme'),
      rows: [
        ['Heure', time(c?.at ?? d.at)],
        ['Projet', projectsOf(s).length > 1 ? esc(c?.project ?? d.project) : ''],
        ['Fichiers', c ? c.files.map((f: any) => `<span class="mono">${esc(inProject(c.project, f.path))}</span>`).join(', ') : ''],
        ['Fonctions', c ? esc([...new Set(c.files.flatMap((f: any) => f.functions || []))].join(', ')) : ''],
        ['Délai', d || c?.responded ? esc(dur(d?.delayMs ?? c.delayMs)) : ''],
        ['Rejoués', d ? `${d.replayed}${d.interrupted ? ', interrompu' : ''}` : c ? String(c.runs.length) : ''],
        ['En écart', c ? c.runs.filter((r: any) => runBad(r.outcome)).map((r: any) => `<span class="mono">${esc(r.journey)}</span>`).join(', ') : ''],
        ['Non rejoués', c?.notReplayed?.length ? esc(c.notReplayed.join(', ')) : ''],
        ['Non exercé', c?.uncovered?.length ? plural(c.uncovered.length, 'fonction', 'fonctions') : ''],
      ],
      href: href('boucle', `changement-${id}`, (c?.project ?? d?.project) && chosen() ? c?.project ?? d.project : null),
    };
  }
  if (kind === 'fn') {
    const [file, fn, line] = parts;
    const by = (s.loop || []).filter((x: any) => x.type === 'change' && x.runs.some((r: any) => r.functions.some((f: any) => f.file === file && f.function === fn)));
    const data = src.data && src.data.path === file ? src.data : coverageOf(file);
    const own = data ? (data.current?.functions || []).find((f: any) => f.name === fn) : null;
    return {
      title: fn,
      rows: [
        ['Fichier', `<span class="mono">${esc(short(file))}${line ? `:${esc(line)}` : ''}</span>`],
        ['Exercée', own ? `${own.exercised} / ${own.lines} lignes` : data ? 'non mesurée' : '…'],
        ['Parcours', own?.journeys?.length ? esc(own.journeys.join(', ')) : ''],
        ['Désignée', by.length ? by.slice(0, 4).map((x: any) => `changement ${x.id}`).join(', ') + (by.length > 4 ? ` +${by.length - 4}` : '') : ''],
      ],
      href: covHref(file),
    };
  }
  if (kind === 'agent') {
    const a = (s.agents || []).find((x: any) => x.agent === key);
    if (!a) return { title: agentName(key), text: key };
    const open = (s.feedback || []).filter((f: any) => f.agent === key && fbStatusOf(f) === 'ouvert').length;
    return {
      title: agentName(a.agent),
      status: a.open.length ? tag('session ouverte', 'blue') : '',
      rows: [
        ['Nom', `<span class="mono">${esc(a.agent)}</span>`],
        ['Projets', esc((a.projects || []).join(', '))],
        ['Session', a.open.map((o: any) => `${esc(o.journey)}, ${plural(o.steps, 'pas', 'pas')}`).join(' ; ')],
        ['Activité', `${plural(a.proposals, 'proposition', 'propositions')}, ${plural(a.replays, 'rejeu', 'rejeux')}, ${plural(a.decisions, 'décision', 'décisions')}`],
        ['Dernier parcours', (() => {
          const l = lastJourneyOf(a.agent);
          return l ? `<span class="mono">${esc(l.journey)}</span>` : '';
        })()],
        ['Retours ouverts', open ? String(open) : ''],
        ['Dernière action', time(a.last)],
      ],
      href: href('agents'),
    };
  }
  if (kind === 'projet') {
    const p = projectsOf(s).find((x) => x.name === key);
    if (!p) return null;
    const st = probeState(liveStatus().probes.apps?.[p.name]);
    const own = (s.journeys || []).filter((j: any) => j.project === p.name);
    const cov = s.coverage?.byProject?.[p.name];
    const med = median((s.delays || []).filter((d: any) => d.project === p.name && !d.interrupted).map((d: any) => d.delayMs));
    return {
      title: p.name,
      status: st === 'en marche' ? okMark('en marche') : tag(FEMININE[st] || st || 'inconnue', 'red'),
      rows: [
        ['Adresse', `<span class="mono">${esc(p.url)}</span>`],
        ['Processus', p.app?.pid ? String(p.app.pid) : ''],
        ['Joignable', p.app?.since ? `depuis ${time(p.app.since)}` : ''],
        ['Parcours', KINDS.filter((k) => own.some((j: any) => j.kind === k)).map((k) => `${own.filter((j: any) => j.kind === k).length} ${esc(kindName(k))}`).join(', ')],
        ['Exercé', cov ? `${nf.format(cov.exercised)} / ${nf.format(cov.lines)} lignes, ${cov.functionsHit} / ${cov.functions} fonctions` : ''],
        ['Médiane', med === null ? '' : esc(dur(med))],
      ],
      href: href('synthese', '', p.name),
    };
  }
  if (kind === 'regle') {
    const r = ruleCard(key);
    if (!r) return null;
    return {
      title: r.title,
      rows: [
        ['Règle', `<span class="mono">${esc(r.rule)}</span>`],
        ['Largeurs', [...r.widths].sort((a, b) => a - b).map((w) => `${w} px`).join(', ')],
        ['Attendu', esc([...r.expected].join(' ; '))],
        ['Éléments', [...r.elements].slice(0, 4).map(([el, steps]) => `<span class="mono">${esc(el)}</span>${steps.length ? ` pas ${steps.join(', ')}` : ''}`).join('<br>')],
      ],
    };
  }
  return null;
}
