/** États du banc traduits en codes stables. */

export const phaseCodes = ['idle', 'change-detected', 'app-restarting', 'replaying', 'other'] as const;
export type PhaseCode = (typeof phaseCodes)[number];

/** Phase d'un projet ou du banc, dite par le banc en français. */
export function phaseCode(label: string | null | undefined): PhaseCode {
  const text = String(label ?? '');
  if (text === 'au repos') return 'idle';
  if (text === 'changement détecté') return 'change-detected';
  if (text.startsWith('redémarrage de l\'application')) return 'app-restarting';
  if (text.startsWith('rejeu de')) return 'replaying';
  return 'other';
}

export const runStates = ['running', 'clean', 'deviations', 'failed', 'interrupted', 'error'] as const;
export type RunState = (typeof runStates)[number];

/** État d'une exécution : son issue, ou running tant qu'elle n'en a pas. */
export function runState(outcome: string | null | undefined): RunState {
  if (outcome == null) return 'running';
  if ((runStates as readonly string[]).includes(outcome)) return outcome as RunState;
  return 'error';
}

export const proposalStates = ['pending', 'validated', 'rejected', 'withdrawn'] as const;
export type ProposalState = (typeof proposalStates)[number];

export const appStates = ['reachable', 'unreachable', 'unknown'] as const;
export type AppState = (typeof appStates)[number];

export function appState(reachable: boolean | null | undefined): AppState {
  return reachable === true ? 'reachable' : reachable === false ? 'unreachable' : 'unknown';
}

export const runTriggers = ['change', 'agent'] as const;
export const deviationClasses = ['strict', 'budget', 'invariant'] as const;
export const proposalKinds = ['reference', 'replacement'] as const;

export const baselineStates = ['running', 'accepted', 'refused', 'error'] as const;
export type BaselineState = (typeof baselineStates)[number];

/** État d'une baseline : son issue, ou running tant qu'elle n'en a pas. */
export const baselineState = (outcome: string | null | undefined): BaselineState => (outcome == null ? 'running' : (outcome as BaselineState));
