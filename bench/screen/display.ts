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
};

type Helpers = { esc: (v: unknown) => string; tag: (text: unknown, color?: string) => string };

const pct = (v: number, of: number) => `${Math.max(0, Math.min(100, (v / of) * 100)).toFixed(2)}%`;

export function defectsHtml(defects: Defect[], h: Helpers): string {
  const { esc, tag } = h;
  const widths = [...new Set(defects.map((d) => d.width))].sort((a, b) => a - b);
  return `<div class="dp">${widths
    .map((width) => {
      const list = defects.filter((d) => d.width === width);
      const image = list.find((d) => d.image)?.image;
      const boxes = image
        ? list
            .map((d, i) =>
              d.box && d.box.y < image.height
                ? `<i class="dp-box" style="left:${pct(d.box.x, image.width)};top:${pct(d.box.y, image.height)};width:${pct(Math.max(d.box.w, 2), image.width)};height:${pct(Math.max(d.box.h, 2), image.height)}"><b>${i + 1}</b></i>`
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
        <span class="dp-main"><span class="dp-head">${tag(d.title, 'red')}<span class="mono faint">${esc(d.rule)}</span></span>
        <span class="dp-el mono">${esc(d.element)}${d.label ? ` <span class="faint">« ${esc(d.label)} »</span>` : ''}</span>
        <span class="dp-val">mesuré <b>${esc(d.value)}</b> · attendu ${esc(d.expected)}${d.detail ? ` <span class="faint">${esc(d.detail)}</span>` : ''}</span></span>
      </li>`,
        )
        .join('');
      return `<div class="dp-width"><div class="dp-wh"><b class="num">${width} px</b><span class="faint">${esc(list[0].input)}</span></div>${shot}<ol class="dp-list">${rows}</ol></div>`;
    })
    .join('')}</div>`;
}
