#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { BenchError } from '../src/common.ts';
import { connect } from '../src/db.ts';
import { dbReportContext, isReportFormat, render, reportFormats, reportOf, reportTarget } from '../src/report/index.ts';

/** Rapport de test et de couverture lu dans la base du banc, en lecture : le même que celui de l'API et de l'outil report. */
const usage = `Usage :
  node bench/bin/report.ts <run|change|baseline|product> <numéro ou nom> [--format ${reportFormats.join('|')}] [--out <fichier>]`;

async function main() {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: { format: { type: 'string' }, out: { type: 'string' }, help: { type: 'boolean' } } });
  const [kind, value] = positionals;
  if (values.help || !kind) return console.log(usage);
  if (!['run', 'change', 'baseline', 'product'].includes(kind) || !value) throw new BenchError(usage);
  const format = values.format ?? 'json';
  if (!isReportFormat(format)) throw new BenchError(`--format : valeurs attendues parmi ${reportFormats.join(', ')}.`);
  if (kind !== 'product' && !/^\d+$/.test(value)) throw new BenchError(`${kind} : numéro attendu.`);
  const target = reportTarget({ [kind]: kind === 'product' ? value : Number(value) });
  const pool = connect('bench_reader', 2);
  try {
    const out = render(await reportOf(await dbReportContext(pool), target), format);
    if (values.out) {
      fs.mkdirSync(path.dirname(path.resolve(values.out)), { recursive: true });
      fs.writeFileSync(values.out, out.body);
      console.log(`Rapport écrit : ${path.resolve(values.out)}`);
    } else {
      process.stdout.write(out.body);
    }
  } finally {
    await pool.end();
  }
}

main().catch((error) => {
  console.error(error instanceof BenchError ? error.message : `Erreur : ${(error as Error).message}`);
  process.exit(1);
});
