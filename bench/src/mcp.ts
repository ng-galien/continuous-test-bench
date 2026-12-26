import http from 'node:http';
import { execFile } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import * as z from 'zod';
import { baseline } from './baseline.ts';
import { BenchError, resolveJourneyName, type JourneyDefinition } from './common.ts';
import { loadDisplay } from './config.ts';
import { one, queryLimit } from './db.ts';
import { rulesInForce } from './display/config.ts';
import type { Bench } from './engine.ts';
import { feedback, settleFeedback } from './feedback.ts';
import { judgmentTools, judgmentToolShapes, judgmentToolTexts } from './judgment-tools.ts';
import * as proposals from './proposals.ts';
import * as concurrency from './concurrency.ts';
import { fileView } from './concurrency-file.ts';
import { products } from './products.ts';
import { coverage, coverageDigest, deviationDetail, listJourneys, query } from './readings.ts';
import { natures, runScreen, screenOf, type StepScreen } from './journey-description.ts';
import { coverageLines } from './coverage-lines.ts';
import { runReading } from './run-reading.ts';
import { readRunTrace } from './run-trace.ts';
import { projectStatus } from './project-status.ts';
import { pauseMaxMinutes, pauseState, pauseWatch, resumeWatch } from './watch-pause.ts';
import { hurlCheck } from './hurl-check.ts';
import { journeyTexts, searchJourneys } from './journey-search.ts';
import { searchObserved } from './observed-search.ts';
import { inheritedRestoreRefusal, readRestore, restoreAtProposal, setRestore } from './restore.ts';
import { awaitResponse, replayReply } from './response.ts';
import { rehearse } from './replay.ts';
import * as review from './review.ts';
import { agentReplay } from './selection.ts';
import { actAll, act, actHurl, actionVocabulary, closeSession, observe, openSession, session, sessionTargets, undo } from './sessions.ts';
import { state } from './state.ts';
import { coupleName } from './couple.ts';
import { markRow, parseDuration } from './missions.ts';
import {
  brief, callerOf, checkDeclaredName, declared, end, missionIdOf, missionOf, missionToolShapes, missionToolTexts, ownSession, projectFor, startKeeper, type Caller,
} from './mission-tools.ts';
import { allowed, missionInstructions } from './roles.ts';
import { closedNote } from './sessions.ts';
import { handleHealth, type HealthProbe } from './health.ts';
import { ingestFromExposition, perfReport, perfText, retentionFromExposition } from './perf.ts';
import { exposition } from './perf-metrics.ts';
import { render, reportFormats } from './report/render.ts';
import { reportContextOf, reportOf, reportTarget } from './report/context.ts';
import {
  commitTransaction, finishTransaction,
  extendTransactionScope, openTransaction, promoteTransaction, reviewTransaction, rollbackTransaction, syncTransactionBranch, transactionStatus,
  type TxCaller,
} from './workspace-tx.ts';

/** Demandeur enregistré d'une baseline lancée par l'outil hors mission sans by : il désigne le canal, pas une identité prouvée. */
export const declaredRequester = 'mcp (mode déclaré)';

const action = z
  .record(z.string(), z.any())
  .describe(
    'Une action sémantique, une seule clé : {"goto": "/chemin"}, {"click": {"role": "button", "name": "Enregistrer"}}, ' +
      '{"fill": {"label": "Titre", "value": "Dune"}}, {"select": {"label": "…", "option": "…"}}, {"press": {"key": "Enter", "label": "…"}}, {"hold": {"role": "button", "name": "…", "ms": 1500}}, {"hover": {"role": "button", "name": "…"}}, {"scroll": {"to": "end", "on": {"role": "dialog", "name": "…"}}}, {"wheel": {"by": 300}}, ' +
      '{"upload": {"files": ["fixtures/photo.png"], "label": "Upload images"}} ou {"upload": {"files": ["…"], "role": "button", "name": "…"}} (fichiers relatifs au dossier bench/ du projet), {"reload": true}, {"back": true}, {"forward": true}, {"revisit": 3}, {"state": "près de l’arrivée"} (état déclaré par le projet), {"wait": {"request": {"method": "GET", "path": "/api/state"}, "visible": {"text": "Enregistré"}, "maxMs": 8000}}. Aucune coordonnée en pixels ; vocabulaire complet dans la description de session_act.',
  );

/** Action, ou texte Hurl passé par erreur : refusé par session_act avec la forme qui marche (champ hurl). */
const actionOrText = z.union([action, z.string().describe('Texte Hurl : à passer dans hurl, refusé ici')]);

/**
 * Proposition enregistrée que l'application automatique n'a pas pu activer (description manquante d'un parcours nominal,
 * par exemple) : la réponse le dit, avec ce qui manque et les deux suites possibles.
 */
export function notApplied<T extends { proposal: number; validation?: string }>(created: T, reason: string) {
  const { validation: _v, ...rest } = created;
  return {
    ...rest,
    status: 'pending' as const,
    notApplied: `Proposition ${created.proposal} enregistrée, non appliquée, session fermée : ${reason}`,
    pending: {
      hold: 'description' as const,
      reason,
      next: `rouvrez une session et proposez avec intent et steps (un libellé par pas), ou faites valider en déclarant les libellés : ctb validate ${created.proposal} --by "<nom>" --reason "<raison>" --step "1=<libellé>" …`,
    },
  };
}

/** JSON indenté, les listes de nombres sur une ligne ; `dense` : sans indentation. */
export function replyText(value: unknown, dense = false) {
  if (dense) return JSON.stringify(value);
  return JSON.stringify(value, null, 1).replace(/\[(\s*-?\d+(\.\d+)?,?)+\s*\]/g, (m) => m.replace(/\s+/g, ''));
}

function reply(value: unknown) {
  const dense = Boolean(value && typeof value === 'object' && (value as any)[denseReply]);
  return { content: [{ type: 'text' as const, text: replyText(value, dense) }] };
}

/** Marque une réponse à rendre sans indentation (symbole, absent du JSON). */
const denseReply = Symbol('dense');

export function unknownArguments(tool: string, shape: z.ZodRawShape, args: Record<string, unknown>): string | undefined {
  const admitted = Object.keys(shape);
  const unknown = Object.keys(args ?? {}).filter((k) => !admitted.includes(k));
  if (!unknown.length) return undefined;
  return `${tool} : argument${unknown.length > 1 ? 's' : ''} inconnu${unknown.length > 1 ? 's' : ''} ${unknown.join(', ')}. Arguments admis : ${admitted.join(', ') || 'aucun'}.`;
}

function strict<S extends z.ZodRawShape>(tool: string, shape: S) {
  return z.looseObject(shape).superRefine((args, ctx) => {
    const message = unknownArguments(tool, shape, args as Record<string, unknown>);
    if (message) ctx.addIssue({ code: 'custom', message });
  }, { when: () => true });
}

function failure(error: unknown) {
  const message = error instanceof BenchError ? error.message : `Erreur du banc : ${(error as Error).message}`;
  return { content: [{ type: 'text' as const, text: message }], isError: true };
}

function guarded<A>(fn: (args: A, signal?: AbortSignal) => Promise<unknown>) {
  return async (args: A, extra?: { signal?: AbortSignal }) => {
    try {
      return reply(await fn(args, extra?.signal));
    } catch (error) {
      return failure(error);
    }
  };
}

const declaredInstructions =
  'Banc de test continu. Chemins directs recommandés : ' +
  '1) Parcours HTTP : hurl_apply injecte/met à jour un parcours Hurl et active sa référence en 1 appel (conserve vos [Asserts], double passe automatique). ' +
  '2) Recaler des parcours en écart sans défaut d\'affichage : accept_runs (par run ou nom de parcours) en 1 appel. ' +
  '3) Parcours navigateur : session_open (headless par défaut, headed: true pour voir la fenêtre) -> session_act -> session_propose (auto-appliqué dès 0 défaut d\'affichage, sauf proposeOnly: true). ' +
  'Postgres reste la source de vérité unique et la porte dure « 0 défaut d\'affichage » est toujours vérifiée.';

/** Serveur MCP d'un appelant : en mode déclaré, tous les outils ; en mission, ceux de son rôle, au nom de la mission. */
export function buildServer(bench: Bench, caller: Caller = declared): McpServer {
  const m = missionOf(caller);
  const server = new McpServer({ name: 'continuous-test-bench', version: '0.1.0' }, { instructions: m ? missionInstructions(m) : declaredInstructions });

  const project = z.string().optional().describe('Projet ; facultatif avec un seul projet inscrit');
  /** Avant l'outil : nom de la mission, projet de la mission, nom déclaré libre, session de l'appelant. */
  const prepare = async (args: any, proven: string[], scoped: boolean) => {
    args = { ...(args ?? {}) };
    if (m) {
      for (const k of proven) args[k] = m.agent;
      if (scoped) args.project = projectFor(caller, args.project);
    } else {
      await checkDeclaredName(bench.shared.pool, caller, args.agent);
      await checkDeclaredName(bench.shared.pool, caller, args.by);
    }
    if (typeof args.session === 'string') {
      const note = closedNote(args.session);
      if (note && ![...bench.projects.values()].some((p) => p.sessions.has(args.session))) throw new BenchError(note);
      const p = bench.ofSession(args.session, args.project);
      ownSession(caller, p.sessions.get(args.session)!);
    }
    return args;
  };
  const register = (name: string, config: { title: string; description: string; inputSchema: z.ZodRawShape }, handler: (args: any, extra?: any) => Promise<unknown>) => {
    if (m && !allowed(m.role, name)) return;
    const scoped = !['query', 'feedback_follow_up', 'product_baseline', 'report'].includes(name);
    let inputSchema: z.ZodRawShape = scoped ? { ...config.inputSchema, project } : config.inputSchema;
    const proven: string[] = m ? Object.keys(inputSchema).filter((k) => k === 'agent' || k === 'by') : [];
    if (proven.length) inputSchema = Object.fromEntries(Object.entries(inputSchema).filter(([k]) => !proven.includes(k)));
    let description = config.description;
    if (scoped) {
      const projectNote = m?.project
        ? `project : le projet de votre mission (${m.project}), facultatif.`
        : 'project : le projet, facultatif avec un seul projet inscrit ou quand session, run, deviation, proposal ou change le désigne.';
      description = `${description.replace(/ Aucun argument\.$/, '')} ${projectNote}`;
    }
    if (proven.length) description = `${description} Votre nom d'agent vient de votre mission (${m!.agent}).`;
    const run = async (args: any, extra?: any) => {
      try {
        args = await prepare(args, proven, scoped && 'project' in inputSchema);
      } catch (error) {
        return failure(error);
      }
      return handler(args, extra);
    };
    return server.registerTool(name, { ...config, description, inputSchema: strict(name, inputSchema) }, run as any);
  };
  const mission = missionIdOf(caller);
  const txCaller = (declaredName?: string): TxCaller =>
    m
      ? { agent: m.agent, role: m.role, missionId: m.id }
      : { agent: declaredName?.trim() || declaredRequester, role: 'operator', missionId: null };

  register(
    'journeys',
    { title: 'Parcours', description: 'Parcours et propositions par produit et unité fonctionnelle. Filtres : product, project.', inputSchema: { product: z.string().optional() } },
    guarded(async (a: any) => {
      if (m?.product && a.product === undefined) a = { ...a, product: m.product };
      const registered = await products(bench.shared.reader);
      if (a.product && !registered.some((p) => p.name === a.product)) {
        throw new BenchError(`Produit inconnu : ${a.product} · Produits : ${registered.map((p) => p.name).join(', ')}`);
      }
      const project = a.project ? bench.pick(a.project) : null;
      const selection = registered.filter((p) => (!a.product || p.name === a.product) && (!project || p.projects.some((x) => x.id === project.id)));
      const groups = await Promise.all(selection.map(async (p) => {
        const members = p.projects.flatMap((x) => {
          const served = bench.projects.get(x.name);
          return x.active && served && (!project || project.id === served.id) ? [served] : [];
        });
        const journeys = (await Promise.all(members.map(async (x) => (await listJourneys(x, true)).map((j) => ({ ...j, project: x.name }))))).flat();
        const pending = (await Promise.all(members.map((x) => review.pendingProposals(x.pool, x.id)))).flat();
        return {
          name: p.name, label: p.label, projects: members.map((x) => ({ name: x.name, state: state(x) })),
          units: p.units.map((u) => ({
            name: u.name, label: u.label, ci: u.ci,
            journeys: journeys.filter((j) => j.unit_id === u.id).map(({ unit_id, ...j }) => j),
            pendingProposals: pending.filter((j) => j.unit_id === u.id).map(({ unit_id, ...j }) => j),
          })).filter((u) => !project || p.projects.length < 2 || u.journeys.length || u.pendingProposals.length),
        };
      }));
      return { products: groups };
    }),
  );

  register(
    'session_open',
    {
      title: 'Ouvrir une session',
      description:
        "Ouvre une session pour vérifier un parcours, nouveau (title obligatoire) ou existant (réenregistrement). Le pilote naît au premier pas : navigateur headless par défaut (aligné sur ctb replay ; passez headed: true pour afficher la fenêtre), ou client HTTP sans navigateur ; un parcours ne mêle pas les deux. " +
        'Arguments : journey, agent, title (nouveau parcours), variables (facultatif), account (compte déclaré par le projet), headed (facultatif, false par défaut).',
      inputSchema: {
        journey: z.string().describe('Nom du parcours : minuscules, chiffres et tirets ; parcours@compte désigne aussi le compte'),
        account: z.string().optional().describe('Compte déclaré par le projet'),
        agent: z.string().describe('Votre nom d\'agent'),
        title: z.string().optional(),
        variables: z.record(z.string(), z.object({ kind: z.literal('unique'), prefix: z.string() })).optional(),
        headed: z.boolean().optional().describe('Ouvre une fenêtre navigateur visible (false par défaut, headless)'),
      },
    },
    guarded(({ project: name, ...a }: any) => openSession(bench.pick(name), { ...a, mission })),
  );

  register(
    'session_act',
    {
      title: 'Agir',
      description:
        'Exécute une action sémantique dans la session (jamais de coordonnées), attend la fin de l\'activité réseau et renvoie les mesures du pas : ' +
        'version du code (codeVersion), différence de l\'arbre d\'accessibilité avec le pas précédent sur la même page (ariaChanges) ou arbre d\'une page nouvelle borné à 60 lignes (aria, ariaTruncated), ' +
        'requêtes, erreurs console, hauteur, durée, écarts aux invariants globaux, identifiant de trace, fonctions exécutées hors plomberie (executedOmitted), codeVersions quand les pas couvrent plusieurs versions du code, refused quand l\'application ne répondait pas. ' +
        'session_observe rend l\'arbre entier. Actions, une seule clé : ' + actionVocabulary + '. Écrivez ${nom} pour une variable du parcours. ' +
        'Une action refusée ou impossible n\'est pas enregistrée ; l\'action suivante d\'une autre sorte est alors retenue une fois (held) pour ne pas enregistrer un pas sur une page restée en l\'état. ' +
        'session_undo retire le dernier pas. Plusieurs pas en un appel : actions [action, …] à la place de action ; l\'enregistrement s\'arrête au premier pas refusé, impossible ou retenu (stoppedAt : numéro du pas que l’action aurait pris, action, raison) ; ' +
        'la réponse résume chaque pas enregistré (recorded) et donne le détail du dernier (last). ' +
        'Parcours HTTP : hurl, un texte Hurl ; ses requêtes sont jouées et ajoutées à la session, puis toute la session est rejouée avec des variables neuves ; ' +
        'la réponse rend chaque pas (statut, corps, captured), les valeurs liées d\'elles-mêmes (bound) et text, le parcours complété des assertions déduites : exacte (==), liée (== {{variable}}), de forme (isInteger, isIsoDate, isUuid, matches). ' +
        'Corrigez text puis passez-le à session_propose. ' +
        'Parcours de navigateur, requête jouée par un autre compte pendant que la page reste ouverte : hurl commençant par « # compte : <nom> » (compte déclaré du projet), ' +
        'une ligne « # libellé » au-dessus de chaque requête ; chaque requête devient un pas as, le cookie ou le jeton du compte est ajouté par le banc, une capture devient une variable du parcours. ' +
        'Exemple : {"session": "…", "hurl": "# compte : admin\\n\\n# L\'admin arrête le partage\\nDELETE <origine du projet>/api/live/{{live_id}}\\nHTTP 200"}. ' +
        'Arguments : session, et action, actions ou hurl.',
      inputSchema: {
        session: z.string(),
        action: actionOrText.optional(),
        actions: z.array(actionOrText).optional().describe('Plusieurs actions, exécutées dans l\'ordre jusqu\'au premier refus'),
        hurl: z.string().optional().describe('Parcours HTTP en texte Hurl ; dans une session de navigateur, requêtes jouées sous un autre compte déclaré, texte commençant par « # compte : <nom> », la page restant ouverte'),
      },
    },
    guarded((a: any) => {
      if ([a.action, a.actions, a.hurl].filter((x) => x !== undefined).length !== 1) throw new BenchError('session_act : donnez action, actions ou hurl, un seul des trois.');
      const p = bench.ofSession(a.session, a.project);
      return a.hurl !== undefined ? actHurl(p, a.session, a.hurl) : a.actions ? actAll(p, a.session, a.actions) : act(p, a.session, a.action);
    }),
  );

  register(
    'session_undo',
    {
      title: 'Retirer le dernier pas',
      description: 'Retire de l\'enregistrement le dernier pas de la session. La page et les données restent dans leur état ; la réponse donne l\'adresse du pas précédent. Arguments : session.',
      inputSchema: { session: z.string() },
    },
    guarded((a: any) => undo(bench.ofSession(a.session, a.project), a.session)),
  );

  register(
    'session_observe',
    { title: 'Observer', description: 'Renvoie l\'état courant de la page de la session, arbre d\'accessibilité entier, sans enregistrer de pas. Arguments : session.', inputSchema: { session: z.string() } },
    guarded((a: any) => observe(bench.ofSession(a.session, a.project), a.session)),
  );

  register(
    'session_targets',
    {
      title: 'Cibles de la page',
      description:
        'Cibles actionnables de la page courante d\'une session de navigateur, telles que session_act les désigne : rôle, nom exact (compteurs compris), ' +
        'cadre (rang) hors de la page, et l\'action prête (click, fill, select ; remplacez « … »). filter : texte contenu dans le nom, ou un rôle. ' +
        'Une partie d\'un nom couverte par une règle volatile du projet (mesure aria) peut changer au rejeu sans faire manquer la cible. Arguments : session, filter.',
      inputSchema: { session: z.string(), filter: z.string().optional() },
    },
    guarded((a: any) => sessionTargets(bench.ofSession(a.session, a.project), a.session, a.filter)),
  );

  register(
    'session_propose',
    {
      title: 'Proposer une référence',
      description:
        'Enregistre les pas de la session comme référence du parcours puis ferme la session ; session, agent et reason obligatoires. Auto-appliqué immédiatement dès que 0 défaut d\'affichage (sauf proposeOnly: true). ' +
        'hurl : texte Hurl corrigé ; nature : nominal ou other ; intent et steps facultatifs (libellés déduits automatiquement si absents). ' +
        'Restée en attente, la réponse porte pending : raison (invariant violé, défauts d\'affichage, validation attendue) et commande suivante. ' +
        'Un remplacement qui ferait perdre des lignes couvertes par la référence active est refusé, avec les fichiers et les pas perdus ; forceLoss : raison écrite pour forcer.',
      inputSchema: {
        session: z.string(),
        agent: z.string().describe("Votre nom d'agent, obligatoire : il signe la proposition"),
        reason: z.string(),
        unit: z.string().optional().describe('Unité fonctionnelle requise'),
        hurl: z.string().optional().describe('Texte Hurl corrigé du parcours HTTP'),
        nature: z.enum(natures).optional().describe('nominal ou other'),
        intent: z.string().optional().describe('Action de l\'utilisateur en une phrase : « Pour …, l\'utilisateur … »'),
        steps: z.array(z.string()).optional().describe('Libellé lisible de chaque pas, dans l\'ordre'),
        proposeOnly: z.boolean().optional().describe('Laisse la proposition en attente au lieu de l\'activer directement'),
        exclusive: z.boolean().optional().describe('Le parcours tourne seul dans son projet'),
        group: z.string().optional().describe("Groupe d'état : ses parcours ne se chevauchent pas entre eux"),
        restore: z.number().int().min(1).optional().describe('Nombre de derniers pas de remise en état, toujours joués'),
        forceLoss: z.string().optional().describe('Raison écrite de remplacer une référence en perdant des lignes couvertes ; gardée sur la proposition'),
      },
    },
    guarded(async (a: any) => {
      const declared = proposals.concurrencyAtProposal(a);
      const owner = bench.ofSession(a.session, a.project);
      {
        const s = session(owner, a.session);
        const previous = await one<{ definition: JourneyDefinition }>(owner.pool, 'select definition from journey where project_id = $1 and name = $2', [owner.id, s.journey]);
        const steps = s.steps.map((st) => st.action);
        const refused = a.restore
          ? restoreAtProposal(a.restore, steps, previous?.definition ?? null)
          : inheritedRestoreRefusal(steps, previous?.definition ?? null, "rien d'enregistré, session ouverte");
        if (refused) throw new BenchError(refused);
      }
      const journeyName = session(owner, a.session).journey;
      const created = await proposals.proposeReference(owner, a.session, a.agent, a.reason, a.hurl, a.unit ?? m?.unit ?? undefined, mission, { nature: a.nature, intent: a.intent, labels: a.steps }, a.forceLoss);
      // Remise en état déclarée sur une proposition restée en attente : posée seulement à l'activation automatique, la réponse le dit.
      const held = <T extends object>(reply: T) =>
        a.restore ? { ...reply, restoreNotSet: `restore ${a.restore} non posée, la proposition n'étant pas appliquée ; après sa validation : ctb restore ${journeyName} --last ${a.restore} --by "<nom>"` } : reply;
      if (!a.proposeOnly && typeof created?.proposal === 'number') {
        const propRow = await one<{ capture_id: number; journey_name: string }>(owner.pool, 'select capture_id, journey_name from proposal where id = $1', [created.proposal]);
        const defectCount = propRow ? await proposals.displayDefectCount(owner.pool, propRow.capture_id) : 0;
        const refused = propRow ? await review.activationRefusal(owner.pool, propRow.capture_id) : null;
        if (refused) return held({ ...review.withPending(created, await review.pendingReason(owner.pool, created.proposal, propRow!.capture_id)), notActivated: refused });
        if (defectCount === 0 && !(propRow && (await review.awaitsOtherReviewer(owner.pool, propRow.capture_id)))) {
          const actor = m?.agent || a.agent;
          let applied: Awaited<ReturnType<typeof review.decide>>;
          try {
            applied = await review.decide(owner.pool, created.proposal, 'validated', actor, a.reason || `Référence appliquée par ${actor}`, {}, { restoreDeclared: Boolean(a.restore) });
          } catch (error) {
            if (!(error instanceof BenchError)) throw error;
            return held(notApplied(created, error.message));
          }
          const set = declared && propRow ? await concurrency.applyConcurrency(owner.pool, { id: owner.id, name: owner.name }, propRow.journey_name, declared, actor, 'proposal') : null;
          const restore = a.restore && propRow ? await setRestore(owner.pool, { id: owner.id, name: owner.name }, propRow.journey_name, a.restore, actor) : null;
          return { ...created, status: 'validated', validation: proposals.appliedValidation(applied.reference, actor), reference: applied.reference, autoApplied: true, ...(set ? { concurrency: set.text } : {}), ...(restore ? { restore: restore.text } : {}) };
        }
      }
      if (typeof created?.proposal !== 'number') return created;
      const capture = await one<{ capture_id: number }>(owner.pool, 'select capture_id from proposal where id = $1', [created.proposal]);
      return held(capture ? review.withPending(created, await review.pendingReason(owner.pool, created.proposal, capture.capture_id, Boolean(a.proposeOnly))) : created);
    }),
  );

  register(
    'hurl_apply',
    {
      title: 'Injecter et appliquer un parcours Hurl en 1 appel',
      description:
        'Exécute un texte Hurl contre l\'application vivante (double passe), conserve strictement les [Asserts] et # ignorée écrits dans le texte, retire automatiquement le bloc de login exporté par ctb hurl si présent, et active directement la nouvelle référence en base (sauf proposeOnly: true).',
      inputSchema: {
        journey: z.string().describe('Nom du parcours (ou parcours@compte)'),
        account: z.string().optional().describe('Compte déclaré par le projet'),
        hurl: z.string().describe('Texte Hurl du parcours'),
        agent: z.string().describe('Nom de l\'acteur'),
        reason: z.string().optional().describe('Raison de la mise à jour'),
        title: z.string().optional(),
        unit: z.string().optional().describe('Unité d\'un nouveau parcours ; un parcours existant garde la sienne'),
        variables: z.record(z.string(), z.object({ kind: z.literal('unique'), prefix: z.string() })).optional(),
        nature: z.enum(natures).optional(),
        intent: z.string().optional(),
        steps: z.array(z.string()).optional(),
        proposeOnly: z.boolean().optional(),
        exclusive: z.boolean().optional().describe('Le parcours tourne seul dans son projet'),
        group: z.string().optional().describe("Groupe d'état : ses parcours ne se chevauchent pas entre eux"),
        restore: z.number().int().min(1).optional().describe('Nombre de derniers pas de remise en état, toujours joués'),
        forceLoss: z.string().optional().describe('Raison écrite de remplacer une référence en perdant des lignes couvertes ; gardée sur la proposition'),
      },
    },
    guarded(async ({ project: name, restore, ...a }: any) => {
      const owner = bench.pick(name);
      const r: any = await proposals.applyHurl(owner, { ...a, unit: a.unit ?? m?.unit ?? undefined, mission, restoreDeclared: Boolean(restore) });
      if (r.autoApplied && restore) return { ...r, restore: (await setRestore(owner.pool, { id: owner.id, name: owner.name }, r.journey, restore, m?.agent || a.agent)).text };
      if (r.autoApplied || typeof r.proposal !== 'number') return r;
      const capture = await one<{ capture_id: number }>(owner.pool, 'select capture_id from proposal where id = $1', [r.proposal]);
      return capture ? review.withPending(r, await review.pendingReason(owner.pool, r.proposal, capture.capture_id, Boolean(a.proposeOnly))) : r;
    }),
  );

  register(
    'hurl_check',
    {
      title: 'Vérifier un texte Hurl',
      description:
        'Rend d\'un coup tous les refus que hurl_apply opposerait à la lecture du texte (alias, sections, assertions, captures, compte, variables inconnues), sans jouer de requête ni écrire en base. ' +
        'declare : déclaration des variables complétée, si des variables inconnues sont des valeurs uniques. Arguments : hurl, journey (facultatif, pour les variables d\'un parcours existant), account, variables.',
      inputSchema: {
        hurl: z.string().describe('Texte Hurl du parcours'),
        journey: z.string().optional().describe('Nom du parcours (ou parcours@compte)'),
        account: z.string().optional().describe('Compte déclaré par le projet'),
        variables: z.record(z.string(), z.object({ kind: z.literal('unique'), prefix: z.string() })).optional(),
      },
    },
    guarded(({ project: name, ...a }: any) => hurlCheck(bench.pick(name), a)),
  );

  register(
    'accept_runs',
    {
      title: 'Accepter en lot des exécutions en écart sans défaut d\'affichage',
      description:
        'Accepte immédiatement un ou plusieurs runs en écart (outcome === deviations) et active les nouvelles références en base. Porte dure : 0 défaut d\'affichage exigé ; refuse failed et error.',
      inputSchema: {
        runs: z.array(z.number().int()).optional().describe('Numéros de runs à accepter'),
        journeys: z.array(z.string()).optional().describe('Noms de parcours dont on accepte le dernier run'),
        agent: z.string().describe('Nom de l\'acteur'),
        reason: z.string().describe('Raison de l\'évolution légitime'),
      },
    },
    guarded(({ project: name, ...a }: any) => proposals.acceptRuns(bench.pick(name), { ...a, mission })),
  );

  register(
    'session_close',
    { title: 'Fermer une session', description: 'Ferme la session sans rien proposer. Arguments : session.', inputSchema: { session: z.string() } },
    guarded((a: any) => closeSession(bench.ofSession(a.session, a.project), a.session)),
  );

  register(
    'product_baseline',
    {
      title: 'Créer une baseline',
      description:
        'Rejoue les références sur les versions attestées du produit puis remplace sa projection de tests CI si tous les rejeux sont propres. ' +
        'states : l\'état des sources de chaque projet attesté par la baseline ; untracked et note nomment les sources que Git ne suit pas, qu\'aucun commit ne livre. ' +
        'Une baseline du même produit en cours : refus, ou avec waitMs, attente de sa fin. ' +
        `Arguments : product, by (demandeur enregistré, facultatif ; sans by : « ${declaredRequester} »), waitMs.`,
      inputSchema: { product: z.string(), by: z.string().optional(), waitMs: z.number().int().optional().describe('Attente maximale de la baseline en cours') },
    },
    guarded(async (a: { product: string; by?: string; waitMs?: number }, signal) => baseline(bench.shared.pool, a.product, bench.projects, signal, a.by?.trim() || declaredRequester, a.waitMs ?? 0)),
  );

  register(
    'report',
    {
      title: 'Rapport',
      description:
        'Rapport de test et de couverture d\'une exécution close (run), d\'un changement (change), d\'une baseline (baseline) ou d\'un produit (product), ' +
        'le même que celui de l\'API et de la commande report. format : json (ctb-report/1, défaut), ctrf, coverage-summary, junit, lcov ou cobertura. Arguments : un seul de run, change, baseline, product ; format.',
      inputSchema: {
        run: z.number().int().optional(),
        change: z.number().int().optional(),
        baseline: z.number().int().optional(),
        product: z.string().optional(),
        format: z.enum(reportFormats).optional(),
      },
    },
    async (a: any) => {
      try {
        const target = reportTarget(a);
        const ctx = reportContextOf(bench.shared.reader, (name) => bench.projects.get(name)?.contract);
        const rendered = render(await reportOf(ctx, target), a.format ?? 'json');
        return { content: [{ type: 'text' as const, text: rendered.body }] };
      } catch (error) {
        return failure(error);
      }
    },
  );

  register(
    'replay',
    {
      title: 'Rejouer',
      description:
        'Rejoue un parcours sur l\'instance vivante et le compare pas à pas à sa référence active. Réponse de la forme de change_response : écarts groupés par zone, ' +
        'fonctions modifiées désignées sur les fichiers changés depuis la version vue par la référence, causes ; detail: true rend tout. ' +
        "Affichage mesuré à chaque pas et à toutes les largeurs du projet. state : état des sources du projet au départ du rejeu. " +
        'Au plafond de rejeux : refus immédiat, ou avec waitMs, attente d\'une place dans l\'ordre d\'arrivée, refus au bout de waitMs. ' +
        'Arguments : journey (parcours ou parcours@compte), account, agent, detail, waitMs, facultatifs sauf journey.',
      inputSchema: {
        journey: z.string(),
        account: z.string().optional(),
        agent: z.string().optional(),
        detail: z.boolean().optional(),
        waitMs: z.number().int().optional().describe('Attente maximale d\'une place au plafond'),
      },
    },
    guarded(async (a: any, signal) => {
      const p = bench.pick(a.project);
      if (a.account && a.journey.includes('@')) throw new BenchError('replay : le compte se donne par account ou par parcours@compte, pas les deux.');
      const journey = a.account ? coupleName(a.journey, a.account) : await resolveJourneyName(p.pool, a.journey, p.id);
      const { run, files, waitedMs } = await agentReplay(p, journey, a.agent, undefined, { ms: a.waitMs ?? 0, signal });
      if (mission !== null && typeof run.run === 'number') await markRow(p.pool, 'run', run.run, mission);
      return Object.assign(replayReply(run, files, a.detail === true, p.rules), a.waitMs ? { placeWaitedMs: waitedMs } : {}, { [denseReply]: a.detail !== true });
    }),
  );

  register(
    'rehearse',
    {
      title: 'Rejeu d\'essai',
      description:
        'Rejoue sans navigateur visible les pas d\'un enregistrement non validé, session ouverte ou proposition en attente, avec des variables neuves, et les compare aux pas enregistrés : ' +
        'issue (clean, deviations, failed, error), écarts groupés par zone, valeurs ignorées par règle, défauts d\'affichage à toutes les largeurs. Aucune exécution, référence ni écart écrits en base. Sert à savoir, avant de proposer, que le parcours se rejoue. Arguments : session ou proposal.',
      inputSchema: { session: z.string().optional(), proposal: z.number().int().optional() },
    },
    guarded(async ({ project: name, ...a }: any) => {
      if (m?.role === 'validator' && a.session !== undefined) throw new BenchError('rehearse : le validateur rejoue une proposition (proposal), pas une session.');
      return rehearse(a.session !== undefined ? bench.ofSession(a.session, name) : await bench.owner('proposal', a.proposal, name), a);
    }),
  );

  register(
    'propose_replacement',
    {
      title: 'Proposer un remplacement',
      description:
        'Remplace la référence par une exécution en écart. Auto-appliqué immédiatement dès que 0 défaut d\'affichage (sauf proposeOnly: true). ' +
        'explanations est facultatif : sans explanations, reason couvre tous les écarts de l\'exécution.',
      inputSchema: {
        run: z.number().int(),
        agent: z.string(),
        reason: z.string(),
        files: z.array(z.string()).optional().describe('Vos fichiers ou dossiers (facultatif)'),
        explanations: z.array(
          z.object({ deviation: z.number().int().optional(), deviations: z.array(z.number().int()).optional(), file: z.string().optional(), explanation: z.string() }),
        ).optional().describe('Explications détaillées par écart ou fichier (facultatif : reason suffit)'),
        proposeOnly: z.boolean().optional().describe('Laisse la proposition en attente au lieu de l\'activer directement'),
      },
    },
    guarded(async ({ project: name, ...a }: any) => {
      const owner = await bench.owner('run', a.run, name);
      const created = await proposals.proposeReplacement(owner, { ...a, mission });
      if (!a.proposeOnly && typeof created?.proposal === 'number') {
        const runRow = await one<{ capture_id: number }>(owner.pool, 'select capture_id from run where id = $1', [a.run]);
        const defectCount = runRow ? await proposals.displayDefectCount(owner.pool, runRow.capture_id) : 0;
        if (defectCount === 0) {
          const actor = m?.agent || a.agent;
          const applied = await review.decide(
            owner.pool,
            created.proposal,
            'validated',
            actor,
            a.reason || `Référence mise à jour par ${actor}`,
          );
          return { ...created, status: 'validated', validation: proposals.appliedValidation(applied.reference, actor), reference: applied.reference, autoApplied: true };
        }
      }
      return created;
    }),
  );

  register(
    'change_response',
    {
      title: 'Réponse au changement',
      description:
        'Donne la réponse du banc au dernier changement de code, attend la réponse au premier changement après le numéro after, ou lit la réponse du changement numéro change. ' +
        'La réponse dit les parcours rejoués, chaque écart pas à pas avec sa classe, ses valeurs, sa trace et les fonctions modifiées exécutées, et le code modifié non exercé. ' +
        'change.state donne l\'état des sources avant et après le changement, et operation quand le changement est un changement de branche ou un retour à un commit. ' +
        'Avec paths, seuls comptent les changements qui portent un de ces fichiers ou dossiers (les changements des autres agents sont sautés). Réponse courte par défaut (lignes en plages, écarts groupés par zone de la page) ; detail: true rend tout. Arguments : after, change, paths, waitMs, detail, tous facultatifs.',
      inputSchema: {
        detail: z.boolean().optional().describe('true : réponse complète, chaque ligne et chaque écart avec sa trace'),
        paths: z.array(z.string()).optional().describe('Vos fichiers ou dossiers, par exemple ["sample-app/features/shelf/"] ou ["features/shelf"]'),
        after: z.number().int().optional().describe('Numéro du dernier changement déjà lu'),
        change: z.number().int().optional().describe('Numéro du changement dont lire la réponse'),
        waitMs: z.number().int().optional().describe('Attente maximale, 60000 par défaut'),
      },
    },
    guarded(async (a: any, signal) => {
      const p = a.change !== undefined && (await one(bench.shared.pool, 'select 1 from code_change where id = $1', [a.change])) ? await bench.owner('code_change', a.change, a.project) : bench.pick(a.project);
      return Object.assign(await awaitResponse(p, a.after, a.waitMs ?? 60000, a.change, a.paths, a.detail === true, signal), { [denseReply]: a.detail !== true });
    }),
  );

  register(
    'deviation_read',
    { title: 'Lire un écart', description: 'Détail d\'un écart : pas de référence, pas observé, couverture et trace complète du pas. Arguments : deviation.', inputSchema: { deviation: z.number().int() } },
    guarded(async (a: any) => deviationDetail(await bench.owner('deviation', a.deviation, a.project), a.deviation)),
  );

  register(
    'app_restart',
    {
      title: 'Relancer une application',
      description:
        'Relit le contrat du projet, arrête l\'application lancée par le banc et ses processus enfants, la relance et attend sa route de santé, comme ctb app restart. ' +
        'Annonce la relance (aucun nouveau rejeu du projet ne démarre) et attend la fin de ses rejeux en cours et de ses sessions actives ; force: true relance sans attendre et nomme ce qu\'elle coupe. ' +
        'Refuse une cible externe. Arguments : project, force.',
      inputSchema: { force: z.boolean().optional() },
    },
    guarded((a: any) => appRestart(bench.pick(a.project).name, Boolean(a.force))),
  );

  register(
    'run_read',
    {
      title: 'Lire un rejeu',
      description:
        'Détail d\'une exécution : parcours, issue, durée ; chaque pas avec action, issue, erreur, écarts et défauts d\'affichage ; pour le pas en échec, arbre d\'accessibilité au moment de l\'échec (failure.aria) ; ' +
        'écarts groupés par zone ; défauts d\'affichage par règle et largeur, avec le sélecteur de l\'élément (display[].elements[].element), trois par groupe (more : les omis) ou tous avec allElements. Arguments : run, allElements.',
      inputSchema: { run: z.number().int(), allElements: z.boolean().optional() },
    },
    guarded(async (a: any) => {
      const p = await bench.owner('run', a.run, a.project);
      return runReading({ pool: p.pool, rulesOf: async () => p.rules }, a.run, { allElements: a.allElements });
    }),
  );

  register(
    'step_screen',
    {
      title: 'Écran d\'un pas',
      description:
        'Copie de la fenêtre après un pas d\'un parcours de navigateur (image JPEG), avec rejeu, capture, largeur et hauteur. ' +
        'run : l\'écran de ce rejeu, s\'il le garde encore ; journey : l\'écran du dernier rejeu propre du parcours. Le banc ne garde que les écrans ' +
        'du dernier rejeu propre de chaque parcours ; un rejeu sans écran est refusé avec sa raison et le rejeu qui l\'a. width (avec run) : image de la mesure d\'affichage à cette largeur, gardée aux largeurs en défaut ; sinon refus qui nomme les largeurs disponibles. Arguments : step, et run ou journey, width.',
      inputSchema: { step: z.number().int().min(1), run: z.number().int().optional(), journey: z.string().optional(), width: z.number().int().min(1).optional() },
    },
    async (a: any) => {
      try {
        if ((a.run === undefined) === (a.journey === undefined)) throw new BenchError('step_screen : donnez run ou journey, un seul des deux.');
        if (a.width !== undefined && a.run === undefined) throw new BenchError('step_screen : width va avec run.');
        let shot: StepScreen;
        if (a.run !== undefined) {
          const p = await bench.owner('run', a.run, a.project);
          shot = await runScreen(p.pool, a.run, a.step, a.width);
        } else {
          const p = bench.pick(a.project);
          const journey = await resolveJourneyName(p.pool, a.journey, p.id);
          const found = await screenOf(p.pool, p.name, journey, a.step);
          if (!found) throw new BenchError(`${journey} : pas d'écran du pas ${a.step} ; le banc garde les écrans du dernier rejeu propre d'un parcours de navigateur, et ce parcours n'en a pas pour ce pas.`);
          shot = { ...found, journey, project: p.name, step: a.step };
        }
        const { jpeg, ...facts } = shot;
        return {
          content: [
            { type: 'image' as const, data: jpeg.toString('base64'), mimeType: 'image/jpeg' },
            { type: 'text' as const, text: replyText(facts) },
          ],
        };
      } catch (error) {
        return failure(error);
      }
    },
  );

  register(
    'run_trace',
    {
      title: 'Lire la trace d\'un rejeu',
      description:
        'Trace d\'une exécution, pas par pas : arbre des spans de toutes les sources et de tous les services (service, nom, décalage, durée, erreur avec le message de son exception), ' +
        'requête et réponse du pas rattachées à leur span, branche « après la réponse » (span tardif ou lié), fichiers exécutés avec version et lignes. ' +
        'Les valeurs des paramètres SQL ne sont jamais rendues. Arguments : run.',
      inputSchema: { run: z.number().int() },
    },
    guarded(async (a: any) => {
      const p = await bench.owner('run', a.run, a.project);
      const trace = await readRunTrace(p.pool, a.run);
      if (!trace) throw new BenchError(`Exécution inconnue : ${a.run}.`);
      return trace;
    }),
  );

  register(
    'project_status',
    {
      title: 'Bilan du projet',
      description:
        'Bilan des parcours actifs d\'après leur dernier rejeu contre la référence active : nombres propres, en écart, en échec, en erreur, jamais rejoués ; ' +
        'pour chaque parcours non propre, rejeu, premier pas fautif, cause en une ligne, demandeur et code rejoué (standing : commit, uncommitted pour l\'arbre non commité, stale, unknown) ; ' +
        'causes communes à plusieurs parcours ; jugements qualitatifs ouverts par gravité, et le plus grave (judgments). Aucun argument.',
      inputSchema: {},
    },
    guarded((a: any) => {
      const p = bench.pick(a.project);
      return projectStatus(p.pool, p, p.server.pid ?? null);
    }),
  );

  register(
    'watch_pause',
    {
      title: 'Suspendre les rejeux sur changement',
      description:
        'Suspend, reprend ou lit les rejeux déclenchés par un changement de fichier du projet, le temps d\'un diagnostic. Les fichiers changés pendant la pause ' +
        `s'accumulent et partent ensemble à la reprise ; la reprise est automatique au bout de minutes (30 par défaut, ${pauseMaxMinutes} au plus). ` +
        'Les rejeux demandés (ctb run, replay) restent permis. Arguments : project, action (pause, resume, read), minutes, by.',
      inputSchema: {
        project: z.string().optional(),
        action: z.enum(['pause', 'resume', 'read']).optional(),
        minutes: z.number().positive().optional(),
        by: z.string().optional(),
      },
    },
    guarded(async (a: any) => {
      const p = bench.pick(a.project);
      const state =
        a.action === 'pause' ? await pauseWatch(p, a.minutes, a.by ?? null) : a.action === 'resume' ? await resumeWatch(p) : pauseState(p);
      return { project: p.name, running: p.changeRunning, ...state };
    }),
  );

  register(
    'proposal_read',
    {
      title: 'Lire une proposition',
      description:
        'Vue d\'une proposition : référence comparée (et son remplacement éventuel depuis), sources vues avant et après (déplacements au contenu identique), écarts par explication et par zone, ' +
        'pour un réenregistrement la comparaison avec la référence comparée, valeurs ignorées par règle, et chaque pas par ce qui change depuis le précédent ; detail: true rend chaque pas en entier. ' +
        'Défauts d\'affichage bloquants par règle et largeur (display : éléments, valeur, détail, pas ; displayDefectCount) ; en attente, pending dit ce qui retient la proposition (hold : activation, display ou validation), sa raison et la commande suivante. ' +
        'Avec waitMs, attend la décision (120000 au plus), rend la main dès qu\'elle est prise ou que la référence comparée est remplacée, et rend la décision seule : statut, validateur (by), raison, référence née de la validation ; ' +
        'avec waitMs et detail: true, la décision attendue puis chaque pas en entier. Arguments : proposal, waitMs, detail (facultatifs).',
      inputSchema: {
        proposal: z.number().int(),
        waitMs: z.number().int().optional().describe('Attente maximale de la décision'),
        detail: z.boolean().optional().describe('true : chaque pas en entier'),
        allElements: z.boolean().optional().describe('true : tous les éléments de chaque groupe de défauts d\'affichage (detail les donne tous)'),
      },
    },
    guarded(async (a: any, signal) => {
      const p = await bench.owner('proposal', a.proposal, a.project);
      if (a.waitMs && !a.detail) return review.decisionOf(p.pool, a.proposal, a.waitMs, review.maxWaitMs, signal);
      const wait = a.waitMs ? await review.awaitDecision(p.pool, a.proposal, a.waitMs, review.maxWaitMs, signal) : undefined;
      return { ...(wait ? { wait } : {}), ...(a.detail ? await review.proposalDetail(p.pool, p.rules, a.proposal) : await proposals.proposalView(p, a.proposal, Boolean(a.allElements))) };
    }),
  );

  register(
    'proposal_withdraw',
    {
      title: 'Retirer une proposition',
      description: 'Retire votre proposition en attente : état withdrawn, aucune référence ne change. Seul le proposant la retire. Arguments : proposal, agent (votre nom).',
      inputSchema: { proposal: z.number().int(), agent: z.string() },
    },
    guarded(async (a: any) => review.withdraw((await bench.owner('proposal', a.proposal, a.project)).pool, a.proposal, a.agent)),
  );

  register(
    'journey_retire',
    {
      title: 'Retirer un parcours',
      description:
        'Retire un parcours de son projet : sa référence active cesse de l\'être, l\'auteur et la raison sont consignés, son historique reste en base. ' +
        'Il n\'est plus listé, rejoué par produit ni projeté. Refuse un nom inconnu. Arguments : journey (parcours[@compte]), project, agent, reason.',
      inputSchema: { journey: z.string(), project: z.string().optional(), agent: z.string(), reason: z.string() },
    },
    guarded(async (a: any) => {
      const p = bench.pick(a.project);
      return review.retireJourney(p.pool, { id: p.id, name: p.name }, { journey: await resolveJourneyName(p.pool, a.journey, p.id), agent: a.agent, reason: a.reason, mission });
    }),
  );

  register(
    'journey_restore',
    {
      title: 'Remise en état d\'un parcours',
      description:
        'Lit ou pose la remise en état d\'un parcours existant, sans le réenregistrer : ses restore derniers pas sont toujours joués, même après l\'échec d\'un pas précédent, ' +
        'au rejeu, au rejeu d\'essai et en CI, pour rendre un état global qu\'il a changé (langue, réglage). restore: 0 la retire ; sans restore : lecture. ' +
        'Arguments : journey (parcours[@compte]), project, agent (pour poser), restore.',
      inputSchema: { journey: z.string(), project: z.string().optional(), agent: z.string().optional(), restore: z.number().int().min(0).optional() },
    },
    guarded(async (a: any) => {
      const p = bench.pick(a.project);
      const journey = await resolveJourneyName(p.pool, a.journey, p.id);
      if (a.restore === undefined) return readRestore(p.pool, { id: p.id, name: p.name }, journey);
      if (!a.agent) throw new BenchError('agent : votre nom, pour poser la remise en état d\'un parcours.');
      return setRestore(p.pool, { id: p.id, name: p.name }, journey, a.restore, a.agent);
    }),
  );

  register(
    'journey_concurrency',
    {
      title: 'Concurrence d\'un parcours',
      description:
        'Lit ou pose la concurrence d\'un parcours existant, sans le réenregistrer. exclusive: true : le parcours tourne seul dans son projet. ' +
        'group : groupe d\'état nommé, ses parcours ne se chevauchent pas entre eux et tournent avec le reste. exclusive: false sans group : parallèle. ' +
        'Sans exclusive ni group : lecture. Pour un état global du serveur que le parcours ne peut pas isoler ; le parcours remet quand même l\'état de départ. ' +
        'Arguments : journey (parcours[@compte]), project, agent (pour poser), exclusive, group.',
      inputSchema: {
        journey: z.string(),
        project: z.string().optional(),
        agent: z.string().optional(),
        exclusive: z.boolean().optional(),
        group: z.string().nullable().optional().describe("Groupe d'état : minuscules, chiffres et tirets"),
      },
    },
    guarded(async (a: any) => {
      const p = bench.pick(a.project);
      const journey = await resolveJourneyName(p.pool, a.journey, p.id);
      if (a.exclusive === undefined && a.group === undefined) {
        const read = await concurrency.readConcurrency(p.pool, { id: p.id, name: p.name }, journey);
        return { ...read, ...(await fileView(p.pool, p.id, journey, read)) };
      }
      if (!a.agent) throw new BenchError('agent : votre nom, pour poser la concurrence d\'un parcours.');
      const set = await concurrency.applyConcurrency(p.pool, { id: p.id, name: p.name }, journey, { exclusive: a.exclusive, group: a.group }, a.agent, 'mcp');
      return { ...set, ...(await fileView(p.pool, p.id, journey, set)) };
    }),
  );

  register(
    'proposal_wait',
    {
      title: 'Attendre une proposition',
      description:
        'Rend la première proposition en attente de numéro supérieur à after (sans after : la plus ancienne en attente), dès qu\'elle existe, ou proposal null au bout de waitMs (60000 par défaut, 120000 au plus). Arguments : after, waitMs, facultatifs.',
      inputSchema: {
        after: z.number().int().optional().describe('Numéro de la dernière proposition déjà vue'),
        waitMs: z.number().int().optional().describe('Attente maximale, 60000 par défaut'),
      },
    },
    guarded((a: any, signal) => {
      const p = bench.pick(a.project);
      return review.awaitProposal(p.pool, a.after, a.waitMs ?? 60000, review.maxWaitMs, p.id, signal);
    }),
  );

  register(
    'coverage_read',
    {
      title: 'Couverture',
      description:
        'Part de l\'application exercée par les références actives, par côté, fonctions par parcours, code modifié non exercé au dernier changement ; notAttributed : scripts aux lignes non rattachables et fichiers concernés, sans taux. ' +
        'summary: true : taux global, par côté, par dossier et les 20 fichiers aux plus nombreuses lignes sans exécution attestée. Arguments : summary (facultatif).',
      inputSchema: { summary: z.boolean().optional() },
    },
    guarded((a: any) => (a.summary ? coverageDigest(bench.pick(a.project)) : coverage(bench.pick(a.project)))),
  );

  register(
    'perf',
    {
      title: 'Performance de la base',
      description:
        'État de la base du banc : taille par table, cache, lectures séquentielles anormales, fichiers temporaires, verrous en attente, sessions en transaction ouverte, ' +
        'durée des rejeux et écart entre deux pas aux 50e et 95e centiles, écritures mesurées, requêtes les plus coûteuses ; un verdict par ligne avec son seuil. ' +
        'Arguments : sampleSeconds (fenêtre des compteurs, 10 par défaut, 120 au plus), windowMinutes (fenêtre des durées, 60 par défaut).',
      inputSchema: {
        sampleSeconds: z.number().int().min(1).max(120).optional(),
        windowMinutes: z.number().int().min(1).max(10080).optional(),
      },
    },
    guarded(async (a: any) => {
      const r = await perfReport(bench.shared.reader, { sampleSeconds: a.sampleSeconds ?? 10, windowMinutes: a.windowMinutes ?? 60, ingest: ingestFromExposition(exposition()), retention: retentionFromExposition(exposition()) });
      return { text: perfText(r), lines: r.lines, statements: r.state.statements };
    }),
  );

  register(
    'coverage_lines',
    {
      title: 'Lignes non couvertes',
      description:
        'Couverture d\'un fichier par plages de lignes, mêmes captures que coverage_read : plages sans exécution attestée (notAttestedRanges) et exécutées au démarrage seulement (startupOnlyRanges), chacune avec sa fonction englobante ; ' +
        'avec lines (« n » ou « a-b »), plages de cette zone et parcours qui l\'exécutent, avec leurs pas (range.executedBy). Arguments : file (chemin du projet, avec ou sans son nom), lines (facultatif).',
      inputSchema: { file: z.string().describe('Fichier source, ex. store/lib/row.ts'), lines: z.string().optional().describe('Ligne ou plage : « 42 » ou « 40-60 »') },
    },
    guarded((a: any) => coverageLines(bench.pick(a.project), a.file, a.lines)),
  );

  register(
    'journey_search',
    {
      title: 'Chercher dans les parcours',
      description:
        'Recherche plein texte, sans casse, dans les pas des parcours actifs du projet : méthode, chemin, en-têtes, corps et assertions d\'un pas HTTP ; action, cible et texte d\'un pas de navigateur. ' +
        'Rend chaque ligne trouvée avec son parcours et son numéro de pas, puis (observed) les valeurs observées par les 300 dernières exécutions du projet qui contiennent le texte : variables résolues, arbre, textes, échanges HTTP, avec parcours, rejeu et pas. Arguments : text.',
      inputSchema: { text: z.string().describe('Texte cherché, ex. /api/apps ou « Enregistrer »') },
    },
    guarded(async (a: any) => {
      const p = bench.pick(a.project);
      return { ...(await searchJourneys(p, a.text)), observed: await searchObserved(p.pool, p.id, a.text) };
    }),
  );

  register(
    'journey_texts',
    {
      title: 'Texte des parcours',
      description: 'Texte de chaque parcours actif du projet, d\'un coup : HTTP en Hurl, navigateur un pas décrit par ligne. Aucun argument.',
      inputSchema: {},
    },
    guarded((a: any) => journeyTexts(bench.pick(a.project))),
  );

  register(
    'display_rules',
    {
      title: "Règles d'affichage",
      description: "Règles d'affichage en vigueur pour le projet, lues de sa configuration : largeurs, règles et leurs paramètres, valeurs de référence, exceptions avec leur raison. Aucun argument.",
      inputSchema: {},
    },
    guarded(async (a: any) => {
      const config = loadDisplay(bench.pick(a.project).contract);
      return config ? rulesInForce(config) : { display: 'aucune configuration d\'affichage dans le contrat' };
    }),
  );

  register(
    'query',
    {
      title: 'Interroger la base',
      description:
        'Requête SQL en lecture seule sur la base du banc, tous projets (tables project, journey, reference, proposal, validation, capture, capture_step, run, run_step, deviation, span, code_change, response, loop_event, feedback, judgment, chacune avec project_id ; vue reference_seen_source : version de chaque script vue par chaque référence active). ' +
        `limit lignes (${queryLimit.default} par défaut, ${queryLimit.max} au plus) à partir de offset ; total et next disent la coupe. Arguments : sql, limit, offset.`,
      inputSchema: { sql: z.string(), limit: z.number().int().optional(), offset: z.number().int().optional() },
    },
    guarded((a: any) => query(bench.shared.reader, a.sql, a.limit, a.offset)),
  );

  register(
    'feedback',
    {
      title: 'Retour d\'expérience',
      description: 'Enregistre votre retour sur le banc : ce qui a été lent, pénible, ambigu, manquant ou utile, avec le fait précis. Un retour autre qu\'utile reste ouvert jusqu\'à ce que feedback_follow_up consigne sa suite. Arguments : agent (votre nom), nature (lent, pénible, ambigu, manquant ou utile), text, about (facultatif : outil, réponse ou exécution concernés), delayMs (facultatif).',
      inputSchema: {
        agent: z.string(),
        nature: z.enum(['lent', 'pénible', 'ambigu', 'manquant', 'utile']),
        text: z.string(),
        about: z.string().optional().describe('Outil, réponse ou exécution concernés'),
        delayMs: z.number().int().optional(),
      },
    },
    guarded(async ({ project: name, ...a }: any) => {
      const named = name !== undefined ? bench.pick(name).id : await journeyProject(bench, `${a.about ?? ''} ${a.text ?? ''}`);
      const given = await feedback(bench.shared.pool, { ...a, project: named });
      if (mission !== null) await markRow(bench.shared.pool, 'feedback', given.feedback, mission);
      return given;
    }),
  );

  const followUp = {
    feedback: z.number().int().describe('Numéro du retour'),
    status: z.enum(['ouvert', 'corrigé', 'non retenu']),
    commit: z.string().optional().describe('Commit qui corrige le retour, obligatoire pour corrigé'),
    reason: z.string().optional().describe('Raison, obligatoire pour non retenu'),
    by: z.string().describe('Nom de qui consigne la suite'),
  };
  register(
    'feedback_follow_up',
    {
      title: 'Suite d\'un retour',
      description:
        'Consigne la suite donnée à un retour d\'expérience : corrigé (avec le commit qui le corrige), non retenu (avec la raison) ou ouvert de nouveau. ' +
        'Un retour utile n\'attend pas de suite. Arguments : feedback, status, commit, reason, by.',
      inputSchema: followUp,
    },
    guarded((a: any) => settleFeedback(bench.shared.pool, a)),
  );

  type Named = { project?: string };
  const judged = (tool: keyof typeof judgmentTools) => ({ ...judgmentToolTexts[tool], inputSchema: judgmentToolShapes[tool] });
  register('criteria', judged('criteria'), guarded(({ project: name }: Named) => judgmentTools.criteria(bench.pick(name))));
  register('judgments', judged('judgments'), guarded(({ project: name, ...a }: Named & Parameters<typeof judgmentTools.judgments>[1]) => judgmentTools.judgments(bench.pick(name), a)));
  register(
    'judge',
    judged('judge'),
    guarded(async ({ project: name, ...a }: Named & Parameters<typeof judgmentTools.judge>[1]) => judgmentTools.judge(a.run === undefined ? bench.pick(name) : await bench.owner('run', a.run, name), a, mission)),
  );
  register('judgment_follow_up', judged('judgment_follow_up'), guarded(({ project: name, ...a }: Named & Parameters<typeof judgmentTools.judgment_follow_up>[1]) => judgmentTools.judgment_follow_up(bench.pick(name), a, mission)));

  register(
    'tx_open',
    {
      title: 'Ouvrir une transaction de workspace',
      description:
        'Ouvre une transaction séquentielle exclusive sur le projet : vérifie la branche trunk et la propreté Git, capture S0 et verrouille l\'accès écrivain. Refusé si une transaction est déjà active. Arguments : taskRef, scope, ttl, ttlMs, branch, agent.',
      inputSchema: {
        taskRef: z.string().describe('Identifiant de la tâche ou du changement'),
        scope: z.array(z.string()).optional().describe('Fichiers ou dossiers annoncés dans la portée'),
        ttl: z.string().optional().describe('Durée du bail (ex. "30m", "2h")'),
        ttlMs: z.number().int().optional().describe('Durée du bail en millisecondes'),
        branch: z.string().optional().describe('Branche attendue ("trunk" par défaut)'),
        agent: z.string().optional().describe('Votre nom d\'agent'),
      },
    },
    guarded((a: any) =>
      openTransaction(bench.pick(a.project), txCaller(a.agent), {
        taskRef: a.taskRef,
        scope: a.scope,
        ttlMs: a.ttl ? parseDuration(a.ttl) : a.ttlMs,
        branch: a.branch,
      }),
    ),
  );

  register(
    'tx_status',
    {
      title: 'État de la transaction',
      description:
        'Lit la transaction active du projet (ou la transaction numérotée tx) : états S0/S1, portée déclarée, bilan annoncé vs écrit, verdict de relecture, commit et promotion. Passez includeOperations: true pour le journal complet des opérations.',
      inputSchema: {
        tx: z.number().int().optional().describe('Numéro de transaction à consulter'),
        includeOperations: z.boolean().optional().describe('Inclure le journal complet des opérations (false par défaut)'),
      },
    },
    guarded((a: any) => transactionStatus(bench.pick(a.project), a.tx, { includeOperations: a.includeOperations === true })),
  );

  register(
    'tx_finish',
    {
      title: 'Clore l\'édition d\'une transaction',
      description:
        'Clôt le droit d\'écriture du développeur, fige l\'état candidat S1 dans refs/ctb/states et calcule le bilan annoncé vs écrit et les fichiers non suivis pour la relecture. Arguments : tx, summary, agent (facultatifs).',
      inputSchema: {
        tx: z.number().int().optional().describe('Numéro de transaction'),
        summary: z.string().optional().describe('Résumé bref des changements'),
        agent: z.string().optional().describe('Votre nom d\'agent'),
      },
    },
    guarded((a: any) => finishTransaction(bench.pick(a.project), txCaller(a.agent), { tx: a.tx, summary: a.summary })),
  );

  register(
    'tx_scope',
    {
      title: 'Ajuster la portée d\'une transaction',
      description:
        'Ajoute (scope) ou retire (remove) des chemins dans la portée déclarée de la transaction active (fichiers ou dossiers du projet). Une relecture déjà rendue tombe : la transaction repasse à open et doit être de nouveau close par tx_finish puis relue. Arguments : scope, remove, tx, agent.',
      inputSchema: {
        scope: z.array(z.string()).optional().describe('Chemins à ajouter à la portée déclarée'),
        remove: z.array(z.string()).optional().describe('Chemins à retirer de la portée déclarée'),
        tx: z.number().int().optional().describe('Numéro de transaction'),
        agent: z.string().optional().describe('Votre nom d\'agent'),
      },
    },
    guarded((a: any) => extendTransactionScope(bench.pick(a.project), txCaller(a.agent), { tx: a.tx, scope: a.scope, remove: a.remove })),
  );

  register(
    'tx_sync',
    {
      title: 'Synchroniser trunk depuis le remote Git',
      description:
        'Avance en fast-forward strict la branche locale (trunk) depuis un remote Git (origin) lorsqu\'aucune transaction n\'est active et que le dossier est propre. Préserve les fichiers skip-worktree. Arguments : remote, sourceBranch, branch, agent (facultatifs).',
      inputSchema: {
        remote: z.string().optional().describe('Remote Git ("origin" par défaut)'),
        sourceBranch: z.string().optional().describe('Branche distante à suivre (CTB_GIT_BRANCH ou "main")'),
        branch: z.string().optional().describe('Branche locale attendue ("trunk" par défaut)'),
        agent: z.string().optional().describe('Votre nom d\'agent'),
      },
    },
    guarded((a: any) => syncTransactionBranch(bench.pick(a.project), txCaller(a.agent), { remote: a.remote, sourceBranch: a.sourceBranch, branch: a.branch })),
  );

  register(
    'tx_review',
    {
      title: 'Rendre le verdict de relecture',
      description:
        'Consigne le verdict accept ou changes_required d\'un relecteur distinct de l\'auteur sur l\'état candidat exact S1. Arguments : verdict, state, reason, tx, by.',
      inputSchema: {
        verdict: z.enum(['accept', 'changes_required']).describe('accept ou changes_required'),
        state: z.string().describe('Empreinte de l\'état candidat exact S1 relu'),
        reason: z.string().describe('Motivation du verdict'),
        tx: z.number().int().optional().describe('Numéro de transaction'),
        by: z.string().optional().describe('Nom du relecteur'),
      },
    },
    guarded((a: any) => reviewTransaction(bench.pick(a.project), txCaller(a.by), { tx: a.tx, verdict: a.verdict, state: a.state, reason: a.reason })),
  );

  register(
    'tx_commit',
    {
      title: 'Commiter la transaction sur trunk',
      description:
        'Vérifie l\'acceptation par un relecteur distinct sur S1 exact, la propreté Git, l\'absence de fichiers non suivis non autorisés, crée le commit propre sur trunk, vérifie tree(HEAD) === S1 et libère la file. Arguments : tx, message, agent (facultatifs).',
      inputSchema: {
        tx: z.number().int().optional().describe('Numéro de transaction'),
        message: z.string().optional().describe('Message du commit'),
        agent: z.string().optional().describe('Votre nom d\'agent'),
      },
    },
    guarded((a: any) => commitTransaction(bench.pick(a.project), txCaller(a.agent), { tx: a.tx, message: a.message })),
  );

  register(
    'tx_rollback',
    {
      title: 'Annuler la transaction',
      description:
        'Archive l\'état courant dans refs/ctb/states, restaure proprement le workspace à l\'état initial S0 (fichiers non suivis supprimés) et libère immédiatement la file. Arguments : tx, reason, agent (facultatifs).',
      inputSchema: {
        tx: z.number().int().optional().describe('Numéro de transaction'),
        reason: z.string().optional().describe('Raison de l\'annulation'),
        agent: z.string().optional().describe('Votre nom d\'agent'),
      },
    },
    guarded((a: any) => rollbackTransaction(bench.pick(a.project), txCaller(a.agent), { tx: a.tx, reason: a.reason })),
  );

  register(
    'tx_promote',
    {
      title: 'Promouvoir un état attesté vers main',
      description:
        'Réservé au rôle mainteneur / opérateur : avance main en fast-forward strict vers le commit attesté sur trunk livrant l\'état S (zéro merge, zéro MR) et pousse en fast-forward vers remote si push: true. Arguments : state, tx, targetBranch, remote, push, by (facultatifs).',
      inputSchema: {
        state: z.string().optional().describe('État nommé attesté S à promouvoir'),
        tx: z.number().int().optional().describe('Numéro de transaction commitée'),
        targetBranch: z.string().optional().describe('Branche cible ("main" par défaut)'),
        remote: z.string().optional().describe('Remote Git ("origin" par défaut)'),
        push: z.boolean().optional().describe('Pousser en fast-forward vers le remote (false par défaut)'),
        by: z.string().optional().describe('Nom de l\'opérateur'),
      },
    },
    guarded((a: any) =>
      promoteTransaction(bench.pick(a.project), txCaller(a.by), {
        state: a.state,
        tx: a.tx,
        targetBranch: a.targetBranch,
        remote: a.remote,
        push: a.push,
      }),
    ),
  );

  if (m) {
    register('mission_brief', { ...missionToolTexts.mission_brief, inputSchema: missionToolShapes.mission_brief }, guarded(() => brief(bench, m)));
    register('mission_end', { ...missionToolTexts.mission_end, inputSchema: missionToolShapes.mission_end }, guarded((a: any) => end(bench, m, a)));
  }

  return server;
}

/** Relance d'une application par la commande ctb app restart, qui tient les processus des applications ; sa sortie, ou son refus. */
function appRestart(project: string, force = false): Promise<{ project: string; restarted: string }> {
  const ctb = fileURLToPath(new URL(`../bin/ctb${path.extname(fileURLToPath(import.meta.url))}`, import.meta.url));
  return new Promise((resolve, reject) => {
    execFile(process.execPath, [ctb, 'app', 'restart', project, ...(force ? ['--force'] : [])], { timeout: 180000 }, (error, stdout, stderr) => {
      if (error) reject(new BenchError(`Relance de ${project} refusée ou en échec : ${(stderr || error.message).trim()}`));
      else resolve({ project, restarted: stdout.trim() });
    });
  });
}

/** Projet d'un parcours nommé dans un texte ; null sans parcours nommé. */
async function journeyProject(bench: Bench, text: string): Promise<number | null> {
  const row = await one<{ project_id: number }>(bench.shared.pool, 'select project_id from journey where position(name in $1) > 0 order by length(name) desc limit 1', [text]);
  return row?.project_id ?? null;
}

/** Refus HTTP 401 d'un appel MCP, avec la raison en message d'erreur JSON-RPC. */
function refuse(res: http.ServerResponse, body: unknown, message: string) {
  const id = body && typeof body === 'object' && !Array.isArray(body) ? ((body as { id?: unknown }).id ?? null) : null;
  res.writeHead(401, { 'content-type': 'application/json', 'www-authenticate': 'Bearer realm="continuous-test-bench"' });
  res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32001, message }, id }));
}

/** Serveur HTTP des outils : écoute sur `host`, sert /health et /ready par `probe`, /live et /mcp. */
export function startMcpHttp(bench: Bench, port: number, host = '127.0.0.1', probe?: HealthProbe): http.Server {
  const keeper = startKeeper(bench);
  const httpServer = http.createServer(async (req, res) => {
    if (probe && handleHealth(req, res, probe)) return;
    if (req.method === 'GET' && req.url === '/live') return bench.shared.live.serve(req, res);
    if (!req.url?.startsWith('/mcp')) {
      res.writeHead(404);
      res.end();
      return;
    }
    if (req.method !== 'POST') {
      res.writeHead(405, { allow: 'POST' });
      res.end();
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    let body: unknown;
    try {
      body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
      res.writeHead(400);
      res.end();
      return;
    }
    const who = await callerOf(bench.shared.pool, req.headers.authorization).catch((error) => ({ refused: `Jeton de mission non vérifié : ${(error as Error).message}` }));
    if ('refused' in who) return refuse(res, body, who.refused);
    const server = buildServer(bench, who.caller);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on('close', () => {
      void transport.close();
      void server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, body);
  });
  httpServer.on('close', () => keeper.stop());
  httpServer.requestTimeout = 0;
  httpServer.listen(port, host);
  return httpServer;
}
