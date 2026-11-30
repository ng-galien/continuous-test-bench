#!/usr/bin/env node
import path from 'node:path';
import { parseArgs } from 'node:util';
import { checkSettings, reportText } from '../src/settings/check.ts';
import { writeSchemas } from '../src/settings/schemas.ts';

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
  process.stdout.write(values.json ? JSON.stringify(report, null, 2) + '\n' : reportText(report));
  process.exitCode = report.ok ? 0 : 1;
}
