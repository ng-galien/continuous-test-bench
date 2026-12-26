import fs from 'node:fs';
import path from 'node:path';
import * as z from 'zod';
import { parseDisplayConfig, type DisplayConfig } from '../display/config.ts';
import { displayRules } from '../display/rules.ts';
import { schemaField, versionField, type Fault } from '../settings/versions.ts';
import { bounds, label, level, parsed, repeated, slug, soundRead } from './contract.ts';

/** Contrat commun : règles de tout jeu d'un projet, vérifiées sur sa seule page, et fiche qui les applique à un jeu. */

const name = z.string().regex(/^[a-z][A-Za-z0-9-]*$/, { error: 'nom en lettres, chiffres et tirets' });
const text = z.string().min(1);
const json = z.json();
const ms = z.number().int().min(0).max(120_000);
const share = z.number().min(0).max(1);
const pixels = z.number().int().min(200).max(4000);

const ref = z
  .union([name, z.strictObject({ element: name, with: text.describe('Suite du sélecteur : [aria-expanded="true"]') })])
  .describe('Élément nommé par la fiche ou le référentiel');
export type Ref = z.infer<typeof ref>;

const pattern = z.string().min(1).refine(
  (source) => {
    try {
      return Boolean(new RegExp(source, 'u'));
    } catch {
      return false;
    }
  },
  { message: 'expression régulière invalide' },
);

/** Couleurs calculées qu'une mesure compare. */
export const colorProperties = ['background-color', 'color', 'border-top-color', 'border-right-color', 'border-bottom-color', 'border-left-color', 'outline-color', 'fill', 'stroke'] as const;
export type ColorProperty = (typeof colorProperties)[number];
const property = z.enum(colorProperties).optional().describe('background-color par défaut : le fond tel que peint, ancêtres compris');

/** Message reconnu quand il porte ces valeurs, à toute profondeur. */
const match = z.record(z.string(), json);

const measure = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('count'), target: ref, pattern: pattern.optional() }).describe('Éléments visibles, dont le texte suit pattern'),
  z.strictObject({ kind: z.literal('present'), target: ref, pattern: pattern.optional() }).describe('Éléments de la page, visibles ou non, dont le texte suit pattern'),
  z.strictObject({ kind: z.literal('style'), target: ref, property: text, pattern }).describe('Éléments dont le style calculé s’écarte de pattern'),
  z
    .strictObject({
      kind: z.literal('box'),
      target: ref,
      read: z.enum(['side', 'touch', 'height', 'height-share', 'aside', 'above', 'outside', 'cover', 'gap', 'stretch', 'alpha']),
    })
    .describe('Place des éléments visibles, au pire d’entre eux : petit côté, petit côté de la zone qui répond au doigt, hauteur, marge des bords, débord, part de l’écran, écart entre voisins, déformation d’un canvas, opacité du fond'),
  z.strictObject({ kind: z.literal('scroll') }).describe('Pixels du document hors de la fenêtre'),
  z.strictObject({ kind: z.literal('number'), target: ref, minus: name.optional() }).describe('Nombre écrit dans un élément, ou son écart avec une valeur notée ; une durée en secondes'),
  z.strictObject({ kind: z.literal('moves'), target: ref, during: ms }).describe('Changements du texte affiché pendant cette durée'),
  z.strictObject({ kind: z.literal('words'), pattern }).describe('Textes et noms affichés qui suivent pattern'),
  z.strictObject({ kind: z.literal('same-words'), as: name }).describe('Part des textes affichés aussi à la fin de cette scène'),
  z.strictObject({ kind: z.literal('unnamed') }).describe('Commandes sans nom accessible'),
  z.strictObject({ kind: z.literal('brightness'), target: ref }).describe('Clarté moyenne d’un élément à l’image, de 0 à 1'),
  z.strictObject({ kind: z.literal('contrast'), target: ref }).describe('Plus faible contraste des textes, tels qu’affichés'),
  z.strictObject({ kind: z.literal('animated') }).describe('Éléments visibles qui portent une animation ou une transition'),
  z
    .strictObject({ kind: z.literal('message'), match, read: z.enum(['count', 'bytes', 'odd']), path: text.optional(), pattern: pattern.optional() })
    .describe('Messages reçus par la page hôte : nombre, plus gros en octets, ou nombre dont la valeur à path s’écarte de pattern'),
  z.strictObject({ kind: z.literal('storage'), pattern }).describe('Entrées du stockage local dont la valeur suit pattern'),
  z.strictObject({ kind: z.literal('unblocked') }).describe('Part des glissements du doigt que la page laisse au navigateur'),
  z.strictObject({ kind: z.literal('reach'), target: ref, finger: z.number().int().min(1).max(5) }).describe('Pixels entre un doigt posé et le centre de l’élément'),
  z.strictObject({ kind: z.literal('reachable'), target: ref }).describe('Part des éléments qu’un doigt atteint là où ils sont, sans défilement : dans la vue et à découvert'),
  z
    .strictObject({
      kind: z.literal('color'),
      target: ref,
      property,
      to: z.union([z.strictObject({ target: ref, property }), z.strictObject({ kept: name })], { error: 'target ou kept attendu' }).describe('Autre élément, ou état gardé par la commande keep'),
      read: z.enum(['distance', 'contrast']).describe('Écart perçu (oklab, 0 à 100) ou contraste (WCAG, 1 à 21)'),
    })
    .describe('Plus petit écart entre la couleur des éléments et une autre'),
  z
    .strictObject({ kind: z.literal('changed'), target: ref, since: name, delta: z.number().int().min(1).max(255).optional().describe('Niveaux d’écart d’un pixel changé ; 16 par défaut') })
    .describe('Part de l’image de l’élément qui diffère de son état gardé par keep ; 1 quand sa taille a changé'),
  z.strictObject({ kind: z.literal('sound'), ...soundRead }).describe('Son du jeu relevé dans la page ; peak : depuis l’ouverture ou la commande forget'),
  z.strictObject({ kind: z.literal('display'), rules: z.array(text).min(1) }).describe('Défauts d’affichage de ces règles, à toutes les largeurs du projet'),
  z.strictObject({ kind: z.literal('faults'), of: z.enum(['console', 'network', 'foreign']) }).describe('Erreurs, requêtes en échec ou requêtes vers une autre origine, sur toutes les scènes jouées'),
  z.strictObject({ kind: z.literal('weight') }).describe('Octets de la page compressée (gzip 9)'),
  z.strictObject({ kind: z.literal('source'), pattern }).describe('Passages du texte de la page qui suivent pattern'),
]);
export type RuleMeasure = z.infer<typeof measure>;
/** Mesures de la page entière, prises sans scène. */
const wholeKinds: readonly RuleMeasure['kind'][] = ['faults', 'weight', 'source'];

const spot = z.union([z.tuple([share, share]).describe('Parts de la largeur et de la hauteur de l’écran'), z.strictObject({ on: ref })]);
export type Spot = z.infer<typeof spot>;

const step = z.union(
  [
    z.strictObject({ do: name }).describe('Suite de commandes nommée'),
    z.strictObject({ tap: ref }).describe('Toucher ou clic, l’élément amené dans la vue au besoin'),
    z.strictObject({ touch: ref }).describe('Toucher ou clic là où l’élément est, sans défilement ; échoue quand il est hors de la vue ou recouvert'),
    z.strictObject({ down: z.array(text).min(1) }).describe('Touches enfoncées'),
    z.strictObject({ up: z.array(text).min(1) }).describe('Touches relâchées'),
    z.strictObject({ finger: z.number().int().min(1).max(5), at: spot }).describe('Doigt posé, ou glissé s’il l’est déjà'),
    z.strictObject({ lift: z.number().int().min(1).max(5) }),
    z.strictObject({ run: ms }).describe('Temps de jeu laissé à la page'),
    z.strictObject({ until: measure, expected: bounds, within: ms }),
    z.strictObject({ send: match }).describe('Message de la page hôte au jeu'),
    z.strictObject({ resize: z.tuple([pixels, pixels]) }),
    z.strictObject({ hidden: z.boolean() }).describe('Onglet masqué, sans image, ou repris'),
    z.strictObject({ note: name, of: ref }).describe('Garde le nombre affiché'),
    z.strictObject({ keep: name, of: ref }).describe('Garde l’image et les couleurs de l’élément, pour color et changed'),
    z.strictObject({ restyle: ref, css: z.record(z.string().regex(/^-?[a-z-]+$/, { error: 'propriété CSS attendue' }), text) }).describe('Impose ces propriétés aux éléments : défaut provoqué d’une contre-épreuve'),
    z.strictObject({ forget: z.literal(true) }).describe('Oublie messages et gestes relevés'),
    z.strictObject({ call: z.string().regex(/^[A-Za-z_$][\w$]*(\.[A-Za-z_$][\w$]*)*$/, { error: 'chemin de fonction attendu' }), with: z.array(json).optional() }).describe('Fonction de la page, par son chemin'),
  ],
  { error: 'commande inconnue' },
);
export type Step = z.infer<typeof step>;

const screen = z.strictObject({ width: pixels, height: pixels, touch: z.boolean(), scale: z.number().min(1).max(4).optional().describe('Pixels par point ; 1 par défaut') });

const scene = z
  .strictObject({
    screen: name.optional(),
    after: name.optional().describe('Suit cette scène sur la même page, et les suites déjà jouées'),
    framed: z.boolean().optional().describe('Dans le cadre de la page hôte ; vrai par défaut'),
    query: z.record(z.string(), z.string()).optional(),
    saved: z.union([z.strictObject({ scene: name }), z.strictObject({ state: name })]).optional().describe('État rendu au jeu : dernière sauvegarde d’une scène, ou état de la fiche si elle le donne'),
    reducedMotion: z.boolean().optional(),
    safeArea: z.number().int().min(0).max(100).optional().describe('Marge sûre des quatre bords, en pixels ; page seule, sans cadre'),
    steps: z.array(step).default([]),
  })
  .refine((s) => (s.screen === undefined) !== (s.after === undefined), { message: 'screen ou after attendu' });
export type Scene = z.infer<typeof scene>;

const inverse = z
  .union([z.strictObject({ scene: name, absent: bounds.optional() }), z.strictObject({ steps: z.array(step).min(1), absent: bounds.optional() })], { error: 'scene ou steps attendu' })
  .describe('Contre-épreuve, jouée par --inverse : une autre scène, ou des commandes à la suite de celle-ci, où la mesure doit tomber dans absent ou, à défaut, hors de expected');

const check = z.strictObject({ label: text, scene: name.optional(), measure, expected: bounds, inverse: inverse.optional() });
export type Check = z.infer<typeof check>;

const ruleBase = { id: slug, label, level, description: text, traits: z.array(slug).optional().describe('Genres de jeu concernés ; tous par défaut') };
const rule = z.union([z.strictObject({ ...ruleBase, checks: z.array(check).min(1) }), z.strictObject({ ...ruleBase, unmeasured: text.describe('Raison') })], {
  error: 'checks ou unmeasured attendu',
});
export type Rule = z.infer<typeof rule>;

const elements = z.record(name, text).describe('Sélecteur CSS de chaque élément nommé');
const moves = z.record(name, z.array(step));

export const rulesSchema = z
  .strictObject({
    $schema: schemaField,
    version: versionField('finishRules', true),
    label: text,
    traits: z.record(slug, text).describe('Natures de jeu qui ajoutent des règles'),
    display: text.describe('Règles d’affichage, chemin relatif au référentiel'),
    host: z.strictObject({
      sandbox: z.string().describe('Attribut sandbox du cadre'),
      onLoad: z.array(match).describe('Messages envoyés au chargement du cadre'),
      replies: z.array(z.strictObject({ to: match, send: z.array(match) })),
      save: z.strictObject({ match, path: text }).describe('Message de sauvegarde ; la valeur "$saved" d’un message envoyé vaut le dernier état gardé'),
    }).optional().describe('Page hôte des scènes encadrées ; sans objet quand toutes portent "framed": false'),
    screens: z.record(name, screen),
    elements,
    moves,
    scenes: z.record(name, scene),
    entries: z.array(rule).min(1),
  })
  .meta({ title: 'Référentiel commun à tout jeu', description: 'règles, scènes et mesures qui les prouvent sur la seule page du jeu' });
export type Rules = z.infer<typeof rulesSchema>;
export type Host = NonNullable<Rules['host']>;

export const gameSchema = z
  .strictObject({
    $schema: schemaField,
    version: versionField('finishGame', true),
    game: slug,
    label: text,
    rules: text.describe('Référentiel commun, chemin relatif à la fiche'),
    finish: text.optional().describe('Contrat de finition du genre, chemin relatif à la fiche'),
    page: z.strictObject({ url: z.url(), file: text.optional().describe('Fichier de la page, pesé à la place de la réponse du serveur') }),
    traits: z.array(slug),
    elements,
    moves,
    states: z.record(name, json).optional().describe('Sauvegardes préparées'),
    notApplicable: z.record(slug, text).optional().describe('Règles sans objet, avec leur raison'),
  })
  .meta({ title: "Fiche d'un jeu", description: 'page, éléments et commandes d’un jeu pour le référentiel commun, contrat de son genre' });
export type GameSheet = z.infer<typeof gameSchema>;

export type GameFiles = { game: GameSheet; rules: Rules; display: DisplayConfig; sheetFile: string; rulesFile: string; pageFile?: string; finishFile?: string; reportFile: string };

export const refName = (target: Ref): string => (typeof target === 'string' ? target : target.element);

/** Pourquoi une règle ne concerne pas ce jeu ; vide quand elle le concerne. */
export function excused(entry: Rule, game: GameSheet): string {
  const missing = (entry.traits ?? []).filter((trait) => !game.traits.includes(trait));
  return game.notApplicable?.[entry.id] ?? (missing.length ? `jeu sans la nature ${missing.join(', ')}` : '');
}

/** Scènes à jouer pour ces vérifications, dans l'ordre du référentiel, avec celles dont elles dépendent. */
export function scenesFor(rules: Rules, checks: readonly Check[]): string[] {
  const wanted = new Set<string>();
  const want = (id: string | undefined): void => {
    if (id === undefined || wanted.has(id)) return;
    wanted.add(id);
    const known = rules.scenes[id];
    want(known?.after);
    if (known?.saved && 'scene' in known.saved) want(known.saved.scene);
  };
  for (const { scene: at, measure: asked } of checks) {
    want(at);
    if (asked.kind === 'same-words') want(asked.as);
  }
  return Object.keys(rules.scenes).filter((id) => wanted.has(id));
}

const measureRefs = (asked: RuleMeasure): Ref[] => [...('target' in asked ? [asked.target] : []), ...(asked.kind === 'color' && 'target' in asked.to ? [asked.to.target] : [])];

function stepRefs(command: Step): Ref[] {
  if ('tap' in command) return [command.tap];
  if ('touch' in command) return [command.touch];
  if ('restyle' in command) return [command.restyle];
  if ('until' in command) return measureRefs(command.until);
  if ('note' in command || 'keep' in command) return [command.of];
  return 'finger' in command && !Array.isArray(command.at) ? [command.at.on] : [];
}

const checksOf = (entry: Rule): Check[] => ('checks' in entry ? entry.checks : []);

export const applicableChecks = (rules: Rules, game: GameSheet): Check[] => rules.entries.filter((entry) => !excused(entry, game)).flatMap(checksOf);

/**
 * Scènes qu'il faut jouer pour ces vérifications. Les fautes se relèvent sur toutes les scènes des règles qui concernent le
 * jeu, même demandées seules ; sans autre règle, sur toutes celles du référentiel.
 */
export function scenesToPlay(rules: Rules, game: GameSheet, checks: readonly Check[]): string[] {
  if (!checks.some((check) => check.measure.kind === 'faults')) return scenesFor(rules, checks);
  const used = scenesFor(rules, applicableChecks(rules, game));
  return used.length ? used : Object.keys(rules.scenes);
}

/** Fautes du référentiel seul : noms inconnus, scène placée avant celle dont elle dépend, mesure sans scène. */
function ruleFaults(rules: Rules, file: string): Fault[] {
  const faults: Fault[] = repeated(rules.entries.map((entry) => entry.id)).map((id) => ({ file, key: 'entries', message: `identifiant en double : ${id}` }));
  const order = Object.keys(rules.scenes);
  const isBefore = (first: string, second: string): boolean => order.includes(first) && order.indexOf(first) < order.indexOf(second);
  let page: string[] = [];
  for (const [id, { screen: on, after, saved }] of Object.entries(rules.scenes)) {
    const key = `scenes.${id}`;
    if (on !== undefined && !rules.screens[on]) faults.push({ file, key: `${key}.screen`, message: `écran inconnu : ${on}` });
    if (after === undefined) page = [];
    else if (!page.includes(after)) faults.push({ file, key: `${key}.after`, message: `scène attendue juste avant, sur la même page : ${after}` });
    if (after !== undefined && saved) faults.push({ file, key: `${key}.saved`, message: 'état rendu à l’ouverture d’une page seulement' });
    if (saved && 'scene' in saved && !isBefore(saved.scene, id)) faults.push({ file, key: `${key}.saved`, message: `scène attendue avant celle-ci : ${saved.scene}` });
    page.push(id);
  }
  const framed = Object.entries(rules.scenes).find(([, { after, framed: inHost }]) => after === undefined && inHost !== false);
  if (!rules.host && framed) faults.push({ file, key: 'host', message: `page hôte attendue par la scène ${framed[0]}, encadrée ("framed": false ouvre la page seule)` });
  for (const entry of rules.entries) {
    const key = `entries.${entry.id}`;
    for (const trait of entry.traits ?? []) if (!rules.traits[trait]) faults.push({ file, key: `${key}.traits`, message: `nature inconnue : ${trait}` });
    for (const { scene: at, measure: asked, inverse: against } of checksOf(entry)) {
      const whole = wholeKinds.includes(asked.kind);
      if (whole ? at !== undefined : at === undefined || !rules.scenes[at]) faults.push({ file, key: `${key}.checks`, message: whole ? `la mesure ${asked.kind} se prend sans scène` : `scène inconnue : ${at ?? 'aucune'}` });
      if (against && whole) faults.push({ file, key: `${key}.checks`, message: `la mesure ${asked.kind}, prise sans scène, n’a pas de contre-épreuve` });
      if (against && 'scene' in against && !rules.scenes[against.scene]) faults.push({ file, key: `${key}.checks`, message: `scène de contre-épreuve inconnue : ${against.scene}` });
      if (asked.kind === 'same-words' && !(at && isBefore(asked.as, at))) faults.push({ file, key: `${key}.checks`, message: `scène attendue avant ${at} : ${asked.as}` });
      if (asked.kind === 'message' && asked.read === 'odd' && !(asked.path && asked.pattern)) faults.push({ file, key: `${key}.checks`, message: 'path et pattern attendus par odd' });
      if (asked.kind === 'sound' && asked.read === 'band' && !asked.band) faults.push({ file, key: `${key}.checks`, message: 'band attendu par la lecture band' });
      if (asked.kind === 'display') for (const id of asked.rules) if (!displayRules.some((known) => known.id === id)) faults.push({ file, key: `${key}.checks`, message: `règle d’affichage inconnue : ${id}` });
    }
  }
  return faults;
}

/** Ce que la fiche doit nommer pour les règles qui la concernent : éléments, suites de commandes, états. */
function gameFaults(rules: Rules, game: GameSheet, file: string): Fault[] {
  const faults: Fault[] = [];
  const missing = (key: string, message: string): void => {
    if (!faults.some((fault) => fault.key === key)) faults.push({ file, key, message });
  };
  const [allElements, allMoves] = [{ ...rules.elements, ...game.elements }, { ...rules.moves, ...game.moves }];
  const needElement = (target: Ref, by: string): void => {
    if (!allElements[refName(target)]) missing(`elements.${refName(target)}`, `élément attendu par ${by}`);
  };
  const needSteps = (steps: readonly Step[], by: string, open: readonly string[]): void => {
    for (const command of steps) {
      for (const target of stepRefs(command)) needElement(target, by);
      if (!('do' in command)) continue;
      const inner = allMoves[command.do];
      if (!inner) missing(`moves.${command.do}`, `suite de commandes attendue par ${by}`);
      else if (open.includes(command.do)) missing(`moves.${command.do}`, 'suite de commandes qui s’appelle elle-même');
      else needSteps(inner, by, [...open, command.do]);
    }
  };
  for (const trait of game.traits) if (!rules.traits[trait]) missing('traits', `nature inconnue : ${trait}`);
  for (const id of Object.keys(game.notApplicable ?? {})) if (!rules.entries.some((entry) => entry.id === id)) missing(`notApplicable.${id}`, 'règle absente du référentiel');
  const checks = applicableChecks(rules, game);
  for (const { label: by, measure: asked } of checks) for (const target of measureRefs(asked)) needElement(target, `« ${by} »`);
  for (const { label: by, inverse: against } of checks) if (against && 'steps' in against) needSteps(against.steps, `la contre-épreuve de « ${by} »`, []);
  const inverted = checks.flatMap((check) => (check.inverse && 'scene' in check.inverse ? [{ ...check, scene: check.inverse.scene }] : []));
  for (const id of new Set([...scenesToPlay(rules, game, checks), ...scenesFor(rules, inverted)])) {
    needSteps(rules.scenes[id]?.steps ?? [], `la scène ${id}`, []);
  }
  return faults;
}

function displayOf(file: string, faults: Fault[]): DisplayConfig | undefined {
  try {
    return parseDisplayConfig(JSON.parse(fs.readFileSync(file, 'utf8')));
  } catch (error) {
    faults.push({ file: path.basename(file), key: '', message: error instanceof Error ? error.message : String(error) });
    return undefined;
  }
}

/** Vrai quand ce fichier est la fiche d'un jeu, et non un contrat de finition. */
export function isGameSheet(file: string): boolean {
  try {
    return Object.hasOwn(Object(JSON.parse(fs.readFileSync(file, 'utf8'))), 'rules');
  } catch {
    return false;
  }
}

/** Fiche d'un jeu, référentiel qu'elle nomme et règles d'affichage de celui-ci ; le rapport se range à côté de la fiche. */
export function loadGame(file: string): GameFiles | { faults: Fault[] } {
  const faults: Fault[] = [];
  const beside = (from: string, named: string): string => path.resolve(path.dirname(from), named);
  const game = parsed(file, gameSchema, faults);
  const rulesFile = game && beside(file, game.rules);
  const rules = rulesFile && parsed(rulesFile, rulesSchema, faults);
  if (!game || !rules || !rulesFile) return { faults };
  const display = displayOf(beside(rulesFile, rules.display), faults);
  faults.push(...ruleFaults(rules, path.basename(rulesFile)));
  if (!faults.length) faults.push(...gameFaults(rules, game, path.basename(file)));
  const [pageFile, finishFile] = [game.page.file, game.finish].map((named) => named && beside(file, named));
  for (const [key, named] of [['page.file', pageFile], ['finish', finishFile]] as const) if (named && !fs.existsSync(named)) faults.push({ file: path.basename(file), key, message: 'fichier absent' });
  if (!display || faults.length) return { faults };
  return { game, rules, display, sheetFile: file, rulesFile, ...(pageFile ? { pageFile } : {}), ...(finishFile ? { finishFile } : {}), reportFile: file.replace(/\.json$/, '.report.json') };
}
