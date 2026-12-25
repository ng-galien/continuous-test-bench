import type { LinkAudit, LinkVerdict } from './audit-model.ts';
import { awaitVisit, markVisit } from './pace.ts';
import { refusalOf, type SitePolicy } from './policy.ts';

/** Vérification des liens : chacun une fois, l'un après l'autre, par une requête d'en-tête, lue en entier si le serveur la refuse. */

/** Écart entre deux requêtes au même hôte, hors du site lui-même. */
const hostDelayMs = 1500;
const answerMs = 15_000;

export type Verdict = { verdict: LinkVerdict; note: string };

/** Verdict d'un statut : mort quand la page n'existe plus, incertain quand le serveur refuse un visiteur sans page. */
export function statusVerdict(status: number): Verdict {
  if (status >= 200 && status < 400) return { verdict: 'ok', note: `statut ${status}` };
  if (status === 404 || status === 410) return { verdict: 'dead', note: `page absente, statut ${status}` };
  if (status >= 500) return { verdict: 'unsure', note: `serveur en erreur, statut ${status}` };
  return { verdict: 'unsure', note: `accès refusé à la vérification, statut ${status} ; à ouvrir à la main` };
}

/** Verdict d'une connexion impossible : mort quand l'hôte n'existe pas ou refuse, incertain à l'expiration du délai. */
export function failureVerdict(error: unknown): Verdict {
  const cause = error instanceof Error && error.cause instanceof Error ? error.cause : error;
  const code = cause instanceof Error && 'code' in cause ? String(cause.code) : cause instanceof Error ? cause.name : String(cause);
  const gone = ['ENOTFOUND', 'ECONNREFUSED'].includes(code) || /CERT|SELF_SIGNED|ALTNAME/.test(code);
  return { verdict: gone ? 'dead' : 'unsure', note: `connexion impossible : ${code}` };
}

async function ask(url: string, method: string, userAgent: string): Promise<Response> {
  const response = await fetch(url, { method, redirect: 'follow', headers: { 'user-agent': userAgent, accept: 'text/html,*/*;q=0.8', 'accept-language': 'fr-FR,fr;q=0.9' }, signal: AbortSignal.timeout(answerMs) });
  await response.body?.cancel();
  return response;
}

async function checkLink(url: string, from: string[], userAgent: string): Promise<LinkAudit> {
  try {
    const head = await ask(url, 'HEAD', userAgent);
    const refusesHead = [400, 403, 404, 405, 501].includes(head.status);
    if (refusesHead) await awaitVisit(new URL(url).origin, hostDelayMs);
    const response = refusesHead ? await ask(url, 'GET', userAgent) : head;
    return { url, from, status: response.status, ...statusVerdict(response.status), ...(response.redirected ? { redirect: response.url } : {}) };
  } catch (error) {
    return { url, from, status: 0, ...failureVerdict(error) };
  }
}

/** Vérifie les liens donnés, avec les pages qui les portent ; les adresses qui ne sont pas des pages sont dites non vérifiées. */
export async function checkLinks(links: ReadonlyMap<string, ReadonlySet<string>>, policy: SitePolicy, userAgent: string, progress: (line: string) => void): Promise<LinkAudit[]> {
  const out: LinkAudit[] = [];
  for (const [url, pages] of links) {
    const from = [...pages];
    const refusal = refusalOf({ method: 'GET', url, document: true, form: false }, policy);
    if (!/^https?:/.test(url) || refusal) {
      out.push({ url, from, status: 0, verdict: 'unchecked', note: refusal ?? 'adresse de messagerie, de téléphone ou d’application' });
      continue;
    }
    const { origin } = new URL(url);
    await awaitVisit(origin, origin === policy.origin ? policy.pageDelayMs : hostDelayMs);
    markVisit(origin);
    const checked = await checkLink(url, from, userAgent);
    progress(`lien ${out.length + 1}/${links.size} ${checked.verdict} ${url}`);
    out.push(checked);
  }
  return out;
}
