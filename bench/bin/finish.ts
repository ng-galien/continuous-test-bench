#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { launchGameBrowser } from '../src/browser.ts';
import { BenchError } from '../src/common.ts';
import { connect } from '../src/db.ts';
import type { Judgment } from '../src/judgment.ts';
import { answerVerdicts, isMeasured, levels, loadFinish, type Answer, type FinishFiles, type Level } from '../src/finish/contract.ts';
import { changedPrints, filePrint, pagePrint, type Prints } from '../src/finish/prints.ts';
import { answered, changesSince, finishReport, finishText, inverseText, requiredLevels, unmet, type FinishReport, type InverseResult } from '../src/finish/report.ts';
import { invertible, playRuleInverses, playRules } from '../src/finish/play-rules.ts';
import { gameReport, gameText, genreSummary, idleRules, ruleChanges, unmetRules, type GameReport, type GenreSummary } from '../src/finish/rules-report.ts';
import { isGameSheet, loadGame, type GameFiles } from '../src/finish/rules.ts';
import { engineOf, hasInverse, playInverses, playPoints } from '../src/finish/run.ts';
import { sheetHtml } from '../src/finish/sheet.ts';
import { gameJudgments, gameJudgmentsText } from '../src/finish/judged.ts';
import { Game } from '../src/game.ts';
import type { Fault } from '../src/settings/versions.ts';

/** Rapport de finition d'un jeu : joue son contrat, écrit rapport et planche, range les réponses d'un relecteur. */
const usage = `Usage :
  ctb finish <contrat.json> [--sheet <dossier>] [--point <id>]… [--url <adresse>] [--engine <moteur>] [--json]
    --sheet : dossier de la planche (finition.html, et finition-1.png, finition-2.png…)
    --point : ces points seuls ; le rapport rangé à côté du contrat ne change pas
    --url, --engine : autre adresse ou autre moteur d'image que ceux du contrat ; le rapport rangé ne change pas
  ctb finish <contrat.json> --answer <id> --verdict ${answerVerdicts.join('|')} --reason "<phrase>" --by "<nom>"
    range la réponse à un point jugé, pour les captures du dernier rapport
  ctb finish <contrat.json|fiche.json> --inverse [--point <id>]… [--url <adresse>] [--json]
    contre-épreuve : joue la situation inverse des points, ou des règles communes, qui en déclarent une ; dit si leur seuil la sépare
  ctb finish <fiche.json> [--only common|genre] [--point <règle>]… [--sheet <dossier>] [--url <adresse>] [--json]
    fiche d'un jeu : règles communes et contrat de son genre, en un rapport rangé à côté de la fiche
    --point : ces règles seules ; une règle de fautes joue toutes les scènes, une règle sans objet ou non mesurée n'est pas tenue
    --only : une seule des deux parts ; l'autre est reprise du dernier rapport
    --sheet : une image par scène, et la planche du genre
  Avec chaque forme :
    --require ${levels.join('|')} : dernier niveau exigé ; expected par défaut
    --report-only : constat ; code 0 dès que le rapport est produit
Code 0 quand tout ce qui est exigé est respecté et établi, 1 quand un verdict manque, 2 quand le rapport n'est pas produit.`;

const sheetWidth = 1600;
/** Hauteur d'une page de la planche, en pixels, qu'un article seul peut dépasser. */
const sheetHeight = 2200;

const options = {
  sheet: { type: 'string' },
  point: { type: 'string', multiple: true },
  url: { type: 'string' },
  engine: { type: 'string' },
  answer: { type: 'string' },
  verdict: { type: 'string' },
  reason: { type: 'string' },
  by: { type: 'string' },
  only: { type: 'string' },
  inverse: { type: 'boolean' },
  require: { type: 'string' },
  'report-only': { type: 'boolean' },
  json: { type: 'boolean' },
  help: { type: 'boolean', short: 'h' },
} as const;
const readArgs = () => parseArgs({ allowPositionals: true, options });
type Asked = ReturnType<typeof readArgs>['values'];

const previous = (file: string): FinishReport | undefined => (fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : undefined);
const previousGame = (file: string): GameReport | undefined => (fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : undefined);

const refused = (faults: readonly Fault[]): BenchError => new BenchError(faults.map((fault) => `${fault.file}${fault.key ? ` : ${fault.key}` : ''} : ${fault.message}`).join('\n'));

const writeJson = (file: string, value: object): void => fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);

/** Range une réponse et le rapport qu'elle change. */
function keepAnswer({ contract, genre, answers, answersFile, reportFile }: FinishFiles, id: string, asked: Asked): FinishReport {
  const verdict = answerVerdicts.find((known) => known === asked.verdict);
  if (!verdict || !asked.reason || !asked.by) throw new BenchError(`--verdict ${answerVerdicts.join('|')}, --reason et --by attendus.`);
  const report = previous(reportFile);
  const capture = report?.points.find((point) => point.id === id)?.capture;
  if (!report || !capture) throw new BenchError(`Aucune capture à juger pour ${id} : ctb finish produit d'abord le rapport ; points jugés : ${contract.points.filter((point) => !isMeasured(point)).map((point) => point.id).join(', ')}.`);
  const answer: Answer = { verdict, reason: asked.reason, by: asked.by, capture };
  const changed = answered(contract, genre, report, id, answer);
  writeJson(answersFile, { ...answers, answers: { ...answers.answers, [id]: answer } });
  writeJson(reportFile, changed);
  return changed;
}

/** Jugements ouverts du jeu dans le banc ; indéfini quand la base du banc est injoignable : le rapport se produit sans elle. */
async function judgmentsOf(game: string, url: string): Promise<Judgment[] | undefined> {
  const pool = connect('bench_reader', 1);
  try {
    return await gameJudgments(pool, game, url);
  } catch {
    return undefined;
  } finally {
    await pool.end();
  }
}

/** Écrit le rapport suivi des jugements ouverts du jeu. */
function print(report: FinishReport | GameReport, text: string, judgments: Judgment[] | undefined, asked: Asked): void {
  if (asked.json) console.log(JSON.stringify({ ...report, ...(judgments ? { judgments } : {}) }, null, 2));
  else console.log(`${text}\n\n${judgments ? gameJudgmentsText(judgments) : 'Jugements : base du banc injoignable'}`);
}

/** Niveaux que le verdict exige. */
function requiredOf(asked: Asked): readonly Level[] {
  const least = levels.find((level) => level === (asked.require ?? 'expected'));
  if (!least) throw new BenchError(`--require ${levels.join('|')} attendu.`);
  return requiredLevels(least);
}

/** Dit le verdict et le porte au code de sortie, sauf en constat. */
function conclude(missing: readonly string[], asked: Asked): void {
  const line = missing.length ? `Contrat non respecté : ${missing.length} exigence(s) non tenue(s) ou non établie(s) : ${missing.join(', ')}` : 'Contrat respecté : tout ce qui est exigé est tenu et établi';
  if (asked.json) console.error(line);
  else console.log(`\n${line}`);
  if (missing.length && !asked['report-only']) process.exitCode = 1;
}

const printsOf = async (url: string, sheet: string, reference: string): Promise<Prints> => ({ page: await pagePrint(url), sheet: filePrint(sheet), reference: filePrint(reference) });

function sayInverses(head: string, results: readonly InverseResult[], asked: Asked): void {
  console.log(asked.json ? JSON.stringify(results, null, 2) : `${head}\n${inverseText(results)}`);
  if (results.some((result) => result.verdict !== 'separates') && !asked['report-only']) process.exitCode = 1;
}

/** Contre-épreuve des règles communes qui en déclarent une. */
async function playGameInverse(files: GameFiles, asked: Asked): Promise<void> {
  if (!invertible(files, asked.point).length) throw new BenchError('aucune de ces règles ne déclare de contre-épreuve (checks[].inverse).');
  const browser = await launchGameBrowser();
  try {
    const results = await playRuleInverses(browser, { files, url: asked.url ?? files.game.page.url, ...(asked.point ? { wanted: asked.point } : {}), told: (rule) => process.stderr.write(`${rule}\n`) });
    sayInverses(`${files.game.label} : contre-épreuve de ${results.length} vérification(s) commune(s)`, results, asked);
  } finally {
    await browser.close();
  }
}

/** Contre-épreuve des points qui déclarent une situation inverse. */
async function playInverse({ contract }: FinishFiles, asked: Asked): Promise<void> {
  const points = contract.points.filter(hasInverse).filter((point) => !asked.point || asked.point.includes(point.id));
  if (!points.length) throw new BenchError('aucun de ces points ne déclare de situation inverse (views[].inverse).');
  const game = await Game.open(contract, asked.url);
  try {
    await engineOf(game, contract);
    const results = await playInverses(game, points, (id) => process.stderr.write(`${id}\n`));
    sayInverses(`${contract.label} : contre-épreuve de ${results.length} point(s)`, results, asked);
  } finally {
    await game.close();
  }
}

/** Joue le contrat, ou ces points seuls ; le rapport n'est rangé que joué en entier dans les conditions du contrat. */
async function playContract({ contract: declared, genre, answers, contractFile, genreFile, reportFile }: FinishFiles, asked: Asked): Promise<{ report: FinishReport; changes: string[] }> {
  const contract = asked.engine ? { ...declared, page: { ...declared.page, engine: asked.engine } } : declared;
  const wanted = asked.point;
  const unknown = wanted?.find((id) => !contract.points.some((point) => point.id === id));
  if (unknown) throw new BenchError(`Point inconnu : ${unknown}. Points : ${contract.points.map((point) => point.id).join(', ')}.`);
  const prints = await printsOf(asked.url ?? contract.page.url, contractFile, genreFile).catch((error: unknown) => {
    throw new BenchError(`page du jeu injoignable à ${asked.url ?? contract.page.url} : ${error instanceof Error ? error.message : String(error)}`);
  });
  const game = await Game.open(contract, asked.url);
  try {
    const engine = await engineOf(game, contract);
    const points = wanted ? contract.points.filter((point) => wanted.includes(point.id)) : contract.points;
    const outcomes = await playPoints(game, points, answers, (id) => process.stderr.write(`${id}\n`));
    const report = finishReport(contract, genre, engine, outcomes.map((outcome) => outcome.result), prints);
    if (asked.sheet) {
      const html = sheetHtml(report, outcomes);
      fs.mkdirSync(asked.sheet, { recursive: true });
      fs.writeFileSync(path.join(asked.sheet, 'finition.html'), html);
      for (const old of fs.readdirSync(asked.sheet)) if (/^finition(-\d+)?\.png$/.test(old)) fs.rmSync(path.join(asked.sheet, old));
      for (const [i, page] of (await game.printSheet(html, sheetWidth, sheetHeight)).entries()) fs.writeFileSync(path.join(asked.sheet, `finition-${i + 1}.png`), page);
    }
    for (const fault of new Set(game.faults)) console.error(`Erreur de la page : ${fault}`);
    if (wanted || asked.url || asked.engine) return { report, changes: [] };
    const before = previous(reportFile);
    writeJson(reportFile, report);
    return { report, changes: before ? changesSince(before, report) : [] };
  } finally {
    await game.close();
  }
}

/** Part du genre : jouée, ou reprise du dernier rapport de son contrat. */
async function genrePart({ finishFile, reportFile }: GameFiles, asked: Asked, played: boolean): Promise<GenreSummary | undefined> {
  if (!finishFile) return undefined;
  const loaded = loadFinish(finishFile);
  if ('faults' in loaded) throw refused(loaded.faults);
  const report = played ? (await playContract(loaded, { sheet: asked.sheet, url: asked.url })).report : previous(loaded.reportFile);
  const stale = !played && report ? changedPrints(report.prints, await printsOf(loaded.contract.page.url, loaded.contractFile, loaded.genreFile).catch(() => ({ page: '', sheet: '', reference: '' }))) : [];
  return report && genreSummary(report, path.relative(path.dirname(reportFile), loaded.reportFile), played, stale);
}

/** Joue la fiche d'un jeu ; son rapport n'est rangé que pour le référentiel entier, à l'adresse de la fiche. */
async function playGame(file: string, asked: Asked): Promise<void> {
  const files = loadGame(file);
  if ('faults' in files) throw refused(files.faults);
  const { game, rules, sheetFile, rulesFile, reportFile } = files;
  const required = requiredOf(asked);
  const { only, point: wanted, sheet } = asked;
  if (only !== undefined && only !== 'common' && only !== 'genre') throw new BenchError('--only common|genre attendu.');
  if (asked.answer || asked.engine) throw new BenchError("--answer et --engine s'emploient avec le contrat du genre.");
  if (asked.inverse && only) throw new BenchError("--inverse sur une fiche joue les règles communes ; celle du genre se demande sur son contrat, sans --only.");
  const unknown = wanted?.find((id) => !rules.entries.some((entry) => entry.id === id));
  if (unknown) throw new BenchError(`Règle inconnue : ${unknown}. Règles : ${rules.entries.map((entry) => entry.id).join(', ')}.`);
  if (asked.inverse) return playGameInverse(files, asked);
  if (sheet) fs.mkdirSync(sheet, { recursive: true });
  const before = previousGame(reportFile);
  if (only === 'genre' && !before) throw new BenchError('aucun rapport du contrat commun à reprendre ; jouer d\'abord la fiche sans --only genre.');
  let results = before?.common.rules ?? [];
  if (only !== 'genre') {
    const browser = await launchGameBrowser();
    try {
      results = await playRules(browser, {
        files,
        url: asked.url ?? game.page.url,
        entries: wanted ? rules.entries.filter((entry) => wanted.includes(entry.id)) : rules.entries,
        told: (scene) => process.stderr.write(`${scene}\n`),
        ...(sheet ? { pictured: (scene: string, png: Buffer) => fs.writeFileSync(path.join(sheet, `${scene}.png`), png) } : {}),
      });
    } finally {
      await browser.close();
    }
  }
  const prints = await printsOf(asked.url ?? game.page.url, sheetFile, rulesFile);
  const report = gameReport(game, results, wanted ? undefined : await genrePart(files, asked, only !== 'common'), only === 'genre' ? before?.prints : prints);
  if (!wanted && !asked.url) writeJson(reportFile, report);
  print(report, gameText(report), await judgmentsOf(game.game, game.page.url), asked);
  if (!asked.json) {
    const changes = before && !wanted ? ruleChanges(before, results) : [];
    if (changes.length) console.log(`\nDepuis le rapport précédent :\n  ${changes.join('\n  ')}`);
  }
  const old = only === 'genre' ? changedPrints(before?.prints, prints) : [];
  conclude([...unmetRules(report, required), ...(wanted ? idleRules(results) : []), ...(old.length ? [`règles communes (rapport périmé : ${old.join(', ')})`] : [])], asked);
}

async function main(): Promise<void> {
  const { values, positionals } = readArgs();
  const [file] = positionals;
  if (values.help) return console.log(usage);
  if (!file) throw new BenchError(`contrat attendu.\n${usage}`);
  if (isGameSheet(path.resolve(file))) return playGame(path.resolve(file), values);
  if (values.only) throw new BenchError("--only s'emploie avec la fiche d'un jeu.");
  const loaded = loadFinish(path.resolve(file));
  if ('faults' in loaded) throw refused(loaded.faults);
  if (values.inverse) return playInverse(loaded, values);
  const required = requiredOf(values);
  const { report, changes } = values.answer ? { report: keepAnswer(loaded, values.answer, values), changes: [] } : await playContract(loaded, values);
  print(report, finishText(report), await judgmentsOf(loaded.contract.game, loaded.contract.page.url), values);
  if (!values.json && changes.length) console.log(`\nDepuis le rapport précédent :\n  ${changes.join('\n  ')}`);
  if (!values.answer) conclude(unmet(report, required, !values.point), values);
}

try {
  await main();
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 2;
}
