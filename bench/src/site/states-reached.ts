/** États d'une page que l'arbre d'accessibilité nomme : fenêtres, titres, onglet choisi, commandes enfoncées. */

const line = /^\s*- '?(dialog|heading|tab|button|option)(?: "((?:[^"\\]|\\.)*)")?(.*)$/;

/** Nom d'un état ou d'une commande sans ce qui varie : tout nombre compte pour un même nombre. */
export const steady = (name: string): string => name.replace(/\d+(?:[.,:]\d+)*/g, 'N').replace(/\s+/g, ' ').trim();

export function statesOf(path: string, aria: readonly string[]): string[] {
  const pathname = path.split(/[?#]/)[0] ?? path;
  const states = aria.flatMap((text) => {
    const [, role, name = '', attributes = ''] = line.exec(text) ?? [];
    if (!role || !name) return [];
    if (role === 'dialog') return [`fenêtre « ${steady(name)} »`];
    if (role === 'heading') return /\[level=[12]\]/.test(attributes) ? [`titre « ${steady(name)} »`] : [];
    if (attributes.includes('[selected]')) return [`${role === 'tab' ? 'onglet' : 'choix'} « ${steady(name)} »`];
    return attributes.includes('[pressed]') ? [`commande active « ${steady(name)} »`] : [];
  });
  return [...new Set([pathname, ...states.map((state) => `${pathname} · ${state}`)])];
}
