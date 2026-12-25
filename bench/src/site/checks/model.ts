import type { Layers } from '../layers.ts';
import type { Stage } from './stage.ts';

/** Contrôles mesurés d'un site : chacun a son seuil ; des scènes, chacune une visite, en prennent les mesures. */

export type Priority = 1 | 2 | 3;
export type Limit = { min: number } | { max: number };

export type Claim = {
  id: string;
  priority: Priority;
  /** Partie du rapport où le contrôle se lit. */
  theme: string;
  title: string;
  /** Écran et format. */
  where: string;
  /** Ce que voit la personne quand le contrôle n'est pas tenu. */
  seen: string;
  why: string;
  expected: string;
};
export type Check = Claim & { limit: Limit; unit?: string };
/** Point qu'aucune mesure automatique ne juge ; `reason` dit pourquoi. */
export type ManualCheck = Claim & { reason: string };

export type Size = { width: number; height: number; touch: boolean };
export type Scene = {
  name: string;
  size: Size;
  /** Contrôles que la scène mesure, ou montre pour un point jugé à l'œil : celui dont elle ne rend rien est dit non mesuré, avec la raison. */
  checks: readonly string[];
  play: (at: Stage) => Promise<void>;
};
/** Intention d'un visiteur, ce qu'elle lui coûte et ce qu'il en tire. */
export type Visit = { intent: string; gestures: string; fast: string; slow: string; verdict: 'réussi' | 'réussi avec peine' | 'échoué'; found: string; missing: string; ideal: string };
/** Texte du rapport que nulle mesure n'écrit : jugement d'ensemble, réussites, parcours de visiteurs, propositions, limites. */
export type Story = {
  /** Nom du site dans le rapport. */
  site: string;
  verdict: readonly string[];
  method: readonly string[];
  strengths: readonly { title: string; text: string }[];
  visits: readonly Visit[];
  visitsNote: string;
  elsewhere: readonly { intent: string; here: string; there: string; conclusion: string }[];
  proposals: readonly { title: string; gain: string; data: string }[];
  unverified: readonly string[];
};
export type CheckSheet = {
  checks: readonly Check[];
  manual: readonly ManualCheck[];
  scenes: readonly Scene[];
  story?: Story;
  /** Couches que le site superpose par construction. */
  layers?: Layers;
};

export type Box = { x: number; y: number; w: number; h: number };
export type Shot = { jpeg: string; width: number; height: number };
export type Reading = { scene: string; size: Size; value: number; held: boolean; note: string; shot?: number; box?: Box };
export type Verdict = 'tenu' | 'en défaut' | 'non mesuré';
export type CheckResult = Check & { verdict: Verdict; readings: Reading[]; reason?: string };
/** Point jugé à l'œil, avec l'écran du relevé qui le montre. */
export type ManualResult = ManualCheck & { size?: Size; shot?: number };
export type ChecksReading = { at: string; results: CheckResult[]; manual: ManualResult[]; shots: Shot[] };

export const holds = (limit: Limit, value: number): boolean => ('min' in limit ? value >= limit.min : value <= limit.max);

export function limitText({ limit, unit }: Pick<Check, 'limit' | 'unit'>): string {
  if ('max' in limit && limit.max === 0) return 'aucun';
  return ['min' in limit ? `au moins ${limit.min.toLocaleString('fr-FR')}` : `au plus ${limit.max.toLocaleString('fr-FR')}`, unit].filter(Boolean).join(' ');
}

const claimTexts = ['theme', 'title', 'where', 'seen', 'why', 'expected'] as const;
const twice = (names: readonly string[]): string[] => names.filter((name, i) => names.indexOf(name) !== i);

/** Fautes d'une fiche : identifiant ou scène en double, contrôle sans scène, scène au contrôle inconnu, texte vide. */
export function sheetFaults({ checks, manual, scenes }: CheckSheet): string[] {
  const claims: readonly Claim[] = [...checks, ...manual];
  const measured = new Set(scenes.flatMap((scene) => scene.checks));
  const known = new Set(claims.map((claim) => claim.id));
  return [
    ...twice(claims.map((claim) => claim.id)).map((id) => `contrôle ${id} : identifiant présent deux fois`),
    ...twice(scenes.map((scene) => scene.name)).map((name) => `scène « ${name} » : nom présent deux fois`),
    ...claims.flatMap((claim) => claimTexts.filter((key) => !claim[key].trim()).map((key) => `contrôle ${claim.id} : ${key} vide`)),
    ...manual.filter((claim) => !claim.reason.trim()).map((claim) => `contrôle ${claim.id} : raison absente`),
    ...checks.filter(({ id }) => !measured.has(id)).map(({ id }) => `contrôle ${id} : aucune scène ne le mesure`),
    ...[...measured].filter((id) => !known.has(id)).map((id) => `contrôle ${id} : nommé par une scène, absent de la fiche`),
  ];
}

export function resultOf(check: Check, readings: Reading[], failures: readonly string[]): CheckResult {
  const reason = failures.join(' ; ');
  if (!readings.length) return { ...check, verdict: 'non mesuré', readings, reason: reason || 'la scène n’a rendu aucune mesure' };
  const verdict = !readings.every((reading) => reading.held) ? 'en défaut' : reason ? 'non mesuré' : 'tenu';
  return { ...check, verdict, readings, ...(reason ? { reason } : {}) };
}
