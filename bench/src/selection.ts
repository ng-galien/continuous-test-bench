import fs from 'node:fs';
import path from 'node:path';
import { fileOf, loadProject, parallelReplays as parallelReplaysSetting, relOf, type Contract } from './config.ts';
import type { StepCoverage } from './coverage.ts';
import { all, one } from './db.ts';
import { storeBlob } from './step-trace.ts';
import { changedLines, expandSourcePaths, urlToSource, functionIndex, isInitScript, listSources, moduleLevelLines, sourceDirOf } from './sources.ts';
import { isScript, servedPath, type ChangedFile } from './common.ts';
import * as designation from './designation.ts';
import * as replays from './replay.ts';
import * as response from './response.ts';
import type { Project } from './project.ts';
import { appRestartPhase, event, ofProject, setPhase } from './state.ts';
import { loadAccounts, splitCouple } from './accounts.ts';
import { relatedJourneys, type RelatedJourney } from './cross-project.ts';
import { reserveAgentReplay, type PlaceWait } from './limits.ts';
import * as states from './states.ts';

/** Rejeux simultanés après un changement (réglage replay.parallel). */
export const parallelReplays = Math.max(1, parallelReplaysSetting());

/**
 * Exécute un lot en parallèle (au plus `limit` simultanés) en sérialisant les entrées qui partagent le même compte
 * non vide ; les comptes distincts et les parcours anonymes tournent en parallèle.
 */
export async function runByAccount<T>(
  items: readonly T[],
  limit: number,
  accountOf: (item: T) => string | null | undefined,
  run: (item: T) => Promise<void>,
  shouldStop: () => boolean = () => false,
): Promise<void> {
  const pending = [...items];
  const busyAccounts = new Set<string>();
  const max = Math.max(1, limit);
  let active = 0;
  let firstError: unknown = null;
  let hasError = false;
  let notify: (() => void) | null = null;
  const wake = () => {
    const fn = notify;
    notify = null;
    fn?.();
  };
  while ((pending.length > 0 && !shouldStop() && !hasError) || active > 0) {
    let launched = false;
    while (active < max && pending.length > 0 && !shouldStop() && !hasError) {
      const idx = pending.findIndex((item) => {
        const acc = accountOf(item);
        return !acc || !busyAccounts.has(acc);
      });
      if (idx < 0) break;
      const [item] = pending.splice(idx, 1);
      const acc = accountOf(item) || null;
      if (acc) busyAccounts.add(acc);
      active++;
      launched = true;
      void Promise.resolve()
        .then(() => run(item))
        .catch((err) => {
          if (!hasError) {
            hasError = true;
            firstError = err;
          }
        })
        .finally(() => {
          if (acc) busyAccounts.delete(acc);
          active--;
          wake();
        });
    }
    if (active === 0) break;
    if (!launched || active >= max || pending.length === 0 || shouldStop() || hasError) {
      await new Promise<void>((resolve) => {
        notify = resolve;
      });
    }
  }
  if (hasError) throw firstError;
}

export function journeyTouched(
  c: { hash: string; lines: number[]; functions: { start: number; end: number; coarse?: true }[] },
  f: { toHash: string | null; newChanged: number[] },
  delta: { oldChanged: number[]; oldInsertions: number[] } | null,
): { line: number; inserted?: true } | null {
  const lines = new Set(c.lines);
  // Une fonction connue seulement par son appel compte comme exécutée sur toute son étendue.
  const coarse = c.functions.filter((fn) => fn.coarse);
  const executed = (l: number) => lines.has(l) || coarse.some((fn) => fn.start <= l && l <= fn.end);
  if (!delta) {
    const line = f.newChanged.find(executed);
    return line === undefined ? null : { line };
  }
  const line = delta.oldChanged.find(executed);
  if (line !== undefined) return { line };
  const k = delta.oldInsertions.find((k) => c.functions.some((fn) => fn.start <= k && k + 1 <= fn.end));
  return k === undefined ? null : { line: k, inserted: true };
}

/** Raison d'un rejeu par une ligne exécutée : la ligne, sa fonction, la version où elle se lit et le pas de la référence. */
export function touchedReason(file: string, hit: { line: number; inserted?: true }, content: string, ofReference: boolean, step?: number) {
  const fn = designation.functionName(functionIndex(content, file), hit.line);
  const where = `${hit.inserted ? `lignes insérées après la ligne ${hit.line}` : `ligne ${hit.line}`} de ${file}${ofReference ? ' (version vue par la référence)' : ''}, ${fn}`;
  return `${where}, ${hit.inserted ? 'dans une fonction exécutée' : 'changée et exécutée'} par la référence${step ? ` au pas ${step}` : ''}`;
}

export function noteSourceActivity(b: Project): void {
  b.activitySeq++;
}

export function guardSourceActivity(project: Project) {
  const revision = project.activitySeq;
  return () => project.activitySeq !== revision || project.shared.projects.get(project.name) !== project
    ? `sources du projet ${project.name} modifiées pendant le traitement`
    : null;
}

export function onSourcesChanged(b: Project, paths: string[], detectedAt: Date, origin: 'watch' | 'startup' = 'watch'): void {
  b.queuedPaths.push(...paths);
  b.queuedAt ||= detectedAt;
  b.queuedOrigin = origin === 'startup' || b.queuedOrigin === 'startup' ? 'startup' : 'watch';
  if (b.changeRunning || b.sessions.size > 0 || b.watchPause) return;
  b.changeChain = b.changeChain.then(() => drainChanges(b));
}

/** Relance les changements différés pendant une session d'enregistrement une fois la dernière session fermée. */
export function resumePendingChanges(b: Project): void {
  if (b.changeRunning || b.sessions.size > 0 || b.watchPause || (!b.queuedPaths.length && !b.carriedPaths.length)) return;
  b.changeChain = b.changeChain.then(() => drainChanges(b));
}

async function drainChanges(b: Project): Promise<void> {
  if (b.changeRunning || b.sessions.size > 0 || b.watchPause) return;
  b.changeRunning = true;
  try {
    while ((b.queuedPaths.length || b.carriedPaths.length) && b.sessions.size === 0 && !b.watchPause) {
      const carriedSet = new Set(b.carriedPaths);
      const paths = [...new Set([...b.carriedPaths, ...b.queuedPaths])];
      const detectedAt = b.queuedAt ?? new Date();
      const origin = b.queuedOrigin;
      const carriedChanges = [...b.carriedChanges];
      b.queuedPaths = [];
      b.queuedAt = undefined;
      b.queuedOrigin = 'watch';
      b.carriedPaths = [];
      b.carriedChanges = [];
      try {
        await handleChange(b, paths, detectedAt, origin, carriedChanges, carriedSet);
      } catch (error) {
        console.error('changement non traité', error);
        await event(b, 'change-error', { detail: { paths, error: String((error as Error).message || error) } }).catch(() => {});
      }
    }
  } finally {
    b.changeRunning = false;
    setPhase(b, 'au repos');
  }
}

/** Tête de chaque fichier : version en service, ou retrait. */
async function writeHeads(b: Project, heads: { path: string; hash: string | null }[]): Promise<void> {
  for (const h of heads) {
    if (h.hash) {
      await b.pool.query(
        'insert into source_head (path, hash) values ($1, $2) on conflict (path) do update set hash = excluded.hash, observed_at = now()',
        [h.path, h.hash],
      );
    } else {
      await b.pool.query('delete from source_head where path = $1', [h.path]);
    }
  }
}

/** Version de départ de chaque fichier des changements reportés : celle du plus ancien qui le contient. */
export async function carriedBases(b: Pick<Project, 'pool'>, changes: number[]): Promise<Map<string, string | null>> {
  const out = new Map<string, string | null>();
  if (!changes.length) return out;
  const rows = await all<{ files: { path: string; fromHash: string | null }[] }>(b.pool, 'select files from code_change where id = any($1::int[]) order by id', [changes]);
  for (const r of rows) for (const f of r.files) if (!out.has(f.path)) out.set(f.path, f.fromHash ?? null);
  return out;
}

async function handleChange(
  b: Project,
  paths: string[],
  detectedAt: Date,
  origin: 'watch' | 'startup',
  carriedChanges: number[],
  carriedSet: Set<string> = new Set(),
): Promise<void> {
  const startSeq = b.activitySeq;
  const files: ChangedFile[] = [];
  const newHeads: { path: string; hash: string | null }[] = [];
  const known = (await all<{ path: string }>(b.pool, `select path from source_head where ${ofProject('path', 1)}`, [b.name])).map((r) => r.path);
  const carriedFrom = await carriedBases(b, carriedChanges);
  const initScripts = paths.filter((rel) => isInitScript(b.contract, rel));
  for (const rel of [...expandSourcePaths(b.contract, paths, known), ...initScripts]) {
    const dir = sourceDirOf(b.contract, rel) ?? (initScripts.includes(rel) ? { side: 'browser' as const } : undefined);
    if (!dir) continue;
    const head = await one<{ hash: string }>(b.pool, 'select hash from source_head where path = $1', [rel]);
    const abs = fileOf(b.contract, rel);
    let content = '';
    let exists = true;
    try {
      content = fs.readFileSync(abs, 'utf8');
    } catch {
      exists = false;
    }
    const isBinary = exists && content.includes('\u0000');
    const toHash = exists ? await storeBlob(b.pool, rel, content) : null;
    if (toHash) b.blobContent.set(toHash, isBinary ? '' : content);
    if ((head?.hash ?? null) === toHash && !carriedSet.has(rel)) continue;
    // Fichier d'un changement interrompu : la tête suit déjà les sources en service ; l'écart se mesure depuis la version
    // d'avant le premier changement reporté, pour ne perdre aucune ligne changée.
    const fromHash = carriedSet.has(rel) && carriedFrom.has(rel) ? carriedFrom.get(rel)! : (head?.hash ?? null);
    const before = !isBinary && fromHash ? ((await one<{ content: string }>(b.pool, 'select content from source_blob where hash = $1', [fromHash]))?.content ?? '') : '';
    const change = isBinary ? { newChanged: [] as number[] } : changedLines(before, content);
    const index = !isBinary && isScript(rel) ? functionIndex(content, rel) : [];
    const functions = !isBinary && isScript(rel) ? [...new Set(change.newChanged.map((l) => designation.functionName(index, l)))] : [];
    files.push({ path: rel, side: dir.side, fromHash, toHash, newChanged: change.newChanged, functions });
    newHeads.push({ path: rel, hash: toHash });
  }
  if (!files.length) {
    if (carriedChanges.length) b.carriedChanges.push(...carriedChanges);
    return;
  }
  setPhase(b, 'changement détecté');
  const fromState = states.lastObserved(b.id);
  const named = await states.advanceState(b, (rel, content) => storeBlob(b.pool, rel, content));
  const operation = named ? await states.recognizeOperation(b.contract, fromState, named.state).catch(() => null) : null;
  const sourceStates: response.ChangeStates = {
    before: fromState,
    after: named?.state ?? null,
    ...(named ? { algorithm: named.algorithm } : {}),
    ...(operation ? { operation } : {}),
    ...(named?.untracked.length ? { untracked: named.untracked, note: states.untrackedNote(named.untracked) } : {}),
  };
  const change = await one<{ id: number }>(
    b.pool,
    'insert into code_change (detected_at, files, origin, includes, project_id, from_state, to_state, operation) values ($1, $2, $3, $4, $5, $6, $7, $8) returning id',
    [detectedAt, JSON.stringify(files), origin, JSON.stringify(carriedChanges), b.id, fromState, named?.state ?? null, operation ? JSON.stringify(operation) : null],
  );
  const changeId = change!.id;
  await event(b, 'code-change', { change: changeId, detail: { origin, includes: carriedChanges, files: files.map((f) => ({ path: f.path, functions: f.functions })), state: sourceStates } });
  if (named?.storeError) await event(b, 'state-store-failed', { change: changeId, detail: { state: named.state, error: named.storeError } });
  const superseded = () =>
    b.activitySeq !== startSeq
      ? 'un nouvel enregistrement de fichier est arrivé pendant le traitement'
      : b.sessions.size > 0
        ? "une session d'enregistrement a été ouverte pendant le traitement"
        : null;

  const { selected: local, unlinked } = await select(b, files);
  const related = await relatedJourneys(b);
  const ownerGuards = new Map(related.map(({ owner }) => [owner, guardSourceActivity(owner)]));
  const selected: RelatedJourney[] = [...local.map((s) => ({ ...s, owner: b })), ...related];
  const ownJourneys = await all<{ name: string }>(b.pool, 'select j.name from journey j join reference r on r.journey_id = j.id and r.replaced_at is null where j.project_id = $1 order by j.name', [b.id]);
  const journeys = [...ownJourneys.map((j) => j.name), ...related.map((s) => s.journey)];
  const logOffset = replays.appLogSize(b);
  let restart: replays.RestartOutcome | null = null;
  if (files.some((f) => f.side === 'server' && isScript(f.path))) {
    setPhase(b, appRestartPhase);
    restart = await replays.waitForRestart(b, superseded, logOffset);
  }
  await b.pool.query('update code_change set ready_at = now() where id = $1', [changeId]);
  const runs: Awaited<ReturnType<typeof replays.replay>>[] = [];
  let interruption = superseded();
  let appDown: { message: string; cause: string | null; during?: string } | null = null;
  const down = interruption || restart === 'ready' ? null : restart === 'crashed' || restart === 'timeout' ? restart : (await replays.healthy(b)) ? null : 'unreachable';
  if (down) {
    const cause = replays.appLogFailure(b, logOffset) ?? (down === 'crashed' ? null : replays.lastFailureFromLog(replays.appLogSince(b, 0), b.contract.dir, b.name)) ?? b.appFailure?.cause ?? null;
    const message = down === 'crashed'
      ? "l'application ne démarre plus après ce changement (démarrage en échec dans son journal) : aucun parcours n'a pu être vérifié"
      : down === 'timeout'
        ? `l'application ne répond pas ${Math.round(replays.restartWaitMs / 1000)} s après ce changement (délai CTB_RESTART_WAIT_MS) : aucun parcours n'a pu être vérifié`
        : "l'application ne répond plus après ce changement : aucun parcours n'a pu être vérifié";
    appDown = { message, cause };
    b.appFailure = { ...appDown, at: new Date() };
    await event(b, 'app-start-failed', { change: changeId, detail: appDown });
    const runError = `application injoignable (${b.name}) après le changement ${changeId}${cause ? ` : ${cause.split('\n').pop()}` : ''}`;
    for (const { name } of ownJourneys) runs.push(await replays.errorRun(b, name, changeId, runError));
    for (const { owner, journey } of related) runs.push(await replays.errorRun(owner, journey, changeId, runError));
  } else {
    b.appFailure = null;
  }
  const standing = await standingFiles(b, files);
  const queue = interruption || appDown ? [] : [...selected];
  for (const { renewAccount, owner } of queue) {
    if (renewAccount) owner.accountSessions.delete(renewAccount);
  }
  const done = new Map<string, { run: (typeof runs)[number]; files: ChangedFile[]; owner: Project }>();
  const running = new Set<string>();
  await runByAccount(
    queue,
    parallelReplays,
    (item) => item.renewAccount || splitCouple(item.journey).account,
    async (selected) => {
      const release = await b.shared.slots.take();
      try {
        if (interruption) return;
        const { journey, owner } = selected;
        running.add(journey);
        setPhase(b, `rejeu de ${[...running].join(', ')}`);
        try {
          const current = owner === b ? files : [];
          const standingForOwner = owner === b ? standing : await standingFiles(owner, current);
          const since = await designation.sinceReference(owner, journey, current);
          const runFiles = [...current, ...standingForOwner.filter((s) => !since.some((f) => f.path === s.path)), ...since];
          const shouldAbort = () => interruption ?? superseded() ?? ownerGuards.get(owner)?.() ?? null;
          const run = await replays.replay(owner, journey, 'change', { change: { id: changeId, files: runFiles }, shouldAbort });
          done.set(journey, { run, files: runFiles, owner });
          if (run.outcome === 'interrupted') interruption ||= run.error ?? 'interrompu';
        } finally {
          running.delete(journey);
        }
      } finally {
        release();
      }
    },
    () => Boolean(interruption),
  );
  for (const { journey } of selected) {
    const d = done.get(journey);
    if (!d) continue;
    runs.push(d.run);
    await designation.settleRunDesignations(d.owner, [{ deviations: d.run.deviations, files: d.files }]);
  }
  interruption ||= superseded();
  const localRuns = runs.filter((r) => r.project === b.name);
  if (!interruption && !appDown && localRuns.some((r) => r.outcome === 'error' && /^application injoignable/.test(r.error || ''))) {
    appDown = await replays.stoppedDuringReplay(b, logOffset, localRuns);
    if (appDown) {
      b.appFailure = { ...appDown, at: new Date() };
      await event(b, 'app-stopped', { change: changeId, detail: appDown });
    }
  }
  const readyAt = new Date();
  const delayMs = readyAt.getTime() - detectedAt.getTime();
  // Les têtes suivent les sources en service même quand le changement est interrompu : sous des éditions continues,
  // un changement peut ne jamais finir, et la couverture comme la sélection lisent ces têtes.
  await writeHeads(b, newHeads);
  if (interruption) {
    b.carriedPaths.push(...files.map((f) => f.path));
    b.carriedChanges.push(...carriedChanges, changeId);
    await response.recordInterruptedResponse(b, { changeId, detectedAt, origin, carriedChanges, files, journeys, runs, readyAt, delayMs, states: sourceStates }, interruption);
    return;
  }
  const uncovered = appDown
    ? []
    : await designation.markLeftPages(
        b,
        await designation.withoutCauseEffects(b, designation.uncovered(files.filter((f) => !isInitScript(b.contract, f.path)), runs.flatMap((r) => r.executed), runs.flatMap((r) => r.notExecuted), loadedServerScripts(b, detectedAt), (rel) => fs.readFileSync(fileOf(b.contract, rel), 'utf8')), runs),
        runs.map((r) => r.run),
      );
  const notClean = (
    await all<{ journey: string; run: number; outcome: string }>(
      b.pool,
      `select j.name as journey, last.id as run, last.outcome from journey j join reference r on r.journey_id = j.id and r.replaced_at is null
         join lateral (select id, outcome from run where journey_id = j.id and reference_id = r.id order by id desc limit 1) last on last.outcome <> 'clean'
        where j.project_id = $1 order by j.name`,
      [b.id],
    )
  ).filter((n) => !runs.some((r) => r.journey === n.journey));
  const why = Object.fromEntries(selected.map((s) => [s.journey, s.why]));
  await response.recordResponse(b, { changeId, detectedAt, origin, carriedChanges, files, journeys, runs, readyAt, delayMs, why, notClean, states: sourceStates }, appDown, uncovered, unlinked);
}

/** Pas d'un parcours lus par la sélection : ceux de la version vue par sa référence, et ceux de sa dernière exécution quand elle n'est pas propre. */
export type SelectionStep = { name: string; ordinal?: number; coverage: StepCoverage; network: { path: string }[] | null; run?: { id: number; outcome: string }; /** Pas HTTP ; absent ou faux pour un pas de navigateur. */ http?: boolean };

/** Parcours rejoué et sa raison, dite dans la réponse. */
export type Selected = { journey: string; why: string };

/**
 * Choix des parcours à rejouer pour les fichiers d'un changement. Un parcours dont la dernière exécution n'est pas propre
 * est rejoué dès qu'un fichier que traverse cette exécution ou sa référence change ; dans le doute, il est rejoué.
 */
export function chooseJourneys(
  contract: Contract,
  files: ChangedFile[],
  steps: SelectionStep[],
  contentOf: (hash: string) => string,
): { selected: Selected[]; unlinked: { file: string; reason: string }[] } {
  const why = new Map<string, string>();
  const pick = (name: string, reason: string) => {
    if (!why.has(name)) why.set(name, reason);
  };
  const refs = steps.filter((s) => !s.run);
  const lastRun = new Map<string, { id: number; outcome: string }>();
  for (const s of steps) if (s.run) lastRun.set(s.name, s.run);
  const everyJourney = [...new Set(refs.map((r) => r.name))];
  const unlinked: { file: string; reason: string }[] = [];
  const browserJourneys = [...new Set(refs.filter((r) => !r.http).map((r) => r.name))];
  for (const f of files) {
    if (isInitScript(contract, f.path)) {
      for (const name of browserJourneys) pick(name, `script initial du navigateur ${f.path} changé : installé dans chaque page des parcours de navigateur`);
      continue;
    }
    const current = f.toHash ? contentOf(f.toHash) : '';
    const url = servedPath(contract, f.path);
    const reach = pageWideReach(f, url, current, refs, f.fromHash ? contentOf(f.fromHash) : '');
    if (reach) {
      const reason = pageWideReason(f);
      for (const name of reach === 'all' ? everyJourney : reach) pick(name, reason);
      continue;
    }
    let linked = false;
    for (const s of steps) {
      const c = s.coverage?.[f.path];
      const loads = url !== null && (s.network || []).some((n) => n.path.split('?')[0] === url);
      if (!c && !loads) continue;
      linked = true;
      if (why.has(s.name)) continue;
      const last = lastRun.get(s.name);
      if (last) {
        pick(s.name, `dernière exécution non propre (exécution ${last.id}, ${last.outcome}), ${f.path} traversé par ${s.run ? 'cette exécution' : 'la référence'} a changé`);
        continue;
      }
      if (!c) {
        pick(s.name, `${f.path} chargé par la référence a changé`);
        continue;
      }
      const moduleLines = isScript(f.path) && f.toHash ? moduleLevelLines(current, f.newChanged, f.path) : [];
      if (moduleLines.length) {
        pick(s.name, `niveau module de ${f.path} changé (ligne ${moduleLines[0]}), exécuté au chargement par la référence`);
        continue;
      }
      const same = c.hash === f.toHash;
      const hit = journeyTouched(c, f, same ? null : changedLines(contentOf(c.hash), current));
      if (hit) pick(s.name, touchedReason(f.path, hit, same ? current : contentOf(c.hash), !same, s.ordinal));
    }
    if (!linked && !isScript(f.path)) {
      unlinked.push({
        file: f.path,
        reason:
          f.side === 'browser'
            ? 'fichier servi au navigateur, chargé par aucun parcours de référence'
            : 'fichier serveur hors code exécuté : le banc ne le relie à aucun parcours',
      });
    }
  }
  return { selected: [...why].map(([journey, reason]) => ({ journey, why: reason })).sort((x, y) => x.journey.localeCompare(y.journey)), unlinked };
}

export function pageWideReason(f: Pick<ChangedFile, 'path' | 'side' | 'fromHash' | 'toHash'>): string {
  if (f.side === 'server') {
    if (!f.toHash) return `script serveur ${f.path} supprimé : ses déclarations pouvaient toucher toute page`;
    if (!f.fromHash) return `script serveur nouveau ${f.path} : ses déclarations de niveau module (routes, liens, scripts de page) peuvent toucher toute page`;
    return `niveau module de ${f.path} changé (routes, liens, scripts de page) : toute page peut en dépendre`;
  }
  return `${f.path} nouveau, de la sorte ${path.extname(f.path)} que chargent les pages de ce parcours`;
}

/** Scripts serveur que le processus observé a chargés depuis la détection du changement, ou depuis son démarrage s'il a redémarré après. */
function loadedServerScripts(b: Project, since: Date): Set<string> {
  const out = new Set<string>();
  for (const [url, at] of b.server.parsed) {
    if (at < since.getTime()) continue;
    const source = urlToSource(b.contract, url);
    if (source?.side === 'server') out.add(source.path);
  }
  return out;
}

async function select(b: Project, files: ChangedFile[]): Promise<{ selected: Selected[]; unlinked: { file: string; reason: string }[] }> {
  const steps = await all<SelectionStep & { run_id: number | null; run_outcome: string | null }>(
    b.pool,
    `select j.name, s.ordinal, s.coverage, s.measures->'network' as network, null::int as run_id, null::text as run_outcome, s.action ? 'request' as http
       from journey j join reference r on r.journey_id = j.id and r.replaced_at is null
       join capture_step s on s.capture_id = r.selection_capture_id and s.ordinal > 0
      where j.project_id = $1
     union all
     select j.name, s.ordinal, s.coverage, s.measures->'network', last.id, last.outcome, s.action ? 'request'
       from journey j join reference r on r.journey_id = j.id and r.replaced_at is null
       join lateral (select id, outcome, capture_id from run where journey_id = j.id and reference_id = r.id order by id desc limit 1) last on last.outcome <> 'clean'
       join capture_step s on s.capture_id = last.capture_id and s.ordinal > 0
      where j.project_id = $1
     order by 1, 5 nulls first, 2`,
    [b.id],
  );
  for (const s of steps) if (s.run_id !== null) s.run = { id: s.run_id, outcome: s.run_outcome! };
  const hashes = new Set<string>();
  for (const f of files) {
    if (f.toHash) hashes.add(f.toHash);
    if (f.fromHash) hashes.add(f.fromHash);
    for (const s of steps) if (s.coverage?.[f.path]) hashes.add(s.coverage[f.path].hash);
  }
  const blobs = new Map<string, string>();
  for (const hash of hashes) blobs.set(hash, b.blobContent.get(hash) ?? (await one<{ content: string }>(b.pool, 'select content from source_blob where hash = $1', [hash]))?.content ?? '');
  return chooseJourneys(b.contract, files, steps, (hash) => blobs.get(hash) ?? '');
}

/**
 * Changement dont l'effet dépasse le code qu'il porte : déclarations de niveau module d'un script serveur (routes, liens,
 * scripts ajoutés aux pages des autres, lus par d'autres fonctions), script serveur supprimé, ou fichier servi nouveau
 * qu'aucune référence ne charge encore et dont les pages chargent la sorte (une feuille de style nouvelle).
 */
export function pageWideReach(
  f: Pick<ChangedFile, 'path' | 'side' | 'fromHash' | 'toHash' | 'newChanged'>,
  url: string | null,
  current: string,
  refs: { name: string; network: { path: string }[] | null }[],
  before = '',
): 'all' | string[] | null {
  if (f.side === 'server' && isScript(f.path)) {
    if (!f.toHash) return f.fromHash ? 'all' : null;
    if (moduleLevelLines(current, f.newChanged).length) return 'all';
    return f.fromHash && moduleLevelLines(before, changedLines(before, current).oldChanged).length ? 'all' : null;
  }
  if (f.side !== 'browser' || f.fromHash || !f.toHash || isScript(f.path)) return null;
  const ext = path.extname(f.path);
  if (!ext) return null;
  const loaded = (r: { network: { path: string }[] | null }) => (r.network || []).map((n) => n.path.split('?')[0]);
  if (url === null || refs.some((r) => loaded(r).includes(url))) return null;
  const names = [...new Set(refs.filter((r) => loaded(r).some((p) => p.endsWith(ext))).map((r) => r.name))];
  return names.length ? names : null;
}

/**
 * Fichiers servis hors du changement courant qui diffèrent encore de la version vue par une référence active :
 * supprimés, ou scripts du navigateur changés. Une cause établie sur l'un d'eux reste dite tant qu'il n'est pas réparé.
 */
export async function standingFiles(b: Project, files: ChangedFile[]): Promise<ChangedFile[]> {
  const inChange = new Set(files.map((f) => f.path));
  const rows = await all<{ path: string; seen: string; head: string | null }>(
    b.pool,
    `select distinct v.path, v.hash as seen, h.hash as head from reference_seen_source v left join source_head h on h.path = v.path
      where v.project_id = $1 and v.hash is distinct from h.hash`,
    [b.id],
  );
  const out: ChangedFile[] = [];
  for (const r of rows) {
    const dir = sourceDirOf(b.contract, r.path);
    if (!dir || inChange.has(r.path) || out.some((f) => f.path === r.path)) continue;
    if (r.head && !(dir.side === 'browser' && isScript(r.path))) continue;
    out.push({ path: r.path, side: dir.side, fromHash: r.seen, toHash: r.head, newChanged: [], functions: [], standing: true });
  }
  return out;
}

/**
 * Rejeu demandé par un agent : mêmes fichiers désignés qu'un rejeu après changement (fichiers changés depuis la version
 * vue par la référence, fichiers servis supprimés ou scripts changés encore en vigueur), mêmes désignations achevées.
 */
export async function agentReplay(b: Project, journey: string, by?: string, verification?: replays.ReplayVerification, wait?: PlaceWait) {
  // Un rejeu de baseline (attestation des sources demandée) n'est pas compté dans les plafonds des agents.
  const t0 = Date.now();
  const release = verification?.sourceState ? () => {} : await reserveAgentReplay(b.pool, by, wait);
  const waitedMs = Date.now() - t0;
  try {
    const since = await designation.sinceReference(b, journey, []);
    const standing = await standingFiles(b, since);
    const files = [...since, ...standing];
    const run = await replays.replay(b, journey, 'agent', { ...verification, files, by });
    await designation.settleRunDesignations(b, [{ deviations: run.deviations, files }]);
    return { run, files, waitedMs };
  } finally {
    release();
  }
}

/** Remplace le contrat en place, pour chaque module qui le tient ; faux quand il n'a pas changé. */
export function replaceContract(current: Contract, next: Contract): boolean {
  const before = JSON.stringify(current);
  if (before === JSON.stringify(next)) return false;
  for (const key of Object.keys(current)) delete (current as any)[key];
  Object.assign(current, next);
  return true;
}

/**
 * Surveillance du dossier du projet : sources déclarées par le contrat, et le contrat lui-même ; un contrat changé est
 * relu sans relance, et les fichiers devenus sources sont pris comme un changement.
 */
export function startWatching(b: Project, quietMs = 250): { close(): void } {
  const pendingPaths = new Set<string>();
  let firstEvent: Date | undefined;
  let timer: NodeJS.Timeout | undefined;
  let watcher: fs.FSWatcher | undefined;
  const onEvent = (_event: string, filename: string | Buffer | null) => {
    if (!filename) {
      noteSourceActivity(b);
      return;
    }
    const abs = path.join(b.contract.dir, String(filename));
    if (abs === b.contract.file) void reload();
    if (abs === b.contract.accounts) void checkAccounts();
    const rel = relOf(b.contract, abs);
    const watched = rel && (sourceDirOf(b.contract, rel) || isInitScript(b.contract, rel));
    if (watched || [b.contract.file, b.contract.rules, b.contract.invariants, b.contract.display, b.contract.accounts].includes(abs)) noteSourceActivity(b);
    if (!rel || !watched) return;
    pendingPaths.add(rel);
    firstEvent ||= new Date();
    clearTimeout(timer);
    timer = setTimeout(() => {
      const paths = [...pendingPaths];
      const detectedAt = firstEvent!;
      pendingPaths.clear();
      firstEvent = undefined;
      onSourcesChanged(b, paths, detectedAt);
    }, quietMs);
  };
  if (fs.existsSync(b.contract.dir)) watcher = fs.watch(b.contract.dir, { recursive: true }, onEvent);
  const shown = () => relOf(b.contract, b.contract.file);
  let reloading = Promise.resolve();
  const reload = () =>
    (reloading = reloading.then(async () => {
      let next: Contract;
      try {
        next = loadProject(b.contract.dir);
        if (next.name !== b.name) throw new Error(`le nom du projet ${b.name} ne change pas sans le retirer et l'inscrire de nouveau`);
        loadAccounts({ contract: next });
      } catch (error) {
        await event(b, 'contract-error', { detail: { path: shown(), error: String((error as Error).message || error) } }).catch(() => {});
        return;
      }
      const sourcesBefore = JSON.stringify(b.contract.sources);
      if (!replaceContract(b.contract, next)) return;
      await event(b, 'contract-reloaded', { detail: { path: shown(), sources: b.contract.sources } }).catch(() => {});
      console.log(`${b.name} : contrat relu`);
      if (sourcesBefore === JSON.stringify(b.contract.sources)) return;
      const known = new Set((await all<{ path: string }>(b.pool, `select path from source_head where ${ofProject('path', 1)}`, [b.name])).map((r) => r.path));
      const added = listSources(b.contract).filter((p) => !known.has(p));
      if (added.length) onSourcesChanged(b, added, new Date());
    }));
  let lastAccounts = '';
  /** Comptes relus quand leur fichier change : une configuration fautive est consignée avec sa raison (accounts-error). */
  const checkAccounts = async () => {
    let error = '';
    try {
      loadAccounts(b);
    } catch (e) {
      error = (e as Error).message;
    }
    if (error === lastAccounts) return;
    lastAccounts = error;
    await event(b, error ? 'accounts-error' : 'accounts-reloaded', { detail: error ? { error } : { accounts: Object.keys(loadAccounts(b)) } }).catch(() => {});
    if (error) console.error(`${b.name} : ${error}`);
  };
  return {
    close() {
      clearTimeout(timer);
      watcher?.close();
    },
  };
}
