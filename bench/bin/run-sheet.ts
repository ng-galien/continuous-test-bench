#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { pictureOfHtml } from '../src/browser.ts';
import { BenchError } from '../src/common.ts';
import { connect } from '../src/db.ts';
import { runSheet, runSheetHtml } from '../src/run-sheet.ts';

/** Planche d'un rejeu : tous ses écrans en une image, avec les libellés des pas. */
const usage = 'Usage : ctb run <rejeu> --sheet [--out <fichier.png>]';

async function main(): Promise<void> {
  const { values, positionals: [run] } = parseArgs({ allowPositionals: true, options: { out: { type: 'string' } } });
  if (!run || !/^\d+$/.test(run)) throw new BenchError(usage);
  const pool = connect('bench_reader', 1);
  try {
    const sheet = await runSheet(pool, Number(run));
    const file = path.resolve(values.out ?? path.join(os.tmpdir(), `ctb-rejeu-${run}-planche.png`));
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, await pictureOfHtml(runSheetHtml(sheet), 1650));
    console.log(`${file} · rejeu ${sheet.run} · ${sheet.journey} · ${sheet.project} · ${sheet.steps.filter((step) => step.jpeg).length} écrans sur ${sheet.steps.length} pas`);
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
