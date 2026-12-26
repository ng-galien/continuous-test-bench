import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { loadRules, type Contract } from '../src/config.ts';
import { auditSite } from '../src/site/audit.ts';
import type { SiteAudit } from '../src/site/audit-model.ts';
import { isSite } from '../src/site/guard.ts';
import type { ChecksReading } from '../src/site/checks/model.ts';
import { awaitsOtherReviewer, decide, pendingReason } from '../src/review.ts';
import { initProject } from '../src/settings/init.ts';
import { failureVerdict, statusVerdict } from '../src/site/links.ts';
import { siteHtml } from '../src/site/report-html.ts';
import { siteReport, siteSummary, siteText } from '../src/site/report.ts';
import { readerHtml } from '../src/site/reader/report.ts';
import { reread, type SiteJourney, type SiteStep } from '../src/site/runs.ts';

/** Site d'essai : une page à défauts connus, une page juste, un lien mort et un flux qui ne se ferme jamais. */
const faulty = `<!doctype html><html><head><title>Accueil</title><link rel="stylesheet" href="/absent.css"></head><body>
<h1>Accueil</h1><img src="/point.png"><a href="/fiche">Fiche</a><a href="/perdue">Perdue</a><button>Ouvrir</button><button>Partager</button>
<script>new EventSource('/flux'); console.error('panne d’essai');</script></body></html>`;
const sound = '<!doctype html><html lang="fr"><head><title>Fiche</title><meta name="viewport" content="width=device-width"></head><body><main><h1>Fiche</h1><a href="/">Accueil</a></main></body></html>';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctb-site-'));
let server: http.Server;
let origin = '';
let audit: SiteAudit;
const received: string[] = [];
const none = { ratio: 0, absolute: 0 };

before(async () => {
  fs.mkdirSync(path.join(dir, 'bench'));
  fs.writeFileSync(path.join(dir, 'bench/rules.json'), JSON.stringify({ version: 1, volatile: [], budgets: { requests: none, latencyMs: none, pageHeight: none } }));
  server = http.createServer((req, res) => {
    received.push(`${req.method} ${req.url}`);
    if (req.url === '/robots.txt') return res.end('User-agent: *\nDisallow:\n');
    if (req.url === '/sitemap.xml') return res.end(`<urlset><url><loc>${origin}/</loc></url></urlset>`);
    if (req.url === '/flux') return void res.writeHead(200, { 'content-type': 'text/event-stream' }).write(': ouvert\n\n');
    const body = req.url === '/' ? faulty : req.url === '/fiche' ? sound : null;
    res.writeHead(body ? 200 : 404, { 'content-type': 'text/html; charset=utf-8', ...(body ? { 'set-cookie': 'suivi=1' } : {}) });
    res.end(body ?? 'absent');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  origin = `http://127.0.0.1:${address.port}`;
  const contract = contractOf();
  assert.ok(isSite(contract));
  audit = await auditSite(contract, { userLinks: new Map(), sheet: null, progress: () => {} });
});

after(() => {
  fs.rmSync(dir, { recursive: true });
  server.closeAllConnections();
  server.close();
});

const contractOf = (): Contract => ({ name: 'essai', dir, file: 'bench/contract.json', baseUrl: origin, health: '/robots.txt', coverage: {}, sources: [], site: { pageDelayMs: 1000, controls: [{ name: 'Partage', pattern: '^Partager$', leftOut: 'ouvre une application du visiteur' }] }, rules: path.join(dir, 'bench/rules.json'), invariants: '' });

const stepOf = (ordinal: number, path: string, action: SiteStep['action'], aria: string[]): SiteStep => ({ ordinal, label: `pas ${ordinal}`, action, outcome: 'done', error: null, measures: { url: origin + path, aria, network: [], console: [] } as never, breaches: [], deviations: [], tolerated: [], warnings: [], defects: [], screen: null });
const journey = (): SiteJourney => ({
  name: 'ouvrir', title: 'Ouvrir la fiche', nature: 'nominal', intent: 'Pour lire, le visiteur ouvre la fiche', run: 1, outcome: 'clean', error: null, at: new Date(0).toISOString(), history: ['clean'],
  steps: [stepOf(1, '/', { goto: '/' } as never, ['- button "Ouvrir"', '- button "Partager"']), stepOf(2, '/', { click: { role: 'button', name: 'Ouvrir' } } as never, ['- button "Ouvrir"', '- button "Partager"'])],
});

function built() {
  const contract = contractOf();
  assert.ok(isSite(contract));
  return siteReport({ contract, rules: loadRules(contract), display: null }, audit, [journey()]);
}

test('le relevé suit le plan du site puis les liens internes, par lectures seules, malgré un flux ouvert', () => {
  assert.deepEqual(audit.skipped, [{ path: '/perdue', reason: 'réponse 404 ; le lien qui y mène est dit mort' }]);
  assert.deepEqual(audit.pages.map((page) => page.path), ['/', '/fiche']);
  assert.ok(received.every((line) => /^(GET|HEAD) /.test(line)), received.join('\n'));
  assert.equal(audit.links.find((link) => link.url === `${origin}/perdue`)?.verdict, 'dead');
  assert.equal(audit.links.find((link) => link.url === `${origin}/fiche`)?.verdict, 'ok');
});

test('chaque famille de défauts du site d’essai est au rapport', () => {
  const { findings } = built();
  const has = (family: string, text: RegExp) => assert.ok(findings.some((finding) => finding.family === family && text.test(finding.title)), `${family} ${text} : ${findings.map((finding) => finding.title).join('\n')}`);
  has('Ressources', /statut 404.*absent\.css/);
  has('Console', /panne d’essai/);
  has('Accessibilité', /image-alt/);
  has('Liens', /Lien mort.*perdue/);
  has('Référencement', /Langue de la page absente/);
  has('Sécurité passive', /content-security-policy/);
  has('Vie privée', /suivi/);
  has('Couverture', /aucun parcours ne visite/);
});

test('la couverture nomme les pages manquantes et le motif des commandes laissées de côté', () => {
  const { coverage } = built();
  assert.deepEqual(coverage.pages.missing.map((page) => page.label), ['/fiche']);
  assert.ok(coverage.controls.covered.some((control) => control.label.includes('Ouvrir')));
  assert.match(coverage.controls.leftOut[0]?.detail ?? '', /application du visiteur/);
});

test('page HTML autonome et résumé en texte portent tous les constats', () => {
  const report = built();
  const html = siteHtml(report, new Map());
  const text = siteText(report);
  assert.doesNotMatch(html, /<script|<link|src="http/);
  for (const finding of report.findings) assert.ok(text.includes(finding.title), finding.title);
  assert.equal(html.match(/<article class="(bloquant|majeur|mineur)"/g)?.length, report.findings.length);
  assert.deepEqual(siteSummary(report).journeys, { total: 1, clean: 1 });
  assert.match(text, /Non couvert/);
});

test('rapport du lecteur : autonome, chaque défaut avec sa mesure, chaque capture une seule fois', () => {
  const claim = { theme: 'Stock', where: 'Écran <stock>', seen: 'vu', why: 'raison', expected: 'attendu' };
  const size = { width: 390, height: 844, touch: true };
  const reading = { value: 2, note: 'relevé', size, scene: 'stock', held: false, shot: 0, box: { x: 10, y: 10, w: 50, h: 20 } };
  const checks: ChecksReading = {
    at: new Date(0).toISOString(),
    shots: [{ jpeg: 'QUJD', width: 390, height: 844 }, { jpeg: 'REVG', width: 390, height: 844 }],
    results: [
      { ...claim, id: 'P1-1', priority: 1, title: 'Nombre faux', limit: { max: 1 }, unit: 'm', verdict: 'en défaut', readings: [reading], reason: '' },
      { ...claim, id: 'P2-1', priority: 2, title: 'Texte pâle', expected: 'Texte lisible', limit: { min: 1 }, verdict: 'tenu', readings: [{ ...reading, held: true, shot: 1, note: 'relevé juste' }], reason: '' },
      { ...claim, id: 'P3-1', priority: 3, title: 'Jamais lu', limit: { min: 1 }, verdict: 'non mesuré', readings: [], reason: 'scène perdue' },
    ],
    manual: [{ ...claim, id: 'P3-2', priority: 3, title: 'Affaire de goût', reason: 'demande une personne' }],
  };
  const report = built();
  const html = readerHtml({
    report,
    images: new Map(),
    checks,
    story: { site: 'Essai', verdict: ['Bon.'], method: [], strengths: [], visits: [], visitsNote: '', elsewhere: [], proposals: [], unverified: ['Le paiement'] },
  });
  assert.doesNotMatch(html, /<link|src="http|Écran <stock>/);
  assert.doesNotMatch(html, /\b(mer|marée|météo)\b/i, 'aucun mot du métier d’un site');
  for (const image of ['QUJD', 'REVG']) assert.equal(html.split(image).length, 2, 'défaut et contrôle tenu gardent leur capture');
  assert.match(html, /id="d-p1-1"[^]*Nombre faux[^]*au plus 1 m[^]*id="d-p3-2"[^]*demande une personne/);
  assert.match(html, /Texte lisible[^]*scène perdue/);
  assert.doesNotMatch(html, /id="d-p2-1"/);

  const measured = { ...report, audit: { ...report.audit, checks } };
  const plain = siteHtml(measured, new Map());
  assert.match(plain, /en défaut<[^]*QUJD[^]*tenu<[^]*relevé juste[^]*REVG[^]*non mesuré<[^]*scène perdue/);
  assert.match(siteText(measured), /1 tenu\(s\) sur 3[^]*\[tenu\] Texte pâle ; seuil : au moins 1 ; mesuré : 2 \(relevé juste\) à 390 × 844/);
});

test('verdict d’un lien : absent, refusé à la vérification, hôte inexistant, délai', () => {
  assert.equal(statusVerdict(204).verdict, 'ok');
  assert.equal(statusVerdict(410).verdict, 'dead');
  assert.equal(statusVerdict(403).verdict, 'unsure');
  assert.equal(failureVerdict(new Error('x', { cause: Object.assign(new Error(), { code: 'ENOTFOUND' }) })).verdict, 'dead');
  assert.equal(failureVerdict(new DOMException('', 'TimeoutError')).verdict, 'unsure');
});

test('référence d’un site aux écrans en défaut : validée par un autre que son proposant', async () => {
  const contract = { version: 1, name: 'essai', baseUrl: origin, health: '/robots.txt', site: {}, coverage: {}, sources: [], rules: 'bench/rules.json', invariants: 'bench/invariants.json' };
  fs.writeFileSync(path.join(dir, 'bench/contract.json'), JSON.stringify(contract));
  fs.writeFileSync(path.join(dir, 'bench/invariants.json'), JSON.stringify({ version: 1, consoleErrors: { max: 0 }, failedRequests: { minStatus: 400 }, requestsPerStep: { max: 500 }, latencyPerStepMs: { max: 30000 } }));
  const query = async (sql: string) => {
    if (sql.includes('x.proposed_by')) return { rows: [{ dir, proposed_by: 'auteur' }] };
    if (sql.startsWith('select * from proposal')) return { rows: [{ id: 1, status: 'pending', kind: 'reference', capture_id: 5, project_id: 1, definition: { name: 'ouvrir', title: 'Ouvrir', actions: [] } }] };
    if (sql.includes("coalesce(d->>'rule'")) return { rows: [{ rule: 'text-size', n: 3, steps: [1] }] };
    return { rows: sql.startsWith('insert into validation') ? [{ id: 1 }] : [] };
  };
  const pool = { query, connect: async () => ({ query, release: () => {} }) } as never;
  const pending = await pendingReason(pool, 1, 5);
  assert.equal(pending.hold, 'validation');
  assert.match(pending.reason, /3 défauts d'affichage du site.*autre que auteur/);
  await assert.rejects(decide(pool, 1, 'validated', 'auteur', 'vu'), /autre que son proposant/);
  await assert.rejects(decide(pool, 1, 'validated', 'relecteur', 'vu'), (error: Error) => !/autre que son proposant/.test(error.message));
});

test('référence HTTP d’un site : validée par un autre que son proposant ; ailleurs, ou au navigateur sans défaut, rien ne l’attend', async () => {
  const [site, app] = [path.join(dir, 'site-http'), path.join(dir, 'appli')];
  initProject(site, { url: 'https://site.test/' });
  initProject(app, { port: 4999 });
  const http = [{ alias: 'Lire la fiche', request: { method: 'GET', path: '/fiche' } }];
  const poolOf = (actions: unknown[], project = site) => {
    const query = async (sql: string) => {
      if (sql.includes('x.proposed_by')) return { rows: [{ dir: project, proposed_by: 'auteur', actions }] };
      if (sql.startsWith('select * from proposal')) return { rows: [{ id: 1, status: 'pending', kind: 'reference', capture_id: 5, project_id: 1, definition: { name: 'lire', title: 'Lire', actions } }] };
      return { rows: sql.startsWith('insert into validation') ? [{ id: 1 }] : [] };
    };
    return { query, connect: async () => ({ query, release: () => {} }) } as never;
  };
  const pending = await pendingReason(poolOf(http), 1, 5);
  assert.deepEqual([pending.hold, pending.reason], ['validation', 'parcours HTTP du site ; un autre que auteur valide après lecture des échanges']);
  assert.equal(await awaitsOtherReviewer(poolOf(http), 5), true);
  assert.equal(await awaitsOtherReviewer(poolOf([{ goto: '/' }]), 5), false);
  await assert.rejects(decide(poolOf(http), 1, 'validated', 'auteur', 'vu'), /parcours HTTP du site : la référence se valide par un autre que son proposant/);
  await assert.rejects(decide(poolOf(http), 1, 'validated', 'relecteur', 'vu'), (error: Error) => !/autre que son proposant/.test(error.message));
  assert.equal(await awaitsOtherReviewer(poolOf(http, app), 5), false);
});

test('exécution recomparée : la règle écrite depuis vaut, l’écart réel et l’invariant restent', () => {
  const taken = (aria: string[]) => [{ ordinal: 1, measures: { url: '/', aria, text: [], network: [], console: [], pageHeight: 1, durationMs: 1 }, variables: {} }];
  const step = { ...stepOf(1, '/', { goto: '/' } as never, []), deviations: [{ measure: 'aria', class: 'strict', kind: 'changed', reference: 'total 11', observed: 'total 10' }] };
  const played: SiteJourney = { ...journey(), outcome: 'deviations', steps: [step] };
  const rules = { ...loadRules(contractOf()), volatile: [{ name: 'total', pattern: 'total \\d+', measures: ['aria'] }] };
  const calm = reread(played, taken(['- text: total 11']), taken(['- text: total 10']), rules);
  assert.deepEqual([calm.outcome, calm.reread, calm.steps[0]?.deviations.length], ['clean', true, 0]);
  assert.equal(reread(played, taken(['- text: Lundi']), taken(['- text: Mardi']), rules).outcome, 'deviations');
  const broken = { ...played, steps: [{ ...step, deviations: [...step.deviations, { measure: 'console', class: 'invariant', kind: 'console', reference: 'aucune erreur', observed: ['panne'] }] }] };
  assert.equal(reread(broken, taken(['- text: total 11']), taken(['- text: total 10']), rules).outcome, 'deviations');
});
