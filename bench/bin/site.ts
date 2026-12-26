#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { BenchError } from '../src/common.ts';
import { loadDisplay, loadProject, loadRules } from '../src/config.ts';
import { apartNotice } from '../src/display/config.ts';
import { connect, one } from '../src/db.ts';
import { appDrainFile, draining, endDrain, startDrain } from '../src/drain.ts';
import { auditChecks, auditSite } from '../src/site/audit.ts';
import { readerHtml } from '../src/site/reader/report.ts';
import { checkSheet } from '../src/site/checks/run.ts';
import type { SiteAudit } from '../src/site/audit-model.ts';
import { isSite, type SiteContract } from '../src/site/guard.ts';
import { siteHtml } from '../src/site/report-html.ts';
import { siteReport, siteSummary, siteText } from '../src/site/report.ts';
import { defectImages, linksShown, siteJourneys } from '../src/site/runs.ts';
import { keepAudit, keepReport, keptAudit, reportFiles } from '../src/site/store.ts';

/** Relevé et rapport d'un site public externe inscrit. */
const usage = `Usage :
  ctb site audit <projet>    relève les pages du site, une à la fois, vérifie ses liens, puis écrit le rapport
  ctb site checks <projet> [--only <id,id>]   joue les contrôles mesurés du projet (site.checks), ou ceux nommés, et réécrit le rapport
  ctb site report <projet>   réécrit le rapport depuis le dernier relevé et les derniers rejeux, sans appeler le site
Rapport : rapport.html, rapport.txt et resume.json, dans l'état local du banc ; la commande dit leur dossier.`;

type Pool = ReturnType<typeof connect>;

async function siteOf(pool: Pool, name: string): Promise<SiteContract> {
  const row = await one<{ dir: string }>(pool, 'select dir from project where name = $1 and dir is not null and retired_at is null', [name]);
  if (!row) throw new BenchError(`Projet inconnu : ${name}.`);
  const contract = loadProject(row.dir);
  if (!isSite(contract)) throw new BenchError(`${name} n'est pas un site public externe : son contrat ne porte pas la clé site.`);
  return contract;
}

/** Parcours et sessions que le banc en marche dit en cours sur ce projet. */
const workingSql = `select coalesce(sum((e->>'activeRuns')::int + (e->>'sessions')::int), 0)::int as n
  from bench_state b cross join lateral jsonb_array_elements(b.projects) e where b.id = 1 and e->>'project' = $1`;

/** Attend la fin des parcours et sessions en cours sur le site : une seule page à la fois. */
async function untilQuiet(pool: Pool, project: string): Promise<void> {
  let said = false;
  while (((await one<{ n: number }>(pool, workingSql, [project]))?.n ?? 0) > 0) {
    if (!said) console.error(`${project} : un parcours ou une session est en cours, le relevé attend sa fin`);
    said = true;
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
}

/** Tient le site pour une seule lecture : les parcours attendent, et elle attend la fin de ceux en cours. */
async function alone(pool: Pool, contract: SiteContract, work: () => Promise<void>): Promise<void> {
  const hold = appDrainFile(contract.name);
  if (draining(hold)) throw new BenchError(`${contract.name} : un relevé est déjà en cours.`);
  startDrain(process.pid, hold);
  try {
    await untilQuiet(pool, contract.name);
    await work();
  } finally {
    endDrain(hold);
  }
}

const progress = (line: string): void => console.error(line);

/** Dit un réglage d'affichage du projet que le banc n'applique pas à un site. */
function noticeSettings(contract: SiteContract): void {
  const notice = apartNotice(contract, loadDisplay(contract));
  if (notice) progress(`${contract.name} : display.json : ${notice}`);
}

async function audit(pool: Pool, contract: SiteContract): Promise<void> {
  const sheet = await checkSheet(contract);
  await alone(pool, contract, async () => {
    const userLinks = linksShown(await siteJourneys(pool, contract.name, loadRules(contract)), contract.baseUrl);
    keepAudit(contract.name, await auditSite(contract, { userLinks, sheet, progress }));
  });
}

async function checks(pool: Pool, contract: SiteContract, only: string | undefined): Promise<void> {
  const sheet = await checkSheet(contract);
  if (!sheet) throw new BenchError(`${contract.name} : le contrat ne nomme aucune fiche de contrôles (site.checks).`);
  const wanted = only === undefined ? undefined : new Set(only.split(','));
  const unknown = [...(wanted ?? [])].filter((id) => ![...sheet.checks, ...sheet.manual].some((claim) => claim.id === id));
  if (unknown.length) throw new BenchError(`Contrôles inconnus : ${unknown.join(', ')}.`);
  await alone(pool, contract, async () => {
    const kept = keptOr(contract.name);
    keepAudit(contract.name, { ...kept, checks: await auditChecks(contract, sheet, kept.checks, progress, wanted) });
  });
}

function keptOr(project: string): SiteAudit {
  const kept = keptAudit(project);
  if (!kept) throw new BenchError(`${project} : aucun relevé ; ctb site audit ${project}`);
  return kept;
}

async function report(pool: Pool, contract: SiteContract): Promise<void> {
  const kept = keptOr(contract.name);
  const rules = loadRules(contract);
  const [journeys, sheet] = await Promise.all([siteJourneys(pool, contract.name, rules), checkSheet(contract)]);
  const built = siteReport({ contract, rules, display: loadDisplay(contract), layers: sheet?.layers }, kept, journeys);
  const images = await defectImages(pool, journeys);
  const reader = kept.checks && sheet?.story ? readerHtml({ report: built, checks: kept.checks, story: sheet.story, images, layers: sheet.layers }) : undefined;
  const text = siteText(built);
  keepReport(contract.name, { html: siteHtml(built, images), ...(reader === undefined ? {} : { reader }), text, summary: siteSummary(built) });
  console.log(text.split('\n\nParcours\n')[0]);
  const { html, reader: complete } = reportFiles(contract.name);
  console.log(`\nrapport : ${html}`);
  if (reader !== undefined) console.log(`rapport pour le lecteur : ${complete}, ${(Buffer.byteLength(reader) / 1_000_000).toLocaleString('fr-FR', { maximumFractionDigits: 1 })} Mo`);
}

async function main(): Promise<void> {
  const { values: { only }, positionals: [verb, name, ...more] } = parseArgs({ allowPositionals: true, options: { only: { type: 'string' } } });
  if (!name || more.length || (verb !== 'audit' && verb !== 'report' && verb !== 'checks') || (only !== undefined && verb !== 'checks')) throw new BenchError(usage);
  const pool = connect('bench_reader', 2);
  try {
    const contract = await siteOf(pool, name);
    noticeSettings(contract);
    if (verb === 'audit') await audit(pool, contract);
    if (verb === 'checks') await checks(pool, contract, only);
    await report(pool, contract);
  } finally {
    await pool.end();
  }
}

try {
  await main();
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
