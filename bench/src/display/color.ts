/** Lecture d'une couleur CSS, la seule du banc : employée telle quelle par les règles et envoyée dans la page mesurée. */

export type RgbColor = { r: number; g: number; b: number; a: number };
export type ColorReader = (value: string | undefined) => RgbColor | null;

/**
 * Lit une couleur CSS en composantes sRGB de 0 à 255, ramenées dans la gamme de l'écran : nom, hexadécimal, `rgb`, `hsl`,
 * `hwb`, `lab`, `lch`, `oklab`, `oklch` et `color()`. `null` pour une couleur transparente ou un texte qui n'en est pas une.
 * Passée à l'évaluation dans la page : elle n'emploie rien hors de son corps.
 */
export function parseColor(value: string | undefined): RgbColor | null {
  type Triple = readonly [number, number, number];
  const text = (value ?? '').trim().toLowerCase();
  if (!text || text === 'transparent') return null;
  const bounded = (n: number) => Math.min(255, Math.max(0, n));
  const opaque = ([r, g, b]: Triple, a: number): RgbColor | null => (a > 0 ? { r: bounded(r), g: bounded(g), b: bounded(b), a: Math.min(1, a) } : null);
  const fromHex = (digits: string): RgbColor | null => {
    const full = digits.length < 6 ? [...digits].map((digit) => digit + digit).join('') : digits;
    const part = (at: number) => Number.parseInt(full.slice(at, at + 2), 16);
    return opaque([part(0), part(2), part(4)], full.length === 8 ? part(6) / 255 : 1);
  };
  const hex = /^#([0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/.exec(text);
  if (hex) return fromHex(hex[1]);
  const call = /^([a-z]+)\((.*)\)$/s.exec(text);
  if (!call) {
    if (!/^[a-z]+$/.test(text)) return null;
    const names =
      'aliceblue f0f8ff antiquewhite faebd7 aqua 00ffff aquamarine 7fffd4 azure f0ffff beige f5f5dc bisque ffe4c4 black 000000 blanchedalmond ffebcd blue 0000ff blueviolet 8a2be2 brown a52a2a burlywood deb887 cadetblue 5f9ea0 chartreuse 7fff00 chocolate d2691e coral ff7f50 cornflowerblue 6495ed cornsilk fff8dc crimson dc143c cyan 00ffff darkblue 00008b darkcyan 008b8b darkgoldenrod b8860b darkgray a9a9a9 darkgreen 006400 darkgrey a9a9a9 darkkhaki bdb76b darkmagenta 8b008b darkolivegreen 556b2f darkorange ff8c00 darkorchid 9932cc darkred 8b0000 darksalmon e9967a darkseagreen 8fbc8f darkslateblue 483d8b darkslategray 2f4f4f darkslategrey 2f4f4f darkturquoise 00ced1 darkviolet 9400d3 deeppink ff1493 deepskyblue 00bfff dimgray 696969 dimgrey 696969 dodgerblue 1e90ff firebrick b22222 floralwhite fffaf0 forestgreen 228b22 fuchsia ff00ff gainsboro dcdcdc ghostwhite f8f8ff gold ffd700 goldenrod daa520 gray 808080 green 008000 greenyellow adff2f grey 808080 honeydew f0fff0 hotpink ff69b4 indianred cd5c5c indigo 4b0082 ivory fffff0 khaki f0e68c lavender e6e6fa lavenderblush fff0f5 lawngreen 7cfc00 lemonchiffon fffacd lightblue add8e6 lightcoral f08080 lightcyan e0ffff lightgoldenrodyellow fafad2 lightgray d3d3d3 lightgreen 90ee90 lightgrey d3d3d3 lightpink ffb6c1 lightsalmon ffa07a lightseagreen 20b2aa lightskyblue 87cefa lightslategray 778899 lightslategrey 778899 lightsteelblue b0c4de lightyellow ffffe0 lime 00ff00 limegreen 32cd32 linen faf0e6 magenta ff00ff maroon 800000 mediumaquamarine 66cdaa mediumblue 0000cd mediumorchid ba55d3 mediumpurple 9370db mediumseagreen 3cb371 mediumslateblue 7b68ee mediumspringgreen 00fa9a mediumturquoise 48d1cc mediumvioletred c71585 midnightblue 191970 mintcream f5fffa mistyrose ffe4e1 moccasin ffe4b5 navajowhite ffdead navy 000080 oldlace fdf5e6 olive 808000 olivedrab 6b8e23 orange ffa500 orangered ff4500 orchid da70d6 palegoldenrod eee8aa palegreen 98fb98 paleturquoise afeeee palevioletred db7093 papayawhip ffefd5 peachpuff ffdab9 peru cd853f pink ffc0cb plum dda0dd powderblue b0e0e6 purple 800080 rebeccapurple 663399 red ff0000 rosybrown bc8f8f royalblue 4169e1 saddlebrown 8b4513 salmon fa8072 sandybrown f4a460 seagreen 2e8b57 seashell fff5ee sienna a0522d silver c0c0c0 skyblue 87ceeb slateblue 6a5acd slategray 708090 slategrey 708090 snow fffafa springgreen 00ff7f steelblue 4682b4 tan d2b48c teal 008080 thistle d8bfd8 tomato ff6347 turquoise 40e0d0 violet ee82ee wheat f5deb3 white ffffff whitesmoke f5f5f5 yellow ffff00 yellowgreen 9acd32';
    const named = new RegExp(`(?:^| )${text} ([0-9a-f]{6})`).exec(names);
    return named ? fromHex(named[1]) : null;
  }
  const words = call[2].split(/[\s,/]+/).filter(Boolean);
  const form = call[1] === 'color' ? (words.shift() ?? '') : call[1].replace(/^(rgb|hsl)a$/, '$1');
  if (words.length < 3) return null;
  /** Nombre d'une composante ; un pourcentage est une part de `whole`, un angle se rend en degrés. */
  const number = (word: string | undefined, whole: number) => {
    if (word === undefined || word === 'none') return 0;
    const n = Number.parseFloat(word);
    if (word.endsWith('%')) return (n / 100) * whole;
    if (word.endsWith('turn')) return n * 360;
    if (word.endsWith('grad')) return n * 0.9;
    return word.endsWith('rad') ? (n * 180) / Math.PI : n;
  };
  const alpha = words[3] === undefined ? 1 : number(words[3], 1);
  const read = (...wholes: Triple): Triple => [number(words[0], wholes[0]), number(words[1], wholes[1]), number(words[2], wholes[2])];
  const through = (rows: readonly [Triple, Triple, Triple], [x, y, z]: Triple): Triple => {
    const row = ([a, b, c]: Triple) => a * x + b * y + c * z;
    return [row(rows[0]), row(rows[1]), row(rows[2])];
  };
  const each = ([x, y, z]: Triple, change: (n: number) => number): Triple => [change(x), change(y), change(z)];
  const signed = (change: (n: number) => number) => (n: number) => Math.sign(n) * change(Math.abs(n));
  const linear = signed((n) => (n <= 0.04045 ? n / 12.92 : ((n + 0.055) / 1.055) ** 2.4));
  const encoded = signed((n) => (n <= 0.0031308 ? n * 12.92 : 1.055 * n ** (1 / 2.4) - 0.055));
  const shown = (rgb: Triple) => opaque(each(rgb, (n) => encoded(n) * 255), alpha);
  const fromD65 = (xyz: Triple) =>
    shown(through([[3.2409699419, -1.5373831776, -0.4986107603], [-0.9692436363, 1.8759675015, 0.0415550574], [0.0556300797, -0.2039769589, 1.0569715142]], xyz));
  const fromD50 = (xyz: Triple) =>
    fromD65(through([[0.9554734527, -0.0230985368, 0.0632593087], [-0.028369707, 1.009995458, 0.021041399], [0.0123140016, -0.0205076964, 1.3303659366]], xyz));
  const fromLab = ([l, a, b]: Triple) => {
    const fy = (l + 16) / 116;
    const back = (f: number) => (f ** 3 > 216 / 24389 ? f ** 3 : (116 * f - 16) / (24389 / 27));
    return fromD50([0.9642956764 * back(fy + a / 500), back(fy), 0.8251046025 * back(fy - b / 200)]);
  };
  const fromOklab = (lab: Triple) => {
    const cones = through([[1, 0.3963377774, 0.2158037573], [1, -0.1055613458, -0.0638541728], [1, -0.0894841775, -1.291485548]], lab);
    return shown(through([[4.0767416621, -3.3077115913, 0.2309699292], [-1.2684380046, 2.6097574011, -0.3413193965], [-0.0041960863, -0.7034186147, 1.707614701]], each(cones, (n) => n ** 3)));
  };
  const flat = ([l, chroma, hue]: Triple): Triple => [l, chroma * Math.cos((hue * Math.PI) / 180), chroma * Math.sin((hue * Math.PI) / 180)];
  /** Teinte pure, de 0 à 1 par composante. */
  const pure = (hue: number): Triple => each([0, 8, 4], (n) => {
    const k = (n + (((hue % 360) + 360) % 360) / 30) % 12;
    return 0.5 - 0.5 * Math.max(-1, Math.min(k - 3, 9 - k, 1));
  });
  switch (form) {
    case 'rgb':
      return opaque(read(255, 255, 255), alpha);
    case 'hsl': {
      const [hue, s, l] = read(360, 100, 100);
      const reach = (s / 100) * Math.min(l / 100, 1 - l / 100);
      return opaque(each(pure(hue), (n) => (l / 100 + reach * (2 * n - 1)) * 255), alpha);
    }
    case 'hwb': {
      const [hue, white, black] = read(360, 100, 100);
      const sum = Math.max(100, white + black);
      return opaque(each(pure(hue), (n) => ((n * (sum - white - black) + white) / sum) * 255), alpha);
    }
    case 'lab':
      return fromLab(read(100, 125, 125));
    case 'lch':
      return fromLab(flat(read(100, 150, 360)));
    case 'oklab':
      return fromOklab(read(1, 0.4, 0.4));
    case 'oklch':
      return fromOklab(flat(read(1, 0.4, 360)));
    case 'srgb':
      return opaque(each(read(1, 1, 1), (n) => n * 255), alpha);
    case 'srgb-linear':
      return shown(read(1, 1, 1));
    case 'display-p3':
      return fromD65(through([[0.4865709486, 0.2656676932, 0.1982172852], [0.2289745641, 0.6917385218, 0.0792869141], [0, 0.0451133819, 1.0439443689]], each(read(1, 1, 1), linear)));
    case 'a98-rgb':
      return fromD65(through([[0.5766690429, 0.1855582379, 0.1882286462], [0.2973449753, 0.6273635663, 0.0752914585], [0.0270313614, 0.0706888525, 0.9913375368]], each(read(1, 1, 1), signed((n) => n ** (563 / 256)))));
    case 'rec2020':
      return fromD65(through([[0.6369580483, 0.1446169036, 0.1688809752], [0.262700212, 0.6779980715, 0.0593017165], [0, 0.028072693, 1.0609850577]], each(read(1, 1, 1), signed((n) => (n < 0.0812428583 ? n / 4.5 : ((n + 0.0992968268) / 1.0992968268) ** (1 / 0.45))))));
    case 'prophoto-rgb':
      return fromD50(through([[0.7977604897, 0.1351791874, 0.0313493495], [0.2880711282, 0.7118432178, 0.000085654], [0, 0, 0.8251046026]], each(read(1, 1, 1), signed((n) => (n <= 16 / 512 ? n / 16 : n ** 1.8)))));
    case 'xyz':
    case 'xyz-d65':
      return fromD65(read(1, 1, 1));
    case 'xyz-d50':
      return fromD50(read(1, 1, 1));
    default:
      return null;
  }
}

/**
 * Fonction de page qui reçoit `parseColor` : seul le texte d'une fonction est envoyé dans la page, le lecteur de couleur y
 * part donc avec elle. Le nom de la fonction reste le sien, sous lequel la page la garde.
 */
export function withColors<A, R>(read: (arg: A, parse: ColorReader) => R): (arg: A) => R {
  const whole = (arg: A): R => read(arg, parseColor);
  Object.defineProperty(whole, 'name', { value: read.name });
  whole.toString = () => `(arg) => (${read.toString()})(arg, ${parseColor.toString()})`;
  return whole;
}
