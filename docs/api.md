# API d'intégration

L'API sert l'état du banc, ses rapports et sa couverture en JSON sous `/api/v1`. Elle inscrit aussi des tâches de rejeu et de baseline, et gère les missions d'agents.

C'est un processus à part. Il lit la base du banc avec le rôle `bench_reader`. Il n'y écrit que deux choses :
- une ligne de la table `job` par tâche demandée ;
- une mission et son jeton, par les fonctions de `bench/src/missions.ts`, qui en consignent aussi les événements dans le journal du banc.

Il n'écrit dans aucune autre table. Le rejeu et la baseline sont exécutés par le processus du banc, qui prend les tâches inscrites.

## Lancer

`ctb up` démarre l'API avec le banc. Seule :

```sh
node bench/bin/api.ts
```

| Variable | Défaut | Rôle |
|---|---|---|
| `CTB_API_HOST` | `127.0.0.1` | Adresse d'écoute |
| `CTB_API_PORT` | `4473` | Port d'écoute |
| `CTB_API_PG_HOST`, `CTB_API_PG_PORT` | socket et port de la base du banc | Base lue |
| `CTB_API_PG_USER` | `bench_reader` | Rôle de lecture |
| `CTB_API_PG_WRITER_USER` | `bench` | Rôle d'écriture des tâches et des missions |
| `CTB_API_PG_ADMIN_USER` | `bench` | Rôle de gestion des jetons (`ctb api`) |
| `CTB_API_POLL_MS` | `1000` | Relecture des événements pour le flux |
| `CTB_PUBLIC_URL` | l'écran, `http://<listen>:<ports.screen>/` | Base des adresses d'écran dans les rapports |

Chaque variable a sa clé dans la configuration du banc (`api.*`, `reports.publicUrl`), voir [exploitation](exploitation.md) ;
`ctb config` affiche leur valeur et leur origine.

Hors de `127.0.0.1`, `::1` et `localhost`, le serveur refuse de démarrer tant qu'aucun jeton actif n'existe.

La table des jetons est créée par la migration `bench/sql/migrations/0020-api.sql`. Sans elle, les routes protégées rendent `503 token_store_missing`. La table des tâches et les portées `jobs:run` et `missions:manage` viennent de `0040-jobs.sql` ; la portée `sources:read` vient de `0070-sources-scope.sql` ; la portée `journeys:write` vient de `0080-journey-description.sql`.

## Jetons

```sh
node bench/bin/api-token.ts create --label ci --scopes bench:read,jobs:run
node bench/bin/api-token.ts create --label tableau          # lecture seule : bench:read, events:read
node bench/bin/api-token.ts list
node bench/bin/api-token.ts revoke <id>
```

Le jeton s'affiche une seule fois, à sa création ; la base n'en garde que l'empreinte SHA-256. On l'envoie dans l'en-tête `Authorization: Bearer <jeton>`.

Sans `--scopes`, un jeton reçoit `bench:read` et `events:read`, et rien d'autre. `jobs:run`, `missions:manage`, `sources:read` et `journeys:write` se demandent en les nommant.

| Portée | Ouvre |
|---|---|
| `bench:read` | produits, projets, parcours, références, exécutions, écarts, changements, propositions, rapports, couverture, baselines, lecture des tâches |
| `events:read` | `/events`, `/events/stream`, `events.subscribe` / `events.unsubscribe` |
| `jobs:run` | `POST /jobs/replay`, `POST /jobs/baseline` (une ligne `job`), `job.replay`, `job.baseline`, lecture des tâches |
| `missions:manage` | `/missions` : création, lecture, arrêt, kit |
| `sources:read` | `/projects/{project}/sources`, `/projects/{project}/sources/diff`, `source.list`, `source.read`, `source.diff` |
| `journeys:write` | `POST /projects/{project}/journeys/{name}/description`, `journeys.describe` : description d'un parcours |

`jobs:run` n'inscrit qu'une tâche : le banc seul rejoue ou lance la baseline, avec ses règles (une baseline à la fois par produit, plafonds de rejeux). Le libellé du jeton est le demandeur de la tâche, du rejeu et de la baseline.

`missions:manage` lance un agent avec les pouvoirs du rôle choisi : un mainteneur peut lancer une baseline par son outil `product_baseline` sans que le jeton porte `jobs:run` ; un proposant dépose des propositions. Cette portée se donne avec la même prudence que ces pouvoirs.

La lecture des missions exige aussi `missions:manage`. Une mission dit quel agent agit, sur quel projet, avec quel objectif et quelles limites : c'est l'information de qui gère les agents, pas une ressource de test.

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
| `GET /projects/{project}/journeys/{name}/steps/{ordinal}/screen` | écran d'un pas (`image/jpeg`) ; `404` sans copie |
| `POST /projects/{project}/journeys/{name}/description` `{nature, intent?, steps?, by}` | change la description d'un parcours (`journeys:write`) |
| `GET /runs?project=&journey=&state=&change=` | exécutions |
| `GET /runs/{id}` | une exécution, ses écarts groupés, ses propositions |
| `GET /runs/{id}/trace` | trace d'une exécution : par pas, arbre des spans (bench, navigateur, services), requête et réponse du pas sur leur span, branche après la réponse (spans tardifs ou liés), fichiers exécutés ; sans valeur de paramètre SQL |
| `GET /deviations?run=`, `/deviations/{id}` | écarts ; détail avec pas de référence, pas observé et trace |
| `GET /changes?project=`, `/changes/{id}` | changements de code ; détail avec la réponse du banc |
| `GET /proposals?project=&journey=&state=`, `/proposals/{id}` | propositions et leur décision |
| `GET /runs/{id}/report?format=` | rapport d'une exécution close |
| `GET /changes/{id}/report?format=` | rapport d'un changement |
| `GET /baselines/{id}/report?format=` | rapport d'une baseline |
| `GET /products/{name}/report?format=` | rapport d'un produit |
| `GET /projects/{project}/coverage?format=`, `/products/{name}/coverage?format=` | couverture des références actives |
| `GET /products/{name}/baselines`, `/products/{name}/baselines/latest`, `/baselines/{id}` | baselines d'un produit : liste, dernière, fiche avec versions et rejeux |
| `POST /jobs/replay` `{project, journey, account?}` | tâche de rejeu d'un parcours |
| `POST /jobs/baseline` `{product}` | tâche de baseline d'un produit |
| `GET /jobs?kind=&state=`, `/jobs/{id}` | tâches |
| `POST /missions`, `GET /missions?state=&project=`, `GET /missions/{id}` | missions d'agents |
| `POST /missions/{id}/stop` `{reason?}`, `POST /missions/{id}/kit` | arrêt, kit neuf |
| `GET /events?after=&kind=&project=` | événements du banc |
| `GET /events/stream?after=&kind=&project=` | flux `text/event-stream` |
| `GET /projects/{project}/sources?path=&version=&prefix=` | listage ou lecture texte en lecture seule d'un fichier du projet (`sources:read`) |
| `GET /projects/{project}/sources/diff?path=&from=&to=` | diffs Git (`staged` / `unstaged`) ou entre deux versions CTB (`sources:read`) |
| `WS /api/v1/ws` | canal bidirectionnel WebSocket JSON-RPC 2.0 (`ctb-jsonrpc/1`), authentifié par `Authorization: Bearer` |

Exécutions, changements, produits, baselines et tâches portent `links.report`, l'adresse de leur rapport ; projets et produits portent `links.coverage`. Une exécution porte `displayDefectCount`, ses défauts d'affichage : une exécution en écart peut n'avoir que ceux-là, sans ligne d'écart.

Un parcours se désigne par son projet et son nom. Toute ressource qui nomme un parcours le rend sous la forme `journey: {project, name}`. Le filtre `journey` s'emploie donc toujours avec `project`.

## Parcours nominaux et description d'un parcours

Chaque parcours a une **nature** : `nominal` quand il documente comment l'utilisateur accomplit une action du produit
(une spec vivante, rejouée par le banc), `other` pour une variante, un cas limite ou une non-régression. Un parcours
nominal porte l'action de l'utilisateur en une phrase (`intent`, « Pour retrouver une opération, l'utilisateur cherche son
libellé dans le journal ») et un libellé lisible pour chacun de ses pas.

Partout où le banc transmet un parcours — `GET /projects/{project}/journeys`, `/journeys/{name}`, `journeys.list`,
`journeys.get`, chaque entrée `journeys` d'un rapport `ctb-report/1`, l'outil MCP `journeys` et `ctb journeys --json` —
il ajoute trois champs ; les champs existants ne changent pas (`steps` reste le nombre de pas dans l'API, le tableau des
résultats par pas dans le rapport) :

| Champ | Valeur |
|---|---|
| `nature` | `"nominal"` ou `"other"` |
| `intent` | phrase de l'action de l'utilisateur ; toujours présente pour un nominal, `null` ou une phrase pour un autre |
| `walkthrough` | `[{ordinal, label, action, screen}]`, un élément par pas, dans l'ordre |
| `walkthrough[].ordinal` | rang du pas, dès 1 ; même rang que `steps[].ordinal` du rapport |
| `walkthrough[].label` | libellé lisible du pas ; toujours présent pour un nominal, `null` possible pour un autre |
| `walkthrough[].action` | action résumée par le banc (« cliquer sur link « Autres » », « GET /api/budget ») |
| `walkthrough[].screen` | `{capture, width, height, link}` ou `null` ; `link` est le chemin de la route d'écran sous `/api/v1` |

```json
{
  "journey": { "project": "budget-operations", "name": "rechercher-une-operation" },
  "nature": "nominal",
  "intent": "Pour retrouver une opération, l'utilisateur cherche son libellé dans le journal",
  "walkthrough": [
    { "ordinal": 1, "label": "Ouvrir le journal des opérations", "action": "aller à /",
      "screen": { "capture": 412, "width": 1100, "height": 800,
                  "link": "/api/v1/projects/budget-operations/journeys/rechercher-une-operation/steps/1/screen" } }
  ]
}
```

**Écrans.** Le banc prend une copie de la fenêtre (`image/jpeg`, taille de la fenêtre de rejeu) après chaque pas d'un
rejeu d'un parcours nominal de navigateur ; seules celles du dernier rejeu propre de la référence active se montrent,
jamais celles d'un rejeu en cours ou en écart. Un parcours HTTP, un parcours `other` et un nominal jamais rejoué
propre sur sa référence active ont `screen: null`. Par l'uplink, l'image se lit par `journeys.screen`.

**Qui fixe la description.** L'agent qui propose une référence la déclare (`session_propose` : `nature`, `intent`,
`steps`) ; l'agent validateur la confirme en validant la proposition (`ctb validate`, nom distinct du proposant) : elle
devient alors celle du parcours. Une proposition qui ne déclare rien laisse à sa validation la description courante du
parcours (gardée au même nombre de pas). Le validateur peut déclarer la description en validant (`ctb validate <id> …
--nature …`, `--intent "…"`, `--step "<n>=<libellé>"`) ; c'est l'issue d'un parcours devenu nominal dont la proposition
change le nombre de pas sans déclarer ses libellés : le refus de validation donne la commande, avec les libellés de
chaque pas ou `--nature other`. Une proposition de remplacement rejoue les mêmes pas et ne change pas la description.
Ensuite, une personne ou un outil la change sans autre validation : `ctb describe`, `POST …/description` ou
`journeys.describe`. Les trois voies font les mêmes contrôles et rendent `400 invalid_body` (`-32602`) sur un refus :

- `nature` obligatoire, `nominal` ou `other` ;
- `intent` et `steps` absents gardent les valeurs courantes ; `steps` est la liste complète des libellés, dans l'ordre ;
  un libellé en trop est refusé ;
- `intent: null` ou `""` efface la phrase ; un libellé `null` ou `""` efface ce libellé. Pour repasser un parcours en
  autre sans sa phrase, envoyer `{"nature": "other", "intent": null, "by": …}` ; avec `ctb describe`, `--intent ""` et
  `--step "<n>="` ;
- un `nominal` exige une phrase non vide et un libellé non vide pour chaque pas ;
- `by`, le nom de qui change la description, est obligatoire ; il est l'acteur de l'événement, avec le libellé du jeton.

**Événement `journey-described`.** Publié à chaque changement de description, à la validation d'une référence comprise :
`journey: {project, name}`, `actor` (le `by` ou le validateur), `detail: {nature, intent, steps (nombre de pas),
previous: {nature, intent}, via: "validation" | "cli" | "api" | "jsonrpc", token?}`. L'événement `validation` porte
aussi `detail.nature`, la nature du parcours après la validation.

## Rapports

`format` vaut `json` (défaut : rapport `ctb-report/1`, schéma à `/schemas/ctb-report`), `ctrf` (standard JSON CTRF, schéma à `/schemas/ctrf`), `coverage-summary` (résumé JSON compatible Istanbul + classes CTB, schéma à `/schemas/coverage-summary`), `junit` ou `cobertura` (`application/xml`), `lcov` (`text/plain`). Le contrat est décrit dans [rapports.md](rapports.md). Une exécution en cours rend `409 run_in_progress`.

La couverture d'un projet ou d'un produit prend `format` : `json` (défaut), `coverage-summary`, `lcov` (`text/plain`) ou `cobertura` (`application/xml`). `junit` et `ctrf` y sont refusés par `400 invalid_parameter` : une couverture ne porte pas de résultats de tests.

## Transport WebSocket JSON-RPC 2.0 et uplink

Le serveur d'intégration expose un canal bidirectionnel RFC 6455 sur `ws://<hôte>:<port>/api/v1/ws` parlant JSON-RPC 2.0 (`ctb-jsonrpc/1`, schéma à `/api/v1/schemas/jsonrpc`). Le handshake exige `Authorization: Bearer <jeton>` (HTTP 401 en cas de jeton absent, inconnu ou révoqué). Chaque méthode vérifie sa portée et rend `-32003` (`forbidden`) si elle manque :

| Méthode | Portée | Effet |
|---|---|---|
| `session.info` | tout jeton actif | protocole, version du banc, portées du jeton, méthodes et formats |
| `events.subscribe` / `events.unsubscribe` | `events:read` | abonnement aux notifications `bench.event` par `id` croissant (`after`, `project`, `kind`, `includeSummary`) |
| `report.get` | `bench:read` | rapport (`run`, `change`, `baseline` ou `product`) au format `ctrf` (défaut), `coverage-summary`, `json`, `junit`, `lcov` ou `cobertura` |
| `coverage.get` | `bench:read` | couverture d'un `project` ou `product` au format `coverage-summary` (défaut), `json`, `lcov` ou `cobertura` |
| `commit.read` | `bench:read` | lecture d'un commit sur un `project` ou `product` |
| `job.get` | `bench:read` | lecture d'une tâche par son identifiant (`id`) |
| `proposals.list` | `bench:read` | liste des propositions (`project`, `journey`, `state`, `limit`, `cursor`) |
| `journeys.list` | `bench:read` | parcours d'un `product` ou d'un `project` (ou de tous), forme `journey` : `{items: [...]}` |
| `journeys.get` | `bench:read` | un parcours (`project`, `journey`) et ses références, forme `journey-detail` |
| `journeys.screen` | `bench:read` | écran d'un pas (`project`, `journey`, `ordinal`) : `{contentType: "image/jpeg", encoding: "base64", width, height, capture, body}` ; `-32004` sans copie |
| `journeys.describe` | `journeys:write` | change la description (`project`, `journey`, `nature`, `intent?`, `steps?`, `by`) ; rend le parcours décrit |
| `job.replay` / `job.baseline` | `jobs:run` | inscription d'une tâche de rejeu ou de baseline (`idempotencyKey` facultative) |
| `source.list` / `source.read` / `source.diff` | `sources:read` | fournisseur de sources en lecture seule (dépôt Git complet et versions CTB `source_blob`, diffs `staged`/`unstaged`) |

En mode **uplink** (utile quand le banc tourne en local derrière un NAT), CTB initie lui-même la connexion WebSocket sortante vers un pair distant en parlant exactement le même protocole JSON-RPC 2.0 : il pousse `uplink.hello` et les notifications `bench.event` (avec reconnexion à backoff borné et reprise après le dernier `id` livré) tout en répondant aux requêtes JSON-RPC entrantes du pair distant. Configuration par `api.uplink.*` (`CTB_UPLINK_URL`, `CTB_UPLINK_TOKEN_ENV`, `CTB_UPLINK_SCOPES`, `CTB_UPLINK_RECONNECT_MAX_MS`) ou lancement à la demande par `ctb ws connect <ws://…|wss://…>`.

Le fournisseur de sources est strictement en lecture seule : il refuse tout lien symbolique, toute traversée hors du dossier projet, `.git`, le fichier `secrets` déclaré dans le contrat, tout fichier binaire et tout fichier dépassant 1 Mio.

## Tâches

```sh
curl -X POST -H "Authorization: Bearer $JETON" -H 'Idempotency-Key: ci-1234' \
  -d '{"project": "sample-app", "journey": "creation-livre"}' http://127.0.0.1:4473/api/v1/jobs/replay
```

- La réponse est `202`, avec la tâche (`state: queued`) et son adresse dans `Location`.
- La même demande avec la même `Idempotency-Key` rend la même tâche, en `200`. La même clé avec une autre demande rend `409 idempotency_conflict`.
- Une baseline du produit en attente ou en cours rend `409 baseline_running`, avec la tâche (`details.job`) ou la baseline (`details.baseline`).
- La tâche passe à `running`, puis à `succeeded` ou à `failed` (`error` dit le refus du banc). Elle rend alors `run` ou `baseline`, et leurs adresses dans `links`. Toute transition vers `failed` publie aussi un événement `job-failed` dans le journal du banc (flux SSE et WebSocket/uplink).
- Une tâche en cours quand le banc s'arrête est close en `failed`, « arrêt du banc pendant la tâche », au démarrage suivant.

## Missions

`POST /missions` prend `{role, objective, agent, project?, product?, unit?, limits?, expiresIn?}` (`expiresIn` : `30m`, `2h`…). Il rend `201` avec `{mission, kit}`. La mission est créée au nom du jeton (`createdBy`). `POST /missions/{id}/kit` rend un kit neuf et révoque l'ancien jeton. Le kit vise le serveur des outils à l'adresse d'écoute du banc.

`GET /missions` et `GET /missions/{id}` ne rendent jamais le secret d'un jeton de mission ni un kit : seuls `POST /missions` et `POST /missions/{id}/kit` le rendent, une fois. `POST /missions/{id}/stop` arrête la mission au nom du jeton (`stoppedBy`). Le kit et les rôles sont décrits dans [missions.md](missions.md).

## États

| Ressource | Codes |
|---|---|
| Exécution | `running`, `clean`, `deviations`, `failed`, `interrupted`, `error` |
| Baseline | `running`, `accepted`, `refused`, `error` |
| Tâche | `queued`, `running`, `succeeded`, `failed` |
| Mission | `created`, `running`, `ended`, `stopped`, `expired` |
| Proposition | `pending`, `validated`, `rejected`, `withdrawn` |
| Phase d'un projet | `idle`, `change-detected`, `app-restarting`, `replaying`, `other` (`label` donne le libellé du banc) |
| Instance d'un projet | `reachable`, `unreachable`, `unknown` |

## Pagination

Chaque liste rend `{items, next}`. Pour lire la page suivante, on repasse `next` en `?cursor=`. `next` vaut `null` à la dernière page. `?limit=` va de 1 à 500 (50 par défaut).

L'ordre est stable :
- exécutions, changements, propositions, écarts, baselines, tâches et missions : du plus récent au plus ancien ;
- écarts d'une exécution et événements : par identifiant croissant ;
- produits, projets et parcours : par nom.

## Erreurs

Toute erreur a la même forme :

```json
{"error": {"code": "not_found", "message": "Exécution inconnue : 42.", "details": {}}}
```

| Code | Statut |
|---|---|
| `invalid_parameter`, `invalid_cursor`, `invalid_body` | 400 |
| `unauthorized` | 401 |
| `forbidden` | 403 |
| `not_found` | 404 |
| `method_not_allowed` | 405 |
| `baseline_running`, `idempotency_conflict`, `run_in_progress`, `refused` (refus du banc, message en clair) | 409 |
| `payload_too_large` | 413 |
| `internal` | 500 |
| `token_store_missing`, `database_unavailable`, `writer_unavailable` | 503 |

## Événements et reprise

Chaque message du flux porte `id:` (l'identifiant de l'événement), `event: bench-event` et `data:` (l'événement en JSON).

Après une coupure, on reprend avec l'en-tête `Last-Event-ID`, ce que fait `EventSource` de lui-même, ou avec `?after=<id>`. Le flux reprend juste après cet événement.

Sans point de départ, le flux commence aux événements à venir. `GET /events?after=<id>` rattrape les événements passés.
