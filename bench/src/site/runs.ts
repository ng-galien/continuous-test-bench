import type pg from 'pg';
import { capturedNames } from '../common.ts';
import { compareStep, type Deviation, type Measures, type Variables } from '../compare.ts';
import type { Rules } from '../config.ts';
import type { DisplayFinding } from '../display/sweep.ts';
import { describeAction, type Action } from '../driver.ts';

/** Dernière exécution de chaque parcours d'un site : ses pas, leurs mesures, leurs écarts et leurs défauts d'affichage. */

export type StepDefect = Omit<DisplayFinding, 'touch'> & { input: 'doigt' | 'souris'; image?: { id: number; width: number; height: number } };
export type SiteStep = {
  ordinal: number;
  label: string;
  action: Action;
  outcome: string;
  error: string | null;
  measures: Measures;
  breaches: Deviation[];
  deviations: { measure: string; class?: string; kind: string; reference: unknown; observed: unknown }[];
  tolerated: { measure: string; rules: string[]; reference: string; observed: string }[];
  warnings: string[];
  defects: StepDefect[];
  screen: string | null;
};
export type SiteJourney = {
  name: string;
  title: string;
  nature: string;
  intent: string | null;
  run: number | null;
  outcome: string | null;
  error: string | null;
  at: string | null;
  /** Issues des dernières exécutions, de la plus récente à la plus ancienne. */
  history: string[];
  steps: SiteStep[];
  /** Vrai quand les règles en vigueur changent les écarts de cette exécution, dont les mesures gardées sont recomparées. */
  reread?: true;
};

type Head = { id: number; name: string; title: string | null; nature: string; intent: string | null; step_labels: (string | null)[] | null; run: number | null; outcome: string | null; error: string | null; at: Date | null; capture: number | null; history: string[] | null };
type Row = { ordinal: number; action: Action; outcome: string; error: string | null; measures: Measures; breaches: Deviation[] | null; warnings: string[] | null; display: { defects?: StepDefect[] } | null; tolerated: SiteStep['tolerated'] | null; deviations: SiteStep['deviations'] | null; jpeg: Buffer | null };

const headsSql = `
  select j.id, j.name, j.title, j.nature, j.intent, j.step_labels, r.id as run, r.outcome, r.error, r.finished_at as at,
         coalesce(r.capture_id, f.capture_id) as capture,
         (select array_agg(h.outcome order by h.id desc) from (select id, outcome from run where journey_id = j.id and finished_at is not null order by id desc limit 10) h) as history
    from journey j join project p on p.id = j.project_id
    left join lateral (select id, outcome, error, finished_at, capture_id from run where journey_id = j.id and finished_at is not null order by id desc limit 1) r on true
    join lateral (select capture_id from reference where journey_id = j.id and replaced_at is null order by id desc limit 1) f on true
   where p.name = $1 order by j.name`;

const stepsSql = `
  select c.ordinal, c.action, c.outcome, c.error, c.measures, c.breaches, c.warnings, c.display, s.volatile_ignored as tolerated, w.jpeg,
         (select jsonb_agg(jsonb_build_object('measure', d.measure, 'class', d.class, 'kind', d.kind, 'reference', d.reference, 'observed', d.observed) order by d.id) from deviation d where d.run_id = $2 and d.ordinal = c.ordinal) as deviations
    from capture_step c
    left join run_step s on s.run_id = $2 and s.ordinal = c.ordinal
    left join step_screen w on w.capture_id = c.capture_id and w.ordinal = c.ordinal
   where c.capture_id = $1 and c.ordinal > 0 order by c.ordinal`;

async function stepsOf(db: Pick<pg.Pool, 'query'>, head: Head): Promise<SiteStep[]> {
  if (head.capture === null) return [];
  const { rows } = await db.query<Row>(stepsSql, [head.capture, head.run]);
  return rows.map(({ jpeg, display, breaches, deviations, tolerated, warnings, ...row }) => ({
    ...row,
    label: head.step_labels?.[row.ordinal - 1] ?? describeAction(row.action),
    breaches: breaches ?? [],
    deviations: deviations ?? [],
    tolerated: tolerated ?? [],
    warnings: warnings ?? [],
    defects: display?.defects ?? [],
    screen: jpeg?.toString('base64') ?? null,
  }));
}

type Taken = { ordinal: number; measures: Measures; variables: Variables };

const takenSql = `
  select s.ordinal, s.measures, c.variables from run r join reference f on f.id = r.reference_id
    join capture c on c.id = case when $2 then f.capture_id else r.capture_id end
    join capture_step s on s.capture_id = c.id and s.ordinal > 0 where r.id = $1 order by s.ordinal`;

/** Exécution en écart relue avec les règles en vigueur : une règle écrite depuis vaut pour ses mesures gardées ; invariants et défauts d'affichage restent. */
export function reread(journey: SiteJourney, reference: readonly Taken[], observed: readonly Taken[], rules: Rules): SiteJourney {
  if (journey.outcome !== 'deviations') return journey;
  const captured = capturedNames(journey.steps.map((step) => step.action));
  const steps = journey.steps.map((step): SiteStep => {
    const [wanted, seen] = [reference, observed].map((taken) => taken.find((entry) => entry.ordinal === step.ordinal));
    if (!wanted || !seen) return step;
    const { deviations, volatileIgnored } = compareStep(wanted.measures, seen.measures, rules, wanted.variables, seen.variables, captured);
    return { ...step, deviations: [...deviations, ...step.deviations.filter((deviation) => deviation.class === 'invariant')], tolerated: volatileIgnored };
  });
  const count = (list: readonly SiteStep[]): number => list.reduce((total, step) => total + step.deviations.length, 0);
  if (count(steps) === count(journey.steps)) return journey;
  const clean = !count(steps) && steps.every((step) => !step.defects.length);
  return { ...journey, steps, outcome: clean ? 'clean' : journey.outcome, reread: true };
}

async function withRules(db: Pick<pg.Pool, 'query'>, journey: SiteJourney, rules: Rules): Promise<SiteJourney> {
  if (journey.run === null) return journey;
  const [reference, observed] = await Promise.all([true, false].map((wanted) => db.query<Taken>(takenSql, [journey.run, wanted])));
  return reread(journey, reference?.rows ?? [], observed?.rows ?? [], rules);
}

export async function siteJourneys(db: Pick<pg.Pool, 'query'>, project: string, rules: Rules): Promise<SiteJourney[]> {
  const { rows } = await db.query<Head>(headsSql, [project]);
  return Promise.all(
    rows.map(async (head) => withRules(db, {
      name: head.name,
      title: head.title ?? head.name,
      nature: head.nature,
      intent: head.intent,
      run: head.run,
      outcome: head.outcome,
      error: head.error,
      at: head.at?.toISOString() ?? null,
      history: head.history ?? [],
      steps: await stepsOf(db, head),
    }, rules)),
  );
}

/** Images des largeurs en défaut des parcours, par numéro. */
export async function defectImages(db: Pick<pg.Pool, 'query'>, journeys: readonly SiteJourney[]): Promise<Map<number, string>> {
  const ids = [...new Set(journeys.flatMap((journey) => journey.steps.flatMap((step) => step.defects.flatMap((defect) => (defect.image ? [defect.image.id] : [])))))];
  const { rows } = await db.query<{ id: number; jpeg: Buffer }>('select id, jpeg from display_image where id = any($1::bigint[])', [ids]);
  return new Map(rows.map(({ id, jpeg }) => [Number(id), jpeg.toString('base64')]));
}

/** Adresses que l'arbre d'une page nomme, telles que les parcours les ont fait apparaître. */
export function linksShown(journeys: readonly SiteJourney[], origin: string): Map<string, Set<string>> {
  const links = new Map<string, Set<string>>();
  for (const journey of journeys) {
    for (const step of journey.steps) {
      const page = new URL(step.measures.url || '/', origin).href;
      for (const text of step.measures.aria) {
        const [, address] = /^\s*- \/url: "?([^"]+)"?$/.exec(text) ?? [];
        if (!address || !URL.canParse(address, page)) continue;
        const { href } = new URL(address, page);
        links.set(href, (links.get(href) ?? new Set()).add(`parcours ${journey.name}`));
      }
    }
  }
  return links;
}
