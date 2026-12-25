import crypto from 'node:crypto';
import fs from 'node:fs';
import { BenchError } from '../common.ts';

/** Empreintes de ce qu'un rapport a jugé : page servie, fiche, référentiel. */

export type Prints = { page: string; sheet: string; reference: string };

const printOf = (...parts: (string | Buffer)[]): string => parts.reduce((hash, part) => hash.update(part).update('\0'), crypto.createHash('sha256')).digest('hex').slice(0, 16);

const fetched = async (url: string): Promise<string> => {
  const response = await fetch(url);
  if (!response.ok) throw new BenchError(`${url} : HTTP ${response.status}`);
  return response.text();
};

/** Empreinte de la page et des scripts et styles que son texte nomme ; la même quelle que soit l'adresse du serveur. */
export async function pagePrint(url: string): Promise<string> {
  const html = await fetched(url);
  const linked = [...html.matchAll(/<script\b[^>]*?\bsrc="([^"]+)"|<link\b(?=[^>]*\brel="stylesheet")[^>]*?\bhref="([^"]+)"/g)].flatMap(([, script, style]) => script ?? style ?? []);
  const base = URL.canParse('/', url) ? url : undefined;
  const texts = await Promise.all(linked.filter((ref) => URL.canParse(ref, base)).map((ref) => fetched(new URL(ref, base).href).catch(() => `absent : ${ref}`)));
  const origin = base ? new URL(base).origin : '';
  return printOf(origin && origin !== 'null' ? html.replaceAll(origin, '') : html, ...texts);
}

export const filePrint = (file: string): string => printOf(fs.readFileSync(file));

const labels: Record<keyof Prints, string> = { page: 'page', sheet: 'fiche', reference: 'référentiel' };

/** Ce qui a changé depuis un rapport, en mots ; tout, quand il ne gardait pas d'empreinte. */
export function changedPrints(before: Prints | undefined, now: Prints): string[] {
  if (!before) return ['rapport sans empreinte'];
  return (['page', 'sheet', 'reference'] as const).filter((key) => before[key] !== now[key]).map((key) => labels[key]);
}
