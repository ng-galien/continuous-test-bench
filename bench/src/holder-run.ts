import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runDir } from './config.ts';

/** Fichiers de marche du porteur de mesure d'un projet : processus, port servi, empreintes de son lancement. */
export const holderRunName = (project: string) => `holder-${project}`;
const stateFile = (project: string) => path.join(runDir, `${holderRunName(project)}.json`);

export type HolderRun = { pid: number; port: number; appPrint: string; holderPrint: string };

const hash = (text: string) => crypto.createHash('sha256').update(text).digest('hex').slice(0, 16);

/** Empreinte du lancement de l'application : une commande, un environnement ou une adresse d'inspecteur changés la relancent. */
export function appPrint(contract: { start?: unknown; coverage?: { server?: unknown } }): string {
  return hash(JSON.stringify({ start: contract.start ?? null, server: contract.coverage?.server ?? null }));
}

/** Empreinte du code du porteur : un porteur changé repart avec son application. */
export function holderPrint(): string {
  const ext = path.extname(fileURLToPath(import.meta.url));
  return hash(['coverage-holder', 'holder-run'].map((m) => fs.readFileSync(fileURLToPath(new URL(`./${m}${ext}`, import.meta.url)), 'utf8')).join('\n'));
}

const isAlive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** Porteur en marche du projet ; null s'il est absent ou mort. */
export function holderRun(project: string): HolderRun | null {
  try {
    const run = JSON.parse(fs.readFileSync(stateFile(project), 'utf8')) as HolderRun;
    return isAlive(run.pid) ? run : null;
  } catch {
    return null;
  }
}

export function writeHolderRun(project: string, run: HolderRun): void {
  fs.mkdirSync(runDir, { recursive: true });
  fs.writeFileSync(stateFile(project), JSON.stringify(run));
}

export function clearHolderRun(project: string): void {
  fs.rmSync(stateFile(project), { force: true });
}

/** Adresse d'inspecteur que le banc emploie : celle du porteur vivant, sinon celle de l'application. */
export function inspectorAddress(project: string, direct: string): string {
  const run = holderRun(project);
  return run ? `127.0.0.1:${run.port}` : direct;
}
