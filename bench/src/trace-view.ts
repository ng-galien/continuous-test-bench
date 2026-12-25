import type { RunTrace, ShownTrace, TraceNode } from '../shapes/trace.ts';
import { shownAttributes } from './run-trace.ts';
import { fileKindOf, languageOf } from './source-provider.ts';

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
