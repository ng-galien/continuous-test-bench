import { z } from 'zod';
import { appStates, baselineStates, deviationClasses, phaseCodes, proposalKinds, proposalStates, runStates, runTriggers } from './codes.ts';
import { errorStatus } from './errors.ts';

/** Schémas des ressources de l'API ; chacun est nommé dans le registre, qui donne le document OpenAPI et /schemas/{name}. */
export const registry = z.registry<{ id: string; description?: string }>();

function named<T extends z.ZodType>(id: string, description: string, schema: T): T {
  registry.add(schema, { id, description });
  return schema;
}

const date = z.iso.datetime();
const id = z.number().int();
const links = <K extends string>(...names: K[]) => z.object(Object.fromEntries(names.map((n) => [n, z.string()])) as Record<K, z.ZodString>);

export const ErrorBody = named('error', 'Erreur de l\'API : code stable, message en français, détails éventuels.', z.object({
  error: z.object({
    code: z.enum(Object.keys(errorStatus) as [keyof typeof errorStatus, ...(keyof typeof errorStatus)[]]),
    message: z.string(),
    details: z.unknown().optional(),
  }),
}));

export const JourneyRef = named('journey-ref', 'Désignation d\'un parcours : son projet et son nom.', z.object({
  project: z.string(),
  name: z.string(),
}));

export const Health = named('health', 'Santé de l\'API et accès à la base du banc.', z.object({
  status: z.enum(['ok', 'degraded']),
  version: z.literal('v1'),
  database: z.enum(['reachable', 'unreachable']),
}));

export const Product = named('product', 'Produit : dépôt, projection, projets et unités fonctionnelles.', z.object({
  name: z.string(),
  label: z.string(),
  repository: z.string(),
  projection: z.string(),
  projects: z.array(z.object({ name: z.string(), registered: z.boolean() })),
  units: z.array(z.object({ name: z.string(), label: z.string(), ci: z.boolean(), position: z.number().int() })),
  links: links('self', 'report', 'coverage', 'baselines', 'latestBaseline'),
}));

const SourceOperation = z.object({ kind: z.enum(['branch-switch', 'checkout', 'restore']), commit: z.string(), branch: z.string().nullable(), text: z.string() });

/** État des sources d'un projet ; untracked nomme les sources que Git ne suit pas, qu'aucun commit ne livre. */
const SourceStateOut = z.object({ state: z.string(), algorithm: z.string(), untracked: z.array(z.string()), note: z.string().nullable() });

const Phase = z.object({ code: z.enum(phaseCodes), label: z.string(), since: date.nullable() });

export const Project = named('project', 'Projet observé par le banc et son état courant.', z.object({
  name: z.string(),
  registered: z.boolean(),
  product: z.string().nullable(),
  createdAt: date,
  registeredAt: date.nullable(),
  retiredAt: date.nullable(),
  state: z
    .object({
      phase: Phase,
      activeRuns: z.number().int(),
      sessions: z.number().int(),
      app: z.object({ state: z.enum(appStates), url: z.string().nullable(), since: date.nullable(), failure: z.unknown() }),
      updatedAt: date.nullable(),
    })
    .nullable(),
  /** Fiche d'un projet seulement : état courant de ses sources. */
  sources: SourceStateOut.nullable().optional(),
  /** Fiche d'un projet seulement : son dépôt Git observé ; present: false hors de tout dépôt. */
  repository: z.object({
    present: z.boolean(),
    root: z.string().nullable(),
    prefix: z.string().nullable(),
    remote: z.string().nullable(),
    branch: z.string().nullable(),
    commit: z.string().nullable(),
    clean: z.boolean().nullable(),
    headState: z.boolean().nullable(),
  }).nullable().optional(),
  links: links('self', 'coverage', 'commits'),
}));

const ActiveReference = z.object({
  id,
  since: date,
  validatedBy: z.string().nullable(),
  seenBy: z.object({ capture: id, run: id.nullable(), at: date.nullable() }).nullable(),
});

export const WalkthroughStep = named('walkthrough-step', 'Pas lisible d\'un parcours : libellé, action résumée par le banc, écran quand le banc en détient une copie.', z.object({
  ordinal: z.number().int(),
  label: z.string().nullable(),
  action: z.string(),
  screen: z.object({ capture: id, width: z.number().int(), height: z.number().int(), link: z.string() }).nullable(),
}));

export const Journey = named('journey', 'Parcours enregistré, sa référence active et sa description (nature, action de l\'utilisateur, pas lisibles).', z.object({
  journey: JourneyRef,
  title: z.string(),
  account: z.string().nullable(),
  unit: z.string().nullable(),
  steps: z.number().int().nullable(),
  reference: ActiveReference.nullable(),
  pendingProposals: z.number().int(),
  nature: z.enum(['nominal', 'other']),
  intent: z.string().nullable(),
  walkthrough: z.array(WalkthroughStep),
}));

export const DescriptionRequest = named('description-request', 'Description d\'un parcours : nominal exige intent et un libellé par pas ; intent et steps absents gardent les valeurs courantes ; intent null ou vide efface la phrase, un libellé null ou vide efface ce libellé.', z.object({
  nature: z.enum(['nominal', 'other']),
  intent: z.string().nullable().optional(),
  steps: z.array(z.string().nullable()).optional(),
  by: z.string(),
}));

export const Reference = named('reference', 'Référence d\'un parcours : enregistrement validé auquel chaque rejeu est comparé.', z.object({
  id,
  journey: JourneyRef,
  active: z.boolean(),
  capture: id,
  selectionCapture: id,
  proposal: id,
  validation: z.object({ by: z.string(), reason: z.string(), at: date }),
  createdAt: date,
  replacedAt: date.nullable(),
  replacedBy: id.nullable(),
}));

export const JourneyDetail = named('journey-detail', 'Parcours, sa référence active et l\'historique de ses références.', Journey.extend({
  references: z.array(Reference),
}));

const RunFields = {
  id,
  journey: JourneyRef,
  project: z.string(),
  state: z.enum(runStates),
  trigger: z.enum(runTriggers),
  requestedBy: z.string().nullable(),
  change: id.nullable(),
  reference: id,
  /** État des sources du projet au départ du rejeu ; nul pour une exécution antérieure aux états nommés. */
  sourceState: z.string().nullable(),
  error: z.string().nullable(),
  startedAt: date,
  finishedAt: date.nullable(),
  deviationCount: z.number().int(),
  /** Défauts d'affichage mesurés pendant l'exécution ; une exécution en écart peut n'avoir que ceux-là. */
  displayDefectCount: z.number().int(),
  links: links('self', 'report'),
};

export const Run = named('run', 'Exécution d\'un parcours comparée à sa référence.', z.object(RunFields));

const DeviationGroup = z.object({
  ids: z.array(id),
  steps: z.array(z.number().int()),
  firstAction: z.string(),
  measure: z.string(),
  class: z.enum(deviationClasses),
  kind: z.string(),
  reference: z.unknown(),
  observed: z.unknown(),
  traceIds: z.array(z.string().nullable()),
  changedFunctions: z.array(z.unknown()),
  volatile: z.array(z.string()).optional(),
});

const ProposalFields = {
  id,
  journey: JourneyRef,
  project: z.string().nullable(),
  kind: z.enum(proposalKinds),
  state: z.enum(proposalStates),
  run: id.nullable(),
  proposedBy: z.string(),
  reason: z.string(),
  createdAt: date,
  decision: z.object({ decision: z.enum(['validated', 'rejected']), by: z.string(), reason: z.string(), at: date }).nullable(),
  withdrawal: z.object({ by: z.string(), at: date.nullable() }).nullable(),
};

export const Proposal = named('proposal', 'Proposition de référence ou de remplacement et sa décision.', z.object(ProposalFields));

export const RunDetail = named('run-detail', 'Exécution, ses écarts groupés, ses valeurs volatiles ignorées et ses propositions.', z.object({
  ...RunFields,
  steps: z.number().int(),
  groups: z.array(DeviationGroup),
  volatileIgnored: z.array(z.record(z.string(), z.unknown())),
  proposals: z.array(z.object(ProposalFields)),
}));

const DeviationFields = {
  id,
  run: id,
  journey: JourneyRef,
  step: z.number().int(),
  measure: z.string(),
  class: z.enum(deviationClasses),
  kind: z.string(),
  reference: z.unknown(),
  observed: z.unknown(),
  traceId: z.string().nullable(),
  changedFunctions: z.array(z.unknown()),
};

export const Deviation = named('deviation', 'Écart d\'une exécution à sa référence, sur un pas et une mesure.', z.object(DeviationFields));

export const DeviationDetail = named('deviation-detail', 'Écart avec le pas de référence, le pas observé et la trace.', z.object({
  ...DeviationFields,
  referenceStep: z.unknown(),
  observedStep: z.unknown(),
  trace: z.array(z.record(z.string(), z.unknown())),
}));

const TraceError = named('trace-error', 'Erreur d\'un span : message, et type pour une exception.', z.object({ message: z.string(), type: z.string().optional() }));

const TraceNode: z.ZodType<unknown> = named('trace-node', 'Span d\'une trace de rejeu et ses enfants.', z.object({
  traceId: z.string(),
  spanId: z.string(),
  service: z.string(),
  source: z.enum(['bench', 'browser', 'server']),
  name: z.string(),
  kind: z.number().int().nullable(),
  offsetMs: z.number(),
  durationMs: z.number(),
  status: z.enum(['ok', 'error', 'unset']),
  error: TraceError.optional(),
  exceptions: z.array(TraceError),
  attributes: z.record(z.string(), z.unknown()),
  http: z
    .object({
      request: z.object({ method: z.string(), path: z.string() }),
      response: z.object({ status: z.number().int(), headers: z.record(z.string(), z.string()).optional(), body: z.unknown().optional(), failure: z.string().optional(), durationMs: z.number().optional() }),
    })
    .optional(),
  afterMs: z.number().optional(),
  linked: z.literal(true).optional(),
  get children() {
    return z.array(TraceNode);
  },
}));

export const RunTrace = named('run-trace', 'Trace d\'une exécution : par pas, arbre des spans de toutes les sources et de tous les services, branche après la réponse, fichiers exécutés.', z.object({
  run: id,
  journey: z.string(),
  project: z.string().nullable(),
  spans: z.number().int(),
  services: z.array(z.string()),
  errors: z.number().int(),
  steps: z.array(z.object({
    step: z.number().int(),
    action: z.string(),
    outcome: z.enum(['done', 'failed']),
    error: z.string().optional(),
    durationMs: z.number().int(),
    traceId: z.string().nullable(),
    services: z.array(z.string()),
    spans: z.number().int(),
    omittedSpans: z.number().int().optional(),
    tree: z.array(TraceNode),
    after: z.array(TraceNode),
    network: z.array(z.record(z.string(), z.unknown())),
    files: z.array(z.object({ path: z.string(), version: z.string(), side: z.enum(['server', 'browser']), lines: z.array(z.number().int()), ranges: z.string() })),
  })),
}));

const ChangeFields = {
  id,
  project: z.string().nullable(),
  origin: z.string(),
  detectedAt: date,
  readyAt: date.nullable(),
  includes: z.array(z.unknown()),
  files: z.array(z.object({ path: z.string(), side: z.string().nullable(), functions: z.array(z.string()), lines: z.array(z.number().int()) })),
  sourceStates: z.object({ before: z.string().nullable(), after: z.string().nullable(), operation: SourceOperation.nullable() }),
  responded: z.boolean(),
  links: links('self', 'report'),
};

export const Change = named('change', 'Changement de code détecté par le banc.', z.object(ChangeFields));

const ResponseRun = z.object({
  run: id.nullable(),
  journey: JourneyRef,
  state: z.enum(runStates),
  why: z.string().nullable(),
  error: z.string().nullable(),
  deviationCount: z.number().int(),
  deviations: z.array(z.unknown()),
  volatileIgnored: z.unknown(),
  display: z.unknown().optional(),
  fromCause: z.unknown().optional(),
  coverageMissing: z.array(z.object({ step: z.number().int(), action: z.string(), reason: z.string() })).optional(),
});

export const ChangeDetail = named('change-detail', 'Changement de code et la réponse du banc : parcours rejoués, écarts, code non exercé.', z.object({
  ...ChangeFields,
  response: z
    .object({
      readyAt: date,
      delayMs: z.number().int(),
      interrupted: z.string().nullable(),
      appDown: z.unknown().nullable(),
      replayed: z.array(JourneyRef),
      notReplayed: z.array(JourneyRef),
      notCleanNotReplayed: z.array(z.object({ journey: JourneyRef, run: id.nullable(), state: z.enum(runStates) })),
      runs: z.array(ResponseRun),
      causes: z.array(z.unknown()),
      changedFunctionsInEveryGroup: z.array(z.unknown()),
      uncovered: z.array(z.unknown()),
      unlinked: z.array(z.unknown()),
      supersededBy: z.object({ change: id, files: z.array(z.string()) }).nullable(),
    })
    .nullable(),
}));

export const ProposalDetail = named('proposal-detail', 'Proposition avec ses pas enregistrés, ses écarts expliqués et sa décision.', z.object({
  ...ProposalFields,
  variables: z.record(z.string(), z.unknown()),
  deviations: z.array(z.record(z.string(), z.unknown())),
  steps: z.array(z.record(z.string(), z.unknown())),
}));

export const Event = named('event', 'Événement du banc ; id croissant, repris par Last-Event-ID.', z.object({
  id,
  at: date,
  kind: z.string(),
  project: z.string().nullable(),
  journey: JourneyRef.nullable(),
  change: id.nullable(),
  run: id.nullable(),
  proposal: id.nullable(),
  actor: z.string().nullable(),
  detail: z.record(z.string(), z.unknown()),
}));

const BaselineFields = {
  id,
  product: z.string(),
  state: z.enum(baselineStates),
  requestedBy: z.string().nullable(),
  startedAt: date,
  finishedAt: date.nullable(),
  reason: z.string().nullable(),
  runCount: z.number().int(),
  links: links('self', 'report', 'product'),
};

export const Baseline = named('baseline', 'Baseline d\'un produit : demande, issue, nombre de rejeux.', z.object(BaselineFields));

export const BaselineDetail = named('baseline-detail', 'Baseline, versions attestées par projet et rejeux.', z.object({
  ...BaselineFields,
  versions: z.array(z.unknown()),
  sourceStates: z.array(SourceStateOut.extend({ project: z.string() })),
  runs: z.array(z.object({ journey: JourneyRef, run: id, state: z.enum(runStates), link: z.string() })),
}));

const StateDiff = { added: z.array(z.string()), removed: z.array(z.string()), modified: z.array(z.string()) };

const CommitFields = {
  project: z.string(),
  commit: z.string(),
  found: z.boolean(),
  reason: z.string().optional(),
  state: z.string().optional(),
  algorithm: z.string().optional(),
  seen: z.boolean().optional(),
  firstSeenAt: z.unknown().optional(),
  changes: z.array(z.object({ id, detectedAt: z.unknown(), role: z.enum(['arrival', 'departure']), operation: z.unknown().optional() })).optional(),
  runs: z.array(z.object({ id, journey: z.string(), trigger: z.string(), outcome: z.string(), startedAt: z.unknown() })).optional(),
  references: z.array(z.object({ id, journey: z.string(), createdAt: z.unknown(), active: z.boolean() })).optional(),
  baselines: z.array(z.object({ id, product: z.string(), outcome: z.string(), finishedAt: z.unknown() })).optional(),
  nearest: z.object({ state: z.string(), ...StateDiff, untracked: z.array(z.string()).optional(), note: z.string().optional() }).optional(),
};

export const CommitReading = named('commit-reading', 'Ce que le banc sait de l\'état que livre un commit du dépôt d\'un projet : changements, rejeux, références, baselines, ou état jamais vu et fichiers qui le séparent de l\'état connu le plus proche.', z.object(CommitFields));

export const ProductCommitReading = named('product-commit-reading', 'Lecture d\'un commit du dépôt d\'un produit : par projet, l\'état livré et ce que le banc en sait ; baselines dont tous les états coïncident.', z.object({
  product: z.string(),
  commit: z.string(),
  found: z.boolean(),
  reason: z.string().optional(),
  projects: z.array(z.object(CommitFields)).optional(),
  baselines: z.array(z.object({ id, outcome: z.string() })).optional(),
}));

export const StateReading = named('state-reading', 'État des sources d\'un projet : ses fichiers, ou sa comparaison à un autre état.', z.object({
  project: z.string(),
  state: z.string(),
  algorithm: z.string(),
  prefix: z.string(),
  firstSeenAt: z.unknown(),
  repositoryCommit: z.string().nullable(),
  untracked: z.array(z.string()).optional(),
  note: z.string().optional(),
  files: z.array(z.object({ path: z.string(), mode: z.string(), blob: z.string() })).optional(),
  against: z.object({ state: z.string(), found: z.boolean() }).optional(),
  added: z.array(z.string()).optional(),
  removed: z.array(z.string()).optional(),
  modified: z.array(z.string()).optional(),
}));

export const Coverage = named('coverage', 'Couverture cumulée des références actives d\'un projet ou d\'un produit, au format coverage de ctb-report/1.', z.object({
  project: z.string().optional(),
  product: z.string().optional(),
  coverage: z.record(z.string(), z.unknown()),
  links: z.record(z.string(), z.string()),
}));

export const Report = named('report', 'Rapport ctb-report/1 ; son schéma complet est servi par /schemas/ctb-report.', z.record(z.string(), z.unknown()));

export const Job = named('job', 'Tâche de rejeu ou de baseline : inscrite par l\'API, exécutée par le banc.', z.object({
  id,
  kind: z.enum(['replay', 'baseline']),
  state: z.enum(['queued', 'running', 'succeeded', 'failed']),
  request: z.union([z.object({ project: z.string().nullable(), journey: z.string().nullable(), account: z.string().nullable() }), z.object({ product: z.string().nullable() })]),
  requestedBy: z.string(),
  createdAt: date,
  startedAt: date.nullable(),
  finishedAt: date.nullable(),
  run: id.nullable(),
  baseline: id.nullable(),
  error: z.string().nullable(),
  links: z.record(z.string(), z.string()),
}));

export const ReplayRequest = named('replay-request', 'Demande de rejeu : parcours désigné par son projet et son nom, compte facultatif.', z.object({
  project: z.string(),
  journey: z.string(),
  account: z.string().optional(),
}));

export const BaselineRequest = named('baseline-request', 'Demande de baseline d\'un produit.', z.object({ product: z.string() }));

const MissionFields = {
  id,
  role: z.enum(['proposer', 'validator', 'responder', 'maintainer', 'coder', 'reviewer']),
  project: z.string().nullable(),
  product: z.string().nullable(),
  unit: z.string().nullable(),
  objective: z.string(),
  limits: z.array(z.string()),
  agent: z.string(),
  state: z.enum(['created', 'running', 'ended', 'stopped', 'expired']),
  createdBy: z.string().nullable(),
  createdAt: date,
  startedAt: date.nullable(),
  lastSeenAt: date.nullable(),
  expiresAt: date.nullable(),
  endedAt: date.nullable(),
  durationMs: z.number(),
  result: z.object({ outcome: z.enum(['done', 'blocked']), text: z.string() }).nullable(),
  stoppedBy: z.string().nullable(),
  links: links('self', 'stop', 'kit'),
};

export const Mission = named('mission', 'Mission d\'agent, sans jeton ni kit.', z.object(MissionFields));

export const MissionDetail = named('mission-detail', 'Mission, ses comptes et son journal, sans jeton ni kit.', z.object({
  ...MissionFields,
  counts: z.object({ sessions: z.number().int(), proposals: z.number().int(), runs: z.number().int(), feedback: z.number().int() }),
  journal: z.array(z.record(z.string(), z.unknown())),
}));

export const LaunchKit = named('launch-kit', 'Mission et son kit de lancement, rendus une seule fois : configuration MCP avec le jeton, variables, dossier, texte de démarrage.', z.object({
  mission: z.object(MissionFields),
  kit: z.object({
    mission: id,
    mcpConfig: z.record(z.string(), z.unknown()),
    env: z.object({ CTB_MISSION: z.string(), CTB_MISSION_TOKEN: z.string(), CTB_MCP_URL: z.string() }),
    workdir: z.string().nullable(),
    startText: z.string(),
  }),
}));

export const MissionRequest = named('mission-request', 'Demande de mission : rôle, objectif, nom d\'agent ; projet, produit, unité, limites et durée (« 2h ») facultatifs.', z.object({
  role: z.enum(['proposer', 'validator', 'responder', 'maintainer', 'coder', 'reviewer']),
  objective: z.string(),
  agent: z.string(),
  project: z.string().optional(),
  product: z.string().optional(),
  unit: z.string().optional(),
  limits: z.array(z.string()).optional(),
  expiresIn: z.string().optional(),
}));

export const StopRequest = named('stop-request', 'Arrêt d\'une mission : raison facultative.', z.object({ reason: z.string().optional() }));

export const SourceList = named('source-list', 'Fichiers accessibles d\'un projet inscrit en lecture seule.', z.object({
  project: z.string(),
  origin: z.enum(['repository', 'database']),
  items: z.array(z.object({
    path: z.string(),
    language: z.string(),
    origin: z.enum(['repository', 'database']),
    version: z.string().nullable(),
  })),
}));

export const SourceRead = named('source-read', 'Contenu texte d\'un fichier du projet (état nommé immuable, dépôt courant ou version CTB).', z.object({
  project: z.string(),
  path: z.string(),
  language: z.string(),
  origin: z.enum(['repository', 'database', 'state']),
  state: z.string().optional(),
  version: z.string(),
  content: z.string(),
  bytes: z.number().int(),
  observedAt: date,
}));

export const SourceDiff = named('source-diff', 'Comparaisons avant/après d\'un fichier du projet (états nommés CTB, staged/unstaged Git ou versions CTB).', z.object({
  project: z.string(),
  path: z.string(),
  mode: z.enum(['git', 'versions', 'database', 'states']),
  changed: z.boolean(),
  unmerged: z.boolean(),
  comparisons: z.array(z.object({
    id: z.string(),
    label: z.string(),
    status: z.enum(['added', 'modified', 'deleted', 'unchanged']),
    before: z.string().nullable(),
    after: z.string().nullable(),
    beforeVersion: z.string().nullable().optional(),
    afterVersion: z.string().nullable().optional(),
    beforeMode: z.string().nullable().optional(),
    afterMode: z.string().nullable().optional(),
  })),
  observedAt: date,
}));

const AnnouncedVsWrittenSchema = z.object({
  declaredScope: z.array(z.string()),
  added: z.array(z.string()),
  removed: z.array(z.string()),
  modified: z.array(z.string()),
  written: z.array(z.string()),
  inScope: z.array(z.string()),
  outOfScope: z.array(z.string()),
  untouchedDeclared: z.array(z.string()),
  untracked: z.array(z.string()),
});

export const WorkspaceTransaction = named('workspace-transaction', 'Transaction séquentielle de workspace sur un projet.', z.object({
  id,
  project: z.string(),
  taskRef: z.string(),
  state: z.enum(['open', 'reviewing', 'accepted', 'changes_required', 'committed', 'rolled_back', 'expired']),
  baseState: z.string(),
  currentState: z.string(),
  candidateState: z.string().nullable(),
  baseCommit: z.string(),
  baseBranch: z.string(),
  holder: z.object({ agent: z.string(), mission: id.nullable() }),
  declaredScope: z.array(z.string()),
  writerClosedAt: date.nullable(),
  announcedVsWritten: AnnouncedVsWrittenSchema.nullable(),
  review: z.object({
    verdict: z.enum(['accept', 'changes_required']),
    state: z.string().nullable(),
    by: z.string().nullable(),
    mission: id.nullable(),
    reason: z.string().nullable(),
    at: date.nullable(),
  }).nullable(),
  commit: z.object({
    sha: z.string(),
    tree: z.string().nullable(),
    message: z.string().nullable(),
    at: date.nullable(),
  }).nullable(),
  rollback: z.object({
    at: date,
    reason: z.string().nullable(),
  }).nullable(),
  promotion: z.object({
    branch: z.string().nullable(),
    commit: z.string().nullable(),
    by: z.string().nullable(),
    remote: z.string().nullable(),
    at: date,
  }).nullable(),
  expiresAt: date.nullable(),
  createdAt: date,
  updatedAt: date,
  operations: z.array(z.object({
    id,
    kind: z.string(),
    actor: z.string(),
    mission: id.nullable(),
    detail: z.record(z.string(), z.unknown()),
    beforeState: z.string().nullable(),
    afterState: z.string().nullable(),
    at: date,
  })).optional(),
}));

export const WorkspaceTransactionStatus = named('workspace-transaction-status', 'Transaction active (ou dernière connue) d\'un projet.', z.object({
  project: z.string(),
  active: WorkspaceTransaction.nullable(),
  transaction: WorkspaceTransaction.optional(),
  latest: WorkspaceTransaction.nullable().optional(),
}));

export const WorkspaceTransactionList = named('workspace-transaction-list', 'Transactions séquentielles d\'un projet.', z.object({
  project: z.string(),
  items: z.array(WorkspaceTransaction),
}));

export const WorkspaceIgnoreRuleGroup = z.object({
  base: z.string(),
  patterns: z.array(z.string()),
});

export const WorkspaceSnapshot = named('workspace-snapshot', 'Instantané d\'un workspace ou d\'un état nommé immuable pour synchronisation locale POSIX.', z.object({
  project: z.string(),
  role: z.enum(['proposer', 'validator', 'responder', 'maintainer', 'coder', 'reviewer']),
  readOnly: z.boolean(),
  state: z.string(),
  ignoreRules: z.array(WorkspaceIgnoreRuleGroup).optional(),
  files: z.array(z.object({
    path: z.string(),
    mode: z.enum(['100644', '100755']),
    sha256: z.string(),
    size: z.number().int(),
    tracked: z.boolean().optional(),
    contentBase64: z.string().optional(),
  })),
}));

export const WorkspaceApplyRequest = named('workspace-apply-request', 'Lot de deltas locaux (upsert ou delete) à appliquer dans le workspace de la transaction active.', z.object({
  changes: z.array(z.union([
    z.object({
      op: z.literal('upsert'),
      path: z.string(),
      contentBase64: z.string(),
      mode: z.enum(['100644', '100755']).optional(),
    }),
    z.object({
      op: z.literal('delete'),
      path: z.string(),
    }),
  ])),
}));

export const WorkspaceApplyResult = named('workspace-apply-result', 'Résultat de l\'application d\'un lot de deltas locaux et nouvel état nommé capturé.', z.object({
  tx: id,
  project: z.string(),
  beforeState: z.string(),
  state: z.string(),
  applied: z.array(z.object({
    op: z.enum(['upsert', 'delete']),
    path: z.string(),
    sha256: z.string().optional(),
    mode: z.enum(['100644', '100755']).optional(),
    size: z.number().int().optional(),
  })),
}));

export const WorkspaceExecRequest = named('workspace-exec-request', 'Commande shell réelle (/bin/sh -c) à exécuter sur le workspace distant ou une vue OS lecture seule.', z.object({
  command: z.string(),
  args: z.array(z.string()).optional(),
  cwd: z.string().optional(),
  state: z.string().optional(),
  timeoutMs: z.number().int().optional(),
}));

export const WorkspaceExecResult = named('workspace-exec-result', 'Résultat d\'une commande shell exécutée sur le workspace ou une vue OS lecture seule.', z.object({
  mode: z.enum(['writable', 'readonly']),
  project: z.string(),
  tx: id.nullable(),
  command: z.string(),
  cwd: z.string().nullable(),
  exitCode: z.number().int().nullable(),
  signal: z.string().nullable(),
  timedOut: z.boolean(),
  durationMs: z.number(),
  stdout: z.string(),
  stderr: z.string(),
  stdoutTruncated: z.boolean(),
  stderrTruncated: z.boolean(),
  beforeState: z.string().nullable(),
  state: z.string(),
  viewId: z.string().nullable(),
  untracked: z.array(z.string()).optional(),
}));

export const WorkspaceScopeRequest = named('workspace-scope-request', 'Chemins à ajouter ou retirer de la portée déclarée de la transaction active.', z.object({
  scope: z.array(z.string()).optional(),
  remove: z.array(z.string()).optional(),
  tx: id.optional(),
}));

export const WorkspaceSyncRequest = named('workspace-sync-request', 'Paramètres de synchronisation fast-forward de trunk depuis un remote Git.', z.object({
  remote: z.string().optional(),
  sourceBranch: z.string().optional(),
  branch: z.string().optional(),
}));

export const WorkspaceSyncResult = named('workspace-sync-result', 'Résultat d\'une synchronisation fast-forward de trunk depuis le remote Git.', z.object({
  project: z.string(),
  remote: z.string(),
  sourceBranch: z.string(),
  branch: z.string(),
  previousCommit: z.string(),
  commit: z.string(),
  state: z.string(),
  updated: z.boolean(),
}));

/** Page d'une liste : éléments et curseur suivant (null en fin de liste). */
export function pageSchema<T extends z.ZodType>(item: T) {
  return z.object({ items: z.array(item), next: z.string().nullable() });
}

/** Nom public de chaque schéma du registre. */
export function schemaNames(): string[] {
  const names: string[] = [];
  for (const schema of registeredSchemas()) names.push(registry.get(schema)!.id);
  return names.sort();
}

export function registeredSchemas(): z.ZodType[] {
  return [
    ErrorBody, JourneyRef, Health, Product, Project, WalkthroughStep, Journey, DescriptionRequest, Reference, JourneyDetail, Run, RunDetail, RunTrace, TraceNode, TraceError, Deviation, DeviationDetail, Change, ChangeDetail, Proposal,
    ProposalDetail, Event, Baseline, BaselineDetail, Coverage, Report, Job, ReplayRequest, BaselineRequest, Mission, MissionDetail, LaunchKit, MissionRequest, StopRequest,
    SourceList, SourceRead, SourceDiff, WorkspaceTransaction, WorkspaceTransactionStatus, WorkspaceTransactionList,
    WorkspaceSnapshot, WorkspaceApplyRequest, WorkspaceApplyResult, WorkspaceExecRequest, WorkspaceExecResult,
    WorkspaceScopeRequest, WorkspaceSyncRequest, WorkspaceSyncResult,
  ];
}

/** Schémas JSON de tout le registre, les renvois entre eux pointant sous `prefix`. */
export function jsonSchemas(prefix: string): Record<string, Record<string, unknown>> {
  const { schemas } = z.toJSONSchema(registry, { target: 'draft-2020-12', io: 'output', uri: (name) => prefix + name }) as { schemas: Record<string, Record<string, unknown>> };
  return schemas;
}
