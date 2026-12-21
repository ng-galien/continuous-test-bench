import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/** Version d'un code du banc : empreinte des sources de bench/ (hors tests et produits d'exemple), commit, date. */
export type BuildStamp = { sources: string; commit: string | null; dirty: boolean; builtAt: string };

const outside = new Set(['test', 'products']);

function files(dir: string, rel = ''): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.')) continue;
    const childRel = rel ? `${rel}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      if (!rel && outside.has(entry.name)) continue;
      out.push(...files(path.join(dir, entry.name), childRel));
    } else if (entry.isFile()) out.push(childRel);
  }
  return out;
}

/** Empreinte des sources du banc (dossier bench/) : chemins et contenus, dans l'ordre des chemins. */
export function sourcesHash(benchDir: string): string {
  const hash = crypto.createHash('sha256');
  for (const rel of files(benchDir).sort()) {
    hash.update(rel).update('\0').update(fs.readFileSync(path.join(benchDir, rel))).update('\0');
  }
  return hash.digest('hex').slice(0, 16);
}

/** Version des sources de ce dépôt, à l'instant. */
export function stampOf(root: string): BuildStamp {
  const git = (args: string[]) => spawnSync('git', args, { cwd: root, encoding: 'utf8' });
  const head = git(['rev-parse', '--short', 'HEAD']);
  const status = git(['status', '--porcelain', '--', 'bench']);
  return {
    sources: sourcesHash(path.join(root, 'bench')),
    commit: head.status === 0 ? head.stdout.trim() : null,
    dirty: status.status === 0 && status.stdout.trim().length > 0,
    builtAt: new Date().toISOString(),
  };
}

export const stampFile = (distDir: string) => path.join(distDir, 'build.json');

/** Version servie par un code lancé depuis `codeRoot` (dist/ ou bench/) : celle de la construction, ou celle des sources. */
export function servedStamp(codeRoot: string, repoRoot: string): BuildStamp {
  try {
    return JSON.parse(fs.readFileSync(stampFile(codeRoot), 'utf8')) as BuildStamp;
  } catch {
    return stampOf(repoRoot);
  }
}

const name = (s: BuildStamp) => `${s.commit ?? 'commit inconnu'}${s.dirty ? ' + modifications locales' : ''}, sources ${s.sources}, construite le ${new Date(s.builtAt).toLocaleString('fr-FR')}`;

/** Lignes de `ctb status` : version servie par le banc, et l'écart avec le dépôt. */
export function stampLines(served: BuildStamp | null | undefined, repo: BuildStamp): string[] {
  if (!served) return ['version      inconnue : banc lancé avant l empreinte de construction'];
  const lines = [`version      ${name(served)}`];
  if (served.sources !== repo.sources) {
    lines.push(`             le banc ne sert pas le code du dépôt (sources ${repo.sources}${repo.commit ? `, ${repo.commit}${repo.dirty ? ' + modifications locales' : ''}` : ''}) : npm run build puis ctb restart-bench`);
  }
  return lines;
}
