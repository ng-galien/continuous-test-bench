#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import type pg from 'pg';
import { BenchError } from '../src/common.ts';
import { loadCriteria, loadProject } from '../src/config.ts';
import { connect } from '../src/db.ts';
import {
  attachScreens, followJudgment, isFollowUp, judgeRoles, judgmentImage, judgmentStates, listJudgments, mergeJudgments, openJudgments, pendingStates, priorities, recheckJudgment, recordJudgment, severities, verdicts,
  withdrawJudgment, type Shown, type Zone,
} from '../src/judgment.ts';
import { criteriaText, judgmentLine, judgmentText, openText } from '../src/judgment-text.ts';
import type { CriteriaFile } from '../src/settings/criteria.ts';

/** Commandes des jugements qualitatifs : critères d'un projet, enregistrement, lecture et suite d'un jugement. */
const usage = {
  criteria: 'ctb criteria <projet> [--json]',
  judge: `ctb judge <projet> --criterion <critère> --verdict ${verdicts.join('|')} [--severity ${severities.join('|')} --priority 1..4] --says "<constat>" --by "<nom>" --role ${judgeRoles.join('|')}
    ce qu'il juge : --run <rejeu> --step <pas> | --journey <parcours> --step <pas> (écran de son dernier rejeu) | --image <fichier.png|.jpg> | --unit <unité> ; --zone <x,y,largeur,hauteur> en pixels de l'image
    un défaut vu sur plusieurs écrans est un seul jugement : répétez --step (même rejeu ou même parcours), --run, --journey ou --image ; chaque --zone suit l'écran qu'elle désigne
    et : --evidence "<preuve>" --measure "<mesure proposée>" --measured-by point:<jeu>/<point>|règle:<id>|affichage:<règle>|parcours:<nom> --owner-words "<mots tels quels>" [--json]
  ctb judge <projet> --recheck <jugement> --verdict … --says "…" --by "<nom>" --role … (--run … --step … | --journey … --step … | --image …)   revérifie un jugement corrigé : autre auteur que la correction, rejeu ou image postérieurs à elle`,
  judgments: `ctb judgments [<projet>] [--all] [--criterion <critère>] [--state "${judgmentStates.join('|')}"] [--json]`,
  judgment: 'ctb judgment <jugement> [--image <fichier> [--screen <écran>]] [--json]',
  'judgment-screen': 'ctb judgment-screen <jugement> (--run <rejeu> --step <pas> | --journey <parcours> --step <pas> | --image <fichier>) [--zone <x,y,largeur,hauteur>] [--note "<ce qui se voit>"] --by "<nom>"   rattache un écran de plus',
  'judgment-merge': 'ctb judgment-merge <jugement gardé> <jugement> [<jugement>…] [--says "<constat commun>"] --by "<nom>"   réunit des jugements du même défaut en un seul, avec leurs écrans et leur suite',
  'judgment-follow-up': 'ctb judgment-follow-up <jugement> [--started | --fixed "<commit ou changement>" | --dismissed "<raison>" | --reopen "<raison>"] [--measured-by <mesure>] --by "<nom>"',
  'judgment-withdraw': 'ctb judgment-withdraw <jugement> --by "<nom de son auteur>"',
} as const;
type Command = keyof typeof usage;
const isCommand = (name: string | undefined): name is Command => name !== undefined && name in usage;

const text = { type: 'string' } as const;
const flag = { type: 'boolean' } as const;
const multiple = { type: 'string', multiple: true } as const;
const misused = (command: Command, why = ''): BenchError => new BenchError(`${why ? `${why}\n` : ''}Usage : ${usage[command]}`);
const print = (value: unknown): void => console.log(JSON.stringify(value, null, 1));

/** Valeur d'une option parmi celles admises. */
function among<T extends string>(command: Command, name: string, value: string | undefined, admitted: readonly T[]): T {
  const found = admitted.find((known) => known === value);
  if (found === undefined) throw misused(command, `--${name} ${admitted.join('|')} attendu${value === undefined ? '' : `, reçu ${value}`}.`);
  return found;
}

function whole(command: Command, name: string, value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  if (!/^[1-9]\d*$/.test(value)) throw misused(command, `${name} : numéro attendu, reçu ${value}.`);
  return Number(value);
}

function needed<T>(command: Command, name: string, value: T | undefined): T {
  if (value === undefined) throw misused(command, `${name} attendu.`);
  return value;
}

function zoneOf(value: string | undefined): Zone | undefined {
  if (value === undefined) return undefined;
  const [x, y, width, height, ...more] = value.split(',').map((part) => Number(part));
  if (x === undefined || y === undefined || width === undefined || height === undefined || more.length || [x, y, width, height].some(Number.isNaN)) throw misused('judge', '--zone x,y,largeur,hauteur attendu.');
  return { x, y, width, height };
}

const readImage = (file: string): { image: Buffer; imageAt: Date } => {
  if (!fs.existsSync(file)) throw new BenchError(`Image absente : ${path.resolve(file)}.`);
  return { image: fs.readFileSync(file), imageAt: fs.statSync(file).mtime };
};

const shownOptions = { run: text, journey: text, step: text, zone: text, image: text } as const;
type Token = { kind: string; name?: string; value?: string };

/**
 * Écrans désignés, dans l'ordre de la ligne de commande : chaque --step ouvre un écran sur le dernier --run ou --journey
 * cité, chaque --image en ouvre un, chaque --zone va à l'écran qu'elle suit, ou au suivant quand elle le précède. Un
 * rejeu ou un parcours cité sans pas est désigné en entier.
 */
function shownOf(command: Command, tokens: Token[]): Shown[] {
  const screens: Shown[] = [];
  let source: Pick<Shown, 'run' | 'journey'> = {};
  let used = true;
  let early: Zone | undefined;
  const open = (screen: Shown): void => {
    screens.push({ ...screen, ...(early ? { zone: early } : {}) });
    early = undefined;
  };
  const closeSource = (): void => {
    if (!used) open(source);
    used = true;
  };
  for (const { kind, name, value } of tokens) {
    if (kind !== 'option' || name === undefined || !(name in shownOptions)) continue;
    if (name === 'run' || name === 'journey') {
      closeSource();
      source = name === 'run' ? { run: whole(command, '--run', value) } : { journey: value };
      used = false;
    } else if (name === 'step') {
      open({ ...source, step: whole(command, '--step', value) });
      used = true;
    } else if (name === 'image') open(readImage(needed(command, '--image <fichier>', value)));
    else {
      const zone = zoneOf(value);
      const last = screens.at(-1);
      if (last && !last.zone && used) last.zone = zone;
      else early = zone;
    }
  }
  closeSource();
  if (early) throw misused(command, "--zone se désigne sur l'écran d'un pas ou sur une image jointe.");
  return screens;
}

type Registered = { id: number; name: string; criteria: CriteriaFile | null };

async function registered(pool: pg.Pool, name: string): Promise<Registered> {
  const { rows } = await pool.query<{ id: number; name: string; dir: string }>('select id, name, dir from project where dir is not null and retired_at is null order by name');
  const project = rows.find((row) => row.name === name);
  if (!project) throw new BenchError(`Projet inconnu : ${name}. Projets inscrits : ${rows.map((row) => row.name).join(', ') || 'aucun'}.`);
  return { id: project.id, name, criteria: loadCriteria(loadProject(project.dir)) };
}

async function withPool<T>(user: 'bench' | 'bench_reader', work: (pool: pg.Pool) => Promise<T>): Promise<T> {
  const pool = connect(user, 2);
  try {
    return await work(pool);
  } finally {
    await pool.end();
  }
}

async function criteria(args: string[]): Promise<void> {
  const { values, positionals: [name] } = parseArgs({ args, allowPositionals: true, options: { json: flag } });
  const project = await withPool('bench_reader', (pool) => registered(pool, needed('criteria', 'projet', name)));
  if (!project.criteria) throw new BenchError(`${project.name} ne déclare aucun critère qualitatif : clé criteria de bench/contract.json.`);
  if (values.json) print(project.criteria);
  else console.log(criteriaText(project.criteria));
}

async function judge(args: string[]): Promise<void> {
  const { values, tokens, positionals: [name] } = parseArgs({
    args,
    allowPositionals: true,
    tokens: true,
    options: {
      criterion: text, verdict: text, severity: text, priority: text, says: text, evidence: text, measure: text, 'measured-by': text, 'owner-words': text, by: text, role: text,
      run: multiple, journey: multiple, step: multiple, zone: multiple, image: multiple, unit: text, recheck: text, json: flag,
    },
  });
  const [first = {}, ...more] = shownOf('judge', tokens);
  const told = {
    ...first,
    more,
    verdict: among('judge', 'verdict', values.verdict, verdicts),
    observation: needed('judge', '--says "<constat>"', values.says),
    author: needed('judge', '--by "<nom>"', values.by),
    role: among('judge', 'role', values.role, judgeRoles),
    evidence: values.evidence,
    measure: values.measure,
    ownerWords: values['owner-words'],
  };
  const recheck = whole('judge', '--recheck', values.recheck);
  const severity = values.severity === undefined ? undefined : among('judge', 'severity', values.severity, severities);
  const priority = values.priority === undefined ? undefined : Number(among('judge', 'priority', values.priority, priorities.map(String)));
  const id = await withPool('bench', async (pool) => {
    const project = await registered(pool, needed('judge', 'projet', name));
    const judged = { project, criteria: project.criteria };
    const done = recheck === undefined
      ? await recordJudgment(pool, judged, { ...told, criterion: needed('judge', '--criterion <critère>', values.criterion), severity, priority, unit: values.unit, measuredBy: values['measured-by'] })
      : await recheckJudgment(pool, judged, { ...told, judgment: recheck });
    if (values.json) print(done);
    return done.judgment;
  });
  if (!values.json) await judgment([String(id)]);
}

async function judgments(args: string[]): Promise<void> {
  const { values, positionals: [name] } = parseArgs({ args, allowPositionals: true, options: { all: flag, criterion: text, state: text, json: flag } });
  const states = values.state === undefined ? (values.all ? undefined : pendingStates) : [among('judgments', 'state', values.state, judgmentStates)];
  const list = await withPool('bench_reader', async (pool) => listJudgments(pool, { project: name === undefined ? undefined : (await registered(pool, name)).id, criterion: values.criterion, states }));
  if (values.json) return print(list);
  for (const project of new Set(list.map((g) => g.project))) {
    const own = list.filter((g) => g.project === project);
    console.log(`${project} · ${openText(openJudgments(own))}`);
    for (const g of own) console.log(judgmentLine(g));
  }
  if (!list.length) console.log('Aucun jugement.');
}

async function judgment(args: string[]): Promise<void> {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { image: text, screen: text, json: flag } });
  const id = needed('judgment', 'jugement', whole('judgment', 'jugement', positionals[0]));
  const screen = values.screen === undefined ? 0 : Number(/^\d+$/.test(values.screen) ? values.screen : NaN);
  if (Number.isNaN(screen)) throw misused('judgment', `--screen : numéro d'écran attendu, reçu ${values.screen}.`);
  await withPool('bench_reader', async (pool) => {
    const [found] = await listJudgments(pool, { ids: [id] });
    if (!found) throw new BenchError(`Aucun jugement ${id}.`);
    if (values.json) print(found);
    else console.log(judgmentText(found, await registered(pool, found.project).then((project) => project.criteria, () => null)));
    if (values.image === undefined) return;
    const image = await judgmentImage(pool, id, screen);
    if (!image) throw new BenchError(screen ? `Le jugement ${id} n'a pas d'image à l'écran ${screen} ; ses écrans : ${found.screens.filter((s) => s.image).map((s) => s.ref).join(', ') || 'aucun'} (0 : le premier).` : `Le jugement ${id} ne porte pas d'image.`);
    fs.writeFileSync(values.image, image.content);
    if (!values.json) console.log(`Image : ${path.resolve(values.image)}`);
  });
}

async function followUp(args: string[]): Promise<void> {
  const command = 'judgment-follow-up';
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { started: flag, fixed: text, dismissed: text, reopen: text, 'measured-by': text, by: text } });
  const chosen = [
    values.started ? { status: 'correction lancée' } : [],
    values.fixed === undefined ? [] : { status: 'corrigé', note: values.fixed },
    values.dismissed === undefined ? [] : { status: 'non retenu', note: values.dismissed },
    values.reopen === undefined ? [] : { status: 'ouvert', note: values.reopen },
  ].flat();
  if (chosen.length > 1) throw misused(command, 'Une seule suite à la fois.');
  const [next] = chosen;
  const id = needed(command, 'jugement', whole(command, 'jugement', positionals[0]));
  const by = needed(command, '--by "<nom>"', values.by);
  await withPool('bench', (pool) =>
    followJudgment(pool, null, { judgment: id, by, measuredBy: values['measured-by'], ...(next && isFollowUp(next.status) ? { status: next.status, note: 'note' in next ? next.note : undefined } : {}) }));
  await judgment([String(id)]);
}

async function addScreen(args: string[]): Promise<void> {
  const command = 'judgment-screen';
  const { values, tokens, positionals } = parseArgs({ args, allowPositionals: true, tokens: true, options: { run: multiple, journey: multiple, step: multiple, zone: multiple, image: multiple, note: text, by: text } });
  const id = needed(command, 'jugement', whole(command, 'jugement', positionals[0]));
  const by = needed(command, '--by "<nom>"', values.by);
  const screens = shownOf(command, tokens).map((screen) => ({ ...screen, note: values.note }));
  if (!screens.length) throw misused(command, 'Écran attendu.');
  await withPool('bench', (pool) => attachScreens(pool, null, { judgment: id, by, screens }));
  await judgment([String(id)]);
}

async function merge(args: string[]): Promise<void> {
  const command = 'judgment-merge';
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { says: text, by: text } });
  const [kept, ...merged] = positionals.map((value) => needed(command, 'jugement', whole(command, 'jugement', value)));
  const by = needed(command, '--by "<nom>"', values.by);
  if (kept === undefined || !merged.length) throw misused(command, 'Deux jugements au moins attendus.');
  await withPool('bench', (pool) => mergeJudgments(pool, null, { judgment: kept, merged, by, observation: values.says }));
  await judgment([String(kept)]);
}

async function withdraw(args: string[]): Promise<void> {
  const command = 'judgment-withdraw';
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { by: text } });
  const id = needed(command, 'jugement', whole(command, 'jugement', positionals[0]));
  const by = needed(command, '--by "<nom>"', values.by);
  await withPool('bench', (pool) => withdrawJudgment(pool, null, { judgment: id, by }));
  console.log(`Jugement ${id} retiré.`);
}

const commands: Record<Command, (args: string[]) => Promise<void>> = {
  criteria, judge, judgments, judgment, 'judgment-follow-up': followUp, 'judgment-screen': addScreen, 'judgment-merge': merge, 'judgment-withdraw': withdraw,
};

try {
  const [command, ...args] = process.argv.slice(2);
  if (!isCommand(command)) throw new BenchError(`Usage :\n  ${Object.values(usage).join('\n  ')}`);
  if (args.includes('--help')) console.log(`Usage : ${usage[command]}`);
  else await commands[command](args);
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
