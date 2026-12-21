import type { Project } from './project.ts';
import { BenchError } from './common.ts';
import { fileCoverage, type LineHit } from './source-coverage.ts';
import { functionIndex, innermostFunction } from './sources.ts';
import { unattributedOf, unattributedReason } from './readings.ts';

type Reading = Pick<Project, 'pool' | 'contract' | 'sources'>;

/** Plage de lignes significatives d'une même classe et d'une même fonction englobante (null : niveau module). */
export type LineRange = { from: number; to: number; lines: number; function: string | null };

/** Parcours qui exécute des lignes d'une plage : ses pas, et le nombre de lignes de la plage qu'ils exécutent. */
export type ExecutedBy = { journey: string; lines: number; steps: { step: number; action: string }[] };

/**
 * Plages des lignes `chosen` : lignes significatives consécutives (les lignes sans code ne coupent pas une plage) de la
 * même fonction englobante.
 */
export function rangesOf(chosen: readonly number[], significant: readonly number[], functionOf: (line: number) => string | null): LineRange[] {
  const wanted = new Set(chosen);
  const out: LineRange[] = [];
  let open: LineRange | null = null;
  for (const line of [...new Set(significant)].sort((a, b) => a - b)) {
    if (!wanted.has(line)) {
      open = null;
      continue;
    }
    const fn = functionOf(line);
    if (open && open.function === fn) {
      open.to = line;
      open.lines++;
    } else {
      open = { from: line, to: line, lines: 1, function: fn };
      out.push(open);
    }
  }
  return out;
}

/** Parcours qui exécutent au moins une ligne de [from, to], avec leurs pas, du plus grand nombre de lignes au plus petit. */
export function executedBy(hits: Record<number, LineHit[]>, from: number, to: number): ExecutedBy[] {
  const byJourney = new Map<string, { lines: Set<number>; steps: Map<number, string> }>();
  for (const [key, list] of Object.entries(hits)) {
    const line = Number(key);
    if (line < from || line > to) continue;
    for (const h of list) {
      const e = byJourney.get(h.journey) ?? { lines: new Set<number>(), steps: new Map<number, string>() };
      byJourney.set(h.journey, e);
      e.lines.add(line);
      e.steps.set(h.step, h.action);
    }
  }
  return [...byJourney]
    .map(([journey, e]) => ({ journey, lines: e.lines.size, steps: [...e.steps].sort((a, b) => a[0] - b[0]).map(([step, action]) => ({ step, action })) }))
    .sort((a, b) => b.lines - a.lines || a.journey.localeCompare(b.journey));
}

/** Plage donnée en « n » ou « a-b ». */
export function parseLineRange(text: string): { from: number; to: number } {
  const m = /^\s*(\d+)\s*(?:-\s*(\d+)\s*)?$/.exec(text);
  if (!m) throw new BenchError(`Lignes : « n » ou « a-b », pas « ${text} ».`);
  const from = Number(m[1]);
  const to = m[2] ? Number(m[2]) : from;
  if (from < 1 || to < from) throw new BenchError(`Lignes : de 1 à n, début avant la fin, pas « ${text} ».`);
  return { from, to };
}

/** Chemin du fournisseur de sources : tel quel, ou préfixé du nom du projet ; sinon BenchError avec les fichiers de même nom. */
async function sourcePath(b: Reading, file: string): Promise<string> {
  const list = (await b.sources.list()).map((f) => f.path);
  const given = file.replace(/^\.\//, '');
  const found = [given, `${b.contract.name}/${given}`].find((p) => list.includes(p));
  if (found) return found;
  const base = given.split('/').pop()!;
  const near = list.filter((p) => p.endsWith(`/${base}`)).slice(0, 10);
  throw new BenchError(`Fichier inconnu des sources de ${b.contract.name} : ${file}.${near.length ? ` Fichiers de ce nom : ${near.join(', ')}.` : ''}`);
}

/**
 * Couverture d'un fichier par plages de lignes, lue des captures de sélection des références actives (fileCoverage, la
 * source de l'écran) : plages sans exécution attestée et exécutées au démarrage seulement, avec leur fonction englobante ;
 * pour `lines`, les parcours qui exécutent ces lignes et leurs pas.
 */
export async function coverageLines(b: Reading, file: string, lines?: string) {
  const path = await sourcePath(b, file);
  const range = lines ? parseLineRange(lines) : null;
  const fc = await fileCoverage(b.pool, b.sources, b.contract, path);
  if (!fc) throw new BenchError(`Fichier hors des sources déclarées de ${b.contract.name} : ${path}.`);
  if (!fc.current) {
    return { file: path, side: fc.side, script: false, loadedBy: fc.loadedBy, note: 'Fichier sans lignes mesurées (feuille de style, schéma) : loadedBy, parcours qui le chargent.' };
  }
  const { hits, startup, missed, counts } = fc.current;
  const index = functionIndex(fc.head.content, path);
  const functionOf = (line: number) => innermostFunction(index, line)?.name ?? null;
  const significant = [...new Set([...missed, ...startup, ...Object.keys(hits).map(Number)])];
  const within = (r: LineRange) => !range || (r.to >= range.from && r.from <= range.to);
  const unattributed = await unattributedOf(b.pool, b.contract);
  const notAttributed = unattributedReason(unattributed, { file: path, side: fc.side, byStep: counts.byStep });
  return {
    file: path,
    side: fc.side,
    ...(notAttributed ? { notAttributed, notAttributedScripts: fc.side === 'server' ? unattributed.server.filter((x) => x.file === path) : unattributed.browser } : {}),
    version: fc.head.version,
    lines: counts.lines,
    byStep: counts.byStep,
    startupOnly: counts.startup,
    notAttested: counts.notAttested,
    notAttestedRanges: rangesOf(missed, significant, functionOf).filter(within),
    startupOnlyRanges: rangesOf(startup, significant, functionOf).filter(within),
    ...(range
      ? { range: { ...range, function: range.from === range.to ? functionOf(range.from) : null, executedBy: executedBy(hits, range.from, range.to) } }
      : {}),
    ...(fc.seen?.journeys.length
      ? {
          seenAtOtherVersion: {
            version: fc.seen.version,
            journeys: fc.seen.journeys,
            captures: fc.seen.captures.map((c) => ({
              journey: c.journey,
              capture: c.capture,
              at: c.at,
              update: `ctb replay ${c.journey} --project ${b.contract.name}`,
            })),
          },
        }
      : {}),
    note:
      'Lignes significatives de la version courante. notAttestedRanges : sans exécution attestée ; startupOnlyRanges : exécutées au démarrage seulement ; function : fonction englobante, null au niveau module. ' +
      'notAttributed : lignes non rattachables aux pas (scripts dans notAttributedScripts) ; les classes de ce fichier ne valent pas mesure. ' +
      'range.executedBy : parcours dont un pas de la capture de sélection exécute ces lignes. seenAtOtherVersion : parcours dont la capture de sélection a vu une autre version du fichier (version, capture, date, commande qui la remet à jour) ; leurs lignes ne comptent pas ici.',
  };
}
