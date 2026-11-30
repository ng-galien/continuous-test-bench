import { proposalStates, runStates } from './codes.ts';
import type { ApiDb } from './db.ts';
import { notFound } from './errors.ts';
import { listEvents, streamEvents } from './events.ts';
import { openApiDocument } from './openapi.ts';
import { parseLimit } from './pagination.ts';
import { listChanges, readChange } from './resources/changes.ts';
import { listProducts, listProjects, readProduct, readProject } from './resources/catalog.ts';
import { listProjectJourneys, readJourney, referencesOf } from './resources/journeys.ts';
import { listProposals, readProposal } from './resources/proposals.ts';
import { listDeviations, listRuns, readDeviation, readRun } from './resources/runs.ts';
import { enumFilter, intParam, journeyFilter, optionalInt, type Context, type Route } from './router.ts';
import * as s from './schemas.ts';

export const apiVersion = '1.0.0';

export type RouteOptions = { pollMs: number };

const page = (ctx: Context<ApiDb>) => ({ cursor: ctx.query.get('cursor'), limit: parseLimit(ctx.query.get('limit')) });

const projectParam = { name: 'project', description: 'Nom du projet.' };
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
        return { items: s.schemaNames(), next: null };
      },
    },
    {
      method: 'GET',
      path: '/schemas/{name}',
      scope: null,
      tag: 'service',
      summary: 'Schéma JSON d\'une ressource.',
      async handle(ctx) {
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
      method: 'GET', path: '/projects/{project}/journeys', scope: 'bench:read', tag: 'journeys', summary: 'Parcours d\'un projet.', response: s.Journey, list: true,
      handle: (ctx) => listProjectJourneys(ctx.db, ctx.params.project, page(ctx).cursor, page(ctx).limit),
    },
    {
      method: 'GET', path: '/projects/{project}/journeys/{name}', scope: 'bench:read', tag: 'journeys', summary: 'Un parcours et ses références.', response: s.JourneyDetail,
      handle: (ctx) => readJourney(ctx.db, ctx.params.project, ctx.params.name),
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
