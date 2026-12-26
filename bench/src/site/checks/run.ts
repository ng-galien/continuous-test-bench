import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { BenchError } from '../../common.ts';
import type { SiteContract } from '../guard.ts';
import type { SiteStage } from '../opening.ts';
import { holds, resultOf, sheetFaults, type Check, type CheckResult, type CheckSheet, type ChecksReading, type ManualResult, type Reading, type Scene, type Shot } from './model.ts';
import { Stage } from './stage.ts';

/** Joue les scènes d'un site, une visite à la fois, et rend le verdict de chaque contrôle. */

/** Fiche de contrôles du projet ; null quand le contrat n'en nomme pas. */
export async function checkSheet(contract: SiteContract): Promise<CheckSheet | null> {
  const { checks } = contract.site;
  if (!checks) return null;
  const file = path.join(contract.dir, checks);
  const { default: sheet } = (await import(pathToFileURL(file).href)) as { default: CheckSheet };
  const faults = sheetFaults(sheet);
  if (faults.length) throw new BenchError(`${checks} : ${faults.join(' ; ')}`);
  return sheet;
}

type Picture = { size: Scene['size']; shot: number };
type Played = { readings: Map<string, Reading[]>; pictures: Map<string, Picture>; failures: Map<string, string[]>; shots: Shot[] };

async function playScene(site: SiteStage, scene: Scene, limits: ReadonlyMap<string, Check>, played: Played): Promise<void> {
  const stage = await Stage.open(site, scene);
  let failure = '';
  try {
    await scene.play(stage);
  } catch (error) {
    failure = `scène « ${scene.name} » : ${error instanceof Error ? (error.message.split('\n')[0] ?? '') : String(error)}`;
  } finally {
    await stage.close();
  }
  const base = played.shots.length;
  played.shots.push(...stage.shots);
  for (const { check: id, shot, ...said } of stage.said) {
    const check = limits.get(id);
    if (check) played.readings.set(id, [...(played.readings.get(id) ?? []), { ...said, shot: base + shot, held: holds(check.limit, said.value) }]);
  }
  for (const [id, shot] of stage.pictures) played.pictures.set(id, { size: scene.size, shot: base + shot });
  const silent = scene.checks.filter((id) => !stage.pictures.has(id) && !stage.said.some((said) => said.check === id));
  for (const id of silent) played.failures.set(id, [...(played.failures.get(id) ?? []), failure || `scène « ${scene.name} » : aucune mesure rendue`]);
}

/**
 * Garde les seules images que le rapport montre : à chaque format d'un contrôle, tenu ou en défaut, celle de la mesure la
 * plus proche d'en sortir ou la plus éloignée du seuil ; un contrôle en défaut ne montre que ses mesures fautives.
 */
function shownShots(results: CheckResult[], manual: ManualResult[], shots: readonly Shot[]): Pick<ChecksReading, 'results' | 'manual' | 'shots'> {
  const kept: Shot[] = [];
  const ranks = new Map<number, number>();
  const rank = (shot: number): number => {
    const known = ranks.get(shot);
    if (known !== undefined) return known;
    const image = shots[shot];
    if (!image) throw new Error(`image ${shot} absente`);
    ranks.set(shot, kept.length);
    return kept.push(image) - 1;
  };
  return {
    results: results.map((result) => {
      const seen = new Set<string>();
      const worstFirst = result.readings.toSorted((a, b) => Number(a.held) - Number(b.held) || ('min' in result.limit ? a.value - b.value : b.value - a.value));
      return {
        ...result,
        readings: worstFirst.map(({ shot, ...reading }) => {
          const format = `${reading.size.width}x${reading.size.height}`;
          if (shot === undefined || (reading.held && result.verdict === 'en défaut') || seen.has(format) || seen.size >= 3) return reading;
          seen.add(format);
          return { ...reading, shot: rank(shot) };
        }),
      };
    }),
    manual: manual.map((claim) => (claim.shot === undefined ? claim : { ...claim, shot: rank(claim.shot) })),
    shots: kept,
  };
}

/** Joue les scènes ; `only` : contrôles demandés, les autres restent ceux du dernier relevé. */
export async function runChecks(site: SiteStage, sheet: CheckSheet, progress: (line: string) => void, only?: ReadonlySet<string>): Promise<ChecksReading> {
  const asked = sheet.checks.filter((check) => !only || only.has(check.id));
  const limits = new Map(asked.map((check) => [check.id, check]));
  const wanted = new Set([...limits.keys(), ...sheet.manual.map((claim) => claim.id).filter((id) => !only || only.has(id))]);
  const played: Played = { readings: new Map(), pictures: new Map(), failures: new Map(), shots: [] };
  for (const scene of sheet.scenes.filter((entry) => entry.checks.some((id) => wanted.has(id)))) {
    progress(`contrôles ${scene.name}`);
    await playScene(site, scene, limits, played);
  }
  const results = asked.map((check) => resultOf(check, played.readings.get(check.id) ?? [], played.failures.get(check.id) ?? []));
  const manual = sheet.manual.map((claim): ManualResult => ({ ...claim, ...played.pictures.get(claim.id) }));
  return { at: new Date().toISOString(), ...shownShots(results, manual, played.shots) };
}

type Shown = { shot?: number };
const shifted = <T extends Shown>(shown: T, by: number): T => (shown.shot === undefined ? shown : { ...shown, shot: shown.shot + by });

/** Réunit un relevé partiel au précédent : les contrôles rejoués remplacent les leurs, les contrôles retirés de la fiche s'en vont. */
export function mergedChecks(before: ChecksReading | undefined, after: ChecksReading, sheet: CheckSheet): ChecksReading {
  if (!before) return after;
  const all = [...before.shots, ...after.shots];
  const results = sheet.checks.map((check): CheckResult => {
    const fresh = after.results.find(({ id }) => id === check.id);
    if (fresh) return { ...fresh, readings: fresh.readings.map((reading) => shifted(reading, before.shots.length)) };
    const known = before.results.find(({ id }) => id === check.id);
    if (!known) return resultOf(check, [], ['jamais joué']);
    return resultOf(check, known.readings.map((reading) => ({ ...reading, held: holds(check.limit, reading.value) })), known.reason ? [known.reason] : []);
  });
  const manual = sheet.manual.map((claim): ManualResult => {
    const fresh = after.manual.find(({ id, shot }) => id === claim.id && shot !== undefined);
    if (fresh) return shifted(fresh, before.shots.length);
    const { size, shot } = before.manual.find(({ id }) => id === claim.id) ?? {};
    return { ...claim, ...(size && shot !== undefined ? { size, shot } : {}) };
  });
  const shown: Shown[] = [...results.flatMap(({ readings }) => readings), ...manual];
  const used = [...new Set(shown.flatMap(({ shot }) => (shot === undefined ? [] : [shot])))];
  const renumbered = <T extends Shown>(entry: T): T => (entry.shot === undefined ? entry : { ...entry, shot: used.indexOf(entry.shot) });
  return {
    at: after.at,
    results: results.map((result) => ({ ...result, readings: result.readings.map(renumbered) })),
    manual: manual.map(renumbered),
    shots: used.flatMap((shot) => all[shot] ?? []),
  };
}
