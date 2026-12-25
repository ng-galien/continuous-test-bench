import type { Judgment } from '../judgment.ts';
import type { Nature, WalkthroughStep } from '../journey-description.ts';
/** Contrat du rapport de test et de couverture du banc, format « ctb-report/1 ». */

export const reportFormat = 'ctb-report/1';

/** Objet du rapport. */
export type ReportSubject =
  | { kind: 'run'; run: number; project: string; journey: string }
  | { kind: 'change'; change: number; project: string }
  | { kind: 'product'; product: string; label: string }
  | { kind: 'baseline'; baseline: number; product: string };

/** Empreinte nommée : son nom dit ce qu'elle désigne, l'algorithme dit comment la recalculer. */
export type Fingerprint = { name: string; algorithm: string; value: string };

export type ReportIdentity = {
  bench: { name: string; version: string };
  generatedAt: string;
  /** Empreintes des règles de comparaison sous lesquelles les captures du rapport ont été faites. */
  rules: { project: string; algorithm: string; value: string }[];
  /**
   * Par projet : empreinte des versions de ses sources (sources), identité de l'état de ses sources (state, arbre Git),
   * et son dépôt observé à la génération du rapport.
   */
  projects: { project: string; fingerprints: Fingerprint[]; repository?: ReportRepository }[];
};

/** Dépôt Git d'un projet ; present: false hors de tout dépôt. */
export type ReportRepository = { present: boolean; remote: string | null; branch: string | null; commit: string | null; clean: boolean | null };

export type JourneyOutcome = 'clean' | 'deviations' | 'failed' | 'interrupted' | 'error' | 'notReplayed';

export type ReportSummary = { journeys: number } & Record<JourneyOutcome, number>;

export type VolatileIgnored = { measure: string; rules: string[]; reference: string; observed: string };

export type ReportStep = {
  ordinal: number;
  action: string;
  outcome: 'done' | 'failed';
  durationMs: number;
  error: string | null;
  volatileIgnored: VolatileIgnored[];
  /** Défauts d'affichage mesurés à ce pas ; absent sans défaut. */
  displayDefects?: number;
};

export type DeviationClass = 'strict' | 'budget' | 'invariant';

export type ChangedFunction = { file: string; function: string; lines?: number[]; [key: string]: unknown };

/** Écarts identiques d'une exécution, regroupés. */
export type DeviationGroup = {
  ids: number[];
  steps: number[];
  firstAction: string;
  measure: string;
  class: DeviationClass;
  kind: string;
  reference: unknown;
  observed: unknown;
  /** Règles volatiles qui ont réuni des valeurs différentes dans ce groupe. */
  volatile?: string[];
  changedFunctions: ChangedFunction[];
  summary: string;
  link: string;
};

/** Écarts d'une exécution qui découlent d'une cause commune (fichier supprimé, script chargé sans s'exécuter). */
export type FromCause = {
  files: string[];
  deviationCount: number;
  steps: number[];
  byMeasure: Record<string, number>;
  first: { step: number; action: string; measure: string; kind: string; reference: unknown; observed: unknown };
  ids: number[];
};

export type Cause = { file: string; fact: string; lines: number[]; pageErrors?: string[]; journeys: string[] };

export type ReportJourney = {
  project: string;
  name: string;
  title: string;
  unit: { name: string; label: string; ci: boolean } | null;
  outcome: JourneyOutcome;
  run: { id: number; trigger: string; by: string | null; change: number | null; reference: number; startedAt: string; finishedAt: string | null; error: string | null } | null;
  reference: number | null;
  capture: number | null;
  durationMs: number;
  steps: ReportStep[];
  deviations: DeviationGroup[];
  fromCause?: FromCause;
  /** Défauts d'affichage mesurés pendant l'exécution et pas qui en portent ; absent sans défaut. */
  display?: { defects: number; steps: number[] };
  link: string;
  /** nominal : le parcours documente comment l'utilisateur accomplit une action ; other : variante, cas limite. */
  nature: Nature;
  /** Action de l'utilisateur en une phrase ; null pour un parcours sans phrase. */
  intent: string | null;
  /** Pas lisibles : libellé, action résumée, écran du dernier rejeu propre quand le banc en a une copie. */
  walkthrough: WalkthroughStep[];
};

export type CoverageCounts = { lines: number; byStep: number; startupOnly: number; notAttested: number; exercised: number };

export type CoverageFunction = { name: string; start: number; end: number; lines: number; exercised: number; journeys: string[] };

export type CoverageFile = CoverageCounts & {
  project: string;
  file: string;
  side: 'server' | 'browser';
  version: string;
  classes: { byStep: number[]; startupOnly: number[]; notAttested: number[] };
  functions: CoverageFunction[];
  link: string;
};

export type ReportCoverage = {
  captures: number[];
  totals: CoverageCounts & { exercisedShare: number; byStepShare: number };
  files: CoverageFile[];
  otherFiles: { project: string; file: string; side: 'server' | 'browser'; link: string }[];
  note: string;
};

export type ReportChange = {
  id: number;
  project: string;
  detectedAt: string;
  files: { path: string; functions: unknown; lines: unknown }[];
  response: { readyAt: string; delayMs: number; replayed: string[]; notReplayed: string[]; uncovered: unknown[] } | null;
};

export type ReportBaseline = {
  id: number;
  product: string;
  requestedBy: string | null;
  startedAt: string;
  finishedAt: string | null;
  outcome: 'accepted' | 'refused' | 'error' | null;
  reason: string | null;
  versions: unknown[];
};

/** Jugement qualitatif ouvert sur un produit du rapport. */
export type ReportJudgment = Pick<Judgment, 'id' | 'project' | 'criterion' | 'severity' | 'priority' | 'status' | 'observation' | 'evidence' | 'ownerWords' | 'author' | 'role' | 'journey' | 'run' | 'step' | 'measuredBy'> & { link: string };

export type Report = {
  format: typeof reportFormat;
  subject: ReportSubject;
  identity: ReportIdentity;
  summary: ReportSummary;
  change?: ReportChange;
  baseline?: ReportBaseline;
  journeys: ReportJourney[];
  causes: Cause[];
  /** Jugements ouverts, du plus prioritaire au moins prioritaire : ceux des parcours d'une exécution ou d'un changement, tous ceux d'un produit ; absent sans jugement ouvert. */
  judgments?: ReportJudgment[];
  coverage: ReportCoverage;
  links: { screen: string; publicUrl: string };
};

export const coverageNote =
  'Chaque ligne significative d\'un script, à la version courante, est dans une classe : byStep, exécutée par un pas des captures du rapport ; ' +
  'startupOnly, niveau module d\'un script serveur que le processus observé a chargé à cette version, sans exécution par un pas ; ' +
  'notAttested, aucune exécution attestée, ni par un pas ni au démarrage. Le corps d\'une fonction appelée au chargement d\'un script serveur ' +
  'n\'est pas mesuré tant que l\'inspecteur se joint après le démarrage de l\'application : il est notAttested même s\'il a été exécuté. ' +
  'exercised = byStep + startupOnly ; les autres fichiers déclarés (feuilles de style, SQL, JSON) sont dans otherFiles, hors des taux.';
