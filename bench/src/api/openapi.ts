import { scopes } from './auth.ts';
import { errorStatus } from './errors.ts';
import { pageLimit } from './pagination.ts';
import { basePath, type Route } from './router.ts';
import { jsonSchemas, registry } from './schemas.ts';

const componentPrefix = '#/components/schemas/';

/** Schéma JSON nommé, sans ses clés de document autonome. */
function component(schema: Record<string, unknown>) {
  const { $schema, $id, ...rest } = schema;
  return rest;
}

function refOf(route: Route<unknown>): Record<string, unknown> {
  const meta = route.response ? registry.get(route.response) : undefined;
  const item = meta ? { $ref: componentPrefix + meta.id } : {};
  return route.list ? { type: 'object', properties: { items: { type: 'array', items: item }, next: { type: ['string', 'null'] } }, required: ['items', 'next'] } : item;
}

/** Document OpenAPI 3.1 des routes déclarées et des schémas du registre. */
export function openApiDocument(routes: Route<any>[], version: string) {
  const paths: Record<string, Record<string, unknown>> = {};
  for (const route of routes) {
    const names = [...route.path.matchAll(/\{(\w+)\}/g)].map((m) => m[1]);
    const parameters = [
      ...names.map((name) => ({ name, in: 'path', required: true, schema: { type: 'string' } })),
      ...(route.query ?? []).map((q) => ({
        name: q.name,
        in: 'query',
        required: false,
        description: q.description,
        schema: { type: q.type ?? 'string', ...(q.enum ? { enum: [...q.enum] } : {}) },
      })),
      ...(route.list
        ? [
            { name: 'cursor', in: 'query', required: false, description: 'Valeur next de la page précédente.', schema: { type: 'string' } },
            { name: 'limit', in: 'query', required: false, description: `Éléments par page, de 1 à ${pageLimit.max}.`, schema: { type: 'integer', minimum: 1, maximum: pageLimit.max, default: pageLimit.default } },
          ]
        : []),
    ];
    const ok = route.stream
      ? { description: 'Flux d\'événements ; chaque message porte id, event: bench-event et data : un événement en JSON.', content: { [route.stream]: { schema: { type: 'string' } } } }
      : {
          description: route.status === 202 ? 'Tâche inscrite ; son adresse est dans Location. La même clé d\'idempotence rend la même tâche avec le statut 200.' : 'Réponse.',
          content: Object.fromEntries((route.produces ?? ['application/json']).map((type) => [type, { schema: type === 'application/json' ? refOf(route) : { type: 'string' } }])),
        };
    const scopeList = route.scope === null ? [] : typeof route.scope === 'string' ? [route.scope] : [...route.scope];
    const bodyMeta = route.body ? registry.get(route.body) : undefined;
    paths[basePath + route.path] ??= {};
    paths[basePath + route.path][route.method.toLowerCase()] = {
      summary: route.summary,
      tags: [route.tag],
      operationId: `${route.method.toLowerCase()}${route.path.replace(/\{(\w+)\}/g, 'By-$1').replace(/[^a-zA-Z0-9]+(.)?/g, (_, c: string | undefined) => (c ? c.toUpperCase() : ''))}`,
      ...(parameters.length || route.headers?.length
        ? { parameters: [...parameters, ...(route.headers ?? []).map((h) => ({ name: h.name, in: 'header', required: false, description: h.description, schema: { type: 'string' } }))] }
        : {}),
      ...(bodyMeta ? { requestBody: { required: true, content: { 'application/json': { schema: { $ref: componentPrefix + bodyMeta.id } } } } } : {}),
      security: route.auth === 'mission' ? [{ missionBearer: [] }] : scopeList.map((scope) => ({ bearer: [scope] })),
      ...(route.auth === 'mission'
        ? { description: 'Authentification par jeton de mission (Authorization: Bearer ctbm_…).' }
        : scopeList.length
          ? { description: `Portée exigée : ${scopeList.join(' ou ')}.` }
          : {}),
      responses: {
        [route.status ?? 200]: ok,
        default: { description: 'Erreur.', content: { 'application/json': { schema: { $ref: componentPrefix + 'error' } } } },
      },
    };
  }
  const schemas = Object.fromEntries(Object.entries(jsonSchemas(componentPrefix)).map(([name, s]) => [name, component(s)]));
  return {
    openapi: '3.1.0',
    jsonSchemaDialect: 'https://json-schema.org/draft/2020-12/schema',
    info: {
      title: 'API du banc de test continu',
      version,
      description:
        'État du banc, rapports, couverture, tâches de rejeu et de baseline exécutées par le banc, missions d\'agents. Erreurs : { error: { code, message, details? } }, codes ' +
        Object.keys(errorStatus).join(', ') +
        '. Listes paginées par curseur. Portées : ' +
        scopes.join(', ') +
        '.',
    },
    servers: [{ url: '/' }],
    paths,
    components: {
      schemas,
      securitySchemes: {
        bearer: { type: 'http', scheme: 'bearer', description: 'Jeton créé par bench/bin/api-token.ts ; portées : ' + scopes.join(', ') + '.' },
        missionBearer: { type: 'http', scheme: 'bearer', description: 'Jeton de mission (ctbm_…) délivré par POST /api/v1/missions.' },
      },
    },
  };
}
