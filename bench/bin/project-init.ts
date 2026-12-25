#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { initProject } from '../src/settings/init.ts';

const usage = 'usage : node bench/bin/project-init.ts <dossier> [--name <nom>] [--port <port> | --url <https://…>]';

try {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: { name: { type: 'string' }, port: { type: 'string' }, url: { type: 'string' } } });
  if (positionals.length !== 1) throw new Error(usage);
  if (values.url !== undefined && values.port !== undefined) throw new Error(usage);
  const lines = initProject(positionals[0], { name: values.name, url: values.url, port: values.port === undefined ? undefined : Number(values.port) });
  for (const l of lines) console.log(`${l.file} : ${l.state}`);
} catch (e) {
  console.error((e as Error).message);
  process.exitCode = 2;
}
