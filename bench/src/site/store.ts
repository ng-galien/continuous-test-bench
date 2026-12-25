import fs from 'node:fs';
import path from 'node:path';
import { runDir } from '../config.ts';
import type { SiteAudit } from './audit-model.ts';
import type { SiteSummary } from './report.ts';

/** Relevé et rapport d'un site, dans l'état local du banc : ils portent des images du site et n'entrent dans aucun dépôt. */

const dirOf = (project: string): string => path.join(runDir, 'sites', project);
export const reportFiles = (project: string) => {
  const dir = dirOf(project);
  return { audit: path.join(dir, 'releve.json'), html: path.join(dir, 'rapport.html'), text: path.join(dir, 'rapport.txt'), reader: path.join(dir, `${project}-rapport-complet.html`), summary: path.join(dir, 'resume.json') };
};

const written = <T>(file: string): T | null => (fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null);

export function keepAudit(project: string, audit: SiteAudit): void {
  fs.mkdirSync(dirOf(project), { recursive: true });
  fs.writeFileSync(reportFiles(project).audit, JSON.stringify(audit));
}

export const keptAudit = (project: string): SiteAudit | null => written<SiteAudit>(reportFiles(project).audit);

export function keepReport(project: string, { html, reader, text, summary }: { html: string; reader?: string; text: string; summary: SiteSummary }): void {
  const files = reportFiles(project);
  fs.writeFileSync(files.html, html);
  if (reader !== undefined) fs.writeFileSync(files.reader, reader);
  fs.writeFileSync(files.text, text);
  fs.writeFileSync(files.summary, `${JSON.stringify(summary, null, 2)}\n`);
}

const read = new Map<string, { at: number; summary: SiteSummary | null }>();

/** Résumé du dernier rapport, tel que l'écran le montre ; null tant qu'aucun n'est rangé. */
export function keptSummary(project: string): SiteSummary | null {
  const { summary: file } = reportFiles(project);
  const at = fs.statSync(file, { throwIfNoEntry: false })?.mtimeMs;
  if (at === undefined) return null;
  const known = read.get(file);
  if (known?.at === at) return known.summary;
  const summary = written<SiteSummary>(file);
  read.set(file, { at, summary });
  return summary;
}
