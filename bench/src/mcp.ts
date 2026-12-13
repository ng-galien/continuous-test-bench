import http from 'node:http';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import * as z from 'zod';
import { baseline } from './baseline.ts';
import { BenchError } from './common.ts';
import { loadDisplay } from './config.ts';
import { one, queryLimit } from './db.ts';
import { rulesInForce } from './display/config.ts';
import type { Bench } from './engine.ts';
import { feedback, settleFeedback } from './feedback.ts';
import * as proposals from './proposals.ts';
import { products } from './products.ts';
import { coverage, deviationDetail, listJourneys, query } from './readings.ts';
import { natures } from './journey-description.ts';
import { awaitResponse, replayReply } from './response.ts';
import { rehearse } from './replay.ts';
import * as review from './review.ts';
import { agentReplay } from './selection.ts';
import { actAll, act, actHurl, actionVocabulary, closeSession, observe, openSession, undo } from './sessions.ts';
import { state } from './state.ts';
import { coupleName } from './accounts.ts';
import { markRow, parseDuration } from './missions.ts';
import {
  brief, callerOf, checkDeclaredName, declared, end, missionIdOf, missionOf, missionToolShapes, missionToolTexts, ownSession, projectFor, startKeeper, type Caller,
} from './mission-tools.ts';
import { allowed, missionInstructions } from './roles.ts';
import { closedNote } from './sessions.ts';
import { handleHealth, type HealthProbe } from './health.ts';
import { render, reportFormats } from './report/render.ts';
import { reportContextOf, reportOf, reportTarget } from './report/context.ts';
import { wsDelete, wsDiff, wsEdit, wsExec, wsGrep, wsList, wsRead, wsWrite } from './workspace-proxy.ts';
import {
  commitTransaction, finishTransaction, openTransaction, promoteTransaction, reviewTransaction, rollbackTransaction, transactionStatus,
  type TxCaller,
} from './workspace-tx.ts';

/** Demandeur enregistré d'une baseline lancée par l'outil hors mission sans by : il désigne le canal, pas une identité prouvée. */
export const declaredRequester = 'mcp (mode déclaré)';

const action = z
  .record(z.string(), z.any())
  .describe(
    'Une action sémantique, une seule clé : {"goto": "/chemin"}, {"click": {"role": "button", "name": "Enregistrer"}}, ' +
      '{"fill": {"label": "Titre", "value": "Dune"}}, {"select": {"label": "…", "option": "…"}}, {"press": {"key": "Enter", "label": "…"}}, {"reload": true}, {"revisit": 3}. Aucune coordonnée.',
  );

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
  "Banc de test continu. Vous vérifiez un parcours de l'application observée en pilotant le navigateur par session_open puis session_act ; " +
  'project nomme le projet ; facultatif quand un seul est inscrit, ou quand session, run, deviation, proposal ou change le désigne. ' +
  'chaque action renvoie les mesures du pas. Quand le comportement est correct, session_propose en fait une proposition de référence. ' +
  "Une autorité valide hors de ces outils. À chaque changement de code, le banc rejoue les parcours concernés : change_response donne sa réponse. " +
  'Donnez votre retour d\'expérience par feedback. Chaque outil refuse un argument inconnu en donnant les arguments admis. ' +
  'Mode déclaré : le nom d\'agent donné aux outils n\'est pas prouvé ; une mission du banc le prouve par son jeton (Authorization: Bearer).';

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
        const journeys = (await Promise.all(members.map(async (x) => (await listJourneys(x)).map((j) => ({ ...j, project: x.name }))))).flat();
        const pending = (await Promise.all(members.map((x) => review.pendingProposals(x.pool, x.id)))).flat();
        return {
          name: p.name, label: p.label, projects: members.map((x) => ({ name: x.name, state: state(x) })),
          units: p.units.map((u) => ({
            name: u.name, label: u.label, ci: u.ci,
            journeys: journeys.filter((j) => j.unit_id === u.id).map(({ unit_id, ...j }) => j),
            pendingProposals: pending.filter((j) => j.unit_id === u.id).map(({ unit_id, ...j }) => j),
          })),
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
        "Ouvre une session pour vérifier un parcours, nouveau (title obligatoire) ou existant (réenregistrement). Le pilote naît au premier pas : fenêtre de navigateur visible pour une action de page, client HTTP sans navigateur pour une requête ; un parcours ne mêle pas les deux. " +
        'Arguments : journey, agent, title (nouveau parcours), variables (facultatif). variables déclare les espaces de données propres à chaque exécution, par exemple {"shelf": {"kind": "unique", "prefix": "etagere"}} ; écrivez ensuite ${shelf} dans les actions. ' +
        'account : compte du projet sous lequel le parcours tourne ; le banc fait la connexion avant le premier pas : cookies du navigateur, ou en-tête Authorization: Bearer {{account_token}} ajouté aux requêtes HTTP. ' +
        'Le parcours et son compte forment un couple, nommé parcours@compte, avec sa référence ; sans compte, la connexion s\'écrit à la main.',
      inputSchema: {
        journey: z.string().describe('Nom du parcours : minuscules, chiffres et tirets ; parcours@compte désigne aussi le compte'),
        account: z.string().optional().describe('Compte déclaré par le projet'),
        agent: z.string().describe('Votre nom d\'agent'),
        title: z.string().optional(),
        variables: z.record(z.string(), z.object({ kind: z.literal('unique'), prefix: z.string() })).optional(),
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
        'session_undo retire le dernier pas. Plusieurs pas en un appel : actions [action, …] à la place de action ; l\'enregistrement s\'arrête au premier pas refusé, impossible ou retenu (stoppedAt : rang dans la liste, action, raison) ; ' +
        'la réponse résume chaque pas enregistré (recorded) et donne le détail du dernier (last). ' +
        'Parcours HTTP : hurl, un texte Hurl ; ses requêtes sont jouées et ajoutées à la session, puis toute la session est rejouée avec des variables neuves ; ' +
        'la réponse rend chaque pas (statut, corps, captured), les valeurs liées d\'elles-mêmes (bound) et text, le parcours complété des assertions déduites : exacte (==), liée (== {{variable}}), de forme (isInteger, isIsoDate, isUuid, matches). ' +
        'Corrigez text puis passez-le à session_propose. Arguments : session, et action, actions ou hurl.',
      inputSchema: {
        session: z.string(),
        action: action.optional(),
        actions: z.array(action).optional().describe('Plusieurs actions, exécutées dans l\'ordre jusqu\'au premier refus'),
        hurl: z.string().optional().describe('Parcours HTTP en texte Hurl'),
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
    'session_propose',
    {
      title: 'Proposer une référence',
      description:
        'Propose les pas enregistrés de la session comme référence du parcours, avec une raison, puis ferme la session. La validation se fait hors des outils des agents. ' +
        'hurl : le texte rendu par session_act, corrigé ; mêmes requêtes, captures et options ; ses assertions et valeurs ignorées remplacent celles des pas une fois vérifiées par un passage neuf. ' +
        'nature : nominal pour un parcours qui documente comment l\'utilisateur accomplit une action du produit (spec vivante), other pour une variante, un cas limite ou une non-régression ; ' +
        'un nominal porte intent, l\'action de l\'utilisateur en une phrase (« Pour retrouver une opération, l\'utilisateur cherche son libellé dans le journal »), et steps, un libellé lisible par pas dans l\'ordre (« Ouvrir le journal des opérations »). ' +
        'Sans nature : other pour un parcours nouveau, description reprise pour un parcours existant au même nombre de pas. Le validateur confirme la description avec la référence. ' +
        'Arguments : session, agent (votre nom), reason, unit (unité fonctionnelle), hurl, nature, intent, steps (facultatifs).',
      inputSchema: {
        session: z.string(),
        agent: z.string(),
        reason: z.string(),
        unit: z.string().optional().describe('Unité fonctionnelle requise'),
        hurl: z.string().optional().describe('Texte Hurl corrigé du parcours HTTP'),
        nature: z.enum(natures).optional().describe('nominal ou other'),
        intent: z.string().optional().describe('Action de l\'utilisateur en une phrase : « Pour …, l\'utilisateur … »'),
        steps: z.array(z.string()).optional().describe('Libellé lisible de chaque pas, dans l\'ordre'),
      },
    },
    guarded(async (a: any) => {
      const owner = bench.ofSession(a.session, a.project);
      const created = await proposals.proposeReference(owner, a.session, a.agent, a.reason, a.hurl, a.unit ?? m?.unit ?? undefined, mission, { nature: a.nature, intent: a.intent, labels: a.steps });
      if (m?.role === 'coder' && typeof created?.proposal === 'number') {
        const defects = await one<{ n: number }>(
          owner.pool,
          `select coalesce(sum(
             case
               when jsonb_typeof(cs.display) = 'array' then jsonb_array_length(cs.display)
               when jsonb_typeof(cs.display -> 'defects') = 'array' then jsonb_array_length(cs.display -> 'defects')
               else 0
             end
           ), 0)::int as n
             from proposal p join capture_step cs on cs.capture_id = p.capture_id
            where p.id = $1 and cs.display is not null`,
          [created.proposal],
        );
        if ((defects?.n ?? 0) === 0) {
          const applied = await review.decide(
            owner.pool,
            created.proposal,
            'validated',
            `${m.agent} (coder)`,
            a.reason || `Référence appliquée par ${m.agent}`,
          );
          const propRow = await one<{ journey_name: string }>(owner.pool, 'select journey_name from proposal where id = $1', [created.proposal]);
          const journeyName = propRow?.journey_name;
          let cleanRun: number | undefined;
          if (journeyName) {
            const replayed = await agentReplay(owner, journeyName, m.agent).catch(() => null);
            if (replayed && typeof replayed.run.run === 'number') {
              if (mission !== null) await markRow(owner.pool, 'run', replayed.run.run, mission);
              cleanRun = replayed.run.run;
            }
          }
          return { ...created, status: 'validated', reference: applied.reference, autoApplied: true, ...(cleanRun ? { verifiedRun: cleanRun } : {}) };
        }
      }
      return created;
    }),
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
        `Arguments : product, by (demandeur enregistré, facultatif ; sans by : « ${declaredRequester} »).`,
      inputSchema: { product: z.string(), by: z.string().optional() },
    },
    guarded(async (a: { product: string; by?: string }, signal) => baseline(bench.shared.pool, a.product, bench.projects, signal, a.by?.trim() || declaredRequester)),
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
        'Arguments : journey (parcours ou parcours@compte), account, agent, detail, facultatifs sauf journey.',
      inputSchema: { journey: z.string(), account: z.string().optional(), agent: z.string().optional(), detail: z.boolean().optional() },
    },
    guarded(async (a: any) => {
      const p = bench.pick(a.project);
      if (a.account && a.journey.includes('@')) throw new BenchError('replay : le compte se donne par account ou par parcours@compte, pas les deux.');
      const { run, files } = await agentReplay(p, coupleName(a.journey, a.account), a.agent);
      if (mission !== null && typeof run.run === 'number') await markRow(p.pool, 'run', run.run, mission);
      return Object.assign(replayReply(run, files, a.detail === true, p.rules), { [denseReply]: a.detail !== true });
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
        'Propose une exécution comme nouvelle référence. Chaque écart de l\'exécution doit recevoir une explication ; sinon la proposition est refusée, avec les écarts manquants groupés par fichier d\'origine et changement. ' +
        'Avec files (vos fichiers ou dossiers), les écarts dont l\'origine désignée ne tient qu\'aux fichiers des autres sont montrés comme tels au validateur, sans votre explication ; un écart sans origine désignée reste à expliquer. ' +
        'Une explication de fichier ne couvre pas un écart qui a aussi une autre origine : le dépôt est alors refusé avec cet écart et ses autres origines. ' +
        'Prévient quand une autre proposition attend sur le parcours. Arguments : run, agent, reason, explanations [{deviation, deviations ou file, explanation}], files (facultatif).',
      inputSchema: {
        run: z.number().int(),
        agent: z.string(),
        reason: z.string(),
        files: z.array(z.string()).optional().describe('Vos fichiers ou dossiers, par exemple ["features/shelf", "public/shelf"]'),
        explanations: z.array(
          z.object({ deviation: z.number().int().optional(), deviations: z.array(z.number().int()).optional(), file: z.string().optional(), explanation: z.string() }),
        ).describe('Une explication par écart, par groupe d\'écarts ({"deviations": [ids], "explanation": "…"}) ou pour tous les écarts venant d\'un fichier ({"file": "…", "explanation": "…"})'),
      },
    },
    guarded(async ({ project: name, ...a }: any) => {
      const owner = await bench.owner('run', a.run, name);
      const created = await proposals.proposeReplacement(owner, { ...a, mission });
      if (m?.role === 'coder' && typeof created?.proposal === 'number') {
        const defects = await one<{ n: number }>(
          owner.pool,
          `select coalesce(sum(
             case
               when jsonb_typeof(cs.display) = 'array' then jsonb_array_length(cs.display)
               when jsonb_typeof(cs.display -> 'defects') = 'array' then jsonb_array_length(cs.display -> 'defects')
               else 0
             end
           ), 0)::int as n
             from run r join capture_step cs on cs.capture_id = r.capture_id
            where r.id = $1 and cs.display is not null`,
          [a.run],
        );
        if ((defects?.n ?? 0) === 0) {
          const applied = await review.decide(
            owner.pool,
            created.proposal,
            'validated',
            `${m.agent} (coder)`,
            a.reason || `Référence mise à jour par ${m.agent}`,
          );
          // Rejoue aussitôt le parcours contre sa nouvelle référence pour remettre la QA au vert avant la revue.
          const propRow = await one<{ journey_name: string }>(owner.pool, 'select journey_name from proposal where id = $1', [created.proposal]);
          const journeyName = propRow?.journey_name;
          let cleanRun: number | undefined;
          if (journeyName) {
            const replayed = await agentReplay(owner, journeyName, m.agent).catch(() => null);
            if (replayed && typeof replayed.run.run === 'number') {
              if (mission !== null) await markRow(owner.pool, 'run', replayed.run.run, mission);
              cleanRun = replayed.run.run;
            }
          }
          return { ...created, status: 'validated', reference: applied.reference, autoApplied: true, ...(cleanRun ? { verifiedRun: cleanRun } : {}) };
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
    'proposal_read',
    {
      title: 'Lire une proposition',
      description:
        'Vue d\'une proposition : référence comparée (et son remplacement éventuel depuis), sources vues avant et après (déplacements au contenu identique), écarts par explication et par zone, ' +
        'pour un réenregistrement la comparaison avec la référence comparée, valeurs ignorées par règle, et chaque pas par ce qui change depuis le précédent ; detail: true rend chaque pas en entier. ' +
        'Avec waitMs, attend la décision (120000 au plus), rend la main dès qu\'elle est prise ou que la référence comparée est remplacée, et rend la décision seule : statut, validateur (by), raison, référence née de la validation ; ' +
        'avec waitMs et detail: true, la décision attendue puis chaque pas en entier. Arguments : proposal, waitMs, detail (facultatifs).',
      inputSchema: {
        proposal: z.number().int(),
        waitMs: z.number().int().optional().describe('Attente maximale de la décision'),
        detail: z.boolean().optional().describe('true : chaque pas en entier'),
      },
    },
    guarded(async (a: any, signal) => {
      const p = await bench.owner('proposal', a.proposal, a.project);
      if (a.waitMs && !a.detail) return review.decisionOf(p.pool, a.proposal, a.waitMs, review.maxWaitMs, signal);
      const wait = a.waitMs ? await review.awaitDecision(p.pool, a.proposal, a.waitMs, review.maxWaitMs, signal) : undefined;
      return { ...(wait ? { wait } : {}), ...(a.detail ? await review.proposalDetail(p.pool, p.rules, a.proposal) : await proposals.proposalView(p, a.proposal)) };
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
    { title: 'Couverture', description: 'Part de l\'application exercée par les références actives, fonctions par parcours, code modifié non exercé au dernier changement. Aucun argument.', inputSchema: {} },
    guarded((a: any) => coverage(bench.pick(a.project))),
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
        'Requête SQL en lecture seule sur la base du banc, tous projets (tables project, journey, reference, proposal, validation, capture, capture_step, run, run_step, deviation, span, code_change, response, loop_event, feedback, chacune avec project_id ; vue reference_seen_source : version de chaque script vue par chaque référence active). ' +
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

  register(
    'ws_list',
    {
      title: 'Lister les fichiers du workspace',
      description:
        'Liste les fichiers du projet : sur un état nommé immuable S (MVCC, sûr pendant qu\'un autre agent écrit) si state est donné, sinon dans le workspace courant. Exclut .git, les liens symboliques et les secrets. Arguments : prefix, state (facultatifs).',
      inputSchema: {
        prefix: z.string().optional().describe('Sous-dossier relatif du projet'),
        state: z.string().optional().describe('État nommé immuable S (ou préfixe >= 7 caractères hex)'),
      },
    },
    guarded((a: any) => wsList(bench.pick(a.project), { prefix: a.prefix, state: a.state })),
  );

  register(
    'ws_read',
    {
      title: 'Lire un fichier du workspace',
      description:
        'Lit un fichier texte UTF-8 du projet : sur un état nommé immuable S (MVCC) si state est donné, sinon sur le workspace courant. Refuse toute traversée, .git, lien symbolique et fichier de secrets. Arguments : path, state, startLine, endLine.',
      inputSchema: {
        path: z.string().describe('Chemin relatif au dossier du projet'),
        state: z.string().optional().describe('État nommé immuable S à lire'),
        startLine: z.number().int().optional().describe('Première ligne (dès 1)'),
        endLine: z.number().int().optional().describe('Dernière ligne incluse'),
      },
    },
    guarded((a: any) => wsRead(bench.pick(a.project), { path: a.path, state: a.state, startLine: a.startLine, endLine: a.endLine })),
  );

  register(
    'ws_grep',
    {
      title: 'Rechercher dans le workspace',
      description:
        'Recherche un motif texte ou expression régulière dans le projet : sur un état nommé immuable S (MVCC) si state est donné, sinon dans le workspace courant. Exclut .git, binaires, liens symboliques et secrets. Arguments : pattern, prefix, state, caseSensitive, maxMatches.',
      inputSchema: {
        pattern: z.string().describe('Motif ou expression régulière'),
        prefix: z.string().optional().describe('Sous-dossier ou fichier relatif'),
        state: z.string().optional().describe('État nommé immuable S'),
        caseSensitive: z.boolean().optional().describe('Sensible à la casse (true par défaut)'),
        maxMatches: z.number().int().optional().describe('Nombre maximal de correspondances (100 par défaut, 500 au plus)'),
      },
    },
    guarded((a: any) => wsGrep(bench.pick(a.project), { pattern: a.pattern, prefix: a.prefix, state: a.state, caseSensitive: a.caseSensitive, maxMatches: a.maxMatches })),
  );

  register(
    'ws_diff',
    {
      title: 'Comparer deux états du workspace',
      description:
        'Calcule le diff unifié entre deux états nommés immuables (fromState -> toState), ou entre fromState (ou baseState de la transaction active) et le workspace courant. Arguments : fromState, toState, path (facultatifs).',
      inputSchema: {
        fromState: z.string().optional().describe('État de départ S0'),
        toState: z.string().optional().describe('État cible S1 ; omis : workspace courant'),
        path: z.string().optional().describe('Filtre de fichier ou dossier relatif'),
      },
    },
    guarded((a: any) => wsDiff(bench.pick(a.project), { fromState: a.fromState, toState: a.toState, path: a.path })),
  );

  register(
    'ws_write',
    {
      title: 'Écrire un fichier du workspace',
      description:
        'Crée ou remplace un fichier texte UTF-8 dans le projet et capture automatiquement le nouvel état nommé dans refs/ctb/states. Réservé au détenteur de la transaction active. Arguments : path, content, createDirs, agent.',
      inputSchema: {
        path: z.string().describe('Chemin relatif au dossier du projet'),
        content: z.string().describe('Contenu texte complet du fichier'),
        createDirs: z.boolean().optional().describe('Créer les dossiers parents (true par défaut)'),
        agent: z.string().optional().describe('Votre nom d\'agent'),
      },
    },
    guarded((a: any) => wsWrite(bench.pick(a.project), txCaller(a.agent), { path: a.path, content: a.content, createDirs: a.createDirs })),
  );

  register(
    'ws_edit',
    {
      title: 'Modifier un fichier du workspace',
      description:
        'Remplace exactement oldText par newText dans un fichier existant et capture automatiquement le nouvel état nommé. Refuse un remplacement ambigu sauf replaceAll: true. Réservé au détenteur de la transaction active. Arguments : path, oldText, newText, replaceAll, agent.',
      inputSchema: {
        path: z.string().describe('Chemin relatif au dossier du projet'),
        oldText: z.string().describe('Texte exact à remplacer'),
        newText: z.string().describe('Texte de remplacement'),
        replaceAll: z.boolean().optional().describe('Remplacer toutes les occurrences (false par défaut)'),
        agent: z.string().optional().describe('Votre nom d\'agent'),
      },
    },
    guarded((a: any) => wsEdit(bench.pick(a.project), txCaller(a.agent), { path: a.path, oldText: a.oldText, newText: a.newText, replaceAll: a.replaceAll })),
  );

  register(
    'ws_delete',
    {
      title: 'Supprimer un fichier du workspace',
      description:
        'Supprime un fichier ordinaire du projet et capture automatiquement le nouvel état nommé. Réservé au détenteur de la transaction active. Arguments : path, agent.',
      inputSchema: {
        path: z.string().describe('Chemin relatif au dossier du projet'),
        agent: z.string().optional().describe('Votre nom d\'agent'),
      },
    },
    guarded((a: any) => wsDelete(bench.pick(a.project), txCaller(a.agent), { path: a.path })),
  );

  register(
    'ws_exec',
    {
      title: 'Exécuter une commande shell proxifiée',
      description:
        'Exécute une commande shell réelle (/bin/sh -c : grep, python3, pipes, node --test, etc.) avec environnement assaini sans secrets et délai borné. Pour le coder détenteur de la transaction active (sans state) : exécution en écriture dans /workspace et capture automatique de S1k. Pour le reviewer ou avec un state immuable explicite : exécution dans une vue OS en lecture seule (chmod -R a-w). Arguments : command, args, cwd, state, timeoutMs, agent.',
      inputSchema: {
        command: z.string().describe('Commande shell réelle (ex. "grep -rn foo src/ | wc -l" ou "node --test")'),
        args: z.array(z.string()).optional().describe('Arguments explicites facultatifs échappés pour le shell'),
        cwd: z.string().optional().describe('Sous-dossier relatif du projet'),
        state: z.string().optional().describe('État nommé immuable S à inspecter en vue OS lecture seule (optionnel)'),
        timeoutMs: z.number().int().optional().describe('Délai maximal en ms (30000 par défaut, 120000 au plus)'),
        agent: z.string().optional().describe('Votre nom d\'agent'),
      },
    },
    guarded((a: any) => wsExec(bench.pick(a.project), txCaller(a.agent), { command: a.command, args: a.args, cwd: a.cwd, state: a.state, timeoutMs: a.timeoutMs })),
  );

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
        'Lit la transaction active du projet (ou la transaction numérotée tx) : états S0/S1, portée déclarée, bilan annoncé vs écrit, verdict de relecture, commit, promotion et journal des opérations. Arguments : tx (facultatif).',
      inputSchema: {
        tx: z.number().int().optional().describe('Numéro de transaction à consulter'),
      },
    },
    guarded((a: any) => transactionStatus(bench.pick(a.project), a.tx)),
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
