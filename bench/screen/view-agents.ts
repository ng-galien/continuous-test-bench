// Rubrique Agents connectés.
import { state } from './state.ts';
import { byId, esc, time, empty, ICON, plural } from './format.ts';
import { agentName, agentHtml } from './scope.ts';

const EVENT: Record<string, any> = {
  action: ['action', 'var(--slate-mark)'],
  'session-opened': ['session', 'var(--ink)'],
  'replay-started': ['rejeu demandé', 'var(--blue)'],
  proposal: ['proposition', 'var(--blue)'],
  validation: ['validation', 'var(--green)'],
  rejection: ['refus', 'var(--red)'],
  'proposal-withdrawn': ['retrait', 'var(--ink-3)'],
  feedback: ['retour', 'var(--ink-3)'],
};

export function viewAgents(s: any) {
  const agents = s.agents || [];
  const range = state.agentRange;
  const seg = `<span class="seg">${[1, 6, 24, 0].map((h) => `<button type="button" data-range="${h}" aria-pressed="${h === range}">${h === 0 ? 'tout' : `${h} h`}</button>`).join('')}</span>`;
  const now = Date.now();
  const first = Math.min(...(s.timeline || []).map((e: any) => new Date(e.at).getTime()), now - 3600 * 1000);
  const from = range ? now - range * 3600 * 1000 : first - Math.max(60000, (now - first) * 0.02);
  const events = (s.timeline || []).filter((e: any) => new Date(e.at).getTime() >= from);
  const activeOf = (a: any) => a.open.length || now - new Date(a.last).getTime() < 3600 * 1000;
  const active = agents.filter(activeOf);
  const idle = agents.filter((a: any) => !activeOf(a));
  const listed = state.agentsAll ? [...active, ...idle] : active;
  const lanes = [...new Set(listed.map((a: any) => a.agent))].filter((a) => events.some((e: any) => e.agent === a)) as string[];
  const width = Math.max(320, (byId('main').clientWidth || 900) - 26);
  const longest = Math.max(0, ...listed.map((a: any) => agentName(a.agent).length));
  const labelW = width < 560 ? 0 : Math.min(Math.round(width * 0.42), Math.max(140, Math.ceil(longest * 6.4) + 16));
  const laneH = width < 560 ? 38 : 26;
  const top = 8;
  const plotW = width - labelW - 8;
  const height = top + lanes.length * laneH + 24;
  const x = (t: any) => labelW + ((new Date(t).getTime() - from) / (now - from)) * plotW;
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
    svg += width < 560 ? `<text data-card="agent|${esc(a)}" class="lane-name" x="0" y="${y + 11}">${esc(agentName(a))}</text>` : `<text data-card="agent|${esc(a)}" class="lane-name" x="0" y="${mid + 4}">${esc(agentName(a))}</text>`;
    for (const e of events.filter((e: any) => e.agent === a)) {
      const [label, color] = EVENT[e.kind] || [e.kind, 'var(--ink-3)'];
      const xx = x(e.at).toFixed(1);
      if (e.kind === 'replay-started') svg += `<rect data-tip="${esc(agentName(a))}, ${label}, ${time(e.at)}" x="${(x(e.at) - 1.5).toFixed(1)}" y="${mid - 8}" width="3" height="16" fill="${color}"></rect>`;
      else if (e.kind === 'proposal') svg += `<path data-tip="${esc(agentName(a))}, ${label}, ${time(e.at)}" d="M${xx} ${mid - 7} L${(x(e.at) + 7).toFixed(1)} ${mid} L${xx} ${mid + 7} L${(x(e.at) - 7).toFixed(1)} ${mid} Z" fill="${color}"></path>`;
      else if (e.kind === 'action') svg += `<rect data-tip="${esc(agentName(a))}, ${label}, ${time(e.at)}" x="${xx}" y="${mid - 4}" width="2" height="8" fill="${color}"></rect>`;
      else if (e.kind === 'feedback') svg += `<circle data-tip="${esc(agentName(a))}, ${label}, ${time(e.at)}" cx="${xx}" cy="${mid}" r="4" fill="var(--surface)" stroke="${color}" stroke-width="1.5"></circle>`;
      else svg += `<rect data-tip="${esc(agentName(a))}, ${label}, ${time(e.at)}" x="${(x(e.at) - 4).toFixed(1)}" y="${mid - 5}" width="8" height="10" rx="1" fill="${color}"></rect>`;
    }
  });
  const shape = (k: any, c: any) => (k === 'feedback' ? `border:1.5px solid ${c};background:var(--surface);border-radius:50%` : k === 'proposal' ? `background:${c};transform:rotate(45deg) scale(.8)` : k === 'replay-started' ? `background:${c};width:3px;height:12px` : k === 'action' ? `background:${c};width:2px;height:9px` : `background:${c}`);
  const legend = `<div class="legend">${Object.entries(EVENT).map(([k, [l, c]]) => `<span><i style="${shape(k, c)}"></i>${l}</span>`).join('')}</div>`;
  const chart = lanes.length ? `<div class="chart"><svg viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" role="img" aria-label="Activité des agents dans le temps">${svg}</svg>${legend}</div>` : empty('Aucune activité sur cette période', '');
  const fold = idle.length
    ? `<button type="button" class="btn fold-btn" data-agents-all aria-expanded="${state.agentsAll}"><svg viewBox="0 0 20 20" aria-hidden="true">${ICON[state.agentsAll ? 'foldOpen' : 'fold']}</svg><span>${plural(idle.length, 'agent inactif', 'agents inactifs')}</span></button>`
    : '';
  const table = agents.length
    ? `<div class="table-wrap"><table class="stack"><thead><tr><th>Agent</th><th>Projet</th><th>Session ouverte</th><th class="n">Sessions</th><th class="n">Actions</th><th class="n">Propositions</th><th class="n">Rejeux demandés</th><th class="n">Décisions</th><th class="n">Retours</th><th>Dernière activité</th></tr></thead><tbody>
      ${listed.map((a: any) => `<tr class="${activeOf(a) ? '' : 'idle'}"><td class="mono lead title">${agentHtml(a.agent)}</td><td class="lead" data-label="projet">${(a.projects || []).map((p: string) => `<span class="proj">${esc(p)}</span>`).join(' ') || '<span class="faint">aucun</span>'}</td><td class="lead" data-label="session ouverte">${a.open.length ? a.open.map((o: any) => `${`<span class="mono">${esc(o.journey)}</span>`} <span class="faint">${plural(o.steps, 'pas', 'pas')}, depuis ${time(o.startedAt)}</span>`).join('<br>') : '<span class="faint">aucune</span>'}</td><td class="n ${a.sessions ? '' : 'zero'}" data-label="sessions">${a.sessions}</td><td class="n ${a.actions ? '' : 'zero'}" data-label="actions">${a.actions}</td><td class="n ${a.proposals ? '' : 'zero'}" data-label="propositions">${a.proposals}</td><td class="n ${a.replays ? '' : 'zero'}" data-label="rejeux demandés">${a.replays}</td><td class="n ${a.decisions ? '' : 'zero'}" data-label="décisions">${a.decisions}</td><td class="n ${a.feedback ? '' : 'zero'}" data-label="retours">${a.feedback}</td><td class="time" data-label="dernière activité">${time(a.last)}</td></tr>`).join('')}
      </tbody></table></div>`
    : empty('Aucune activité d\'agent', '');
  return `<div class="view-head"><h1>Agents connectés</h1></div><div class="filters">${seg}${fold}</div>${chart}<h2>Par agent<span class="faint num">${plural(active.length, 'actif', 'actifs')}</span></h2>${listed.length ? table : '<div class="faint">aucun agent actif</div>'}`;
}
