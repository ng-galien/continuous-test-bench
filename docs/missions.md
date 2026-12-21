# Missions d'agents

> **Lecture obligatoire avant d'écrire ou modifier un parcours** : [Comment écrire les tests — Guide obligatoire et pièges flaky](comment-ecrire-les-tests.md).

Une mission lance un agent sur le banc avec un rôle, un objectif et une identité prouvée par un jeton.

## Contrat

Une mission comporte :
- un rôle : `proposer`, `validator`, `responder` ou `maintainer` ;
- un projet, un produit et une unité, tous facultatifs ;
- un objectif, des limites et un nom d'agent.

Son état est `created`, `running` (dès son premier appel), `ended` (acte de fin de l'agent), `stopped` (arrêtée par la solution) ou `expired` (échéance passée). Une mission `created` ou `running` tient son nom d'agent.

**Jeton.** Il se donne dans l'en-tête HTTP `Authorization: Bearer <jeton>` du serveur MCP (`/mcp`). La base n'en garde que l'empreinte. Un jeton inconnu, révoqué, ou celui d'une mission finie reçoit un refus HTTP 401, raison comprise.

**Avec un jeton :**
- le serveur n'expose que les outils du rôle, plus `mission_brief` et `mission_end` ;
- l'instruction du serveur est la consigne du rôle ;
- les arguments `agent` et `by` disparaissent et prennent le nom de la mission ;
- `project` prend celui de la mission, et un autre est refusé ;
- les sessions, propositions, rejeux, retours et événements produits portent `mission_id`.

**Projet.** Tous les outils prennent `project`, sauf `query`, `report`, `product_baseline` et `feedback_follow_up` : `coverage_read`, `display_rules`, `replay`, `session_open` et les autres le disent dans leur description. Sans mission, `project` est facultatif avec un seul projet inscrit, ou quand `session`, `run`, `deviation`, `proposal` ou `change` désigne le projet ; avec plusieurs projets, un outil qui ne peut pas le déduire répond « Plusieurs projets inscrits : donnez project, parmi … ». Sous mission, il vaut le projet de la mission.

**Appartenance des sessions.** Une session appartient à la mission qui l'a ouverte : tout autre appelant est refusé.

**Sans jeton (mode déclaré, usage courant)**, tous les outils MCP sont disponibles directement, y compris les chemins directs rapides : `hurl_apply` (injection/activation Hurl en 1 appel), `accept_runs` (recalibrage en lot protégé par 0 défaut d'affichage) et `session_propose` (auto-appliqué dès 0 défaut d'affichage sauf `proposeOnly: true`). L'instruction du serveur le rappelle. Un nom d'agent tenu par une mission en cours est refusé.

| Rôle | Outils |
| --- | --- |
| `proposer` | sessions, `hurl_apply`, `accept_runs`, `rehearse`, `replay`, `propose_replacement`, `change_response`, `proposal_read`, `proposal_withdraw`, lectures, `feedback` |
| `validator` | `proposal_wait`, `proposal_read`, `rehearse` sur une proposition, lectures, `feedback` ; la décision reste `ctb validate` / `ctb reject` ou l'écran |
| `responder` | `change_response`, `replay`, `accept_runs`, `hurl_apply`, `propose_replacement`, sessions, `rehearse`, `proposal_read`, `proposal_withdraw`, lectures, `feedback` |
| `maintainer` | `feedback_follow_up`, `product_baseline`, `change_response`, `proposal_read`, lectures, `feedback` |

Un proposant déclare la nature du parcours dans `session_propose` (`nominal` avec `intent` et `steps`, ou `other`) ; le validateur la confirme en validant la référence. La description se change ensuite par `ctb describe` ou par l'API ([api.md](api.md#parcours-nominaux-et-description-dun-parcours)).

Les lectures sont `journeys`, `deviation_read`, `coverage_read`, `display_rules`, `query` et `report` (rapport d'une exécution, d'un changement, d'une baseline ou d'un produit, le même que celui de l'API). La consigne de chaque rôle se trouve dans `bench/agent/roles/<rôle>.md` ; `mission_brief` et l'instruction du serveur rendent ce même texte.

**Gardien.** Le banc passe toutes les 5 s :
- il expire les missions échues ;
- il ferme les sessions des missions finies ;
- il ferme toute session sans action depuis `CTB_SESSION_CLOSE_IDLE_MS` (30 min par défaut, 0 désactive).

L'agent qui rappelle une session fermée par le gardien en lit la raison. Avec `CTB_MISSION_REQUIRED=1`, un appel sans jeton est refusé.

**Demandeur d'une baseline.** La baseline enregistre son demandeur :
- sous jeton de mission, c'est le nom de la mission, prouvé par son jeton ;
- par l'API (`POST /jobs/baseline`), c'est le libellé du jeton de l'API ;
- par l'outil `product_baseline` hors mission, c'est la valeur de `by` quand elle est donnée, sinon `mcp (mode déclaré)` ;
- par `ctb baseline`, c'est `ctb baseline (ligne de commande)`.

Ces trois dernières valeurs désignent le canal, ou un nom déclaré, pas une identité prouvée.

**Migration.** Les tables se trouvent dans `bench/sql/migrations/0030-mission.sql`.

## Mode d'emploi

```sh
node bench/bin/mission.ts create --role proposer --project sample-app --unit etageres \
  --objective "Enregistrer la création d'étagère" --limit "features/shelf seulement" --agent shelf-1 \
  [--expires-in 2h] [--by <solution>] [--out <dossier>]
node bench/bin/mission.ts list [--state running] [--project sample-app]
node bench/bin/mission.ts show <id>              # état, durée, résultat, journal
node bench/bin/mission.ts stop <id> --by <nom> [--reason "…"]
node bench/bin/mission.ts kit <id> --out <dossier>   # nouveau jeton, l'ancien est révoqué
```

Une autre solution fait de même par l'API, sous la portée `missions:manage` : `POST /missions`, `GET /missions`, `GET /missions/{id}`, `POST /missions/{id}/stop` et `POST /missions/{id}/kit` (voir [api.md](api.md)). La lecture n'y rend jamais le jeton ni le kit.

`create` et `kit` rendent le kit de lancement, et c'est le seul moment où le jeton se montre. Avec `--out`, le kit s'écrit dans trois fichiers lisibles par leur seul propriétaire :
- `.mcp.json` : la configuration MCP avec l'en-tête du jeton ;
- `mission.env` : les variables `CTB_MISSION`, `CTB_MISSION_TOKEN`, `CTB_MCP_URL` et `CTB_MISSION_WORKDIR` ;
- `start.md` : le texte de démarrage.

L'agent commence par `mission_brief`. Il y lit sa mission, sa consigne, ses sessions et propositions, et sa première action. Il rend la main par `mission_end` avec `outcome` (`done` ou `blocked`) et `text`. Ses sessions sont alors fermées et son jeton est révoqué.
