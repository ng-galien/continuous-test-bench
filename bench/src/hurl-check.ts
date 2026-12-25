import type { Project } from './project.ts';
import { journeyByName, type JourneyDefinition } from './common.ts';
import { accountOf, accountVariableNames } from './accounts.ts';
import { coupleName, splitCouple } from './couple.ts';
import { accountOfText, hurlFaults, literalBraces, parseHurl, stripExportedLogin } from './hurl.ts';
import { loadSecrets } from './http.ts';
import { requestVariables, sameJourney } from './sessions.ts';

type Reading = Pick<Project, 'id' | 'pool' | 'contract'>;
type Variables = JourneyDefinition['variables'];

export type HurlCheckInput = { journey?: string; account?: string; hurl: string; variables?: Variables };

/** Préfixe d'une variable unique déclarée pour un nom : minuscules, chiffres et tirets. */
const prefixOf = (name: string) => name.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '') || 'valeur';

/**
 * Tous les refus que l'application d'un texte Hurl opposerait à sa lecture, sans jouer de requête ni écrire en base :
 * lecture du texte (alias, sections, assertions, captures portables sous hurl), compte, variables. Une variable écrite
 * dans une requête est connue si le parcours la déclare (variables, sinon celles du parcours existant), si un pas
 * précédent la capture, si c'est un secret du projet ou une variable du compte ; `declare` donne la déclaration complétée.
 */
export async function hurlCheck(b: Reading, input: HurlCheckInput) {
  const text = stripExportedLogin(input.hurl);
  const named = input.journey ? splitCouple(input.journey) : null;
  const stated = accountOfText(text);
  const account = input.account ?? named?.account ?? stated ?? null;
  const faults: string[] = hurlFaults(text, b.contract.baseUrl).map((e) => e.message);
  if (stated && account && stated !== account) faults.push(`compte du texte ${stated}, compte du parcours ${account}.`);
  if (account) {
    try {
      accountOf(b, account);
    } catch (e) {
      faults.push((e as Error).message);
    }
  }
  const existing = named ? ((await journeyByName(b.pool, coupleName(named.journey, account ?? undefined), b.id)) ?? (await sameJourney(b, named.journey))) : null;
  const declared: Variables = input.variables ?? existing?.definition.variables ?? {};
  const reserved = Object.keys(declared).filter((n) => (accountVariableNames as readonly string[]).includes(n));
  if (reserved.length) faults.push(`variable réservée au compte : ${reserved.join(', ')}.`);
  const badPrefix = Object.entries(declared).filter(([, v]) => !/^[a-z0-9-]+$/.test(v.prefix)).map(([n]) => n);
  if (badPrefix.length) faults.push(`préfixe de variable invalide (minuscules, chiffres et tirets) : ${badPrefix.join(', ')}.`);
  let steps = 0;
  const unknown: string[] = [];
  if (!faults.length) {
    const entries = parseHurl(text, b.contract.baseUrl);
    steps = entries.length;
    const known = new Set([...Object.keys(declared), ...Object.keys(loadSecrets(b.contract)), ...(account ? accountVariableNames : [])]);
    for (const e of entries) {
      for (const name of requestVariables(e.request)) {
        if (known.has(name)) continue;
        faults.push(`ligne ${e.line} : variable inconnue {{${name}}} : ni déclarée, ni capturée par un pas précédent, ni secret du projet ; ${literalBraces}.`);
        if (!unknown.includes(name)) unknown.push(name);
      }
      for (const name of Object.keys(e.capture ?? {})) known.add(name);
    }
  }
  const variables = { ...declared, ...Object.fromEntries(unknown.map((n) => [n, { kind: 'unique' as const, prefix: prefixOf(n) }])) };
  return {
    ok: faults.length === 0,
    ...(steps ? { steps } : {}),
    faults,
    ...(unknown.length
      ? { declare: { vars: `--vars '${JSON.stringify(variables)}'`, variables, note: 'Déclaration à passer si ces variables sont des valeurs uniques du parcours ; sinon capturez-les dans un pas précédent.' } }
      : {}),
  };
}

/** Refus lisible de tous les défauts d'un contrôle, avec la déclaration à ajouter. */
export function checkRefusal(checked: Awaited<ReturnType<typeof hurlCheck>>): string {
  return [`Texte Hurl refusé, aucun pas joué (${checked.faults.length} défaut${checked.faults.length > 1 ? 's' : ''}) :`, ...checked.faults.map((f) => `- ${f}`), ...(checked.declare ? [`Variables uniques à déclarer : ${checked.declare.vars} (MCP : variables).`] : [])].join('\n');
}
