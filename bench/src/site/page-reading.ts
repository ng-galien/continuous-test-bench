import type { LinkSeen, PageTags } from './audit-model.ts';

/** Lectures dans la page : balises essentielles et liens. Chaque fonction s'exécute seule dans la page. */

export function readTags(): PageTags {
  const attribute = (selector: string, name: string) => document.querySelector(selector)?.getAttribute(name)?.trim() || null;
  const typesOf = (value: unknown): string[] => {
    if (Array.isArray(value)) return value.flatMap(typesOf);
    if (typeof value !== 'object' || value === null) return [];
    const { '@type': type, '@graph': graph } = value as { '@type'?: unknown; '@graph'?: unknown };
    return [...(type === undefined ? [] : [String(type)]), ...typesOf(graph)];
  };
  const structured = (script: Element) => {
    try {
      return typesOf(JSON.parse(script.textContent ?? '')).map((type) => ({ type }));
    } catch (error) {
      return [{ type: '', error: String(error) }];
    }
  };
  const foreign = [...document.querySelectorAll('script[src], link[rel~="stylesheet"][href]')].filter((element) => {
    const url = new URL(element.getAttribute('src') ?? element.getAttribute('href') ?? '', document.baseURI);
    return url.origin !== location.origin && !element.hasAttribute('integrity');
  });
  return {
    title: document.title.trim(),
    description: attribute('meta[name="description"]', 'content'),
    lang: document.documentElement.lang || null,
    viewport: attribute('meta[name="viewport"]', 'content'),
    canonical: attribute('link[rel="canonical"]', 'href'),
    robots: attribute('meta[name="robots"]', 'content'),
    charset: document.characterSet,
    social: Object.fromEntries([...document.querySelectorAll('meta[property^="og:"], meta[name^="twitter:"]')].map((meta) => [meta.getAttribute('property') ?? meta.getAttribute('name') ?? '', meta.getAttribute('content') ?? ''])),
    icons: [...document.querySelectorAll('link[rel~="icon"], link[rel="apple-touch-icon"], link[rel="manifest"]')].map((link) => new URL(link.getAttribute('href') ?? '', document.baseURI).href),
    headings: [...document.querySelectorAll('h1, h2, h3, h4, h5, h6')].filter((heading) => heading.checkVisibility()).map((heading) => ({ level: Number(heading.tagName.slice(1)), text: (heading.textContent ?? '').trim().replace(/\s+/g, ' ').slice(0, 120) })),
    structuredData: [...document.querySelectorAll('script[type="application/ld+json"]')].flatMap(structured),
    unpinned: foreign.map((element) => element.getAttribute('src') ?? element.getAttribute('href') ?? ''),
    insecureForms: [...document.forms].map((form) => form.action).filter((action) => action.startsWith('http:')),
  };
}

export function readLinks(): LinkSeen[] {
  return [...document.querySelectorAll<HTMLAnchorElement>('a[href], area[href]')].map((link) => {
    const url = new URL(link.href, document.baseURI);
    const inPage = url.origin === location.origin && url.pathname === location.pathname && url.hash.length > 1;
    const lost = inPage && !document.getElementById(decodeURIComponent(url.hash.slice(1))) && !document.getElementsByName(decodeURIComponent(url.hash.slice(1))).length;
    return { href: url.href, text: (link.getAttribute('aria-label') ?? link.textContent ?? '').trim().replace(/\s+/g, ' ').slice(0, 120), ...(lost ? { fragmentMissing: true as const } : {}) };
  });
}

export const readStorage = (): string[] => [...Object.keys(localStorage).map((key) => `localStorage ${key}`), ...Object.keys(sessionStorage).map((key) => `sessionStorage ${key}`)];
