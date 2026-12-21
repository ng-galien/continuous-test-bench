// Rubrique Trace d'un rejeu : la vue est un élément gardé d'un rendu à l'autre, posé dans sa place.
import { createTrace } from './trace.ts';
import { baseName } from './kind.ts';
import { esc, outcomeTag, time, byId } from './format.ts';
import { href, traceQuery, route } from './links.ts';

const trace = createTrace({
  link: (obj, query = '') => href('trace', obj, null, traceQuery(query)),
  crumbs: (run) => {
    const p = run.project ?? null;
    const sep = '<span class="tr-sep" aria-hidden="true">›</span>';
    return `<nav class="tr-crumbs" aria-label="Fil">${p ? `<a href="${esc(href('parcours', '', p))}" class="mono">${esc(p)}</a>${sep}` : ''}<a href="${esc(href('parcours', run.journey, p))}" class="mono">${esc(baseName(run.journey))}</a>${sep}<a href="${esc(href('boucle', `rejeu-${run.id}`, p))}" class="num">rejeu ${run.id}</a>${sep}<span aria-current="page">Trace</span></nav>`;
  },
  outcome: (o) => outcomeTag(o),
  time: (t) => time(t),
});
export function viewTrace() {
  return '<div id="trace-slot" class="trace-slot"></div>';
}
export function mountTrace() {
  const slot = byId('trace-slot');
  if (!slot) return;
  const r = route();
  trace.show({ obj: r.obj, project: r.project, q: r.q });
  if (trace.el.parentElement !== slot) {
    slot.textContent = '';
    slot.appendChild(trace.el);
    trace.attached();
  }
}
