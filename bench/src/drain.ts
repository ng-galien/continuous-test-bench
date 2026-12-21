import fs from 'node:fs';
import path from 'node:path';
import { runDir } from './config.ts';

/**
 * Relance du banc annoncée par `ctb restart-bench` : tant que la commande qui l'annonce vit, aucun nouveau rejeu ne
 * démarre ; les rejeux en cours finissent, puis le banc est relancé.
 */
const drainFile = () => path.join(runDir, 'bench-drain.json');

/** Relance d'une application annoncée par `ctb app restart` : seuls les rejeux de ce projet attendent. */
export const appDrainFile = (project: string) => path.join(runDir, `app-drain-${project}.json`);

/**
 * Relance du banc annoncée, première phase : les sessions d'enregistrement ouvertes finissent, aucune nouvelle ne
 * s'ouvre ; les rejeux continuent.
 */
export const restartFile = () => path.join(runDir, 'bench-restart.json');

export function startDrain(pid = process.pid, file = drainFile()): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ pid, at: new Date().toISOString() }));
}

export function endDrain(file = drainFile()): void {
  fs.rmSync(file, { force: true });
}

/** Vrai pendant une relance annoncée ; une annonce dont la commande est morte ne retient rien. */
export function draining(file = drainFile()): boolean {
  try {
    const { pid } = JSON.parse(fs.readFileSync(file, 'utf8')) as { pid: number };
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Attend la fin d'une relance annoncée, ou l'arrêt du banc. */
export async function waitWhileDraining(stopped: () => string | undefined = () => undefined, file = drainFile()): Promise<void> {
  while (draining(file) && !stopped()) await new Promise((r) => setTimeout(r, 250));
}
