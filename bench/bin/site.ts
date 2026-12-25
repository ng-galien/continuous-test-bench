#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { BenchError } from '../src/common.ts';
import { loadDisplay, loadProject, loadRules } from '../src/config.ts';
import { connect, one } from '../src/db.ts';
import { appDrainFile, draining, endDrain, startDrain } from '../src/drain.ts';
import { auditSite } from '../src/site/audit.ts';
import { isSite, type SiteContract } from '../src/site/guard.ts';
import { siteHtml } from '../src/site/report-html.ts';
import { siteReport, siteSummary, siteText } from '../src/site/report.ts';
import { defectImages, linksShown, siteJourneys } from '../src/site/runs.ts';
import { keepAudit, keepReport, keptAudit, reportFiles } from '../src/site/store.ts';

/** Relevé et rapport d'un site public externe inscrit. */
const usage = `Usage :
  ctb site audit <projet>    relève les pages du site, une à la fois, vérifie ses liens, puis écrit le rapport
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

async function audit(pool: Pool, contract: SiteContract): Promise<void> {
  const hold = appDrainFile(contract.name);
  if (draining(hold)) throw new BenchError(`${contract.name} : un relevé est déjà en cours.`);
  startDrain(process.pid, hold);
  try {
    await untilQuiet(pool, contract.name);
    const userLinks = linksShown(await siteJourneys(pool, contract.name, loadRules(contract)), contract.baseUrl);
    keepAudit(contract.name, await auditSite(contract, { userLinks, progress: (line) => console.error(line) }));
  } finally {
    endDrain(hold);
  }
}

async function report(pool: Pool, contract: SiteContract): Promise<void> {
  const kept = keptAudit(contract.name);
  if (!kept) throw new BenchError(`${contract.name} : aucun relevé ; ctb site audit ${contract.name}`);
  const rules = loadRules(contract);
  const journeys = await siteJourneys(pool, contract.name, rules);
  const built = siteReport({ contract, rules, display: loadDisplay(contract) }, kept, journeys);
  const text = siteText(built);
  keepReport(contract.name, { html: siteHtml(built, await defectImages(pool, journeys)), text, summary: siteSummary(built) });
  console.log(text.split('\n\nParcours\n')[0]);
  console.log(`\nrapport : ${reportFiles(contract.name).html}`);
}

async function main(): Promise<void> {
  const { positionals: [verb, name, ...more] } = parseArgs({ allowPositionals: true });
  if (!name || more.length || (verb !== 'audit' && verb !== 'report')) throw new BenchError(usage);
  const pool = connect('bench_reader', 2);
  try {
    const contract = await siteOf(pool, name);
    if (verb === 'audit') await audit(pool, contract);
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
