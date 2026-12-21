import { proposalStates, runStates } from './codes.ts';
import type { ApiDb } from './db.ts';
import { notFound } from './errors.ts';
import { listEvents, streamEvents } from './events.ts';
import { openApiDocument } from './openapi.ts';
import { parseLimit } from './pagination.ts';
import { listChanges, readChange } from './resources/changes.ts';
import { listProducts, listProjects, readProduct, readProject } from './resources/catalog.ts';
import { describeJourney, journeyScreenReply, listProjectJourneys, readJourney, referencesOf } from './resources/journeys.ts';
import { listProposals, readProposal } from './resources/proposals.ts';
import { latestBaseline, listBaselines, readBaseline } from './resources/baselines.ts';
import { getJob, jobKinds, jobStates, listJobs, postBaseline, postReplay } from './resources/jobs.ts';
import { createMission, listMissions, readMission, renewKit, stopMission } from './resources/missions.ts';
import { coverageFormatOf, coverageOfProduct, coverageOfProject, formatOf, reportFor } from './resources/reports.ts';
import { diffProjectSource, listProjectSources, readProjectSource } from './resources/sources.ts';
import { coverageFormats, coverageSummarySchema, ctrfSchema, reportFormats, reportSchema } from '../report/index.ts';
import type { Scope } from './auth.ts';
import { jsonRpcContractSchema } from './jsonrpc.ts';
import { listDeviations, listRuns, readDeviation, readRun } from './resources/runs.ts';
import { readRunTrace } from '../run-trace.ts';
import { productCommit, projectCommit, projectState } from './resources/states.ts';
import { apiTxById, apiTxList, apiTxStatus } from './resources/transactions.ts';
import { apiWsApply, apiWsExec, apiWsScope, apiWsSnapshot, apiWsSync, maxApplyBodyBytes } from './resources/workspace.ts';
import { enumFilter, intParam, journeyFilter, optionalInt, type Context, type Route } from './router.ts';
import * as s from './schemas.ts';

export const apiVersion = '1.0.0';

export type RouteOptions = { pollMs: number };

const page = (ctx: Context<ApiDb>) => ({ cursor: ctx.query.get('cursor'), limit: parseLimit(ctx.query.get('limit')) });

const projectParam = { name: 'project', description: 'Nom du projet.' };
const formatParam = { name: 'format', description: 'json (ctb-report/1, défaut), ctrf, coverage-summary, junit, lcov ou cobertura.', enum: reportFormats };
const reportTypes = ['application/json', 'application/xml', 'text/plain'];
const coverageFormatParam = { name: 'format', description: 'json (défaut), coverage-summary, lcov ou cobertura ; junit et ctrf sont refusés : une couverture ne porte pas de résultats de tests.', enum: coverageFormats };
const idempotency = [{ name: 'Idempotency-Key', description: 'Clé d\'idempotence : la même demande avec la même clé rend la même tâche.' }];
const jobRead: readonly Scope[] = ['bench:read', 'jobs:run'];
const journeyParam = { name: 'journey', description: 'Nom du parcours ; s\'emploie avec project.' };

/** Routes de /api/v1 ; une route nouvelle s'ajoute à cette liste avec sa portée et son schéma. */
export function routes(options: RouteOptions): Route<ApiDb>[] {
  const list: Route<ApiDb>[] = [
    {
      method: 'GET',
      path: '/health',
      scope: null,
      tag: 'service',
      summary: 'Santé de l\'API et accès à la base du banc.',
      response: s.Health,
      async handle(ctx) {
        try {
          await ctx.db.pool.query('select 1');
          return { status: 'ok', version: 'v1', database: 'reachable' };
        } catch {
          return { status: 'degraded', version: 'v1', database: 'unreachable' };
        }
      },
    },
    {
      method: 'GET',
      path: '/openapi.json',
      scope: null,
      tag: 'service',
      summary: 'Document OpenAPI de l\'API.',
      async handle() {
        return openApiDocument(list, apiVersion);
      },
    },
    {
      method: 'GET',
      path: '/schemas',
      scope: null,
      tag: 'service',
      summary: 'Noms des schémas de ressource.',
      async handle() {
        return { items: [...s.schemaNames(), 'ctb-report', 'ctrf', 'coverage-summary', 'jsonrpc'].sort(), next: null };
      },
    },
    {
      method: 'GET',
      path: '/schemas/{name}',
      scope: null,
      tag: 'service',
      summary: 'Schéma JSON d\'une ressource.',
      async handle(ctx) {
        if (ctx.params.name === 'ctb-report') return reportSchema;
        if (ctx.params.name === 'ctrf') return ctrfSchema;
        if (ctx.params.name === 'coverage-summary') return coverageSummarySchema;
        if (ctx.params.name === 'jsonrpc') return jsonRpcContractSchema;
        const all = s.jsonSchemas('/api/v1/schemas/');
        const found = all[ctx.params.name];
        if (!found) throw notFound(`Schéma inconnu : ${ctx.params.name}.`);
        return found;
      },
    },
    {
      method: 'GET', path: '/products', scope: 'bench:read', tag: 'products', summary: 'Produits.', response: s.Product, list: true,
      handle: (ctx) => listProducts(ctx.db, page(ctx).cursor, page(ctx).limit),
    },
    {
      method: 'GET', path: '/products/{name}', scope: 'bench:read', tag: 'products', summary: 'Un produit.', response: s.Product,
      handle: (ctx) => readProduct(ctx.db, ctx.params.name),
    },
    {
      method: 'GET', path: '/projects', scope: 'bench:read', tag: 'projects', summary: 'Projets et leur état.', response: s.Project, list: true,
      handle: (ctx) => listProjects(ctx.db, page(ctx).cursor, page(ctx).limit),
    },
    {
      method: 'GET', path: '/projects/{project}', scope: 'bench:read', tag: 'projects', summary: 'Un projet et son état.', response: s.Project,
      handle: (ctx) => readProject(ctx.db, ctx.params.project),
    },
    {
      method: 'GET', path: '/projects/{project}/commits/{commit}', scope: 'bench:read', tag: 'states', summary: 'Ce que le banc sait de l\'état que livre un commit du dépôt du projet ; lecture seule.', response: s.CommitReading,
      handle: (ctx) => projectCommit(ctx.db, ctx.params.project, ctx.params.commit),
    },
    {
      method: 'GET', path: '/projects/{project}/states/{state}', scope: 'bench:read', tag: 'states', summary: 'Fichiers d\'un état des sources, ou sa comparaison à un autre état (against).', response: s.StateReading,
      query: [{ name: 'against', description: 'État à comparer : fichiers ajoutés, retirés, modifiés pour aller de lui à l\'état demandé.' }],
      handle: (ctx) => projectState(ctx.db, ctx.params.project, ctx.params.state, ctx.query.get('against')),
    },
    {
      method: 'GET', path: '/projects/{project}/sources', scope: 'sources:read', tag: 'sources', summary: 'Liste les fichiers d\'un projet en lecture seule (SourceList), ou lit le contenu texte d\'un fichier (SourceRead, avec ?path= et optionnel &version= ou &state=).', response: s.SourceList,
      query: [
        { name: 'path', description: 'Chemin relatif du fichier à lire ; omis : liste les fichiers du projet.' },
        { name: 'version', description: 'Empreinte CTB (source_blob) à lire au lieu du fichier courant.' },
        { name: 'state', description: 'État nommé immuable S à lire (MVCC) au lieu du fichier courant.' },
        { name: 'prefix', description: 'Filtre de dossier lors du listage.' },
      ],
      handle: (ctx) => {
        const filePath = ctx.query.get('path');
        if (filePath !== null) return readProjectSource(ctx.db, ctx.params.project, filePath, ctx.query.get('version'), ctx.query.get('state'));
        return listProjectSources(ctx.db, ctx.params.project, ctx.query.get('prefix'));
      },
    },
    {
      method: 'GET', path: '/projects/{project}/sources/diff', scope: 'sources:read', tag: 'sources', summary: 'Comparaisons avant/après d\'un fichier du projet (états nommés CTB, staged/unstaged Git ou entre deux versions CTB).', response: s.SourceDiff,
      query: [
        { name: 'path', description: 'Chemin relatif du fichier.' },
        { name: 'from', description: 'Version CTB de départ (optionnelle).' },
        { name: 'to', description: 'Version CTB cible (optionnelle ; défaut : fichier courant).' },
        { name: 'fromState', description: 'État nommé CTB de départ S0 (optionnel).' },
        { name: 'toState', description: 'État nommé CTB cible S1 (optionnel ; défaut : fichier courant).' },
      ],
      handle: (ctx) =>
        diffProjectSource(ctx.db, ctx.params.project, ctx.query.get('path'), {
          from: ctx.query.get('from'),
          to: ctx.query.get('to'),
          fromState: ctx.query.get('fromState'),
          toState: ctx.query.get('toState'),
        }),
    },
    {
      method: 'GET', path: '/projects/{project}/transactions', scope: 'bench:read', tag: 'transactions', summary: 'Liste des transactions séquentielles de workspace d\'un projet.', response: s.WorkspaceTransactionList,
      query: [
        { name: 'state', description: 'Filtre sur l\'état de la transaction.' },
        { name: 'limit', description: 'Nombre maximal de transactions retournées (20 par défaut, 200 au plus).', type: 'integer' },
      ],
      handle: (ctx) => apiTxList(ctx.db, ctx.params.project, { state: ctx.query.get('state'), limit: optionalInt('limit', ctx.query.get('limit')) }),
    },
    {
      method: 'GET', path: '/projects/{project}/transactions/active', scope: 'bench:read', tag: 'transactions', summary: 'Transaction active du projet (ou dernière transaction connue) avec son bilan annoncé vs écrit.', response: s.WorkspaceTransactionStatus,
      query: [{ name: 'tx', description: 'Numéro de transaction spécifique (optionnel).', type: 'integer' }],
      handle: (ctx) => apiTxStatus(ctx.db, ctx.params.project, optionalInt('tx', ctx.query.get('tx'))),
    },
    {
      method: 'GET', path: '/transactions/{id}', scope: 'bench:read', tag: 'transactions', summary: 'Détail d\'une transaction de workspace et son journal d\'opérations.', response: s.WorkspaceTransaction,
      handle: (ctx) => apiTxById(ctx.db, intParam('id', ctx.params.id)),
    },
    {
      method: 'GET', path: '/projects/{project}/ws/snapshot', scope: null, auth: 'mission', tag: 'workspace',
      summary: 'Instantané des fichiers du workspace (ou d\'un état nommé immuable S) pour synchronisation locale POSIX (`ctb ws attach`), authentifié par jeton de mission.',
      query: [
        { name: 'state', description: 'État nommé immuable S à matérialiser en lecture seule (optionnel).' },
        { name: 'manifestOnly', description: 'Si 1/true, rend uniquement les chemins, modes et empreintes SHA-256 sans contenu base64.' },
      ],
      response: s.WorkspaceSnapshot,
      handle: (ctx) => apiWsSnapshot(ctx),
    },
    {
      method: 'POST', path: '/projects/{project}/ws/apply', scope: null, auth: 'mission', maxBodyBytes: maxApplyBodyBytes, tag: 'workspace',
      summary: 'Applique un lot de créations, modifications et suppressions locales dans le workspace de la transaction active et capture le nouvel état nommé.',
      body: s.WorkspaceApplyRequest, response: s.WorkspaceApplyResult,
      handle: (ctx) => apiWsApply(ctx),
    },
    {
      method: 'POST', path: '/projects/{project}/ws/exec', scope: null, auth: 'mission', tag: 'workspace',
      summary: 'Exécute une commande shell réelle (`/bin/sh -c`) sur le workspace (RW + capture d\'état pour le coder actif, vue OS lecture seule pour le reviewer).',
      body: s.WorkspaceExecRequest, response: s.WorkspaceExecResult,
      handle: (ctx) => apiWsExec(ctx),
    },
    {
      method: 'POST', path: '/projects/{project}/ws/scope', scope: null, auth: 'mission', tag: 'workspace',
      summary: 'Étend ou ajuste la portée déclarée de la transaction active (authentifié par jeton de mission coder).',
      body: s.WorkspaceScopeRequest, response: s.WorkspaceTransaction,
      handle: (ctx) => apiWsScope(ctx),
    },
    {
      method: 'POST', path: '/projects/{project}/ws/sync', scope: null, auth: 'mission', tag: 'workspace',
      summary: 'Synchronise la branche locale du workspace (`trunk`) par fast-forward strict depuis le remote Git lorsqu\'aucune transaction n\'est active.',
      body: s.WorkspaceSyncRequest, response: s.WorkspaceSyncResult,
      handle: (ctx) => apiWsSync(ctx),
    },
    {
      method: 'GET', path: '/products/{name}/commits/{commit}', scope: 'bench:read', tag: 'states', summary: 'Lecture d\'un commit du dépôt du produit : état de chaque projet et baselines qui les portent ; lecture seule.', response: s.ProductCommitReading,
      handle: (ctx) => productCommit(ctx.db, ctx.params.name, ctx.params.commit),
    },
    {
      method: 'GET', path: '/projects/{project}/journeys', scope: 'bench:read', tag: 'journeys', summary: 'Parcours d\'un projet.', response: s.Journey, list: true,
      handle: (ctx) => listProjectJourneys(ctx.db, ctx.params.project, page(ctx).cursor, page(ctx).limit),
    },
    {
      method: 'GET', path: '/projects/{project}/journeys/{name}', scope: 'bench:read', tag: 'journeys', summary: 'Un parcours et ses références.', response: s.JourneyDetail,
      handle: (ctx) => readJourney(ctx.db, ctx.params.project, ctx.params.name),
    },
    {
      method: 'POST', path: '/projects/{project}/journeys/{name}/description', scope: 'journeys:write', tag: 'journeys',
      summary: 'Change la description d\'un parcours : nature (nominal ou other), action de l\'utilisateur (intent), libellé de chaque pas (steps), auteur (by) ; publie journey-described.',
      body: s.DescriptionRequest, response: s.JourneyDetail,
      handle: (ctx) => describeJourney(ctx.db, ctx.params.project, ctx.params.name, ctx.body, ctx.token, 'api'),
    },
    {
      method: 'GET', path: '/projects/{project}/journeys/{name}/steps/{ordinal}/screen', scope: 'bench:read', tag: 'journeys',
      summary: 'Écran d\'un pas (image/jpeg), copie du dernier rejeu propre, sur la référence active, d\'un parcours nominal de navigateur.', produces: ['image/jpeg'],
      handle: (ctx) => journeyScreenReply(ctx.db, ctx.params.project, ctx.params.name, intParam('ordinal', ctx.params.ordinal)),
    },
    {
      method: 'GET', path: '/projects/{project}/journeys/{name}/references', scope: 'bench:read', tag: 'journeys', summary: 'Références d\'un parcours, la plus récente d\'abord.', response: s.Reference, list: true,
      async handle(ctx) {
        const items = await referencesOf(ctx.db, ctx.params.project, ctx.params.name);
        return { items, next: null };
      },
    },
    {
      method: 'GET', path: '/runs', scope: 'bench:read', tag: 'runs', summary: 'Exécutions, la plus récente d\'abord.', response: s.Run, list: true,
      query: [projectParam, journeyParam, { name: 'state', description: 'États, séparés par des virgules.', enum: runStates }, { name: 'change', description: 'Changement qui a déclenché l\'exécution.', type: 'integer' }],
      handle: (ctx) =>
        listRuns(
          ctx.db,
          { ...journeyFilter(ctx.query), states: enumFilter('state', ctx.query.get('state'), runStates), change: optionalInt('change', ctx.query.get('change')) },
          page(ctx).cursor,
          page(ctx).limit,
        ),
    },
    {
      method: 'GET', path: '/runs/{id}', scope: 'bench:read', tag: 'runs', summary: 'Une exécution, ses écarts groupés et ses propositions.', response: s.RunDetail,
      handle: (ctx) => readRun(ctx.db, intParam('id', ctx.params.id)),
    },
    {
      method: 'GET', path: '/runs/{id}/trace', scope: 'bench:read', tag: 'runs', summary: 'Trace d\'une exécution : arbre des spans par pas, branche après la réponse, fichiers exécutés.', response: s.RunTrace,
      async handle(ctx) {
        const runId = intParam('id', ctx.params.id);
        const trace = await readRunTrace(ctx.db.pool, runId);
        if (!trace) throw notFound(`Exécution inconnue : ${runId}.`);
        return trace;
      },
    },
    {
      method: 'GET', path: '/deviations', scope: 'bench:read', tag: 'runs', summary: 'Écarts ; ceux d\'une exécution dans l\'ordre, sinon les plus récents d\'abord.', response: s.Deviation, list: true,
      query: [{ name: 'run', description: 'Exécution.', type: 'integer' }],
      handle: (ctx) => listDeviations(ctx.db, optionalInt('run', ctx.query.get('run')), page(ctx).cursor, page(ctx).limit),
    },
    {
      method: 'GET', path: '/deviations/{id}', scope: 'bench:read', tag: 'runs', summary: 'Un écart, ses pas et sa trace.', response: s.DeviationDetail,
      handle: (ctx) => readDeviation(ctx.db, intParam('id', ctx.params.id)),
    },
    {
      method: 'GET', path: '/changes', scope: 'bench:read', tag: 'changes', summary: 'Changements de code, le plus récent d\'abord.', response: s.Change, list: true,
      query: [projectParam],
      handle: (ctx) => listChanges(ctx.db, ctx.query.get('project') || null, page(ctx).cursor, page(ctx).limit),
    },
    {
      method: 'GET', path: '/changes/{id}', scope: 'bench:read', tag: 'changes', summary: 'Un changement et la réponse du banc.', response: s.ChangeDetail,
      handle: (ctx) => readChange(ctx.db, intParam('id', ctx.params.id)),
    },
    {
      method: 'GET', path: '/proposals', scope: 'bench:read', tag: 'proposals', summary: 'Propositions, la plus récente d\'abord.', response: s.Proposal, list: true,
      query: [projectParam, journeyParam, { name: 'state', description: 'États, séparés par des virgules.', enum: proposalStates }],
      handle: (ctx) =>
        listProposals(ctx.db, { ...journeyFilter(ctx.query), states: enumFilter('state', ctx.query.get('state'), proposalStates) }, page(ctx).cursor, page(ctx).limit),
    },
    {
      method: 'GET', path: '/proposals/{id}', scope: 'bench:read', tag: 'proposals', summary: 'Une proposition, ses pas, ses écarts et sa décision.', response: s.ProposalDetail,
      handle: (ctx) => readProposal(ctx.db, intParam('id', ctx.params.id)),
    },
    {
      method: 'GET', path: '/runs/{id}/report', scope: 'bench:read', tag: 'reports', summary: 'Rapport d\'une exécution close.', response: s.Report, query: [formatParam], produces: reportTypes,
      handle: (ctx) => reportFor(ctx.db, { kind: 'run', id: intParam('id', ctx.params.id) }, formatOf(ctx.query.get('format'))),
    },
    {
      method: 'GET', path: '/changes/{id}/report', scope: 'bench:read', tag: 'reports', summary: 'Rapport d\'un changement : ses exécutions closes, ses fichiers, sa réponse.', response: s.Report, query: [formatParam], produces: reportTypes,
      handle: (ctx) => reportFor(ctx.db, { kind: 'change', id: intParam('id', ctx.params.id) }, formatOf(ctx.query.get('format'))),
    },
    {
      method: 'GET', path: '/baselines/{id}/report', scope: 'bench:read', tag: 'reports', summary: 'Rapport d\'une baseline : ses rejeux, sa demande, son issue.', response: s.Report, query: [formatParam], produces: reportTypes,
      handle: (ctx) => reportFor(ctx.db, { kind: 'baseline', id: intParam('id', ctx.params.id) }, formatOf(ctx.query.get('format'))),
    },
    {
      method: 'GET', path: '/products/{name}/report', scope: 'bench:read', tag: 'reports', summary: 'Rapport d\'un produit : par unité, la dernière exécution close de chaque parcours.', response: s.Report, query: [formatParam], produces: reportTypes,
      handle: (ctx) => reportFor(ctx.db, { kind: 'product', name: ctx.params.name }, formatOf(ctx.query.get('format'))),
    },
    {
      method: 'GET', path: '/projects/{project}/coverage', scope: 'bench:read', tag: 'reports', summary: 'Couverture des références actives d\'un projet.', response: s.Coverage, query: [coverageFormatParam], produces: reportTypes,
      handle: (ctx) => coverageOfProject(ctx.db, ctx.params.project, coverageFormatOf(ctx.query.get('format'))),
    },
    {
      method: 'GET', path: '/products/{name}/coverage', scope: 'bench:read', tag: 'reports', summary: 'Couverture des références actives d\'un produit.', response: s.Coverage, query: [coverageFormatParam], produces: reportTypes,
      handle: (ctx) => coverageOfProduct(ctx.db, ctx.params.name, coverageFormatOf(ctx.query.get('format'))),
    },
    {
      method: 'GET', path: '/products/{name}/baselines', scope: 'bench:read', tag: 'baselines', summary: 'Baselines d\'un produit, la plus récente d\'abord.', response: s.Baseline, list: true,
      handle: (ctx) => listBaselines(ctx.db, ctx.params.name, page(ctx).cursor, page(ctx).limit),
    },
    {
      method: 'GET', path: '/products/{name}/baselines/latest', scope: 'bench:read', tag: 'baselines', summary: 'Dernière baseline d\'un produit.', response: s.BaselineDetail,
      handle: (ctx) => latestBaseline(ctx.db, ctx.params.name),
    },
    {
      method: 'GET', path: '/baselines/{id}', scope: 'bench:read', tag: 'baselines', summary: 'Une baseline, ses versions attestées et ses rejeux.', response: s.BaselineDetail,
      handle: (ctx) => readBaseline(ctx.db, intParam('id', ctx.params.id)),
    },
    {
      method: 'POST', path: '/jobs/replay', scope: 'jobs:run', tag: 'jobs', summary: 'Demande le rejeu d\'un parcours ; le banc l\'exécute.', body: s.ReplayRequest, response: s.Job, status: 202, headers: idempotency,
      handle: (ctx) => postReplay(ctx),
    },
    {
      method: 'POST', path: '/jobs/baseline', scope: 'jobs:run', tag: 'jobs', summary: 'Demande la baseline d\'un produit ; le banc l\'exécute.', body: s.BaselineRequest, response: s.Job, status: 202, headers: idempotency,
      handle: (ctx) => postBaseline(ctx),
    },
    {
      method: 'GET', path: '/jobs', scope: jobRead, tag: 'jobs', summary: 'Tâches, la plus récente d\'abord.', response: s.Job, list: true,
      query: [{ name: 'kind', description: 'Sortes, séparées par des virgules.', enum: jobKinds }, { name: 'state', description: 'États, séparés par des virgules.', enum: jobStates }],
      handle: (ctx) =>
        listJobs(ctx.db, { kinds: enumFilter('kind', ctx.query.get('kind'), jobKinds), states: enumFilter('state', ctx.query.get('state'), jobStates) }, page(ctx).cursor, page(ctx).limit),
    },
    {
      method: 'GET', path: '/jobs/{id}', scope: jobRead, tag: 'jobs', summary: 'Une tâche, son état et ce qu\'elle a produit.', response: s.Job,
      handle: (ctx) => getJob(ctx.db, intParam('id', ctx.params.id)),
    },
    {
      method: 'POST', path: '/missions', scope: 'missions:manage', tag: 'missions', summary: 'Crée une mission d\'agent ; rend sa fiche et son kit, une seule fois.', body: s.MissionRequest, response: s.LaunchKit, status: 201,
      handle: (ctx) => createMission(ctx),
    },
    {
      method: 'GET', path: '/missions', scope: 'missions:manage', tag: 'missions', summary: 'Missions, la plus récente d\'abord, sans jeton ni kit.', response: s.Mission, list: true,
      query: [{ name: 'state', description: 'État de la mission.' }, projectParam],
      handle: (ctx) => listMissions(ctx.db, { state: ctx.query.get('state') || null, project: ctx.query.get('project') || null }, page(ctx).cursor, page(ctx).limit),
    },
    {
      method: 'GET', path: '/missions/{id}', scope: 'missions:manage', tag: 'missions', summary: 'Une mission, ses comptes et son journal, sans jeton ni kit.', response: s.MissionDetail,
      handle: (ctx) => readMission(ctx.db, intParam('id', ctx.params.id)),
    },
    {
      method: 'POST', path: '/missions/{id}/stop', scope: 'missions:manage', tag: 'missions', summary: 'Arrête une mission : jeton révoqué, sessions fermées par le banc.', body: s.StopRequest, response: s.MissionDetail,
      handle: (ctx) => stopMission(ctx, intParam('id', ctx.params.id)),
    },
    {
      method: 'POST', path: '/missions/{id}/kit', scope: 'missions:manage', tag: 'missions', summary: 'Renouvelle le jeton d\'une mission en cours ; rend le kit neuf, une seule fois.', response: s.LaunchKit,
      handle: (ctx) => renewKit(ctx, intParam('id', ctx.params.id)),
    },
    {
      method: 'GET', path: '/events', scope: 'events:read', tag: 'events', summary: 'Événements du banc, par identifiant croissant.', response: s.Event, list: true,
      query: [{ name: 'after', description: 'Identifiant après lequel lire.', type: 'integer' }, { name: 'kind', description: 'Sortes, séparées par des virgules.' }, projectParam],
      handle: (ctx) => listEvents(ctx.db, ctx.query, page(ctx).cursor, page(ctx).limit),
    },
    {
      method: 'GET', path: '/events/stream', scope: 'events:read', tag: 'events', summary: 'Flux des événements, repris par Last-Event-ID ou after.', stream: 'text/event-stream',
      query: [{ name: 'after', description: 'Identifiant après lequel reprendre.', type: 'integer' }, { name: 'kind', description: 'Sortes, séparées par des virgules.' }, projectParam],
      async handle(ctx) {
        await streamEvents(ctx.db, ctx.req, ctx.res, ctx.query, options.pollMs);
        return streaming;
      },
    },
  ];
  return list;
}

/** Valeur rendue par un gestionnaire qui a écrit lui-même sa réponse. */
export const streaming = Symbol('streaming');
