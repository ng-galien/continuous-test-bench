import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { BenchError, servedPath } from './common.ts';
import { fileOf, loadProject, relOf, type Contract } from './config.ts';
import type { Project } from './project.ts';
import { sha256 } from './projection.ts';
import { healthy } from './replay.ts';
import { listSources, sourceDirOf } from './sources.ts';
import * as states from './states.ts';

function fileStamp(file: string): string {
  const stat = fs.statSync(file, { bigint: true });
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join('/');
}

function snapshot(contract: Contract) {
  const configs = [contract.file, contract.rules, contract.invariants, contract.display, contract.accounts];
  const files = new Set([...listSources(contract), ...configs.flatMap((file) => file ? [relOf(contract, file)!] : [])]);
  return [...files].sort().map((path) => {
    const file = fileOf(contract, path);
    const stamp = fileStamp(file);
    const hash = sha256(fs.readFileSync(file));
    if (fileStamp(file) !== stamp) throw new Error(`fichier modifié pendant la lecture : ${path}`);
    return { path, stamp, hash };
  });
}

type Snapshot = ReturnType<typeof snapshot>;

function fail(project: Project, reason: string): never {
  throw new BenchError(`Baseline refusée · ${project.name} : ${reason}`);
}

type RuntimeAttestation =
  | { v8: true; pid: number; generation: number }
  | { v8: false; pid: null; generation: null };

function isExternalWithoutServerCoverage(contract: Contract): boolean {
  return !contract.start && !contract.coverage.server;
}

async function externalReachable(contract: Contract): Promise<boolean> {
  try {
    const res = await fetch(contract.baseUrl + contract.health, {
      cache: 'no-store',
      redirect: 'manual',
      signal: AbortSignal.timeout(2000),
    });
    await res.body?.cancel().catch(() => {});
    return res.status >= 200 && res.status < 400;
  } catch {
    return false;
  }
}

async function inspectProject(project: Project, sources: Snapshot, checkBrowser: boolean): Promise<RuntimeAttestation> {
  const { contract } = project;
  if (isExternalWithoutServerCoverage(contract)) {
    if (!await externalReachable(contract)) fail(project, 'application externe injoignable');
    return { v8: false, pid: null, generation: null };
  }
  if (contract.coverage.server?.adapter !== 'v8-inspector') fail(project, 'version servie non attestable sans inspecteur V8');
  const hashes = new Map(sources.map(({ path, hash }) => [path, hash]));
  const source = (url: string) => url.startsWith('file:') ? relOf(contract, fileURLToPath(url)) : null;
  const runtime = await project.server.inspectSources((url) => {
    const path = source(url);
    return path !== null && sourceDirOf(contract, path)?.side === 'server';
  });
  const cwdMismatch = contract.start
    ? fs.realpathSync(runtime.cwd) !== fs.realpathSync(contract.start.cwd ?? contract.dir)
    : false;
  if (cwdMismatch || !runtime.scripts.length) {
    fail(project, 'l’inspecteur ne montre aucun script du projet dans le processus attendu');
  }
  for (const { url, source: content } of runtime.scripts) {
    const path = source(url)!;
    if (hashes.get(path) !== sha256(content)) fail(project, `le processus sert une autre version de ${path}`);
  }
  if (checkBrowser) {
    if (!await healthy(project)) fail(project, 'application injoignable');
    await Promise.all(sources.map(async ({ path, hash }) => {
      if (sourceDirOf(contract, path)?.side !== 'browser') return;
      const url = servedPath(contract, path);
      if (!url) fail(project, `adresse servie inconnue pour ${path}`);
      const response = await fetch(new URL(url, contract.baseUrl), { cache: 'no-store', signal: AbortSignal.timeout(2000) });
      if (!response.ok || sha256(Buffer.from(await response.arrayBuffer())) !== hash) {
        fail(project, `l’application sert une autre version de ${path}`);
      }
    }));
  }
  return { v8: true, pid: runtime.pid, generation: runtime.generation };
}

export async function baselineSources(projects: Project[]) {
  const observed = projects.map((project) => {
    if (project.changeRunning || project.queuedPaths.length) fail(project, 'un changement est en cours');
    if (JSON.stringify(project.contract) !== JSON.stringify(loadProject(project.contract.dir))) {
      fail(project, 'le contrat chargé diffère du contrat sur disque');
    }
    return { project, revision: project.activitySeq, lastDownAt: project.lastDownAt, files: snapshot(project.contract) };
  });
  const inspect = async ({ project, files }: typeof observed[number], browser: boolean) => {
    try {
      return await inspectProject(project, files, browser);
    } catch (error) {
      if (error instanceof BenchError) throw error;
      return fail(project, `version servie non attestable (${(error as Error).message})`);
    }
  };
  const checked = await Promise.all(observed.map(async (record) => ({ ...record, runtime: await inspect(record, true), named: (await states.currentState(record.project.contract)).current })));
  const versions = checked.map(({ project, files, runtime, named }) => ({
    project: project.name,
    fingerprint: sha256(JSON.stringify(files.map(({ path, hash }) => [path, hash]))),
    pid: runtime.pid,
    generation: runtime.generation,
    state: named.state,
    algorithm: named.algorithm,
    untracked: named.untracked,
  }));
  /** État de chaque projet pour le manifeste : identité, disposition et fichiers. */
  const sourceStates = checked.map(({ named }) => ({
    project: named.project,
    state: named.state,
    algorithm: named.algorithm,
    prefix: named.prefix,
    files: named.files.map(({ path, mode, blob }) => ({ path, mode, blob })),
    untracked: named.untracked,
  }));
  const changed = () => {
    for (const { project, revision, lastDownAt, runtime } of checked) {
      if (project.shared.projects.get(project.name) !== project || project.activitySeq !== revision) {
        return `sources modifiées pendant la baseline · ${project.name}`;
      }
      if (project.lastDownAt !== lastDownAt) {
        return `instance changée pendant la baseline · ${project.name}`;
      }
      if (runtime.v8 && (!project.server.connected
        || project.server.generation !== runtime.generation || project.server.pid !== runtime.pid)) {
        return `instance changée pendant la baseline · ${project.name}`;
      }
    }
    return null;
  };
  const assertUnchanged = () => {
    const reason = changed();
    if (reason) throw new BenchError(`Baseline refusée : ${reason}.`);
    for (const { project, files } of checked) {
      if (JSON.stringify(files) !== JSON.stringify(snapshot(project.contract))) {
        fail(project, 'sources modifiées pendant la baseline');
      }
    }
  };
  assertUnchanged();
  return {
    versions,
    sourceStates,
    changed,
    async verify(browser = false) {
      assertUnchanged();
      await Promise.all(checked.map((record) => inspect(record, browser)));
      assertUnchanged();
    },
  };
}
