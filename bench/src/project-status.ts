import type pg from 'pg';
import { pauseState, pauseText, type PauseState, type WatchPause } from './watch-pause.ts';
import type { Contract } from './config.ts';
import { all } from './db.ts';
import { describeAction } from './driver.ts';
import * as repository from './repository.ts';
import { listJudgments, openJudgments, pendingStates, type OpenJudgments } from './judgment.ts';
import { openText } from './judgment-text.ts';
import { commitState, layoutOf, workingState } from './states.ts';

/**
 * Bilan d'un projet d'après le dernier rejeu de chaque parcours actif contre sa référence active : comptes par issue,
 * premier pas fautif et cause de chaque parcours non propre, causes partagées par plusieurs parcours, et code rejoué :
 * celui du commit courant, l'arbre de travail non commité, ou un code changé depuis.
 */

export type Standing = 'commit' | 'uncommitted' | 'stale' | 'unknown';
export type CodeStates = { head: string | null; working: string | null };

export const standingText: Record<Standing, string> = {
  commit: 'code du commit',
  uncommitted: 'arbre non commité',
  stale: 'code changé depuis',
  unknown: 'état du code inconnu',
};

/** Code rejoué par un rejeu d'état `runState`, comparé au commit courant et au dossier de travail. */
export function standingOf(runState: string | null, code: CodeStates): Standing {
  if (!runState) return 'unknown';
  if (code.head && runState === code.head) return 'commit';
  if (code.head && runState === code.working) return 'uncommitted';
  if (code.working && runState !== code.working) return 'stale';
  return 'unknown';
}

/** États des sources d'un projet : celui que livre le commit courant, celui du dossier de travail. */
export async function codeStates(contract: Contract): Promise<CodeStates> {
  const { repo, layout } = await layoutOf(contract);
  const working = workingState(contract, layout).state;
  if (!repo) return { head: null, working };
  const commit = await repository.resolveCommit(repo, 'HEAD');
  const head = commit ? (await commitState(contract, repo, commit).catch(() => null))?.state ?? null : null;
  return { head, working };
}

const cache = new Map<string, { at: number; states: Promise<CodeStates> }>();

/** codeStates gardé `ttlMs` par dossier de projet ; une erreur rend des états inconnus. */
export function cachedCodeStates(contract: Contract, ttlMs = 5000, now = Date.now()): Promise<CodeStates> {
  const hit = cache.get(contract.dir);
  if (hit && now - hit.at < ttlMs) return hit.states;
  const states = codeStates(contract).catch(() => ({ head: null, working: null }));
  cache.set(contract.dir, { at: now, states });
  return states;
}

export type LastRun = {
  journey: string;
  run: number | null;
  outcome: string | null;
  error: string | null;
  state: string | null;
  trigger: string | null;
  requestedBy: string | null;
  finishedAt: Date | null;
  /** État des sources de la capture dont la référence tient sa mesure de couverture. */
  measuredState?: string | null;
};

export type Deviation = { run: number; ordinal: number; measure: string; class: string; kind: string; reference: unknown; observed: unknown };
export type FailedStep = { run: number; ordinal: number; action: unknown; error: string | null };
export type DisplayDefect = { run: number; ordinal: number; rule: string; n: number };

const kindWord: Record<string, string> = { added: 'ajouté', removed: 'retiré', changed: 'changé' };
const clip = (s: string, n = 100) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const shown = (v: unknown) => clip(typeof v === 'string' ? v.trim() : JSON.stringify(v));

/** Une ligne d'un écart : mesure, sorte et valeur. */
export function deviationText(d: Pick<Deviation, 'measure' | 'kind' | 'reference' | 'observed'>): string {
  if (d.kind === 'changed') return `${d.measure} changé : « ${shown(d.reference)} » → « ${shown(d.observed)} »`;
  if (d.kind === 'added' || d.kind === 'removed') return `${d.measure} ${kindWord[d.kind]} : « ${shown(d.kind === 'added' ? d.observed : d.reference)} »`;
  const value = d.observed ?? d.reference;
  return `${d.measure} ${d.kind}${value === null || value === undefined ? '' : ` : « ${shown(value)} »`}`;
}

export type JourneyStatus = {
  journey: string;
  run: number;
  outcome: string;
  step: number | null;
  cause: string;
  deviations: number;
  requestedBy: string | null;
  standing: Standing;
};

export type ProjectStatus = {
  project: string;
  counts: { active: number; clean: number; deviations: number; failed: number; error: number; never: number };
  /** Parcours non propres dont le dernier rejeu a joué l'arbre non commité. */
  uncommitted: number;
  failing: JourneyStatus[];
  never: string[];
  /** Parcours dont la mesure de couverture vient d'une autre version que le code en service. */
  measuredElsewhere: string[];
  /** Rejeux coupés après au moins un pas, sans remise en état complète, depuis le démarrage de l'application en service. */
  interrupted?: { run: number; journey: string; error: string }[];
  /** Rejeux sur changement suspendus (ctb watch pause). */
  watch?: PauseState;
  /** Causes communes à plusieurs parcours ; `alike` : autres causes communes aux mêmes parcours. */
  shared: { cause: string; journeys: string[]; alike: number }[];
  /** Jugements qualitatifs ouverts sur le produit, par gravité, et le plus grave. */
  judgments?: OpenJudgments;
};

/** Bilan à partir des derniers rejeux, de leurs écarts et pas en échec. */
export function buildStatus(project: string, last: LastRun[], deviations: Deviation[], failedSteps: FailedStep[], code: CodeStates, display: DisplayDefect[] = []): ProjectStatus {
  const counts = { active: last.length, clean: 0, deviations: 0, failed: 0, error: 0, never: 0 };
  const failing: JourneyStatus[] = [];
  const never: string[] = [];
  const causes = new Map<string, Set<string>>();
  const share = (cause: string, journey: string) => causes.set(cause, (causes.get(cause) ?? new Set()).add(journey));
  for (const l of last) {
    if (l.run === null || !l.outcome) {
      counts.never++;
      never.push(l.journey);
      continue;
    }
    if (l.outcome === 'clean') {
      counts.clean++;
      continue;
    }
    const outcome = l.outcome === 'deviations' || l.outcome === 'failed' ? l.outcome : 'error';
    counts[outcome]++;
    const own = deviations.filter((d) => d.run === l.run).sort((a, b) => a.ordinal - b.ordinal);
    const failed = failedSteps.filter((s) => s.run === l.run).sort((a, b) => a.ordinal - b.ordinal)[0];
    const defects = display.filter((d) => d.run === l.run).sort((a, b) => a.ordinal - b.ordinal);
    let step: number | null = null;
    let cause: string;
    if (failed && (!own.length || failed.ordinal <= own[0].ordinal)) {
      step = failed.ordinal;
      cause = `${describeAction(failed.action as any)} : ${clip(failed.error ?? 'sans message', 160)}`;
    } else if (own.length) {
      step = own[0].ordinal;
      cause = `${deviationText(own[0])}${own.length > 1 ? ` (${own.length} écarts)` : ''}`;
      if (failed) cause += ` ; pas ${failed.ordinal} impossible : ${clip(failed.error ?? 'sans message', 120)}`;
    } else if (defects.length) {
      step = defects[0].ordinal;
      const rules = [...new Set(defects.map((d) => d.rule))];
      const n = defects.reduce((sum, d) => sum + d.n, 0);
      cause = `${n} défaut${n > 1 ? 's' : ''} d'affichage : ${rules.join(', ')}`;
    } else {
      cause = clip(l.error ?? 'sans message', 160);
      share(`erreur : ${cause}`, l.journey);
    }
    if (failed) share(`pas impossible : ${clip((failed.error ?? 'sans message').replace(/\d+ms\b/g, '…ms'), 160)}`, l.journey);
    for (const text of new Set(own.map(deviationText))) share(text, l.journey);
    for (const rule of new Set(defects.map((d) => d.rule))) share(`affichage : ${rule}`, l.journey);
    failing.push({ journey: l.journey, run: l.run, outcome: l.outcome, step, cause, deviations: own.length, requestedBy: l.trigger === 'change' ? 'change' : l.requestedBy ?? l.trigger, standing: standingOf(l.state, code) });
  }
  const bySet = new Map<string, { cause: string; journeys: string[]; alike: number }>();
  for (const [cause, js] of causes) {
    if (js.size < 2) continue;
    const journeys = [...js].sort();
    const key = journeys.join('\n');
    const seen = bySet.get(key);
    if (seen) seen.alike++;
    else bySet.set(key, { cause, journeys, alike: 0 });
  }
  const shared = [...bySet.values()].sort((a, b) => b.journeys.length - a.journeys.length || a.cause.localeCompare(b.cause));
  const measuredElsewhere = code.working ? last.filter((l) => l.measuredState && l.measuredState !== code.working).map((l) => l.journey) : [];
  return { project, counts, uncommitted: failing.filter((f) => f.standing === 'uncommitted').length, failing, never, measuredElsewhere, shared };
}

/** Lit les derniers rejeux d'un projet et rend son bilan. */
/**
 * Rejeux coupés qui ont pu laisser l'état de l'application modifié : au moins un pas joué, remise en état absente ou
 * incomplète, sur le processus en service (même pid), ou faute de pid connu après le dernier redémarrage vu, sur 24 h.
 */
export async function interruptedRuns(pool: pg.Pool, projectId: number, appPid: number | null) {
  return all<{ run: number; journey: string; error: string }>(
    pool,
    `select r.id as run, j.name as journey, coalesce(r.error, '') as error
       from run r join journey j on j.id = r.journey_id
       left join lateral (select e.detail from loop_event e where e.kind = 'replay-finished' and e.run_id = r.id order by e.id desc limit 1) f on true
      where r.project_id = $1 and r.outcome = 'interrupted' and r.finished_at > now() - interval '24 hours'
        and exists (select 1 from capture_step s where s.capture_id = r.capture_id and s.ordinal > 0)
        and not coalesce((select bool_and(x->>'outcome' = 'done') from jsonb_array_elements(f.detail->'restored') x), false)
        and case when f.detail ? 'appPid' then (f.detail->>'appPid')::int = $2
                 else r.finished_at > coalesce((select max(e.at) from loop_event e where e.project_id = $1 and e.kind = 'app-restarted'), '-infinity') end
      order by r.id`,
    [projectId, appPid ?? -1],
  );
}

export async function projectStatus(
  pool: pg.Pool,
  project: { id: number; name: string; contract: Contract; watchPause?: WatchPause; queuedPaths?: string[]; carriedPaths?: string[] },
  appPid: number | null = null): Promise<ProjectStatus> {
  const last = await all<LastRun>(
    pool,
    `select j.name as journey, r.id as run, r.outcome, r.error, r.state, r.trigger, r.requested_by as "requestedBy", r.finished_at as "finishedAt",
            (select c.state from capture c where c.id = coalesce(ref.selection_capture_id, ref.capture_id)) as "measuredState"
       from journey j join reference ref on ref.journey_id = j.id and ref.replaced_at is null
       left join lateral (select * from run x where x.journey_id = j.id and x.reference_id = ref.id and x.finished_at is not null and x.outcome is distinct from 'interrupted'
                          order by x.id desc limit 1) r on true
      where j.project_id = $1 order by 1`,
    [project.id],
  );
  const runs = last.filter((l) => l.run !== null && l.outcome !== 'clean').map((l) => l.run);
  const deviations = runs.length
    ? await all<Deviation>(pool, 'select run_id as run, ordinal, measure, class, kind, reference, observed from deviation where run_id = any($1::int[]) order by run_id, ordinal, id', [runs])
    : [];
  const display = runs.length
    ? await all<DisplayDefect>(
        pool,
        `select r.id as run, s.ordinal, d->>'rule' as rule, count(*)::int as n
           from run r join capture_step s on s.capture_id = r.capture_id and s.ordinal > 0 and jsonb_typeof(s.display->'defects') = 'array'
           cross join lateral jsonb_array_elements(s.display->'defects') d
          where r.id = any($1::int[]) and coalesce(d->>'severity', 'error') <> 'indicator' group by 1, 2, 3`,
        [runs],
      )
    : [];
  const failedSteps = runs.length
    ? await all<FailedStep>(
        pool,
        `select r.id as run, s.ordinal, s.action, s.error from run r join capture_step s on s.capture_id = r.capture_id and s.ordinal > 0 and s.outcome = 'failed' where r.id = any($1::int[])`,
        [runs],
      )
    : [];
  const status = buildStatus(project.name, last, deviations, failedSteps, await codeStates(project.contract).catch(() => ({ head: null, working: null })), display);
  const interrupted = await interruptedRuns(pool, project.id, appPid);
  const watch = pauseState(project);
  const judgments = openJudgments(await listJudgments(pool, { project: project.id, states: pendingStates }));
  return { ...status, judgments, ...(interrupted.length ? { interrupted } : {}), ...(watch.paused ? { watch } : {}) };
}

const plural = (n: number, one: string, many: string) => `${n} ${n > 1 ? many : one}`;

/** Texte du bilan pour ctb status <projet>. */
export function statusText(s: ProjectStatus): string[] {
  const c = s.counts;
  const lines = [
    `${s.project} · ${plural(c.active, 'parcours actif', 'parcours actifs')} : ${c.clean} propre${c.clean > 1 ? 's' : ''}, ${c.deviations} en écart, ${c.failed} en échec, ${c.error} en erreur, ${c.never} jamais rejoué${c.never > 1 ? 's' : ''}` +
      (s.uncommitted ? ` ; ${s.uncommitted} non propre${s.uncommitted > 1 ? 's' : ''} sur l'arbre non commité` : ''),
  ];
  if (s.judgments) {
    const { worst } = s.judgments;
    lines.push(`${s.project} · ${openText(s.judgments)}${worst ? ` ; le plus grave : jugement ${worst.id}, ${worst.criterion}, ${worst.observation}` : ''}`);
  }
  if (s.watch?.paused) lines.push(pauseText(s.project, s.watch));
  if (s.failing.length) lines.push('', 'Non propres (dernier rejeu contre la référence active) :');
  const label: Record<string, string> = { deviations: 'écart', failed: 'échec', error: 'erreur' };
  for (const f of s.failing) {
    lines.push(`  ${f.journey} · rejeu ${f.run} · ${label[f.outcome] ?? f.outcome}${f.step !== null ? ` au pas ${f.step}` : ''} · ${standingText[f.standing]} · demandé par ${f.requestedBy ?? '?'}`);
    lines.push(`    ${f.cause}`);
  }
  if (s.never.length) lines.push('', `Jamais rejoués depuis leur référence : ${s.never.join(', ')}`);
  if (s.interrupted?.length) {
    lines.push('', `Rejeux interrompus, état de l'application peut-être modifié ; reprise : ctb app restart ${s.project}`);
    for (const r of s.interrupted.slice(0, 10)) lines.push(`  ${r.journey} · rejeu ${r.run} · ${r.error}`);
    if (s.interrupted.length > 10) lines.push(`  … ${s.interrupted.length - 10} autres`);
  }
  if (s.measuredElsewhere.length) {
    const shown = s.measuredElsewhere.slice(0, 10).join(', ') + (s.measuredElsewhere.length > 10 ? ', …' : '');
    lines.push('', `Mesure de couverture à une autre version que le code en service : ${plural(s.measuredElsewhere.length, 'parcours', 'parcours')} (${shown})`);
  }
  if (s.shared.length) {
    lines.push('', 'Causes partagées :');
    for (const g of s.shared) {
      lines.push(`  ${g.cause}${g.alike ? ` (et ${g.alike} autre${g.alike > 1 ? 's' : ''} commune${g.alike > 1 ? 's' : ''} aux mêmes parcours)` : ''} : ${plural(g.journeys.length, 'parcours', 'parcours')}`);
      lines.push(`    ${g.journeys.join(', ')}`);
    }
  }
  return lines;
}
