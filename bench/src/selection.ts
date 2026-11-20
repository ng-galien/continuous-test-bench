import fs from 'node:fs';
import path from 'node:path';
import { contractPath, loadContract, root, type Contract } from './config.ts';
import type { StepCoverage } from './coverage.ts';
import { all, one } from './db.ts';
import { storeBlob } from './browser.ts';
import { changedLines, expandSourcePaths, functionIndex, listSources, moduleLevelLines, sourceDirOf } from './sources.ts';
import { isScript, servedPath, type ChangedFile } from './common.ts';
import * as designation from './designation.ts';
import * as replays from './replay.ts';
import * as response from './response.ts';
import type { Bench } from './engine.ts';

export function journeyTouched(
  c: { hash: string; lines: number[]; functions: { start: number; end: number }[] },
  f: { toHash: string | null; newChanged: number[] },
  delta: { oldChanged: number[]; oldInsertions: number[] } | null,
): boolean {
  const lines = new Set(c.lines);
  if (!delta) return f.newChanged.some((l) => lines.has(l));
  if (delta.oldChanged.some((l) => lines.has(l))) return true;
  return delta.oldInsertions.some((k) => c.functions.some((fn) => fn.start <= k && k + 1 <= fn.end));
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
  for (const name of interruption || appDown ? [] : selected) {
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
        await designation.withoutCauseEffects(b, designation.uncovered(files, runs.flatMap((r) => r.executed), runs.flatMap((r) => r.notExecuted)), runs),
        runs.map((r) => r.run),
      );
  await response.recordResponse(b, { changeId, detectedAt, origin, carriedChanges, files, journeys, runs, readyAt, delayMs }, appDown, uncovered, unlinked);
}

async function select(b: Bench, files: ChangedFile[]): Promise<{ selected: string[]; unlinked: { file: string; reason: string }[] }> {
  const refs = await all<{ name: string; coverage: StepCoverage; network: { path: string }[] }>(
    b.pool,
    `select j.name, s.coverage, s.measures->'network' as network from journey j join reference r on r.journey_id = j.id and r.replaced_at is null
       join capture_step s on s.capture_id = r.selection_capture_id and s.ordinal > 0 order by j.name, s.ordinal`,
  );
  const inDeviation = new Set(
    (
      await all<{ name: string }>(
        b.pool,
        `select j.name from journey j join lateral (select outcome from run where journey_id = j.id order by id desc limit 1) last on true
          where last.outcome <> 'clean'`,
      )
    ).map((r) => r.name),
  );
  const blobs = new Map<string, string>();
  const blob = async (hash: string) => {
    if (!blobs.has(hash)) blobs.set(hash, (await one<{ content: string }>(b.pool, 'select content from source_blob where hash = $1', [hash]))?.content ?? '');
    return blobs.get(hash)!;
  };
  const selected = new Set<string>();
  const unlinked: { file: string; reason: string }[] = [];
  const everyJourney = [...new Set(refs.map((r) => r.name))];
  for (const f of files) {
    const current = f.toHash ? await blob(f.toHash) : '';
    const url = servedPath(b.contract, f.path);
    const reach = pageWideReach(f, url, current, refs, f.fromHash ? await blob(f.fromHash) : '');
    if (reach) {
      for (const name of reach === 'all' ? everyJourney : reach) selected.add(name);
      continue;
    }
    let linked = false;
    for (const r of refs) {
      const c = r.coverage[f.path];
      const loads = url !== null && (r.network || []).some((n) => n.path.split('?')[0] === url);
      if (!c && !loads) continue;
      linked = true;
      if (selected.has(r.name)) continue;
      if (inDeviation.has(r.name) || (!c && loads)) {
        selected.add(r.name);
        continue;
      }
      if (!c) continue;
      if (journeyTouched(c, f, c.hash === f.toHash ? null : changedLines(await blob(c.hash), current))) selected.add(r.name);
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
  return { selected: [...selected].sort(), unlinked };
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
async function standingFiles(b: Bench, files: ChangedFile[]): Promise<ChangedFile[]> {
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
