import fs from 'node:fs';
import path from 'node:path';
import { contractPath, loadContract, root, type Contract } from './config.ts';
import type { StepCoverage } from './coverage.ts';
import { all, one } from './db.ts';
import { storeBlob } from './browser.ts';
import { bindingReaders, changedLines, expandSourcePaths, urlToSource, functionIndex, listSources, moduleLevelLines, moduleLocalBindings, sourceDirOf } from './sources.ts';
import { isScript, servedPath, type ChangedFile } from './common.ts';
import * as designation from './designation.ts';
import * as replays from './replay.ts';
import * as response from './response.ts';
import type { Bench } from './engine.ts';

export function journeyTouched(
  c: { hash: string; lines: number[]; functions: { start: number; end: number }[] },
  f: { toHash: string | null; newChanged: number[] },
  delta: { oldChanged: number[]; oldInsertions: number[] } | null,
): { line: number; inserted?: true } | null {
  const lines = new Set(c.lines);
  if (!delta) {
    const line = f.newChanged.find((l) => lines.has(l));
    return line === undefined ? null : { line };
  }
  const line = delta.oldChanged.find((l) => lines.has(l));
  if (line !== undefined) return { line };
  const k = delta.oldInsertions.find((k) => c.functions.some((fn) => fn.start <= k && k + 1 <= fn.end));
  return k === undefined ? null : { line: k, inserted: true };
}

/** Raison d'un rejeu par une ligne exécutée : la ligne, sa fonction, la version où elle se lit et le pas de la référence. */
export function touchedReason(file: string, hit: { line: number; inserted?: true }, content: string, ofReference: boolean, step?: number) {
  const fn = designation.functionName(functionIndex(content), hit.line);
  const where = `${hit.inserted ? `lignes insérées après la ligne ${hit.line}` : `ligne ${hit.line}`} de ${file}${ofReference ? ' (version vue par la référence)' : ''}, ${fn}`;
  return `${where}, ${hit.inserted ? 'dans une fonction exécutée' : 'changée et exécutée'} par la référence${step ? ` au pas ${step}` : ''}`;
}

export function noteSourceActivity(b: Bench): void {
  b.activitySeq++;
}

export function onSourcesChanged(b: Bench, paths: string[], detectedAt: Date, origin: 'watch' | 'startup' = 'watch'): void {
  b.queuedPaths.push(...paths);
  b.queuedAt ||= detectedAt;
  b.queuedOrigin = origin === 'startup' || b.queuedOrigin === 'startup' ? 'startup' : 'watch';
  if (b.changeRunning) return;
  b.changeChain = b.changeChain.then(() => drainChanges(b));
}

async function drainChanges(b: Bench): Promise<void> {
  b.changeRunning = true;
  try {
    while (b.queuedPaths.length) {
      const carriedSet = new Set(b.carriedPaths);
      const paths = [...new Set([...b.carriedPaths, ...b.queuedPaths])];
      const detectedAt = b.queuedAt!;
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
        await b.event('change-error', { detail: { paths, error: String((error as Error).message || error) } }).catch(() => {});
      }
    }
  } finally {
    b.changeRunning = false;
    b.setPhase('au repos');
  }
}

async function handleChange(
  b: Bench,
  paths: string[],
  detectedAt: Date,
  origin: 'watch' | 'startup',
  carriedChanges: number[],
  carriedSet: Set<string> = new Set(),
): Promise<void> {
  const startSeq = b.activitySeq;
  const files: ChangedFile[] = [];
  const newHeads: { path: string; hash: string | null }[] = [];
  const known = (await all<{ path: string }>(b.pool, 'select path from source_head')).map((r) => r.path);
  for (const rel of expandSourcePaths(b.contract, paths, known)) {
    const dir = sourceDirOf(b.contract, rel);
    if (!dir) continue;
    const head = await one<{ hash: string }>(b.pool, 'select hash from source_head where path = $1', [rel]);
    const abs = path.join(root, rel);
    let content = '';
    let exists = true;
    try {
      content = fs.readFileSync(abs, 'utf8');
    } catch {
      exists = false;
    }
    const toHash = exists ? await storeBlob(b.pool, rel, content) : null;
    if (toHash) b.blobContent.set(toHash, content);
    if ((head?.hash ?? null) === toHash && !carriedSet.has(rel)) continue;
    const before = head ? (await one<{ content: string }>(b.pool, 'select content from source_blob where hash = $1', [head.hash]))!.content : '';
    const change = changedLines(before, content);
    const index = isScript(rel) ? functionIndex(content) : [];
    const functions = isScript(rel) ? [...new Set(change.newChanged.map((l) => designation.functionName(index, l)))] : [];
    files.push({ path: rel, side: dir.side, fromHash: head?.hash ?? null, toHash, newChanged: change.newChanged, functions });
    newHeads.push({ path: rel, hash: toHash });
  }
  if (!files.length) {
    if (carriedChanges.length) b.carriedChanges.push(...carriedChanges);
    return;
  }
  b.setPhase('changement détecté');
  const change = await one<{ id: number }>(b.pool, 'insert into code_change (detected_at, files, origin, includes) values ($1, $2, $3, $4) returning id', [
    detectedAt,
    JSON.stringify(files),
    origin,
    JSON.stringify(carriedChanges),
  ]);
  const changeId = change!.id;
  await b.event('code-change', { change: changeId, detail: { origin, includes: carriedChanges, files: files.map((f) => ({ path: f.path, functions: f.functions })) } });
  const superseded = () => (b.activitySeq !== startSeq ? 'un nouvel enregistrement de fichier est arrivé pendant le traitement' : null);

  const { selected, unlinked } = await select(b, files);
  const journeys = (await all<{ name: string }>(b.pool, 'select j.name from journey j join reference r on r.journey_id = j.id and r.replaced_at is null order by j.name')).map(
    (j) => j.name,
  );
  const logOffset = replays.appLogSize();
  if (files.some((f) => f.side === 'server' && isScript(f.path))) {
    b.setPhase('redémarrage de l\'application');
    await replays.waitForRestart(b, superseded, logOffset);
  }
  await b.pool.query('update code_change set ready_at = now() where id = $1', [changeId]);
  const runs: Awaited<ReturnType<Bench["replay"]>>[] = [];
  let interruption = superseded();
  let appDown: { message: string; cause: string | null; during?: string } | null = null;
  if (!interruption && !(await replays.healthy(b))) {
    const cause = replays.appLogFailure(logOffset) ?? replays.lastFailureFromLog(replays.appLogSince(0)) ?? b.appFailure?.cause ?? null;
    appDown = { message: "l'application ne démarre plus ou ne répond plus après ce changement : aucun parcours n'a pu être vérifié", cause };
    b.appFailure = { ...appDown, at: new Date() };
    await b.event('app-start-failed', { change: changeId, detail: appDown });
    for (const name of journeys) runs.push(await replays.errorRun(b, name, changeId, `application injoignable après le changement ${changeId}${cause ? ` : ${cause.split('\n').pop()}` : ''}`));
  } else {
    b.appFailure = null;
  }
  const standing = await standingFiles(b, files);
  const settled: { deviations: any[]; files: ChangedFile[] }[] = [];
  for (const { journey: name } of interruption || appDown ? [] : selected) {
    b.setPhase(`rejeu de ${name}`);
    const since = await designation.sinceReference(b, name, files);
    const runFiles = [...files, ...standing.filter((s) => !since.some((f) => f.path === s.path)), ...since];
    const run = await b.replay(name, 'change', { change: { id: changeId, files: runFiles }, shouldAbort: superseded });
    runs.push(run);
    settled.push({ deviations: run.deviations, files: runFiles });
    if (run.outcome === 'interrupted') {
      interruption = run.error ?? 'interrompu';
      break;
    }
  }
  interruption ||= superseded();
  if (!interruption && !appDown && runs.some((r) => r.outcome === 'error' && /^application injoignable/.test((r as any).error || ''))) {
    appDown = await replays.stoppedDuringReplay(b, logOffset, runs);
    if (appDown) {
      b.appFailure = { ...appDown, at: new Date() };
      await b.event('app-stopped', { change: changeId, detail: appDown });
    }
  }
  await designation.settleRunDesignations(b, settled);
  const readyAt = new Date();
  const delayMs = readyAt.getTime() - detectedAt.getTime();
  if (interruption) {
    b.carriedPaths.push(...files.map((f) => f.path));
    b.carriedChanges.push(...carriedChanges, changeId);
    await response.recordInterruptedResponse(b, { changeId, detectedAt, origin, carriedChanges, files, journeys, runs, readyAt, delayMs }, interruption);
    return;
  }
  for (const h of newHeads) {
    if (h.hash) {
      await b.pool.query(
        'insert into source_head (path, hash) values ($1, $2) on conflict (path) do update set hash = excluded.hash, observed_at = now()',
        [h.path, h.hash],
      );
    } else {
      await b.pool.query('delete from source_head where path = $1', [h.path]);
    }
  }
  const uncovered = appDown
    ? []
    : await designation.markLeftPages(
        b,
        await designation.withoutCauseEffects(b, designation.uncovered(files, runs.flatMap((r) => r.executed), runs.flatMap((r) => r.notExecuted), loadedServerScripts(b, detectedAt)), runs),
        runs.map((r) => r.run),
      );
  const notClean = (
    await all<{ journey: string; run: number; outcome: string }>(
      b.pool,
      `select j.name as journey, last.id as run, last.outcome from journey j join reference r on r.journey_id = j.id and r.replaced_at is null
         join lateral (select id, outcome from run where journey_id = j.id and reference_id = r.id order by id desc limit 1) last on last.outcome <> 'clean'
        order by j.name`,
    )
  ).filter((n) => !runs.some((r) => r.journey === n.journey));
  const why = Object.fromEntries(selected.map((s) => [s.journey, s.why]));
  await response.recordResponse(b, { changeId, detectedAt, origin, carriedChanges, files, journeys, runs, readyAt, delayMs, why, notClean }, appDown, uncovered, unlinked);
}

/** Pas d'un parcours lus par la sélection : ceux de la version vue par sa référence, et ceux de sa dernière exécution quand elle n'est pas propre. */
export type SelectionStep = { name: string; ordinal?: number; coverage: StepCoverage; network: { path: string }[] | null; run?: { id: number; outcome: string } };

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
  for (const f of files) {
    const current = f.toHash ? contentOf(f.toHash) : '';
    const url = servedPath(contract, f.path);
    const before = f.fromHash ? contentOf(f.fromHash) : '';
    const local = moduleLocalChange(f, before, current);
    const readersOf = new Map<string, ReturnType<typeof bindingReaders>>();
    const reach = local ? null : pageWideReach(f, url, current, refs, before);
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
      if (local) {
        if (!readersOf.has(c.hash)) readersOf.set(c.hash, bindingReaders(contentOf(c.hash), local));
        const lines = new Set(c.lines);
        const read = readersOf.get(c.hash)!.find((r) => lines.has(r.line) && !(c.unexecuted ?? []).some(([from, to]) => from <= r.offset && r.offset < to));
        if (read) {
          const line = read.line;
          const fn = designation.functionName(functionIndex(contentOf(c.hash)), line);
          pick(s.name, `${read.name}, de niveau module dans ${f.path}, changé ; lu ligne ${line}${c.hash === f.toHash ? '' : ' (version vue par la référence)'}, ${fn}, exécutée par la référence${s.ordinal ? ` au pas ${s.ordinal}` : ''}`);
          continue;
        }
      }
      const moduleLines = !local && isScript(f.path) && f.toHash ? moduleLevelLines(current, f.newChanged) : [];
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

/**
 * Changement de niveau module d'un script serveur limité à des liaisons qui n'agissent que par les fonctions qui les
 * lisent (moduleLocalBindings), dans la version d'avant comme dans la courante : leurs noms ; null sinon.
 */
export function moduleLocalChange(f: Pick<ChangedFile, 'path' | 'side' | 'fromHash' | 'toHash' | 'newChanged'>, before: string, current: string): string[] | null {
  if (f.side !== 'server' || !isScript(f.path) || !f.fromHash || !f.toHash) return null;
  const now = moduleLocalBindings(current, f.newChanged);
  const then = moduleLocalBindings(before, changedLines(before, current).oldChanged);
  if (!now || !then) return null;
  const names = [...new Set([...now, ...then])];
  return names.length ? names : null;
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
function loadedServerScripts(b: Bench, since: Date): Set<string> {
  const out = new Set<string>();
  for (const [url, at] of b.server.parsed) {
    if (at < since.getTime()) continue;
    const source = urlToSource(b.contract, url);
    if (source?.side === 'server') out.add(source.path);
  }
  return out;
}

async function select(b: Bench, files: ChangedFile[]): Promise<{ selected: Selected[]; unlinked: { file: string; reason: string }[] }> {
  const steps = await all<SelectionStep & { run_id: number | null; run_outcome: string | null }>(
    b.pool,
    `select j.name, s.ordinal, s.coverage, s.measures->'network' as network, null::int as run_id, null::text as run_outcome
       from journey j join reference r on r.journey_id = j.id and r.replaced_at is null
       join capture_step s on s.capture_id = r.selection_capture_id and s.ordinal > 0
     union all
     select j.name, s.ordinal, s.coverage, s.measures->'network', last.id, last.outcome
       from journey j join reference r on r.journey_id = j.id and r.replaced_at is null
       join lateral (select id, outcome, capture_id from run where journey_id = j.id and reference_id = r.id order by id desc limit 1) last on last.outcome <> 'clean'
       join capture_step s on s.capture_id = last.capture_id and s.ordinal > 0
     order by 1, 5 nulls first, 2`,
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
export async function standingFiles(b: Bench, files: ChangedFile[]): Promise<ChangedFile[]> {
  const inChange = new Set(files.map((f) => f.path));
  const rows = await all<{ path: string; seen: string; head: string | null }>(
    b.pool,
    `select distinct v.path, v.hash as seen, h.hash as head from reference_seen_source v left join source_head h on h.path = v.path
      where v.hash is distinct from h.hash`,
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
export async function agentReplay(b: Bench, journey: string, by?: string) {
  const since = await designation.sinceReference(b, journey, []);
  const standing = await standingFiles(b, since);
  const files = [...since, ...standing];
  const run = await b.replay(journey, 'agent', { files, by });
  await designation.settleRunDesignations(b, [{ deviations: run.deviations, files }]);
  return { run, files };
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
 * Surveillance des sources déclarées par le contrat, et du contrat lui-même : un contrat changé est relu sans relance,
 * la surveillance suit ses répertoires, et les fichiers devenus sources sont pris comme un changement.
 */
export function startWatching(b: Bench, quietMs = 250): { close(): void } {
  const pendingPaths = new Set<string>();
  let firstEvent: Date | undefined;
  let timer: NodeJS.Timeout | undefined;
  const watchers = new Map<string, fs.FSWatcher>();
  const onEvent = (top: string) => (_event: string, filename: string | Buffer | null) => {
    if (!filename) return;
    const rel = `${top}/${String(filename).split(path.sep).join('/')}`;
    if (path.join(root, rel) === contractPath) void reload();
    if (!sourceDirOf(b.contract, rel)) return;
    noteSourceActivity(b);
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
  const follow = () => {
    const tops = new Set(b.contract.sources.map((s) => s.dir.split('/')[0]));
    const contractTop = path.relative(root, contractPath).split(path.sep)[0];
    if (contractTop && !contractTop.startsWith('..')) tops.add(contractTop);
    for (const [top, w] of watchers) if (!tops.has(top)) (w.close(), watchers.delete(top));
    for (const top of tops) {
      if (watchers.has(top) || !fs.existsSync(path.join(root, top))) continue;
      watchers.set(top, fs.watch(path.join(root, top), { recursive: true }, onEvent(top)));
    }
  };
  let reloading = Promise.resolve();
  const reload = () =>
    (reloading = reloading.then(async () => {
      let next: Contract;
      try {
        next = loadContract();
      } catch (error) {
        await b.event('contract-error', { detail: { path: path.relative(root, contractPath), error: String((error as Error).message || error) } }).catch(() => {});
        return;
      }
      const sourcesBefore = JSON.stringify(b.contract.sources);
      if (!replaceContract(b.contract, next)) return;
      follow();
      await b.event('contract-reloaded', { detail: { path: path.relative(root, contractPath), sources: b.contract.sources } }).catch(() => {});
      console.log('contrat relu');
      if (sourcesBefore === JSON.stringify(b.contract.sources)) return;
      const known = new Set((await all<{ path: string }>(b.pool, 'select path from source_head')).map((r) => r.path));
      const added = listSources(b.contract).filter((p) => !known.has(p));
      if (added.length) onSourcesChanged(b, added, new Date());
    }));
  follow();
  return {
    close() {
      clearTimeout(timer);
      for (const w of watchers.values()) w.close();
      watchers.clear();
    },
  };
}
