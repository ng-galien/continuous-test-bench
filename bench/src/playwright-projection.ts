import fs from 'node:fs';
import path from 'node:path';
import type pg from 'pg';
import { loadAccounts } from './accounts.ts';
import { callInPage, type BrowserAction } from './browser.ts';
import type { StateCall } from './settings/states.ts';
import { BenchError, validateAction, type JourneyDefinition } from './common.ts';
import { isBlobRequest, mask, type Measures, type Variables } from './compare.ts';
import { initScriptsOf, loadRules, stateCalls, type Contract } from './config.ts';
import { loadSecrets, requestBody } from './http.ts';
import { parseHurl, toHurl, type HurlEntry } from './hurl.ts';
import { summaryRole } from './targets.ts';
import { readUploads, uploadDirOf, type UploadPayload } from './upload.ts';

export function playwrightRuntime(): string {
  return fs.readFileSync(new URL('../bin/browser-projection-runtime.ts', import.meta.url), 'utf8');
}

type RecordedStep = { ordinal: number; action: BrowserAction; measures: Measures };
type Capture = { variables: Variables; spec: JourneyDefinition['variables']; account: string | null; restore: number | null };

/** Écriture d'un secret au banc : {{ nom }}, espaces admis. */
export const secretPattern = /\{\{\s*([A-Za-z0-9_]+)\s*\}\}/g;

/** Fichiers déposés par un pas projeté : leur contenu est écrit dans la spécification, qui ne dépend pas du dossier bench/. */
export const projectedUploadMaxBytes = 2 * 1024 * 1024;

const filesSource = (files: UploadPayload[]) =>
  '[' + files.map((f) => '{ name: ' + JSON.stringify(f.name) + ', mimeType: ' + JSON.stringify(f.mimeType) + ', buffer: Buffer.from(' + JSON.stringify(f.buffer.toString('base64')) + ", 'base64') }").join(', ') + ']';

type Unprojected = Extract<BrowserAction, { viewport: unknown } | { pointer: unknown } | { wheel: unknown } | { scroll: unknown } | { double: unknown } | { date: unknown }>;
const unprojectedText = 'Format d’écran, geste au pointeur, molette, défilement, titre dépliable, réponse doublée ou date non projetés';

/** Pas que le banc joue et que les tests générés ne savent pas jouer. */
function isUnprojected(action: BrowserAction): action is Unprojected {
  if (['viewport', 'pointer', 'wheel', 'scroll', 'double', 'date'].some((key) => key in action)) return true;
  return ('click' in action && action.click.role === summaryRole) || ('hover' in action && action.hover.role === summaryRole) || ('hold' in action && action.hold.role === summaryRole);
}

/** Source d'un geste ; `resolver` est `value` pour un pas du parcours, `secret` pour la connexion ; `uploads` : fichiers lus d'un pas upload. */
export function sourceOfAction(action: BrowserAction, baseUrl: string, resolver: 'value' | 'secret', uploads: UploadPayload[] = [], calls: StateCall[] = []) {
  if (isUnprojected(action)) throw new Error(unprojectedText);
  const value = (input: string) => 'runner.' + resolver + '(' + JSON.stringify(input) + ')';
  // Comme au banc : la cible est cherchée dans la page et ses cadres, ou dans le cadre désigné.
  const found = (locator: string, frame: string | number | undefined) =>
    'runner.inFrames(page, (root) => root.' + locator + (frame === undefined ? '' : ', ' + JSON.stringify(frame)) + ')';
  // Choix parmi plusieurs cibles de même nom : conteneur nommé, puis rang.
  type Pick = { within?: { role: string; name: string }; nth?: number };
  const scoped = (p: Pick, locator: string) => (p.within ? 'getByRole(' + JSON.stringify(p.within.role) + ', { name: ' + value(p.within.name) + ', exact: true }).' : '') + locator;
  const ranked = (p: Pick) => (p.nth ? '.then((target) => target.nth(' + (p.nth - 1) + '))' : '');
  const field = (label: string, frame: string | number | undefined, p: Pick = {}) => found(scoped(p, 'getByLabel(' + value(label) + ', { exact: true })'), frame) + ranked(p);
  if ('goto' in action) return 'page.goto(' + JSON.stringify(baseUrl) + ' + ' + value(action.goto) + ')';
  if ('click' in action) return found(scoped(action.click, 'getByRole(' + JSON.stringify(action.click.role) + ', { name: ' + value(action.click.name) + ', exact: true })'), action.click.frame) + ranked(action.click) + '.then((target) => target.click())';
  if ('hover' in action) return found(scoped(action.hover, 'getByRole(' + JSON.stringify(action.hover.role) + ', { name: ' + value(action.hover.name) + ', exact: true })'), action.hover.frame) + ranked(action.hover) + '.then((target) => target.hover())';
  if ('fill' in action) return field(action.fill.label, action.fill.frame, action.fill) + '.then((target) => target.fill(' + value(action.fill.value) + '))';
  if ('select' in action) return field(action.select.label, action.select.frame, action.select) + '.then((target) => target.selectOption({ label: ' + value(action.select.option) + ' }))';
  if ('hold' in action) return found(scoped(action.hold, 'getByRole(' + JSON.stringify(action.hold.role) + ', { name: ' + value(action.hold.name) + ', exact: true })'), action.hold.frame) + ranked(action.hold) + '.then((target) => runner.hold(page, target, ' + action.hold.ms + '))';
  if ('reload' in action) return 'page.reload()';
  if ('back' in action) return "page.goBack({ waitUntil: 'commit' })";
  if ('forward' in action) return "page.goForward({ waitUntil: 'commit' })";
  if ('state' in action) return 'page.evaluate(' + callInPage.toString() + ', ' + JSON.stringify(calls) + ')';
  if ('revisit' in action) return 'page.goto(runner.visited(' + action.revisit + '))';
  if ('upload' in action) {
    // Comme au banc : champ de fichier désigné par son étiquette, ou bouton qui ouvre le sélecteur de fichiers.
    const u = action.upload;
    if (u.label !== undefined) return found('getByLabel(' + value(u.label) + ', { exact: true })', u.frame) + '.then((target) => target.setInputFiles(' + filesSource(uploads) + '))';
    return found('getByRole(' + JSON.stringify(u.role ?? '') + ', { name: ' + value(u.name ?? '') + ', exact: true })', u.frame) +
      ".then(async (target) => { const chooser = page.waitForEvent('filechooser'); await target.click(); await (await chooser).setFiles(" + filesSource(uploads) + '); })';
  }
  if ('wait' in action) {
    // Attente bornée : chaque critère attendu à part, tous ensemble, au plus maxMs.
    const w = action.wait;
    const timeout = w.maxMs ?? 10000;
    const target = (t: NonNullable<typeof w.visible>) => 'text' in t ? 'page.getByText(' + value(t.text) + ')' : 'page.getByRole(' + JSON.stringify(t.role) + ', { name: ' + value(t.name) + ', exact: true })';
    const waits = [
      ...(w.request ? ['page.waitForResponse((r) => r.request().method() === ' + JSON.stringify(w.request.method.toUpperCase()) + ' && new URL(r.url()).pathname === ' + value(w.request.path) + (w.request.status ? ' && r.status() === ' + w.request.status : '') + ', { timeout: ' + timeout + ' })'] : []),
      ...(w.visible ? [target(w.visible) + ".first().waitFor({ state: 'visible', timeout: " + timeout + ' })'] : []),
      ...(w.gone ? [target(w.gone) + ".first().waitFor({ state: 'hidden', timeout: " + timeout + ' })'] : []),
    ];
    return 'Promise.all([' + waits.join(', ') + '])';
  }
  return action.press.label ? field(action.press.label, action.press.frame) + '.then((target) => target.press(' + value(action.press.key) + '))' : 'page.keyboard.press(' + value(action.press.key) + ')';
}

export async function projectBrowser(
  db: pg.PoolClient,
  ref: { name: string; reference: number },
  contract: Contract,
) {
  const { rows: [capture] } = await db.query<Capture>(`
    select c.variables, j.definition->'variables' as spec, j.account, (j.definition->>'restore')::int as restore
    from reference r join capture c on c.id = r.capture_id join journey j on j.id = r.journey_id
    where r.id = $1
  `, [ref.reference]);
  const { rows: steps } = await db.query<RecordedStep>(`
    select s.ordinal, s.action, s.measures from reference r
    join capture_step s on s.capture_id = r.capture_id
    where r.id = $1 and s.ordinal > 0 order by s.ordinal
  `, [ref.reference]);

  const fail = (reason: string) => { throw new BenchError('Projection Playwright refusée · ' + ref.name + ' · ' + reason); };
  if (!capture || !steps.length) fail('Référence sans enregistrement');
  const { spec, variables, account } = capture;
  const definition = account ? loadAccounts({ contract })[account] : undefined;
  if (account && (!definition || (!definition.browser && !definition.hurl && Object.keys(definition).length))) fail('Compte sans connexion navigateur');
  const login = definition?.browser ?? [];
  const rules = loadRules(contract);
  const normalized = (value: string, measure: string) => mask(value, measure, rules, variables).masked;
  const declared = loadSecrets(contract);
  const secrets = new Set<string>();
  function hurlSecret(input: string) {
    const text = toHurl(input);
    for (const [, name] of text.matchAll(secretPattern)) {
      if (!Object.hasOwn(declared, name)) fail('Secret non déclaré · ' + name);
      secrets.add(name);
    }
    return 'runner.secret(' + JSON.stringify(text) + ')';
  }
  function hurlLoginCommands(file: string) {
    const entries: HurlEntry[] = parseHurl(fs.readFileSync(path.join(contract.dir, file), 'utf8'), contract.baseUrl, true);
    return entries.map((entry) => {
      if (entry.capture && Object.keys(entry.capture).length) fail('Connexion Hurl avec capture non représentable');
      const urlExpr = /^https?:/.test(entry.request.path)
        ? hurlSecret(entry.request.path)
        : JSON.stringify(contract.baseUrl) + ' + ' + hurlSecret(entry.request.path);
      const headers: [string, string][] = Object.entries(entry.request.headers ?? {}).map(([key, value]) => [key, hurlSecret(value)]);
      const { body, type } = requestBody(entry.request);
      if (!entry.request.form && type && !headers.some(([key]) => key.toLowerCase() === 'content-type')) {
        headers.push(['content-type', JSON.stringify(type)]);
      }
      if (entry.request.cookies && Object.keys(entry.request.cookies).length) {
        const cookieExpr = Object.entries(entry.request.cookies)
          .map(([key, value]) => JSON.stringify(key + '=') + ' + ' + hurlSecret(value))
          .join(" + '; ' + ");
        const existing = headers.findIndex(([key]) => key.toLowerCase() === 'cookie');
        if (existing >= 0) headers[existing] = [headers[existing][0], headers[existing][1] + " + '; ' + " + cookieExpr];
        else headers.push(['cookie', cookieExpr]);
      }
      const opts: string[] = ['method: ' + JSON.stringify(entry.request.method), 'maxRedirects: 0'];
      if (headers.length) opts.push('headers: { ' + headers.map(([key, value]) => JSON.stringify(key) + ': ' + value).join(', ') + ' }');
      if (entry.request.form) {
        const form = Object.entries(entry.request.form).map(([key, value]) => JSON.stringify(key) + ': ' + hurlSecret(value));
        opts.push('form: { ' + form.join(', ') + ' }');
      } else if (body !== undefined) {
        opts.push('data: ' + hurlSecret(body));
      }
      const call = 'page.request.fetch(' + urlExpr + ', { ' + opts.join(', ') + ' })';
      if (entry.status !== undefined) {
        return '    if ((await ' + call + ').status() !== ' + entry.status + ") throw new Error('Connexion refusée');";
      }
      return '    await ' + call + ';';
    });
  }
  function loginSource(action: BrowserAction) {
    if (!validateAction(action)) fail('Geste navigateur inconnu');
    if ('revisit' in action) fail('Adresse d’un pas précédent indisponible');
    if ('upload' in action) fail('Dépôt de fichier non projeté');
    if ('state' in action) fail('État déclaré non projeté');
    for (const [, name] of JSON.stringify(action).matchAll(secretPattern)) {
      if (!Object.hasOwn(declared, name)) fail('Secret non déclaré · ' + name);
      secrets.add(name);
    }
    return sourceOfAction(action, contract.baseUrl, 'secret');
  }
  function stepSource(action: BrowserAction, priorSteps: number) {
    if (!validateAction(action)) fail('Geste navigateur inconnu');
    if (isUnprojected(action)) return fail(unprojectedText);
    if ('revisit' in action && action.revisit > priorSteps) fail('Adresse d’un pas précédent indisponible');
    for (const [, name] of JSON.stringify(action).matchAll(/\$\{(\w+)\}/g)) if (!Object.hasOwn(spec, name)) fail('Variable inconnue · ' + name);
    return sourceOfAction(action, contract.baseUrl, 'value', 'upload' in action ? uploadsOf(action.upload.files) : [], 'state' in action ? callsOf(action.state) : []);
  }
  function callsOf(name: string): StateCall[] {
    try {
      return stateCalls(contract, name);
    } catch (e) {
      return fail((e as Error).message);
    }
  }
  function uploadsOf(files: string[]): UploadPayload[] {
    let payloads: UploadPayload[] = [];
    try {
      payloads = readUploads(uploadDirOf(contract.dir), files);
    } catch (e) {
      fail('Dépôt de fichier · ' + (e as Error).message);
    }
    const size = payloads.reduce((n, f) => n + f.buffer.length, 0);
    if (size > projectedUploadMaxBytes) fail('Dépôt de fichier · ' + files.join(', ') + ' : ' + size + ' octets, au plus ' + projectedUploadMaxBytes + ' écrits dans la spécification');
    return payloads;
  }
  const initScripts = initScriptsOf(contract);
  const commands = definition?.hurl ? hurlLoginCommands(definition.hurl) : login.map((action) => '    await ' + loginSource(action) + ';');
  const content = [
    '// Généré par le banc. Ne pas modifier à la main.',
    '',
    "import { test } from '@playwright/test';",
    "import { browserOptions, browserProjection } from '../_browser.ts';",
    '',
    'test.use(browserOptions);',
    '',
    'test(' + JSON.stringify(ref.name) + ', async ({ page, browser }) => {',
    '  test.setTimeout(60000);',
    '  const runner = await browserProjection(page, browser, ' + JSON.stringify({
      variables: spec,
      rules: rules.volatile.map(({ name, pattern, measures }) => ({ name, pattern, measures })),
      ...(initScripts.length ? { initScripts } : {}),
    }) + ');',
  ];
  if (commands.length) content.push('  await runner.login(async (page) => {', ...commands, '  });');
  // Remise en état : ses pas jouent aussi après l'échec d'un pas précédent, qui reste l'échec rendu.
  const restoreAt = capture.restore ? Math.max(2, steps.length - Math.min(capture.restore, steps.length) + 1) : null;
  const blocks: { ordinal: number; lines: string[] }[] = [];
  for (const [index, { ordinal, action, measures }] of steps.entries()) {
    if (ordinal !== index + 1 || !measures.url || !Array.isArray(measures.aria) || !Array.isArray(measures.text) || measures.console.length ||
        measures.network.some((entry) => entry.failure || entry.status <= 0)) fail('Observation non représentable · pas ' + ordinal);
    const observation = {
      url: normalized(measures.url, 'url'),
      aria: measures.aria.map((line) => normalized(line, 'aria')),
      text: measures.text.map((line) => normalized(line, 'text')),
      network: measures.network.filter((entry) => !isBlobRequest(entry)).map(({ method, path, status }) => method + ' ' + normalized(path, 'network') + ' → ' + status).sort(),
    };
    const lines = ['  await runner.step(' + ordinal + ', () => ' + stepSource(action, index) + ',', ...JSON.stringify(observation, null, 2).split('\n').map((line) => '    ' + line)];
    lines[lines.length - 1] += ');';
    blocks.push({ ordinal, lines });
  }
  const indent = (lines: string[], by: string) => lines.map((l) => by + l);
  if (restoreAt === null || restoreAt > steps.length) content.push(...blocks.flatMap((b) => b.lines));
  else {
    const main = blocks.filter((b) => b.ordinal < restoreAt).flatMap((b) => b.lines);
    const restore = blocks.filter((b) => b.ordinal >= restoreAt);
    content.push('  let failure: unknown;', '  try {', ...indent(main, '  '), '  } catch (error) {', '    failure = error;', '  }');
    content.push('  if (failure === undefined) {', ...indent(restore.flatMap((b) => b.lines), '  '), '  } else {');
    for (const b of restore) content.push('    try {', ...indent(b.lines, '    '), '    } catch {}');
    content.push('    throw failure;', '  }');
  }
  content.push('});', '');
  return { text: content.join('\n'), secrets: [...secrets].sort(), variables: spec };
}
