#!/usr/bin/env node
// Porteur de mesure d'un projet : coverage-holder <projet> <adresse de l'inspecteur de l'application> <empreinte de l'application>
import { startHolder } from '../src/coverage-holder.ts';
import { clearHolderRun, holderPrint, writeHolderRun } from '../src/holder-run.ts';

const [project, upstream, appPrint] = process.argv.slice(2);
if (!project || !upstream || !appPrint) {
  console.error('Usage : coverage-holder <projet> <hôte:port> <empreinte>');
  process.exit(2);
}
const holder = await startHolder({ upstream, log: (line) => console.log(`${new Date().toISOString()} ${line}`) });
writeHolderRun(project, { pid: process.pid, port: holder.port, appPrint, holderPrint: holderPrint() });
console.log(`porteur de ${project} : ${upstream} servi sur 127.0.0.1:${holder.port}`);
const stop = async () => {
  clearHolderRun(project);
  await holder.close();
  process.exit(0);
};
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
