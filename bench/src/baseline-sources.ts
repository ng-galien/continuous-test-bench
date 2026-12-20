import fs from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as acorn from 'acorn';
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

type InlineSourceMap = {
  version: 3;
  sourceRoot?: string;
  sources?: unknown[];
  sourcesContent?: unknown[];
  mappings?: unknown;
};

function realpathOrResolve(file: string): string {
  try {
    return fs.realpathSync(file);
  } catch {
    return path.resolve(file);
  }
}

function parseInlineSourceMap(content: string): { body: string; map: InlineSourceMap } | null {
  let end = content.trimEnd().length;
  while (end > 0) {
    const nl = content.lastIndexOf('\n', end - 1);
    const line = content.slice(nl + 1, end);
    const match = /^\s*\/\/[#@]\s*sourceMappingURL=(data:application\/json(?:;[^;,=]+=[^;,]+)*(;base64)?,(\S+))\s*$/i.exec(line);
    if (match) {
      const [, , isBase64, payload] = match;
      try {
        const json = isBase64 ? Buffer.from(payload, 'base64').toString('utf8') : decodeURIComponent(payload);
        const parsed = JSON.parse(json) as Partial<InlineSourceMap> | null;
        if (!parsed || typeof parsed !== 'object' || parsed.version !== 3) return null;
        return { body: nl >= 0 ? content.slice(0, nl) : '', map: parsed as InlineSourceMap };
      } catch {
        return null;
      }
    }
    if (/^\s*\/\/[#@]\s*sourceURL=\S+\s*$/.test(line)) {
      end = Math.max(0, nl);
      continue;
    }
    break;
  }
  return null;
}

function matchesSourceEntry(
  contract: Contract,
  relPath: string,
  rawSource: unknown,
  sourceRoot: string | undefined,
  allowBasename: boolean,
): boolean {
  if (typeof rawSource !== 'string') return false;
  let candidate = rawSource.trim().replaceAll('\\', '/');
  if (!candidate) return false;
  if (sourceRoot && !candidate.includes('://') && !candidate.startsWith('/')) {
    candidate = `${sourceRoot.trim().replaceAll('\\', '/').replace(/\/+$/, '')}/${candidate.replace(/^\/+/, '')}`;
  }
  const expectedAbs = fileOf(contract, relPath);
  const expectedReal = realpathOrResolve(expectedAbs);
  if (candidate.startsWith('file://')) {
    try {
      const abs = fileURLToPath(candidate);
      return relOf(contract, abs) === relPath || realpathOrResolve(abs) === expectedReal;
    } catch {
      return false;
    }
  }
  if (path.isAbsolute(candidate)) {
    return relOf(contract, candidate) === relPath || realpathOrResolve(candidate) === expectedReal;
  }
  const normalized = candidate.replace(/^\.\//, '');
  const projectRel = relPath.slice(contract.name.length + 1);
  if (normalized === projectRel || normalized === relPath || projectRel.endsWith('/' + normalized)) return true;
  return allowBasename && normalized === path.posix.basename(relPath);
}

function isTypeOnlyTypeScriptFile(contract: Contract, relPath: string, expectedHash: string): boolean {
  try {
    const raw = fs.readFileSync(fileOf(contract, relPath));
    if (sha256(raw) !== expectedHash) return false;
    const stripped = stripTypeScriptTypes(raw.toString('utf8'), { mode: 'strip' });
    const ast = acorn.parse(stripped, { ecmaVersion: 'latest', sourceType: 'module', allowHashBang: true });
    return ast.body.length === 0;
  } catch {
    return false;
  }
}

/**
 * Retourne le texte source d'origine d'un module serveur lorsqu'une sourcemap v3 inline
 * correspond à `relPath` (cas Node TS stripTypeScriptTypes + registerHooks), sinon `content`.
 */
export function originalSourceOf(contract: Contract, relPath: string, content: string): string {
  const inline = parseInlineSourceMap(content);
  if (!inline) return content;
  const sources = Array.isArray(inline.map.sources) ? inline.map.sources : [];
  const sourcesContent = Array.isArray(inline.map.sourcesContent) ? inline.map.sourcesContent : [];
  if (sources.length === 0) return content;
  const sourceRoot = typeof inline.map.sourceRoot === 'string' ? inline.map.sourceRoot : undefined;
  const allowBasename = sources.length === 1;
  for (let i = 0; i < sources.length; i++) {
    if (!matchesSourceEntry(contract, relPath, sources[i], sourceRoot, allowBasename)) continue;
    const original = sourcesContent[i];
    if (typeof original === 'string') return original;
  }
  return content;
}

function serverScriptMatches(contract: Contract, relPath: string, expectedHash: string | undefined, content: string): boolean {
  if (!expectedHash) return false;
  if (sha256(content) === expectedHash) return true;
  const inline = parseInlineSourceMap(content);
  if (!inline) return false;
  const sources = Array.isArray(inline.map.sources) ? inline.map.sources : [];
  const sourcesContent = Array.isArray(inline.map.sourcesContent) ? inline.map.sourcesContent : [];
  const sourceRoot = typeof inline.map.sourceRoot === 'string' ? inline.map.sourceRoot : undefined;
  if (sources.length > 0) {
    const allowBasename = sources.length === 1;
    for (let i = 0; i < sources.length; i++) {
      if (!matchesSourceEntry(contract, relPath, sources[i], sourceRoot, allowBasename)) continue;
      const original = sourcesContent[i];
      if (typeof original === 'string' && sha256(original) === expectedHash) return true;
    }
    return false;
  }
  return inline.body.trim() === ''
    && sourcesContent.length === 0
    && inline.map.mappings === ''
    && /\.(?:[cm]?ts|tsx)$/i.test(relPath)
    && isTypeOnlyTypeScriptFile(contract, relPath, expectedHash);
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
    const relPath = source(url)!;
    if (!serverScriptMatches(contract, relPath, hashes.get(relPath), content)) {
      fail(project, `le processus sert une autre version de ${relPath}`);
    }
  }
  if (checkBrowser) {
    if (!await healthy(project)) fail(project, 'application injoignable');
    await Promise.all(sources.map(async ({ path: relPath, hash }) => {
      const dir = sourceDirOf(contract, relPath);
      if (dir?.side !== 'browser') return;
      if (!dir.urlPrefix) return;
      const url = servedPath(contract, relPath);
      if (!url) fail(project, `adresse servie inconnue pour ${relPath}`);
      const response = await fetch(new URL(url, contract.baseUrl), { cache: 'no-store', signal: AbortSignal.timeout(2000) });
      if (!response.ok || sha256(Buffer.from(await response.arrayBuffer())) !== hash) {
        fail(project, `l’application sert une autre version de ${relPath}`);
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
