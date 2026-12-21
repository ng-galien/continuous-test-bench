/* Fil nommé d'un parcours HTTP : un bloc par pas, alias d'abord, détail ouvert à la demande, pas en écart ouvert d'office.
 Sert aux rubriques Parcours et Direct. */

type Span = { id: string; parent: string | null; name: string; detail: string; kind: number | null; status: number | null; startMs: number; durationMs: number };
type Diff = { measure: string; kind: string; reference: unknown; observed: unknown };
type Ignored = { measure: string; rules: string[]; reference: string; observed: string };
type Fn = { file: string; name: string; line: number; change: number | null; designated: boolean };
export type HttpView = {
  alias: string;
  method: string;
  path: string;
  request: { headers?: Record<string, string>; json?: unknown; form?: Record<string, string>; body?: string };
  status: number | null;
  headers: Record<string, string>;
  body: unknown;
  captured: Record<string, string>;
  capture: Record<string, string>;
  /** Sorte d'une valeur vérifiée ou ignorée, par chemin dans le corps. */
  marks?: Record<string, { kind: 'liée' | 'forme' | 'ignorée' | 'exacte'; text: string }>;
  diffs: Diff[];
  ignored: Ignored[];
  functions: Fn[];
};
export type ThreadStep = { step: number; state: string; durationMs: number | null; error: string | null; http: HttpView; spans: Span[] };

export type ThreadHelpers = {
  esc: (v: unknown) => string;
  dur: (ms: number | null | undefined) => string;
  tag: (text: unknown, color?: string) => string;
  short: (path: string) => string;
  onChange: () => void;
};

type Line = { depth: number; html: string; path?: string };

const DOT: Record<string, string> = { 'en cours': 'busy pulse', fait: 'ok', écarts: 'bad', impossible: 'bad', 'non enregistré': 'hollow' };
const MEASURE: Record<string, string> = { status: 'statut', body: 'corps', headers: 'en-têtes', latencyMs: 'durée', network: 'requête', console: 'console' };
const CHEVRON_SVG = '<svg viewBox="0 0 20 20" aria-hidden="true"><path d="M7.5 5.5 12.5 10l-5 4.5"/></svg>';

function statusClass(code: number | null): string {
  if (code === null || code === undefined) return '';
  if (code >= 500) return 's5xx';
  if (code >= 400) return 's4xx';
  if (code >= 300) return 's3xx';
  if (code >= 200) return 's2xx';
  return '';
}

function methodClass(method: string): string {
  const m = String(method || '').toUpperCase();
  if (m === 'GET' || m === 'HEAD') return 'm-get';
  if (m === 'POST') return 'm-post';
  if (m === 'PUT' || m === 'PATCH') return 'm-put';
  if (m === 'DELETE') return 'm-delete';
  return '';
}

/** Chemin d'une ligne de corps comparée (« tags[0].books: 2 ») ; chemin d'une capture ($.id → id). */
const diffPath = (line: unknown) => {
  const s = String(line ?? '');
  const i = s.indexOf(': ');
  return i < 0 ? '$' : s.slice(0, i);
};
const diffValue = (line: unknown) => {
  const s = String(line ?? '');
  const i = s.indexOf(': ');
  return i < 0 ? s : s.slice(i + 2);
};
const capturePath = (p: string) => (p === '$' ? '$' : p.replace(/^\$\.?/, ''));

export function createThread(h: ThreadHelpers) {
  const { esc, dur, tag, short } = h;
  const opened = new Set<string>();
  const closed = new Set<string>();

  const pathHtml = (p: string) => esc(p).replace(/\$\{([a-zA-Z0-9_]+)\}/g, '<span class="th-var">$1</span>');

  /** Valeur JSON mise en lignes, chacune avec le chemin de sa valeur dans le corps. */
  function jsonLines(value: unknown): Line[] {
    const out: Line[] = [];
    const walk = (v: unknown, path: string, depth: number, key: string | null, last: boolean) => {
      const prefix = key !== null ? `<span class="th-key">"${esc(key)}"</span>: ` : '';
      const comma = last ? '' : ',';
      if (Array.isArray(v)) {
        if (!v.length) return void out.push({ depth, html: `${prefix}[]${comma}`, path: path || '$' });
        out.push({ depth, html: `${prefix}[` });
        v.forEach((x, i) => walk(x, `${path}[${i}]`, depth + 1, null, i === v.length - 1));
        out.push({ depth, html: `]${comma}` });
      } else if (v && typeof v === 'object') {
        const keys = Object.keys(v);
        if (!keys.length) return void out.push({ depth, html: `${prefix}{}${comma}`, path: path || '$' });
        out.push({ depth, html: `${prefix}{` });
        keys.forEach((k, i) => walk((v as Record<string, unknown>)[k], path ? `${path}.${k}` : k, depth + 1, k, i === keys.length - 1));
        out.push({ depth, html: `}${comma}` });
      } else out.push({ depth, html: `${prefix}${esc(JSON.stringify(v ?? null))}${comma}`, path: path || '$' });
    };
    if (typeof value === 'string') value.split('\n').forEach((l) => out.push({ depth: 0, html: esc(l) }));
    else walk(value, '', 0, null, true);
    return out;
  }

  const lineHtml = (l: { depth: number; html: string }, cls = '', label = '') =>
    `<div class="th-ln ${cls}"><span class="th-g">${esc(label)}</span><span style="padding-left:${l.depth * 2}ch">${l.html}</span></div>`;

  /** Valeur remplacée par une ligne de comparaison : la clé reste, la valeur change. */
  const swap = (l: Line, value: string) => ({ depth: l.depth, html: l.html.replace(/^(<span class="th-key">.*?<\/span>: )?.*?(,?)$/, (_m, k = '', c) => `${k}${esc(value)}${c}`) });

  /** Corps écrit : JSON mis en lignes, variables {{nom}} comprises, sinon texte. */
  function bodyLines(text: string): Line[] {
    try {
      const value = JSON.parse(text.replace(/(?<!")\$\{([a-zA-Z0-9_]+)\}(?!")/g, '"${$1}"'));
      return jsonLines(value).map((l) => ({ ...l, html: l.html.replace(/\$\{([a-zA-Z0-9_]+)\}/g, '<span class="th-var">$1</span>') }));
    } catch {
      return text.split('\n').map((l) => ({ depth: 0, html: pathHtml(l) }));
    }
  }

  function requestPane(v: HttpView) {
    const r = v.request;
    const lines: Line[] = [
      ...Object.entries(r.headers ?? {}).map(([k, x]) => ({ depth: 0, html: `<span class="th-key">${esc(k)}</span>: ${pathHtml(x)}` })),
      ...(r.json !== undefined ? jsonLines(r.json) : []),
      ...(r.body !== undefined ? bodyLines(r.body) : []),
      ...Object.entries(r.form ?? {}).map(([k, x]) => ({ depth: 0, html: `<span class="th-key">${esc(k)}</span>=${pathHtml(x)}` })),
    ];
    return `<div class="th-pane"><div class="th-ph">Requête</div><div class="th-code">${lines.length ? lines.map((l) => lineHtml(l)).join('') : '<div class="th-ln faint"><span class="th-g"></span><span>sans corps</span></div>'}</div></div>`;
  }

  function responsePane(v: HttpView) {
    const born = new Map(Object.entries(v.capture).map(([name, p]) => [capturePath(p), name]));
    const ignored = new Map(v.ignored.filter((x) => x.measure === 'body').map((x) => [diffPath(x.observed), x.rules]));
    const marks = v.marks ?? {};
    const note = (html: string, tip: string) => ` <span class="faint mono" data-tip="${esc(tip)}">${html}</span>`;
    const lines = jsonLines(v.body).map((l) => {
      const mark = l.path ? marks[l.path] : undefined;
      if (l.path && born.has(l.path)) return lineHtml({ ...l, html: `${l.html} <span class="th-var">${esc(born.get(l.path)!)}</span>` }, 'th-capt', '');
      if (mark?.kind === 'ignorée' || (l.path && ignored.has(l.path))) {
        const tip = mark?.kind === 'ignorée' ? mark.text : ignored.get(l.path!)!.join(', ');
        return `<div class="th-ln" data-tip="${esc(tip)}"><span class="th-g"></span><span style="padding-left:${l.depth * 2}ch" class="th-vol">${l.html}</span>${note('ignorée', tip)}</div>`;
      }
      if (mark?.kind === 'liée') {
        const name = /\{\{\s*([A-Za-z0-9_]+)\s*\}\}/.exec(mark.text)?.[1] ?? mark.text;
        return lineHtml({ ...l, html: `${l.html} <span class="th-var" data-tip="${esc(mark.text)}">${esc(name)}</span>` });
      }
      if (mark?.kind === 'forme') return lineHtml({ ...l, html: `${l.html}${note(esc(mark.text), `forme : ${mark.text}`)}` });
      return lineHtml(l);
    });
    const head = Object.entries(v.headers).filter(([k]) => k !== 'content-type');
    return `<div class="th-pane"><div class="th-ph">Réponse</div><div class="th-code">${head.map(([k, x]) => lineHtml({ depth: 0, html: `<span class="th-key">${esc(k)}</span>: ${esc(x)}` })).join('')}${lines.join('') || '<div class="th-ln faint"><span class="th-g"></span><span>sans corps</span></div>'}</div></div>`;
  }

  /** Corps observé, lignes en écart remplacées par la référence puis l'observé ; statut et en-têtes en tête. */
  function diffPane(v: HttpView) {
    const out: string[] = [];
    for (const d of v.diffs.filter((x) => x.measure !== 'body')) {
      const label = MEASURE[d.measure] || d.measure;
      if (d.reference !== null && d.reference !== undefined) out.push(lineHtml({ depth: 0, html: `<span class="th-key">${esc(label)}</span> ${esc(typeof d.reference === 'string' ? d.reference : JSON.stringify(d.reference))}` }, 'ref', 'référence'));
      if (d.observed !== null && d.observed !== undefined) out.push(lineHtml({ depth: 0, html: `<span class="th-key">${esc(label)}</span> ${esc(typeof d.observed === 'string' ? d.observed : JSON.stringify(d.observed))}` }, 'obs', 'observé'));
    }
    const lines = jsonLines(v.body);
    const paths = new Set(lines.map((l) => l.path).filter(Boolean));
    const all = v.diffs.filter((x) => x.measure === 'body');
    const loose = all.filter((d) => d.kind !== 'removed' && !paths.has(diffPath(d.observed)));
    for (const d of loose) {
      out.push(lineHtml({ depth: 0, html: esc(String(d.reference)) }, 'ref', 'référence'));
      out.push(lineHtml({ depth: 0, html: esc(String(d.observed)) }, 'obs', 'observé'));
    }
    const body = all.filter((d) => !loose.includes(d));
    const changed = new Map(body.filter((d) => d.kind === 'changed').map((d) => [diffPath(d.observed), d]));
    const added = new Set(body.filter((d) => d.kind === 'added').map((d) => diffPath(d.observed)));
    for (const l of lines) {
      const d = l.path ? changed.get(l.path) : undefined;
      if (d) {
        out.push(lineHtml(swap(l, diffValue(d.reference)), 'ref', 'référence'));
        out.push(lineHtml(swap(l, diffValue(d.observed)), 'obs', 'observé'));
      } else if (l.path && added.has(l.path)) out.push(lineHtml(l, 'obs', 'observé'));
      else out.push(lineHtml(l));
    }
    for (const d of body.filter((x) => x.kind === 'removed')) out.push(lineHtml({ depth: 0, html: esc(String(d.reference)) }, 'ref', 'référence'));
    return `<div class="th-pane th-diff"><div class="th-code">${out.join('')}</div></div>`;
  }

  /** Route, fonctions du serveur et requêtes SQL du pas ; durées et barres tirées des traces. */
  function serverTable(v: HttpView, spans: Span[]) {
    const useful = spans.filter((s) => s.kind === 2 || s.name.startsWith('pg.query'));
    const t0 = useful.length ? Math.min(...useful.map((s) => s.startMs)) : 0;
    const range = Math.max(1, ...useful.map((s) => s.startMs + s.durationMs - t0));
    const bar = (s: Span | undefined, cls = '') =>
      s ? `<span class="th-wf"><i class="${cls}" style="left:${(((s.startMs - t0) / range) * 100).toFixed(1)}%;width:${Math.max(1, (s.durationMs / range) * 100).toFixed(1)}%"></i></span>` : '<span class="th-slot"></span>';
    const ms = (s: Span | undefined) => `<span class="th-ed num">${s ? esc(s.durationMs < 10 ? `${s.durationMs.toFixed(1).replace('.', ',')} ms` : dur(s.durationMs)) : ''}</span>`;
    const server = useful.find((s) => s.kind === 2);
    const fnRow = (f: Fn, span?: Span) =>
      `<span class="th-en ${f.designated ? 'hot' : ''}">${esc(f.name)}</span><span class="th-el"><a href="#couverture" class="src-link" data-source="${esc(f.file)}|${f.line}">${esc(short(f.file))}:${f.line}</a>${f.designated && f.change ? tag(`changement ${f.change}`) : ''}</span>${bar(span, f.designated ? 'hot' : '')}${ms(span)}`;
    const route = v.functions.find((f) => / \//.test(f.name));
    const rows: string[] = [];
    if (route) rows.push(fnRow(route, server));
    else if (server) rows.push(`<span class="th-en">${esc(server.detail || server.name)}</span><span class="th-el"></span>${bar(server)}${ms(server)}`);
    for (const f of v.functions) if (f !== route) rows.push(fnRow(f));
    for (const s of useful.filter((x) => x.name.startsWith('pg.query'))) {
      const db = /^pg\.query:\S+ (\S+)/.exec(s.name)?.[1];
      const sql = (s.detail || s.name).split(/\s+/);
      rows.push(`<span class="th-en" data-tip="${esc(s.detail)}">${esc(sql.slice(0, 4).join(' '))}${sql.length > 4 ? ' …' : ''}</span><span class="th-el">${db ? `base ${esc(db)}` : 'base'}</span>${bar(s, 'sql')}${ms(s)}`);
    }
    if (!rows.length) return '';
    return `<div class="th-sv"><span class="th-svh">Exécuté sur le serveur</span><span class="th-svh">Fichier</span><span class="th-svh">Durée</span><span class="th-svh"></span>${rows.join('')}</div>`;
  }

  const key = (scope: string, s: ThreadStep) => `${scope}|${s.step}`;
  const isOpen = (scope: string, s: ThreadStep) => {
    const k = key(scope, s);
    return opened.has(k) || (s.state === 'écarts' && !closed.has(k)) || (s.state === 'impossible' && !closed.has(k));
  };

  function stepHtml(scope: string, s: ThreadStep) {
    const v = s.http;
    const open = isOpen(scope, s);
    const bad = s.state === 'écarts' || s.state === 'impossible';
    const measures = [...new Set(v.diffs.map((d) => MEASURE[d.measure] || d.measure))];
    const captured = Object.entries(v.captured).map(([k, x]) => `<span class="th-capt-tag mono">${esc(k)} = ${esc(x)}</span>`).join('');
    const detail = open
      ? `${s.error ? `<div class="warn">${esc(s.error)}</div>` : ''}${bad && v.diffs.length ? diffPane(v) : `<div class="th-two">${requestPane(v)}${responsePane(v)}</div>`}${serverTable(v, s.spans)}`
      : '';
    const statusBadge = v.status !== null && v.status !== undefined
      ? `<span class="http-status num ${statusClass(v.status)}">${v.status}</span>`
      : '';
    return `<div class="th-blk ${bad ? 'bad' : ''} ${open ? 'open' : ''}">
      <div class="th-rail"><span class="dot ${DOT[s.state] || ''}" data-tip="${esc(s.state)}"></span><span class="th-n num">${s.step}</span><span class="th-bar"></span></div>
      <div class="th-bd">
        <div class="th-head" role="button" tabindex="0" data-thread-step="${esc(key(scope, s))}" aria-expanded="${open}" aria-label="Pas ${s.step} : ${esc(v.alias)}">
          <div class="th-nh"><span class="th-chev">${CHEVRON_SVG}</span><span class="th-al">${esc(v.alias)}</span>${captured}${bad && measures.length ? tag(`écart sur ${measures.join(', ')}`, 'amber') : ''}
            <span class="th-nr">${statusBadge}<span class="num">${s.durationMs === null ? '' : esc(dur(s.durationMs))}</span></span></div>
          <div class="th-sub"><span class="http-meth ${methodClass(v.method)}">${esc(v.method)}</span><span>${pathHtml(v.path)}</span></div>
        </div>
        ${detail}
      </div>
    </div>`;
  }

  /** Fil entier ; scope distingue les fils affichés ensemble (parcours, exécution). */
  function html(scope: string, steps: ThreadStep[]) {
    return `<div class="th-card">${steps.map((s) => stepHtml(scope, s)).join('')}</div>`;
  }

  function click(target: HTMLElement): boolean {
    const b = target.closest<HTMLElement>('[data-thread-step]');
    if (!b) return false;
    const k = b.dataset.threadStep!;
    if (b.getAttribute('aria-expanded') === 'true') {
      opened.delete(k);
      closed.add(k);
    } else {
      closed.delete(k);
      opened.add(k);
    }
    h.onChange();
    return true;
  }

  return { html, click };
}
