#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { checkSettings, reportText } from '../src/settings/check.ts';
import { writeSchemas } from '../src/settings/schemas.ts';
import { checkJourneyAccounts } from '../src/settings/journey-accounts.ts';
import { uploadDirOf, uploadFaults } from '../src/upload.ts';
import { clusterRunning } from '../src/cluster.ts';
import { connect } from '../src/db.ts';

const usage = `usage : node bench/bin/config-check.ts <dossier de projet>… [--product <product.json>] [--json]
        node bench/bin/config-check.ts --write-schemas`;

let parsed;
try {
  parsed = parseArgs({
    allowPositionals: true,
    options: { product: { type: 'string' }, json: { type: 'boolean' }, 'write-schemas': { type: 'boolean' }, help: { type: 'boolean', short: 'h' } },
  });
} catch (e) {
  console.error(`${(e as Error).message}\n${usage}`);
  process.exit(2);
}
const { values, positionals } = parsed;

if (values.help) {
  console.log(usage);
} else if (values['write-schemas']) {
  for (const file of writeSchemas()) console.log(`écrit : ${path.relative(process.cwd(), file)}`);
} else if (!positionals.length && !values.product) {
  console.error(usage);
  process.exitCode = 2;
} else {
  const report = checkSettings(positionals, { product: values.product });
  const journeys = await journeyChecks(report.projects.flatMap((p) => (p.name ? [{ name: p.name, dir: p.dir }] : [])));
  process.stdout.write(values.json ? JSON.stringify({ ...report, journeys }, null, 2) + '\n' : reportText(report) + journeyText(journeys));
  process.exitCode = report.ok && !journeys.faults.length ? 0 : 1;
}

/** Pas joués sous un autre compte des parcours en base, quand la base du banc est en marche ; sinon rien. */
async function journeyChecks(projects: { name: string; dir: string }[]): Promise<{ checked: boolean; faults: string[]; warnings: string[] }> {
  const out = { checked: false, faults: [] as string[], warnings: [] as string[] };
  if (!projects.length || !clusterRunning()) return out;
  const pool = connect('bench_reader', 1);
  try {
    for (const p of projects) {
      const accounts = accountNames(p.dir);
      const { rows } = await pool.query<{ name: string; definition: { account?: string; actions?: unknown[] }; exclusive: boolean; state_group: string | null }>(
        `select j.name, j.definition, j.exclusive, j.state_group from journey j join project x on x.id = j.project_id
          join reference r on r.journey_id = j.id and r.replaced_at is null where x.name = $1 and x.retired_at is null order by j.name`,
        [p.name],
      );
      const r = checkJourneyAccounts(rows.map((j) => ({ name: j.name, account: j.definition.account ?? null, actions: j.definition.actions ?? [], exclusive: j.exclusive, group: j.state_group })), accounts);
      out.faults.push(...r.faults.map((f) => `${p.name} : parcours : fautif : ${f}`));
      // Fichier à déposer absent du dossier bench/ du projet, ou hors de ce dossier.
      for (const j of rows) out.faults.push(...uploadFaults(uploadDirOf(p.dir), j.definition.actions ?? []).map((f) => `${p.name} : parcours : fautif : ${j.name} : ${f}`));
      out.warnings.push(...r.warnings.map((w) => `${p.name} : parcours : avertissement : ${w}`));
    }
    out.checked = true;
  } catch {
    // Base injoignable ou sans le rôle de lecture : les fichiers restent vérifiés, les parcours ne le sont pas.
  } finally {
    await pool.end().catch(() => {});
  }
  return out;
}

/** Noms des comptes du fichier que nomme le contrat du projet. */
function accountNames(dir: string): string[] {
  try {
    const contract = JSON.parse(fs.readFileSync(path.join(dir, 'bench', 'contract.json'), 'utf8')) as { accounts?: string };
    if (!contract.accounts) return [];
    const raw = JSON.parse(fs.readFileSync(path.join(dir, contract.accounts), 'utf8')) as Record<string, unknown>;
    return Object.keys(raw).filter((k) => k !== 'version');
  } catch {
    return [];
  }
}

function journeyText(j: { checked: boolean; faults: string[]; warnings: string[] }): string {
  if (!j.checked) return '';
  return [...j.faults, ...j.warnings].map((l) => l + '\n').join('') || 'parcours : pas sous un autre compte conformes\n';
}
