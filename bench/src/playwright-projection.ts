import fs from 'node:fs';
import type pg from 'pg';
import { loadAccounts } from './accounts.ts';
import type { BrowserAction } from './browser.ts';
import { BenchError, validateAction, type JourneyDefinition } from './common.ts';
import { mask, type Measures, type Variables } from './compare.ts';
import { loadRules, type Contract } from './config.ts';
import { loadSecrets } from './http.ts';

export function playwrightRuntime(): string {
  return fs.readFileSync(new URL('../bin/browser-projection-runtime.ts', import.meta.url), 'utf8');
}

type RecordedStep = { ordinal: number; action: BrowserAction; measures: Measures };
type Capture = { variables: Variables; spec: JourneyDefinition['variables']; account: string | null };

/** Écriture d'un secret au banc : {{ nom }}, espaces admis. */
export const secretPattern = /\{\{\s*([A-Za-z0-9_]+)\s*\}\}/g;

/** Source d'un geste ; `resolver` est `value` pour un pas du parcours, `secret` pour la connexion. */
function sourceOfAction(action: BrowserAction, baseUrl: string, resolver: 'value' | 'secret') {
  const value = (input: string) => 'runner.' + resolver + '(' + JSON.stringify(input) + ')';
  const field = (label: string) => 'page.getByLabel(' + value(label) + ', { exact: true })';
  if ('goto' in action) return 'page.goto(' + JSON.stringify(baseUrl) + ' + ' + value(action.goto) + ')';
  if ('click' in action) return 'page.getByRole(' + JSON.stringify(action.click.role) + ', { name: ' + value(action.click.name) + ', exact: true }).click()';
  if ('fill' in action) return field(action.fill.label) + '.fill(' + value(action.fill.value) + ')';
  if ('select' in action) return field(action.select.label) + '.selectOption({ label: ' + value(action.select.option) + ' })';
  if ('reload' in action) return 'page.reload()';
  if ('revisit' in action) return 'page.goto(runner.visited(' + action.revisit + '))';
  return action.press.label ? field(action.press.label) + '.press(' + value(action.press.key) + ')' : 'page.keyboard.press(' + value(action.press.key) + ')';
}

export async function projectBrowser(
  db: pg.PoolClient,
  ref: { name: string; reference: number },
  contract: Contract,
) {
  const { rows: [capture] } = await db.query<Capture>(`
    select c.variables, j.definition->'variables' as spec, j.account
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
  if (account && (!definition || (!definition.browser && Object.keys(definition).length))) fail('Compte sans connexion navigateur');
  const login = definition?.browser ?? [];
  const rules = loadRules(contract);
  const normalized = (value: string, measure: string) => mask(value, measure, rules, variables).masked;
  const declared = loadSecrets(contract);
  const secrets = new Set<string>();
  function loginSource(action: BrowserAction) {
    if (!validateAction(action)) fail('Geste navigateur inconnu');
    if ('revisit' in action) fail('Adresse d’un pas précédent indisponible');
    for (const [, name] of JSON.stringify(action).matchAll(secretPattern)) {
      if (!Object.hasOwn(declared, name)) fail('Secret non déclaré · ' + name);
      secrets.add(name);
    }
    return sourceOfAction(action, contract.baseUrl, 'secret');
  }
  function stepSource(action: BrowserAction, priorSteps: number) {
    if (!validateAction(action)) fail('Geste navigateur inconnu');
    if ('revisit' in action && action.revisit > priorSteps) fail('Adresse d’un pas précédent indisponible');
    for (const [, name] of JSON.stringify(action).matchAll(/\$\{(\w+)\}/g)) if (!Object.hasOwn(spec, name)) fail('Variable inconnue · ' + name);
    return sourceOfAction(action, contract.baseUrl, 'value');
  }
  const commands = login.map((action) => '    await ' + loginSource(action) + ';');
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
    }) + ');',
  ];
  if (commands.length) content.push('  await runner.login(async (page) => {', ...commands, '  });');
  for (const [index, { ordinal, action, measures }] of steps.entries()) {
    if (ordinal !== index + 1 || !measures.url || !Array.isArray(measures.aria) || !Array.isArray(measures.text) || measures.console.length ||
        measures.network.some((entry) => entry.failure || entry.status <= 0)) fail('Observation non représentable · pas ' + ordinal);
    const observation = {
      url: normalized(measures.url, 'url'),
      aria: measures.aria.map((line) => normalized(line, 'aria')),
      text: measures.text.map((line) => normalized(line, 'text')),
      network: measures.network.map(({ method, path, status }) => method + ' ' + normalized(path, 'network') + ' → ' + status).sort(),
    };
    content.push('  await runner.step(' + ordinal + ', () => ' + stepSource(action, index) + ',');
    content.push(...JSON.stringify(observation, null, 2).split('\n').map((line) => '    ' + line));
    content[content.length - 1] += ');';
  }
  content.push('});', '');
  return { text: content.join('\n'), secrets: [...secrets].sort(), variables: spec };
}
