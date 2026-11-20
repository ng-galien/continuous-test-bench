import { diffArrays } from 'diff';
import type { Invariants, Rules, Tolerance } from './config.ts';

export type NetworkEntry = { method: string; path: string; status: number; type: string; durationMs: number; failure?: string };

export type Measures = {
  url: string;
  aria: string[];
  text: string[];
  network: NetworkEntry[];
  console: string[];
  pageHeight: number;
  durationMs: number;
};

export type Deviation = {
  measure: string;
  class: 'strict' | 'budget' | 'invariant';
  kind: string;
  reference: unknown;
  observed: unknown;
};

export type VolatileIgnored = { measure: string; rules: string[]; reference: string; observed: string };

export type StepComparison = { deviations: Deviation[]; volatileIgnored: VolatileIgnored[] };

export type Variables = Record<string, string>;

export function mask(value: string, measure: string, rules: Rules, variables: Variables): { masked: string; rules: string[] } {
  let masked = value;
  for (const [name, v] of Object.entries(variables)) if (v) masked = masked.split(v).join('${' + name + '}');
  const applied: string[] = [];
  for (const rule of rules.volatile) {
    if (!rule.measures.includes(measure)) continue;
    const re = new RegExp(rule.pattern, 'g');
    if (re.test(masked)) {
      applied.push(rule.name);
      masked = masked.replace(new RegExp(rule.pattern, 'g'), `⟨${rule.name}⟩`);
    }
  }
  return { masked, rules: applied };
}

function compareLines(
  measure: string,
  ref: string[],
  obs: string[],
  rules: Rules,
  refVars: Variables,
  obsVars: Variables,
  out: StepComparison,
) {
  const refMasked = ref.map((l) => mask(l, measure, rules, refVars));
  const obsMasked = obs.map((l) => mask(l, measure, rules, obsVars));
  const parts = diffArrays(
    refMasked.map((m) => m.masked),
    obsMasked.map((m) => m.masked),
  );
  let i = 0;
  let j = 0;
  for (let p = 0; p < parts.length; p++) {
    const part = parts[p];
    const n = part.value.length;
    if (!part.added && !part.removed) {
      for (let k = 0; k < n; k++) {
        const r = ref[i + k];
        const o = obs[j + k];
        if (r !== o) {
          const applied = [...new Set([...refMasked[i + k].rules, ...obsMasked[j + k].rules])];
          if (applied.length) out.volatileIgnored.push({ measure, rules: applied, reference: r, observed: o });
        }
      }
      i += n;
      j += n;
    } else if (part.removed) {
      const next = parts[p + 1];
      if (next?.added) {
        const m = next.value.length;
        const paired = Math.min(n, m);
        for (let k = 0; k < paired; k++) {
          out.deviations.push({ measure, class: 'strict', kind: 'changed', reference: ref[i + k], observed: obs[j + k] });
        }
        for (let k = paired; k < n; k++) {
          out.deviations.push({ measure, class: 'strict', kind: 'removed', reference: ref[i + k], observed: null });
        }
        for (let k = paired; k < m; k++) {
          out.deviations.push({ measure, class: 'strict', kind: 'added', reference: null, observed: obs[j + k] });
        }
        i += n;
        j += m;
        p++;
      } else {
        for (let k = 0; k < n; k++) {
          out.deviations.push({ measure, class: 'strict', kind: 'removed', reference: ref[i + k], observed: null });
        }
        i += n;
      }
    } else {
      for (let k = 0; k < n; k++) {
        out.deviations.push({ measure, class: 'strict', kind: 'added', reference: null, observed: obs[j + k] });
      }
      j += n;
    }
  }
}

function signature(e: NetworkEntry, rules: Rules, vars: Variables): { key: string; status: string } {
  return { key: `${e.method} ${mask(e.path, 'network', rules, vars).masked}`, status: e.failure ? `échec ${e.failure}` : String(e.status) };
}

function compareNetwork(ref: NetworkEntry[], obs: NetworkEntry[], rules: Rules, refVars: Variables, obsVars: Variables, out: StepComparison) {
  const pending = obs.map((e) => signature(e, rules, obsVars));
  const unmatched: { key: string; status: string }[] = [];
  for (const r of ref.map((e) => signature(e, rules, refVars))) {
    const exact = pending.findIndex((o) => o.key === r.key && o.status === r.status);
    if (exact >= 0) {
      pending.splice(exact, 1);
      continue;
    }
    unmatched.push(r);
  }
  for (const r of unmatched) {
    const sameKey = pending.findIndex((o) => o.key === r.key);
    if (sameKey >= 0) {
      const [o] = pending.splice(sameKey, 1);
      out.deviations.push({ measure: 'network', class: 'strict', kind: 'changed', reference: `${r.key} → ${r.status}`, observed: `${o.key} → ${o.status}` });
    } else {
      out.deviations.push({ measure: 'network', class: 'strict', kind: 'removed', reference: `${r.key} → ${r.status}`, observed: null });
    }
  }
  for (const o of pending) {
    out.deviations.push({ measure: 'network', class: 'strict', kind: 'added', reference: null, observed: `${o.key} → ${o.status}` });
  }
}

export function allowed(reference: number, tolerance: Tolerance): number {
  return reference + Math.max(reference * tolerance.ratio, tolerance.absolute);
}

function budget(measure: string, reference: number, observed: number, tolerance: Tolerance, out: StepComparison) {
  const limit = allowed(reference, tolerance);
  if (observed > limit) {
    out.deviations.push({ measure, class: 'budget', kind: 'exceeded', reference, observed: { value: observed, allowed: Math.round(limit) } });
  }
}

export function compareStep(ref: Measures, obs: Measures, rules: Rules, refVars: Variables, obsVars: Variables): StepComparison {
  const out: StepComparison = { deviations: [], volatileIgnored: [] };
  compareLines('url', [ref.url], [obs.url], rules, refVars, obsVars, out);
  compareLines('aria', ref.aria, obs.aria, rules, refVars, obsVars, out);
  compareLines('text', ref.text, obs.text, rules, refVars, obsVars, out);
  compareLines('console', ref.console, obs.console, rules, refVars, obsVars, out);
  compareNetwork(ref.network, obs.network, rules, refVars, obsVars, out);
  budget('requests', ref.network.length, obs.network.length, rules.budgets.requests, out);
  budget('latencyMs', ref.durationMs, obs.durationMs, rules.budgets.latencyMs, out);
  budget('pageHeight', ref.pageHeight, obs.pageHeight, rules.budgets.pageHeight, out);
  return out;
}

export function checkInvariants(m: Measures, inv: Invariants): Deviation[] {
  const breaches: Deviation[] = [];
  if (m.console.length > inv.consoleErrors.max) {
    breaches.push({ measure: 'console', class: 'invariant', kind: 'console-error', reference: `au plus ${inv.consoleErrors.max}`, observed: m.console });
  }
  const failed = m.network.filter((e) => e.failure || e.status >= inv.failedRequests.minStatus);
  if (failed.length) {
    breaches.push({
      measure: 'network',
      class: 'invariant',
      kind: 'failed-request',
      reference: `aucune requête en échec ni de statut ${inv.failedRequests.minStatus} ou plus`,
      observed: failed.map((e) => `${e.method} ${e.path} → ${e.failure || e.status}`),
    });
  }
  if (m.network.length > inv.requestsPerStep.max) {
    breaches.push({ measure: 'requests', class: 'invariant', kind: 'budget', reference: `au plus ${inv.requestsPerStep.max}`, observed: m.network.length });
  }
  if (m.durationMs > inv.latencyPerStepMs.max) {
    breaches.push({ measure: 'latencyMs', class: 'invariant', kind: 'budget', reference: `au plus ${inv.latencyPerStepMs.max}`, observed: m.durationMs });
  }
  return breaches;
}
