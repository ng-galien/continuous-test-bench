// État partagé de l'écran : instantané reçu, choix de l'humain, rendu.

export const state: { [k: string]: any; open: Set<string>; runs: Map<number, any>; runsLoading: Set<number>; drafts: Map<number, { reason: string }>; busy: Set<number>; formErrors: Map<number, string> } = {
  snap: null,
  error: null,
  connected: false,
  receivedAt: 0,
  pulse: null,
  pulseAt: 0,
  open: new Set(),
  runs: new Map(),
  runsLoading: new Set(),
  drafts: new Map(),
  busy: new Set(),
  formErrors: new Map(),
  replays: new Map(),
  vsteps: new Map<string, number>(),
  agentRange: 0,
  loopLimit: 40,
  feedbackNature: '',
  feedbackAgent: '',
  feedbackStatus: 'ouvert',
  fbNew: { nature: '', text: '' },
  fbReasons: new Map<number, string>(),
  rendered: '',
  agentsAll: false,
  revealPending: true,
};

export function readName() {
  try {
    return localStorage.getItem('ctb.decider') || '';
  } catch {
    return state.deciderName || '';
  }
}
export function writeName(v: any) {
  state.deciderName = v;
  try {
    localStorage.setItem('ctb.decider', v);
  } catch {}
}

export function refreshButtons() {
  state.rendered = '';
  render();
}

/** Rendu de l’écran, posé par screen.ts au démarrage. */
let renderer: () => void = () => {};
export function setRender(paint: () => void) {
  renderer = paint;
}
export function render() {
  renderer();
}
