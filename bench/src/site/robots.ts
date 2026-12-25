/** Lecture de robots.txt (RFC 9309) : ce que le site ouvre à tout visiteur, et ses plans de site. */

type Rule = { allow: boolean; path: string };
export type Robots = { rules: Rule[]; sitemaps: string[] };

export const openRobots: Robots = { rules: [], sitemaps: [] };
/** Consignes illisibles (erreur du serveur) : rien n'est ouvert, comme le veut la norme. */
export const closedRobots: Robots = { rules: [{ allow: false, path: '/' }], sitemaps: [] };

type Group = { agents: string[]; rules: Rule[] };

/** Consignes données à tous (`User-agent: *`) : le banc ne se nomme pas d'un nom de robot. */
export function parseRobots(text: string): Robots {
  const groups: Group[] = [];
  const sitemaps: string[] = [];
  let open = false;
  for (const raw of text.split(/\r?\n/)) {
    const field = /^\s*([A-Za-z-]+)\s*:\s*(.*)$/.exec(raw.replace(/#.*$/, ''));
    if (!field) continue;
    const name = (field[1] ?? '').toLowerCase();
    const value = (field[2] ?? '').trim();
    if (name === 'sitemap') sitemaps.push(value);
    else if (name === 'user-agent') {
      if (open) groups.at(-1)?.agents.push(value);
      else groups.push({ agents: [value], rules: [] });
      open = true;
    } else if (name === 'allow' || name === 'disallow') {
      open = false;
      if (value) groups.at(-1)?.rules.push({ allow: name === 'allow', path: value });
    }
  }
  return { rules: groups.filter((group) => group.agents.includes('*')).flatMap((group) => group.rules), sitemaps };
}

const matcher = (path: string): RegExp => {
  const end = path.endsWith('$');
  const body = (end ? path.slice(0, -1) : path).split('*').map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*');
  return new RegExp(`^${body}${end ? '$' : ''}`);
};

/** Vrai quand les consignes ouvrent ce chemin : la règle la plus longue l'emporte, l'ouverture à longueur égale. */
export function allowsPath(robots: Robots, path: string): boolean {
  const applied = robots.rules.filter((rule) => matcher(rule.path).test(path)).sort((a, b) => b.path.length - a.path.length || Number(b.allow) - Number(a.allow));
  return applied[0]?.allow ?? true;
}
