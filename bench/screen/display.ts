/* Défauts d'affichage d'un pas : par largeur, l'image de la page à cette largeur, éléments en défaut encadrés et numérotés.
 Sert aux rubriques Parcours et Direct. */

export type Defect = {
  rule: string;
  title: string;
  width: number;
  input: string;
  element: string;
  label: string;
  value: string;
  expected: string;
  detail?: string;
  box?: { x: number; y: number; w: number; h: number };
  image?: { id: number; width: number; height: number };
  /** Pas où le même défaut se répète (rubrique Parcours). */
  steps?: number[];
  /** Sévérité : error (défaut) ou indicator (informatif). */
  severity?: 'error' | 'indicator';
};

/** Règles d'affichage vues dans les défauts montrés, pour leur fiche : largeurs, valeur attendue, éléments et pas. */
const rulesSeen = new Map<string, { rule: string; title: string; widths: Set<number>; expected: Set<string>; elements: Map<string, number[]> }>();
export function ruleCard(rule: string) {
  return rulesSeen.get(rule) ?? null;
}

type Helpers = { esc: (v: unknown) => string; tag: (text: unknown, color?: string) => string };

const pct = (v: number, of: number) => `${Math.max(0, Math.min(100, (v / of) * 100)).toFixed(2)}%`;

export function defectsHtml(defects: Defect[], h: Helpers): string {
  const { esc, tag } = h;
  for (const d of defects) {
    const r = rulesSeen.get(d.rule) ?? { rule: d.rule, title: d.title, widths: new Set<number>(), expected: new Set<string>(), elements: new Map<string, number[]>() };
    r.widths.add(d.width);
    r.expected.add(d.expected);
    r.elements.set(d.element, [...new Set([...(r.elements.get(d.element) || []), ...(d.steps || [])])]);
    rulesSeen.set(d.rule, r);
  }
  const shots = [...new Set(defects.map((d) => `${d.width}|${d.image?.id ?? ''}`))];
  return `<div class="dp">${shots
    .map((shotKey) => {
      const list = defects.filter((d) => `${d.width}|${d.image?.id ?? ''}` === shotKey);
      const width = list[0].width;
      const image = list[0].image;
      const boxes = image
        ? list
            .map((d, i) =>
              d.box && d.box.y < image.height
                ? `<i class="dp-box" style="left:${pct(d.box.x, image.width)};top:${pct(d.box.y, image.height)};width:${pct(Math.max(d.box.w, 2), image.width)};height:${pct(Math.max(d.box.h, 2), image.height)}${d.severity === 'indicator' ? ';border-color:var(--blue)' : ''}"><b${d.severity === 'indicator' ? ' style="background:var(--blue)"' : ''}>${i + 1}</b></i>`
                : '',
            )
            .join('')
        : '';
      const shot = image
        ? `<a class="dp-shot" href="/api/display/image/${image.id}" target="_blank" rel="noopener"><span class="dp-img" style="aspect-ratio:${image.width} / ${image.height}"><img src="/api/display/image/${image.id}" alt="Page à ${width} px" loading="lazy">${boxes}</span></a>`
        : '<span class="dp-shot dp-none faint">sans image</span>';
      const rows = list
        .map(
          (d, i) => `<li class="dp-row">
        <span class="dp-n num">${i + 1}</span>
        <span class="dp-main"><span class="dp-head" data-card="regle|${esc(d.rule)}" tabindex="0">${tag(d.title, d.severity === 'indicator' ? 'blue' : 'red')}${d.severity === 'indicator' ? tag('indicateur', 'blue') : ''}<span class="mono faint">${esc(d.rule)}</span></span>
        <span class="dp-el mono">${esc(d.element)}${d.label ? ` <span class="faint">« ${esc(d.label)} »</span>` : ''}</span>
        <span class="dp-val">mesuré <b>${esc(d.value)}</b> · attendu ${esc(d.expected)}${d.detail ? ` <span class="faint">${esc(d.detail)}</span>` : ''}</span>
        ${d.steps ? `<span class="faint">pas ${d.steps.join(', ')}</span>` : ''}</span>
      </li>`,
        )
        .join('');
      return `<div class="dp-width"><div class="dp-wh"><b class="num">${width} px</b><span class="faint">${esc(list[0].input)}${list[0].steps ? ` · image du pas ${list[0].steps[0]}` : ''}</span></div>${shot}<ol class="dp-list">${rows}</ol></div>`;
    })
    .join('')}</div>`;
}

/** Défauts de plusieurs pas : un même défaut (règle, largeur, élément, valeurs) se lit une fois, avec ses pas ; image et cadre de son premier pas. */
export function mergeSteps(steps: { step: number; defects: Defect[] }[]): Defect[] {
  const out = new Map<string, Defect>();
  for (const s of steps)
    for (const d of s.defects) {
      const key = JSON.stringify([d.rule, d.width, d.element, d.value, d.expected, d.detail ?? '']);
      const seen = out.get(key);
      if (seen) seen.steps!.push(s.step);
      else out.set(key, { ...d, steps: [s.step] });
    }
  return [...out.values()];
}
