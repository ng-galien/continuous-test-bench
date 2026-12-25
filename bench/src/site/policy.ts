import { pageDelayDefaultMs, type SiteSettings } from '../settings/site.ts';
import { allowsPath, type Robots } from './robots.ts';

/** Ce que le banc s'autorise sur un site externe : lire, à un rythme humain, ce que robots.txt ouvre. */

export type SitePolicy = { origin: string; allowWrites: NonNullable<SiteSettings['allowWrites']>; pageDelayMs: number; robots: Robots };

/** Requête sur le point de partir ; `document` : page demandée ; `form` : page demandée par l'envoi d'un formulaire. */
export type Asked = { method: string; url: string; document: boolean; form: boolean };

const reads = new Set(['GET', 'HEAD', 'OPTIONS']);

export const sitePolicy = (baseUrl: string, site: SiteSettings, robots: Robots): SitePolicy => ({
  origin: new URL(baseUrl).origin,
  allowWrites: site.allowWrites ?? [],
  pageDelayMs: site.pageDelayMs ?? pageDelayDefaultMs,
  robots,
});

/** Raison du refus d'une requête vers le site ; null quand elle peut partir. */
export function refusalOf(asked: Asked, policy: SitePolicy): string | null {
  const url = new URL(asked.url);
  if (url.origin !== policy.origin) return null;
  const method = asked.method.toUpperCase();
  const shown = `${method} ${url.pathname}`;
  const allowed = policy.allowWrites.some((write) => write.method === method && write.path === url.pathname);
  if (!reads.has(method) && !allowed) return `écriture refusée : ${shown} (site.allowWrites ne l'admet pas)`;
  if (asked.form && !allowed) return `envoi de formulaire refusé : ${shown}`;
  if (asked.document && !allowsPath(policy.robots, url.pathname + url.search)) return `page fermée par robots.txt : ${shown}`;
  return null;
}
