import { shownAttributes, type RunTrace, type TraceFile, type TraceNode, type TraceStep } from './run-trace.ts';
import { fileKindOf, languageOf, type FileKind } from './source-provider.ts';

/** Trace d'un rejeu servie à l'écran : fichiers typés, en-têtes sans secret. */
export type ShownFile = TraceFile & { kind: FileKind; language: string };
export type ShownStep = Omit<TraceStep, 'files'> & { files: ShownFile[] };
export type ShownTrace = Omit<RunTrace, 'steps'> & { steps: ShownStep[] };

export type TraceRun = { id: number; journey: string; project: string | null; outcome: string | null; startedAt: string; finishedAt: string | null; trigger: string | null; change: number | null };
export type TraceView = { trace: ShownTrace; run: TraceRun; history: { id: number; at: string; outcome: string | null }[] };

function shownNode(node: TraceNode): TraceNode {
  const headers = node.http?.response.headers;
  const http = node.http && headers ? { ...node.http, response: { ...node.http.response, headers: shownAttributes(headers) as Record<string, string> } } : node.http;
  return { ...node, ...(http ? { http } : {}), children: node.children.map(shownNode) };
}

/** Trace telle que l'écran la montre : type et langage de chaque fichier, en-têtes de réponse sans cookie ni jeton. Fonction pure. */
export function shownTrace(trace: RunTrace): ShownTrace {
  return {
    ...trace,
    steps: trace.steps.map((s) => ({
      ...s,
      tree: s.tree.map(shownNode),
      after: s.after.map(shownNode),
      files: s.files.map((f) => ({ ...f, kind: fileKindOf(f.path), language: languageOf(f.path) })),
    })),
  };
}
