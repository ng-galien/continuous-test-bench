import type { ChecksReading } from './checks/model.ts';
import type { ShownFinding } from './display-reading.ts';
import type { Vitals } from './vitals.ts';

/** Relevé d'un site externe, page par page : ce que `ctb site audit` range dans le projet et que le rapport lit. */

export type RequestSeen = { url: string; method: string; type: string; status: number; bytes: number; failure?: string; living?: string };

export type PageTags = {
  title: string;
  description: string | null;
  lang: string | null;
  viewport: string | null;
  canonical: string | null;
  robots: string | null;
  charset: string | null;
  social: Record<string, string>;
  icons: string[];
  headings: { level: number; text: string }[];
  structuredData: { type: string; error?: string }[];
  /** Scripts et styles d'un autre hôte sans empreinte `integrity`. */
  unpinned: string[];
  insecureForms: string[];
};

export type LinkSeen = { href: string; text: string; fragmentMissing?: true };
export type CookieSeen = { name: string; domain: string; secure: boolean; httpOnly: boolean; sameSite: string; session: boolean };

export type AccessibilityNode = { target: string; html: string; failure: string };
export type AccessibilityIssue = { id: string; impact: string; help: string; helpUrl: string; tags: string[]; nodes: AccessibilityNode[] };
export type Accessibility = { engine: string; passes: number; violations: AccessibilityIssue[]; undecided: AccessibilityIssue[] };

export type DisplayReading = { widths: { width: number; height: number; touch: boolean }[]; findings: ShownFinding[]; images: { width: number; imageWidth: number; imageHeight: number; jpeg: string }[]; error?: string };

export type PageAudit = {
  path: string;
  listed: boolean;
  finalUrl: string;
  status: number;
  title: string;
  headers: Record<string, string>;
  tags: PageTags;
  links: LinkSeen[];
  controls: { role: string; name: string }[];
  states: string[];
  cookies: CookieSeen[];
  storage: string[];
  console: string[];
  requests: RequestSeen[];
  vitals: { desktop: Vitals | null; phone: Vitals | null };
  accessibility: Accessibility;
  display: DisplayReading;
  refused: string[];
};

export const linkVerdicts = ['ok', 'dead', 'unsure', 'unchecked'] as const;
export type LinkVerdict = (typeof linkVerdicts)[number];
export type LinkAudit = { url: string; from: string[]; status: number; verdict: LinkVerdict; note: string; redirect?: string };

export type SiteAudit = {
  format: 'ctb-site-audit/1';
  project: string;
  origin: string;
  at: string;
  finishedAt: string;
  browser: string;
  userAgent: string;
  sitemap: { url: string; pages: string[] } | null;
  pages: PageAudit[];
  skipped: { path: string; reason: string; failed?: true }[];
  links: LinkAudit[];
  checks?: ChecksReading;
};
