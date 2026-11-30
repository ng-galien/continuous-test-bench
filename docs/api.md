# API d'intégration

L'API sert l'état du banc en lecture, en JSON, sous `/api/v1`. C'est un processus à part qui lit la base du banc avec le rôle `bench_reader`.

## Lancer

```sh
node bench/bin/api.ts
```

| Variable | Défaut | Rôle |
|---|---|---|
| `CTB_API_HOST` | `127.0.0.1` | Adresse d'écoute |
| `CTB_API_PORT` | `4473` | Port d'écoute |
| `CTB_API_PG_HOST`, `CTB_API_PG_PORT` | socket et port de la base du banc | Base lue |
| `CTB_API_PG_USER` | `bench_reader` | Rôle de lecture |
| `CTB_API_POLL_MS` | `1000` | Relecture des événements pour le flux |

Hors de `127.0.0.1`, `::1` et `localhost`, le serveur refuse de démarrer tant qu'aucun jeton actif n'existe.

La table des jetons est créée par la migration `bench/sql/migrations/0020-api.sql`. Sans elle, les routes protégées rendent `503 token_store_missing`.

## Jetons

```sh
node bench/bin/api-token.ts create --label ci --scopes bench:read,events:read
node bench/bin/api-token.ts list
node bench/bin/api-token.ts revoke <id>
```

Le jeton s'affiche une seule fois, à sa création ; la base n'en garde que l'empreinte SHA-256. On l'envoie dans l'en-tête `Authorization: Bearer <jeton>`.

| Portée | Ouvre |
|---|---|
| `bench:read` | produits, projets, parcours, références, exécutions, écarts, changements, propositions |
| `events:read` | `/events`, `/events/stream` |

`/health`, `/openapi.json`, `/schemas` et `/schemas/{name}` se lisent sans jeton.

## Routes

| Route | Contenu |
|---|---|
| `GET /health` | `{status, version, database}` |
| `GET /openapi.json` | document OpenAPI 3.1 |
| `GET /schemas`, `GET /schemas/{name}` | schémas JSON des ressources |
| `GET /products`, `/products/{name}` | produits, projets et unités |
| `GET /projects`, `/projects/{project}` | projets et leur état : phase, instance, rejeux en cours |
| `GET /projects/{project}/journeys` | parcours d'un projet |
| `GET /projects/{project}/journeys/{name}` | un parcours et ses références |
| `GET /projects/{project}/journeys/{name}/references` | références d'un parcours |
| `GET /runs?project=&journey=&state=&change=` | exécutions |
| `GET /runs/{id}` | une exécution, ses écarts groupés, ses propositions |
| `GET /deviations?run=`, `/deviations/{id}` | écarts ; détail avec pas de référence, pas observé et trace |
| `GET /changes?project=`, `/changes/{id}` | changements de code ; détail avec la réponse du banc |
| `GET /proposals?project=&journey=&state=`, `/proposals/{id}` | propositions et leur décision |
| `GET /events?after=&kind=&project=` | événements du banc |
| `GET /events/stream?after=&kind=&project=` | flux `text/event-stream` |

Un parcours se désigne par son projet et son nom. Toute ressource qui nomme un parcours le rend sous la forme `journey: {project, name}`. Le filtre `journey` s'emploie donc toujours avec `project`.

## États

| Ressource | Codes |
|---|---|
| Exécution | `running`, `clean`, `deviations`, `failed`, `interrupted`, `error` |
| Proposition | `pending`, `validated`, `rejected`, `withdrawn` |
| Phase d'un projet | `idle`, `change-detected`, `app-restarting`, `replaying`, `other` (`label` donne le libellé du banc) |
| Instance d'un projet | `reachable`, `unreachable`, `unknown` |

## Pagination

Chaque liste rend `{items, next}`. Pour lire la page suivante, on repasse `next` en `?cursor=`. `next` vaut `null` à la dernière page. `?limit=` va de 1 à 500 (50 par défaut).

L'ordre est stable :
- exécutions, changements, propositions et écarts : du plus récent au plus ancien ;
- écarts d'une exécution et événements : par identifiant croissant ;
- produits, projets et parcours : par nom.

## Erreurs

Toute erreur a la même forme :

```json
{"error": {"code": "not_found", "message": "Exécution inconnue : 42.", "details": {}}}
```

| Code | Statut |
|---|---|
| `invalid_parameter`, `invalid_cursor` | 400 |
| `unauthorized` | 401 |
| `forbidden` | 403 |
| `not_found` | 404 |
| `method_not_allowed` | 405 |
| `internal` | 500 |
| `token_store_missing`, `database_unavailable` | 503 |

## Événements et reprise

Chaque message du flux porte `id:` (l'identifiant de l'événement), `event: bench-event` et `data:` (l'événement en JSON).

Après une coupure, on reprend avec l'en-tête `Last-Event-ID`, ce que fait `EventSource` de lui-même, ou avec `?after=<id>`. Le flux reprend juste après cet événement.

Sans point de départ, le flux commence aux événements à venir. `GET /events?after=<id>` rattrape les événements passés.
