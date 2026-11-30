import fs from 'node:fs';
import type { Contract } from './config.ts';

/**
 * Adresse d'un fichier des comptes réduite à son origine et à son chemin : identifiants, chaîne de requête et fragment
 * retirés, masked vrai quand l'adresse en portait ; adresse null quand elle est illisible.
 */
export function reducedAddress(raw: unknown): { address: string | null; masked: boolean } {
  if (typeof raw !== 'string' || !raw.trim()) return { address: null, masked: false };
  const text = raw.trim();
  if (/[\s\u0000-\u001f\\]/.test(text)) return { address: null, masked: true };
  const cut = text.search(/[?#]/);
  const masked = cut >= 0;
  const head = masked ? text.slice(0, cut) : text;
  const absolute = /^([a-z][a-z0-9+.-]*:)?\/\/([^/]*)(.*)$/i.exec(head);
  if (absolute) {
    const [, scheme = '', authority, rest] = absolute;
    const at = authority.lastIndexOf('@');
    const host = at >= 0 ? authority.slice(at + 1) : authority;
    if (!host || (scheme && !/^https?:$/i.test(scheme))) return { address: null, masked: true };
    return { address: `${scheme}//${host}${rest}`, masked: masked || at >= 0 };
  }
  if (/[:@]/.test(head)) return { address: null, masked: true };
  return { address: head, masked };
}

export type AccountView = {
  name: string;
  method: 'oauth' | 'token' | 'hurl' | 'browser' | 'anonyme' | null;
  label: string | null;
  address: string | null;
  masked: boolean;
  session: { at: string; renewed: boolean; kept: boolean } | null;
};

/**
 * Façon de connexion d'un compte, lue dans le fichier des comptes du projet sans valeur secrète : la façon, le grant
 * OAuth, l'en-tête d'un jeton fixe, le fichier Hurl, l'adresse réduite de l'émetteur, du point de jeton ou du premier goto.
 * Le fichier des secrets n'est pas lu ; jeton, client, secret, identifiants et valeurs des actions ne sont pas retenus.
 */
export function accountView(contract: Pick<Contract, 'accounts'>, name: string): AccountView {
  const view: AccountView = { name, method: null, label: null, address: null, masked: false, session: null };
  let spec: any;
  try {
    spec = contract.accounts ? JSON.parse(fs.readFileSync(contract.accounts, 'utf8'))?.[name] : undefined;
  } catch {
    return view;
  }
  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) return view;
  const take = (raw: unknown) => {
    const r = reducedAddress(raw);
    view.address = r.address;
    view.masked = r.masked;
  };
  if (spec.oauth && typeof spec.oauth === 'object') {
    view.method = 'oauth';
    view.label = `OAuth 2, ${typeof spec.oauth.grant === 'string' ? spec.oauth.grant : 'grant inconnu'}`;
    take(spec.oauth.issuer ?? spec.oauth.token);
  } else if ('token' in spec) {
    view.method = 'token';
    view.label = `jeton fixe, en-tête ${typeof spec.header === 'string' && /^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/.test(spec.header) ? spec.header : 'Authorization'}`;
  } else if (typeof spec.hurl === 'string') {
    view.method = 'hurl';
    view.label = `suite Hurl ${/^[A-Za-z0-9._\/-]+\.hurl$/.test(spec.hurl) ? spec.hurl : ''}`.trim();
  } else if (Array.isArray(spec.browser)) {
    view.method = 'browser';
    view.label = 'connexion de navigateur';
    take(spec.browser.find((a: any) => a && typeof a.goto === 'string')?.goto);
  } else {
    view.method = 'anonyme';
    view.label = 'anonyme';
  }
  return view;
}

/** Façon de connexion d'un compte, sans la session : ce que porte une proposition sous compte. */
export type AccountLogin = Pick<AccountView, 'method' | 'label' | 'address' | 'masked'>;

/** Façon de connexion d'un compte d'un projet ; null sans contrat lisible. */
export function accountLogin(contract: Pick<Contract, 'accounts'> | null | undefined, name: string): AccountLogin | null {
  if (!contract) return null;
  const { method, label, address, masked } = accountView(contract, name);
  return { method, label, address, masked };
}

/** Ligne d'un compte : « lecteur, OAuth 2, password, http://127.0.0.1:4462 », « paramètres masqués » quand l'adresse en portait. */
export function accountLine(name: string, login: AccountLogin | null | undefined): string {
  if (!login) return name;
  const address = login.address ?? (login.masked ? 'adresse masquée' : null);
  return [name, login.label, address, login.address && login.masked ? 'paramètres masqués' : null].filter(Boolean).join(', ');
}
