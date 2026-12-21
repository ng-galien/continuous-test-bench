import type pg from 'pg';
import type { Contract, Invariants, Rules } from './config.ts';
import type { Browsers } from './browser.ts';
import type { ServerCoverage } from './inspector.ts';
import type { Live } from './live.ts';
import type { SourceProvider } from './source-provider.ts';
import type { Slots } from './common.ts';
import type { Session } from './sessions.ts';
import type { AccountSession } from './accounts.ts';

/** Ressources communes à tous les projets d'un banc. */
export interface Shared {
  pool: pg.Pool;
  reader: pg.Pool;
  browsers: Browsers;
  live: Live;
  projects: ReadonlyMap<string, Project>;
  /** Rejeux simultanés après un changement, tous projets confondus (CTB_PARALLEL_REPLAYS). */
  slots: Slots;
  /** Écrit l'état du banc et de chaque projet dans bench_state. */
  publish(): Promise<void>;
}

export type ActiveRun = { journey: string; trigger: string; startedAt: Date; step: number; steps: number; by: string | null };

/** Instance du moteur pour un projet : ce que les modules du moteur lisent et tiennent. */
export interface Project {
  id: number;
  name: string;
  shared: Shared;
  pool: pg.Pool;
  reader: pg.Pool;
  browsers: Browsers;
  live: Live;
  contract: Contract;
  rules: Rules;
  invariants: Invariants;
  rulesHash: string;
  invariantsHash: string;
  server: ServerCoverage;
  sources: SourceProvider;

  status: { phase: string; since: Date };
  /** broken : la santé répond, mais en erreur (construction cassée) ; son texte. */
  app: { reachable: boolean; since: Date; broken?: string };
  lastDownAt: number;
  /** Dernière fois où la santé a répondu en erreur (construction cassée), et son texte : un pas qui la chevauche n'est pas imputé au parcours. */
  lastBrokenAt: number;
  lastBroken?: string;
  downWaiters: (() => void)[];
  appFailure: { message: string; cause: string | null; at: Date } | null;
  active: Map<number, ActiveRun>;
  /** Raison de l'arrêt du banc en cours : les rejeux s'arrêtent avant leur pas suivant et jouent leur remise en état. */
  stopping?: string;

  sessions: Map<string, Session>;
  /** Session de chaque compte, gardée en mémoire du banc ; `key` : empreinte de sa façon et des secrets. */
  accountSessions: Map<string, { key: string; session: Promise<AccountSession> }>;

  changeChain: Promise<unknown>;
  activitySeq: number;
  queuedPaths: string[];
  queuedAt: Date | undefined;
  queuedOrigin: 'watch' | 'startup';
  changeRunning: boolean;
  /** Rejeux sur changement suspendus (ctb watch pause) jusqu'à until. */
  watchPause?: import('./watch-pause.ts').WatchPause;
  carriedPaths: string[];
  carriedChanges: number[];
  blobContent: Map<string, string>;

  responseWaiters: (() => void)[];
}
