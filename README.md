# continuous-test-bench

Banc de test continu piloté par des agents.

## Cible

Gagner du temps et étendre la couverture en continu, sur une instance vivante calée sur la boucle de développement.

- L'application observée tourne en continu pendant que le code change. Elle n'est jamais remise à zéro : chaque parcours
  crée ses données dans son propre espace.
- Un agent vérifie un parcours en pilotant le navigateur par le banc, ou en lui envoyant des requêtes HTTP. Une fois validé, l'enregistrement devient la
  référence du parcours. Personne n'écrit ni ne réaligne de test pour ce parcours.
- À chaque changement de code, le banc rejoue seulement les parcours qui traversent le code modifié. Il répond par une
  comparaison courte, pas par pas, qui désigne les fonctions modifiées exécutées dans le pas en écart, et il signale le
  code modifié qu'aucun parcours n'exerce.
- Un écart validé remplace la référence. Un écart non validé est une régression.

## Classes de mesures

Chaque pas mesure la structure du DOM visible (arbre d'accessibilité), les textes, les requêtes réseau, les erreurs
console et la hauteur de page. Il conserve aussi la trace de bout en bout et les fonctions exécutées dans le navigateur
et sur le serveur. L'image de la rubrique Direct n'est pas une mesure ; seule l'image d'une largeur en défaut d'affichage est
conservée.

| Classe | Mesures | Traitement d'un écart |
| --- | --- | --- |
| Invariant strict | nœud ou texte ajouté, manquant ou changé ; requête ajoutée, retirée ou de statut changé ; action impossible | signalé |
| Budget | nombre de requêtes, durée du pas, hauteur de page | signalé au-delà de la tolérance déclarée |
| Volatile | valeurs désignées par les règles (dates, identifiants) | valeur ignorée, présence de l'élément vérifiée |

Un pas HTTP mesure le statut, les en-têtes retenus (`content-type`, `location`, ceux d'une capture), le corps et la
durée. Un pas écrit en texte Hurl se compare par son statut et ses assertions ; un pas enregistré avant, par son corps
valeur par valeur, une règle volatile s'y appliquant par la mesure `body`.

Les invariants globaux s'appliquent à chaque pas de chaque parcours, enregistrement compris : aucune erreur console ni
erreur de page, aucune requête en échec (erreur réseau ou statut 500 et plus), budgets de requêtes et de latence par
pas. Les messages « Failed to load resource » de Chromium ne comptent pas comme erreurs console : ils doublent la
mesure réseau.

Les règles et les invariants sont des fichiers JSON déclaratifs de l'application observée
(`sample-app/bench/rules.json`, `sample-app/bench/invariants.json`). Ils sont stockés en base avec leur version.

## Notices

| Notice | Contenu |
| --- | --- |
| [Installation](docs/installation.md) | prérequis, checkout, archive du paquet, image de conteneur |
| [Exploitation](docs/exploitation.md) | dossier d'état, configuration du banc, démarrage et arrêt, santé, migrations, deux bancs sur une machine |
| [Configuration d'un projet](docs/configuration.md) | fichiers d'un projet et leurs schémas, validation, mesure du démarrage, secrets |
| [Missions d'agents](docs/missions.md) | rôle, objectif, limites et jeton d'un agent |
| [API d'intégration](docs/api.md) | lecture, rapports, tâches, missions, jetons et portées |
| [Rapports](docs/rapports.md) | contrat `ctb-report/1`, couverture, JUnit, LCOV, Cobertura |
| [États des sources](docs/etats.md) | état nommé d'un projet, sa garde dans le dépôt, sources non suivies par Git, lecture d'un commit |

## Mode d'emploi

Prérequis et installation : [installation](docs/installation.md). Depuis le checkout :

```sh
git submodule update --init
npm ci
for app in sample-app notes-app idp-app; do npm ci --prefix "$app"; done
node bench/bin/ctb.ts doctor         # prérequis, configuration, ports
node bench/bin/ctb.ts up             # base, banc, API d'intégration, applications des projets inscrits et écran de suivi
node bench/bin/ctb.ts project add sample-app   # inscrit le projet du dossier et lance son application
node bench/bin/ctb.ts status
node bench/bin/ctb.ts restart-bench  # relance le banc et l'écran
node bench/bin/ctb.ts down
```

Dans la suite, `ctb` désigne `node bench/bin/ctb.ts`.

`ctb help` liste toutes les commandes. Par sujet :

| Sujet | Commandes |
| --- | --- |
| Exploitation | `up`, `down`, `status`, `restart-bench`, `--version`, `config`, `doctor` ([exploitation](docs/exploitation.md#démarrage-état-arrêt)) |
| Projets | `project init`, `config check`, `project add`, `project remove` ([configuration](docs/configuration.md#commandes)) |
| Produits | `product add`, `product remove`, `journeys`, `baseline` |
| Validation | `proposals`, `proposal`, `validate`, `reject`, `withdraw` |
| Agents | `mcp`, `mission` ([missions](docs/missions.md)), `feedbacks`, `follow-up`, `feedback-withdraw` |
| Intégration | `api` ([API](docs/api.md)), `ws` (uplink WebSocket JSON-RPC 2.0), `report` ([rapports](docs/rapports.md)) |
| Affichage | `display-rules`, `display-check` |
| Lecture | `query`, `sql`, `hurl`, `screen` |

Réglages du banc : fichier `ctb.config.json` du dossier d'état (ou celui que nomme `CTB_CONFIG`), puis variables `CTB_*`.
Chaque variable citée ici a sa clé ; `ctb config` affiche la valeur effective de chaque clé et son origine. Table des clés :
[exploitation](docs/exploitation.md#configuration-du-banc). Une faute de configuration arrête la commande en nommant la
source, la clé et la valeur admise.

`ctb restart-bench` arrête le serveur de l'écran puis le banc, relance le banc avec le même environnement, attend son
serveur MCP, puis relance l'écran, qui exécute ainsi le code courant ; une page ouverte s'y reconnecte seule. La
base et l'application restent en marche. Elle attend d'abord la fin des sessions d'enregistrement actives
(une action depuis moins de 5 min, `limits.sessionIdleMs`) en les nommant ; `--force` relance sans attendre. C'est la
relance qui charge du code du banc modifié et applique les migrations numérotées de `bench/sql/migrations/`. Une base plus
récente que le banc, ou une migration appliquée puis modifiée, arrête le démarrage
([exploitation](docs/exploitation.md#schéma-de-la-base)). Sans base en marche, elle renvoie à `ctb up`. Le contrat de l'application est relu sans relance
dès qu'il change : la surveillance suit ses répertoires de sources (événement `contract-reloaded` dans `loop_event`).

`ctb status` vérifie que le banc et l'application répondent, et pas seulement que leurs processus existent. Il donne la
phase du banc et les rejeux en cours. Son code de sortie vaut 2 quand un processus est présent sans répondre. L'outil MCP `journeys` donne cet état par projet dans chaque produit. La base le conserve dans `bench_state` ; la
table `loop_event` consigne les passages de l'application à injoignable et retour. `bench_state` porte aussi le pas courant
de chaque rejeu, les sessions ouvertes et l'heure de démarrage du banc.

### Écran de suivi

`ctb up` sert l'écran de suivi sur `http://<listen>:4472/` (`listen`, `ports.screen`) ; `ctb screen` le sert au premier plan.
Il lit la base du banc et se met à jour en direct. Il porte les gestes de l'humain : la validation, les retours
d'expérience et le rejeu d'un parcours.

- Menu latéral : les projets en tête (« Tous les projets », puis chaque projet avec le point de son instance et son
  nombre de parcours en écart) ; Synthèse, Direct, Boucle, Parcours, Couverture, qui suivent le projet choisi ; le
  groupe Banc, commun aux projets : Agents et Retours.
- Synthèse, page d'arrivée : points ouverts, projets, rejeu en cours avec l'image de la page pilotée, derniers
  changements, agents actifs ; chaque ligne mène au détail.
- Boucle : nombre de changements, délais de réponse et leur graphique, puis un fil filtré en Changements (bilan
  « 12 propres », « 4 en écart sur 10 », ou « repris au changement 532 » quand un rejeu propre a suivi), Rejeux
  demandés et Propositions : cartes en attente avec Valider et Refuser, puis les décisions.
- Parcours : choix du produit, unités fonctionnelles, une ligne par parcours. Les écarts et propositions passent en tête dans leur unité.
  « Rejouer », sur la ligne et la page d'un parcours, demande son rejeu au banc ([rejeu à la main](docs/exploitation.md#rejeu-à-la-main)).
- Bandeau d'une ligne : banc, instances, rejeu en cours et son pas, dernier changement.

Un glyphe dit la sorte d'un parcours, navigateur ou HTTP, dans toutes les rubriques ; une étiquette dit son compte
dans Parcours, le fil nommé, Direct et Boucle ; Parcours et Direct se filtrent
par sorte. L'adresse porte le projet, la rubrique, l'objet ouvert et les filtres :
`#/sample-app/parcours/tri-pagination`, `#/tous/boucle/changement-531`, `#/tous/direct/3019?sorte=http`,
`#/banc/agents`, `#/sample-app/couverture/features/tags/routes.js`. Le retour du navigateur revient à la vue
quittée.

Ctrl K ou Cmd K, ou la loupe en tête du menu, ouvre la recherche générale : parcours, exécutions, changements,
fichiers, fonctions, agents, retours et rubriques, du projet choisi ou de tous ; sans texte, les objets ouverts
récemment ; Entrée va à l'adresse de l'objet (`bench/screen/search.ts`).

L'écran n'emploie pas les listes déroulantes ni les info-bulles du navigateur : un composant de choix (filtre en tête dès
huit options) et une fiche d'information ancrée à l'objet, ouverte au survol, au focus ou à l'appui long, sur un
parcours, une exécution, un carré de bande, un changement, une fonction désignée, un agent, un projet, une règle
d'affichage ou un point du graphique des délais (`bench/screen/ui.ts`).

Dans les rubriques Parcours et Direct, un parcours HTTP se lit en fil nommé : alias, méthode et chemin, statut, durée ;
le détail d'un pas donne requête, réponse et ce que le serveur a exécuté (route, fonctions, SQL). Une valeur liée porte
le nom de sa variable là où elle naît et là où elle sert ; une valeur de forme porte son prédicat, une valeur ignorée
la mention « ignorée » et sa raison au survol. La rubrique Parcours
montre la dernière exécution close du parcours, sinon sa référence ou sa proposition.

La rubrique Direct montre les exécutions en cours et récentes : rejeu après un changement, rejeu demandé, enregistrement
d'une session, rejeu d'essai, avec le parcours, le demandeur, le pas en cours et son action, l'image de la page pilotée
et les traces de l'application rattachées à chaque pas, avec leur durée. Les exécutions simultanées s'y suivent en
vignettes : parcours, pas, action, image, avancement ; une vignette ouvre l'exécution en détail. Le banc tient ce fil en mémoire (les six
dernières exécutions closes sont relues de la base à son démarrage, sans image) et le sert en SSE sur son serveur HTTP,
`http://<listen>:4470/live` ; l'écran le relaie par `/api/live`. L'image vient de Chromium (`Page.startScreencast`, JPEG)
et n'est émise que tant qu'un client écoute le fil ; elle n'est jamais écrite en base.

Pour les contrôles visuels, l'adresse de l'écran suivie de `?panne=banc`, `?panne=base`, `?panne=instance`,
`?panne=liaison` ou `?panne=perimee` montre l'état banc arrêté, base injoignable, instance qui ne répond pas, liaison
perdue ou donnée périmée, sans arrêter aucun service ; une marque « simulé » le signale dans le bandeau.

L'écran ne fait aucune requête vers l'extérieur : Monaco et les polices IBM Plex sont des dépendances du projet, servies
par lui. Une page ouverte se recharge seule quand ses fichiers changent.

La page est écrite en TypeScript (`bench/screen/screen.ts`, `bench/screen/explorer.ts`) et couverte par
`npm run typecheck` ; le serveur de l'écran en retire les types à la lecture (`stripTypeScriptTypes` de Node), sans
étape de compilation.

La rubrique Couverture donne en tête trois chiffres : lignes exécutées par un pas, au démarrage seulement, sans exécution
attestée (voir [Couverture](#couverture)). Un explorateur présente les fichiers du fournisseur de sources en arborescence, avec la
part exercée de chaque dossier et de chaque fichier ; il atteint un fichier ou une fonction par son nom (`/` ou
`Cmd+P`), filtre le code non exercé, modifié ou d'un parcours, et liste les fonctions du fichier ouvert. L'arbre est
servi par `/api/coverage/tree`. Le code source s'ouvre dans Monaco, servi par le projet (dépendance `monaco-editor`) :
lignes exécutées par un pas, au démarrage seulement, sans exécution attestée, et modifiées sans parcours qui les exerce, en marge, en fond, dans
la règle et la mini-carte ; au survol d'une ligne, les parcours et les pas qui l'exécutent ; la version vue par la
référence et sa différence avec la version courante.

### Fournisseur de sources

L'écran lit le code par l'interface `SourceProvider` (`bench/src/source-provider.ts`) :

- `list()` rend les fichiers suivis : chemin relatif au dépôt, côté (`server` ou `browser`), version courante, langage ;
- `read(path, version?)` rend le contenu d'un fichier dans une version donnée, ou dans sa version courante sans
  version ; `null` quand le fichier ou la version est inconnu.

Une version est un identifiant opaque du fournisseur. L'implémentation livrée, `BenchSourceProvider`, lit les versions
que le banc garde en base : `source_head` pour la version courante, `source_blob` pour toutes ; sa version est
l'empreinte du contenu, celle que portent les relevés de couverture. Une autre implémentation (dépôt Git, service
distant) remplace celle-ci dans `bench/src/screen.ts` sans toucher à la page.

Vérifications du banc, sans navigateur :

```sh
npm run typecheck                        # vérification de types (tsc, sans émission)
npm test -- bench/test/<fichier>.test.ts # fichiers nommés, un à la fois ; sans fichier, la commande refuse
npm run gate -- tests                    # tous les fichiers de bench/test, un à la fois
```

`up` crée sous `.data/` du dossier d'état (la racine du checkout par défaut) une grappe PostgreSQL propre au banc. Elle
n'écoute que sur une socket Unix et porte la base `bench` du banc et la base de chaque projet qui en déclare une (`app`
pour `sample-app`). Supprimer `.data/` efface tout. Les journaux sont dans `.run/`.

### Agents : le serveur MCP

Le banc sert ses outils en MCP sur `http://<listen>:4470/mcp`. Le fichier `.mcp.json` du dépôt l'inscrit pour un agent
qui travaille dans ce dépôt. Sans client MCP, `node bench/bin/ctb.ts mcp <outil> '<arguments JSON>'` appelle le même
outil, et `ctb mcp --list` liste les outils. La sortie standard ne porte que le JSON ; la durée de l'appel va sur la
sortie d'erreur au terminal, ou avec `--time`.

Sans jeton, le serveur est en mode déclaré : l'agent se nomme par l'argument `agent`. Avec le jeton d'une mission, il
n'expose que les outils du rôle de la mission et prend son nom ; `missions.required` exige ce jeton
([missions](docs/missions.md)). Les sessions ouvertes et les rejeux demandés par des agents ont un plafond pour le banc
(`limits.maxAgentSessions`, 8 ; `limits.maxAgentReplays`, 4) et, au besoin, par mission (limites `sessions: N` et
`rejeux: N`) ; un dépassement est refusé avec le plafond et ses détenteurs.

Enregistrer un parcours :

```sh
ctb mcp session_open '{"journey":"creation-livre","agent":"dev","title":"Créer un livre","variables":{"shelf":{"kind":"unique","prefix":"etagere"}}}'
ctb mcp session_act '{"session":"<id>","action":{"goto":"/shelves/${shelf}"}}'
ctb mcp session_act '{"session":"<id>","action":{"click":{"role":"link","name":"Ajouter un livre"}}}'
ctb mcp session_propose '{"session":"<id>","agent":"dev","unit":"catalogue","reason":"Parcours vérifié"}'
```

La fenêtre du navigateur est visible pendant la session, sauf avec `sessions.headless`. Chaque action renvoie les mesures du pas, les écarts aux
invariants globaux, l'identifiant de trace et les fonctions exécutées. La description de `session_act` donne le vocabulaire des actions,
un exemple de chacune. Une action refusée ou impossible n'est pas enregistrée ; l'action suivante d'une autre sorte est
alors retenue une fois (`held`), pour qu'aucun pas ne s'enregistre sur une page restée en l'état. `session_undo` retire
le dernier pas enregistré ; la page et les données restent dans leur état.

`{"reload": true}` recharge la page ; `{"revisit": 3}` revient à l'adresse du pas 3 de l'exécution, celle d'une page créée
pendant le parcours comprise (la fiche d'un livre dont l'identifiant vient de la base) : au rejeu, c'est l'adresse du pas 3
du rejeu.

Un parcours HTTP s'écrit en texte, dans la syntaxe de [Hurl](https://hurl.dev), et s'envoie par `session_act`
(`hurl` à la place de `action`), sans navigateur. Un parcours ne mêle pas pas de navigateur et pas HTTP.

```hurl
# Ouvrir une session
POST http://127.0.0.1:4460/api/reading/session
{"password": "{{reading_password}}"}
HTTP 201
[Captures]
token: jsonpath "$.token"

# Ajouter Dune
POST http://127.0.0.1:4460/api/reading/lists/{{list}}/items
Authorization: Bearer {{token}}
{"title": "Dune"}
```

- Alias : la ligne de commentaire au-dessus de la requête, 40 caractères au plus ; obligatoire.
- Adresse absolue sur l'origine du projet ; variables `{{nom}}` : celles de la session, les captures, les secrets.
- Pris en charge : en-têtes, `[Query]`, `[Form]`, `[Cookies]`, corps JSON ou ` ``` `, `[Options]` `retry` (60 au plus)
  et `retry-interval` ; `HTTP <statut>`, en-têtes attendus, `[Captures]`, `[Asserts]`. Requêtes `status`, `header`,
  `cookie`, `body`, `jsonpath` (RFC 9535 : filtre `[?@.id=='{{id}}']`, `&&`, `||`), `regex` ; filtres `count`, `nth`,
  `first`, `last` ; prédicats de Hurl, `not` compris. Le reste est refusé avec la ligne et la raison.
- Les entrées partagent leurs cookies, comme les entrées d'un fichier Hurl.

Le banc joue les requêtes, les ajoute à la session, puis rejoue toute la session avec des variables neuves. Il rend
`text`, le parcours complété des assertions déduites des deux passages :

| Sorte | Valeur | Assertion |
| --- | --- | --- |
| exacte | stable | `jsonpath "$.title" == "Dune"` |
| liée | égale à une variable dans les deux passages | `jsonpath "$.id" == "{{id}}"` |
| de forme | change d'un passage à l'autre | `isInteger`, `isIsoDate`, `isUuid`, `matches /\S/` |
| ignorée | écrite par l'agent | `# jsonpath "$.addedAt" ignorée : heure du serveur` |

Une liste d'objets se vérifie sans ordre, par une clé liée ou stable (`jsonpath "$.items[?@.id=='{{id}}'].title"`), et
par son nombre (`count`) ; une liste de valeurs par `includes`. « Contient un élément qui a ces champs » s'écrit
`jsonpath "$.items[?@.title=='Dune' && @.rank==1]" exists`.

Le banc relit chaque texte qu'il rend et en vérifie les assertions sur les réponses enregistrées : un défaut sort
dans `notes` (`session_act`) ou `textCheck` (`proposal_read`), avec sa ligne. Une variable dans un filtre
(`[?@.id=={{id}}]`, `[?@.id=='{{id}}']`) se remplace par sa valeur avant le JSONPath, comme dans Hurl. Des accolades doubles
venues d'une réponse s'écrivent `\u{7b}{` dans une chaîne (`\u007b{` dans un corps JSON) : Hurl les lit comme du texte.

Liaison automatique : une valeur écrite dans une requête (segment de chemin, paramètre, en-tête, champ d'identifiant
du corps) égale à un identifiant ou un jeton rendu par un pas précédent de la session devient une capture de ce pas et
`{{nom}}` ; `bound` la nomme.

L'agent corrige `text` s'il le faut et le passe à `session_propose` (`hurl`) : mêmes requêtes, captures et options ;
ses assertions remplacent celles des pas, après un passage neuf qui les vérifie. Le texte rendu se rejoue avec l'outil
`hurl` : `hurl --test --variable list=liste-1 --secret reading_password=… parcours.hurl`.

La vue d'une proposition HTTP (`proposal_read`, `ctb proposal`) rend ses pas par le seul texte Hurl, qui fait foi au
rejeu. Au rejeu, une assertion qui ne tient pas est un écart : pas, alias, assertion attendue, valeur observée, fonctions
désignées. `proposal_read` (`text`) et `ctb proposal` rendent toute référence HTTP en texte Hurl ; un pas enregistré
avant le texte Hurl s'y écrit avec les assertions tirées de son enregistrement, et garde sa comparaison du corps entier.

Secrets : `secrets` dans le contrat nomme un fichier JSON du projet, hors dépôt (`sample-app/bench/secrets.json`,
`{"reading_password": "…"}`). Leur valeur ne s'écrit ni dans les pas, ni dans les mesures, ni dans les vues. Une capture
née d'une requête qui porte un secret, ou employée dans un en-tête `Authorization`, se masque de même (`{{token}}`) :
base, traces, réponses des outils, direct. Se masquent aussi :

- une capture dont le nom, la dernière clé de son chemin JSON ou l'en-tête capturé est un nom d'accréditation (`token`,
  `jwt`, `secret`, `password`, `session`, `sid`, `apikey`, `auth`, `authorization`, `credential`, `signature`, `cookie`, ou
  un nom qui finit par `token`, `secret`, `password`, `apikey`, `sessionid`) ;
- toute capture tirée d'un cookie ;
- une variable employée dans un en-tête, un cookie, un paramètre d'adresse, un champ de formulaire ou une clé JSON nommés
  comme une accréditation ;
- toute valeur de forme JWT, dans une adresse comprise.

Les noms se comparent entiers : `author`, `authorId`, `sessionCount`, `tokenizer` restent lisibles. Une valeur masquée ne
vit qu'en mémoire du banc, le temps de la session ou du rejeu.

### Comptes

Un projet déclare ses comptes dans le fichier que nomme `accounts` dans son contrat (`notes-app/bench/accounts.json`) ;
une valeur secrète s'y écrit `{{nom}}`, lue du fichier des secrets. Une façon par compte :

```json
{
  "administrateur": { "oauth": { "issuer": "http://127.0.0.1:4462", "grant": "password", "client": "notes", "secret": "{{notes_client_secret}}", "user": "alice", "password": "{{alice_password}}" } },
  "service": { "oauth": { "token": "http://127.0.0.1:4462/token", "grant": "client_credentials", "client": "notes", "secret": "{{notes_client_secret}}" } },
  "lecteur": { "hurl": "bench/connexion-lecture.hurl" },
  "cle": { "token": "{{notes_api_key}}", "header": "X-Api-Key" },
  "navigateur": { "browser": [{ "goto": "/connexion" }, { "fill": { "label": "Identifiant", "value": "alice" } }, { "fill": { "label": "Mot de passe", "value": "{{alice_password}}" } }, { "click": { "role": "button", "name": "Se connecter" } }] },
  "anonyme": {}
}
```

- `oauth` : OAuth 2, `token` (adresse du jeton) ou `issuer` (découverte OpenID) ; client authentifié par Basic.
- `hurl` : suite de connexion en texte Hurl, jouée sans mesure ; la capture `account_token` donne le jeton, les cookies
  reçus la session.
- `token` : jeton ou clé fixe ; `header` nomme son en-tête (`Authorization: Bearer` par défaut).
- `browser` : actions de navigateur jouées une fois ; les cookies du contexte forment la session.

Une configuration fautive est refusée avec le compte et la raison : au démarrage du moteur, à la relecture du contrat
(`contract-error`), quand le fichier change (`accounts-error`) et à l'usage.

`session_open` et `replay` prennent `account`. Le parcours et son compte forment un couple, `notes-suppression@lecteur`,
avec sa référence, ses exécutions et sa sélection ; un même parcours se rejoue ainsi sous plusieurs comptes. Le banc
obtient la session avant le premier pas, la garde en mémoire jusqu'à une minute de son expiration (`expires_in`,
`Max-Age`), puis la renouvelle ; une session obtenue sur l'origine de l'application se renouvelle quand elle redémarre.
Un pas HTTP reçoit `Authorization: Bearer {{account_token}}` (ou `Cookie: {{account_cookie}}`) quand il ne le donne pas ;
un parcours de navigateur reçoit les cookies dans son contexte. Le texte rendu commence par la ligne du compte :

```hurl
# compte : lecteur

# Supprimer la note
DELETE http://127.0.0.1:4461/api/carnets/{{carnet}}/notes/{{id}}
Authorization: Bearer {{account_token}}
HTTP 403
```

`ctb hurl notes-suppression@lecteur` rend ce texte avec la connexion du compte en tête (jeton OAuth 2 ou suite Hurl du
projet), secrets en `{{nom}}` ; `--run` le rejoue par `hurl --test`, variables neuves ; texte et secrets du projet passent
par des tubes (`--secrets-file /dev/fd/3`), ni sur le disque ni dans les arguments. Sans compte, la connexion s'écrit à la main dans le parcours.

Un fournisseur injoignable ou une connexion refusée termine l'exécution en erreur, sans écart ; pour un compte de
navigateur, la cause reprend le texte des éléments `role="alert"` de la page atteinte :
`compte lecteur : connexion impossible : fournisseur injoignable (http://127.0.0.1:4462/token) : ECONNREFUSED`. Les
événements `account-session` et `account-failed` de `loop_event` la consignent, sans valeur secrète. Jetons et cookies ne
vivent qu'en mémoire du banc ; masqués `{{account_token}}` partout ailleurs.

Une valeur ignorée qui garde la même forme aux deux passages est signalée dans `notes`, avec l'assertion de forme à
mettre à la place.

`recorded` rend chaque pas HTTP : statut, en-têtes retenus, corps, `captured`, durée, trace, fonctions exécutées.

Avant de proposer, `rehearse` (`{"session": "<id>"}`, ou `{"proposal": <numéro>}` pour une proposition en attente)
rejoue les pas enregistrés sans navigateur visible, avec des variables neuves, et les compare à l'enregistrement : issue,
écarts groupés, valeurs ignorées par règle, fonctions modifiées exécutées sur les fichiers changés depuis
l'enregistrement. Rien n'est écrit en base : ni exécution, ni référence, ni écart.

Plusieurs pas en un appel : `actions` (une liste) à la place de `action`. L'enregistrement s'arrête au premier pas
refusé, impossible ou retenu ; `stoppedAt` donne son rang dans la liste, l'action et la raison, `recorded` résume chaque
pas enregistré et `last` donne le détail du dernier. Pour des libellés avec apostrophe, `ctb mcp <outil> -` lit les
arguments sur l'entrée standard :

```sh
ctb mcp session_act - <<'JSON'
{"session":"<id>","actions":[{"click":{"role":"link","name":"Retour à l'étagère"}},{"click":{"role":"link","name":"Ajouter un livre"}}]}
JSON
```

Après un changement de code, `change_response` donne la réponse du banc au dernier changement, l'attend
(`{"after": <dernier changement lu>}`) ou lit celle d'un changement donné (`{"change": <numéro>}`) ; un numéro inconnu est
refusé avec le numéro du dernier changement. Les écarts identiques sur plusieurs pas y sont regroupés, valeurs volatiles masquées par leur règle : des écarts qui ne
diffèrent que par une date-heure forment un groupe (`volatile` : la règle). Avec
`{"paths": ["features/shelf"]}`, seuls comptent les changements qui portent un de ces fichiers ou dossiers : un agent lit
son changement même quand d'autres changent le code en même temps. Quand un changement plus récent porte aussi
des fichiers de la réponse lue, `supersededBy` donne son numéro et ces fichiers : plusieurs écritures espacées se lisent
à leur dernier état. Chaque exécution de la réponse porte `why`, la raison de son
rejeu : pour une ligne changée, la ligne exécutée qui l'a fait choisir, sa fonction et le pas de la référence. Une ligne
d'un rappel anonyme est désignée avec la fonction nommée qui l'englobe (`shelfTags › (anonyme, ligne 35)`). Un parcours dont la dernière exécution n'est pas propre est rejoué dès qu'un fichier que traverse cette exécution
ou sa référence change ; `notCleanNotReplayed` nomme ceux que le changement ne touche pas, dont l'état reste à vérifier.
Une ligne de niveau module changée dans un script exécuté par une référence fait rejouer ce parcours. Dans `uncovered`,
le niveau module d'un script serveur que l'application a chargé après le changement (dossier chargé à chaud compris)
compte comme exercé. La réponse est courte : lignes modifiées en plages,
écarts consécutifs d'une même zone de la page en un groupe (nombre par sorte, nœuds les moins profonds), valeurs ignorées
comptées par règle ; `{"detail": true}` la rend complète.

Quand un fichier servi est supprimé ou qu'un script du navigateur ne s'exécute plus, la réponse le dit une fois dans
`causes` : fichier, fait, lignes, erreur de page, parcours touchés. Par exécution, `fromCause` résume les écarts qui en
découlent (nombre, pas, nombre par mesure, premier écart, identifiants pour `deviation_read`) au lieu de les lister ; les
autres écarts restent listés en groupes. Une fois la cause établie, l'action d'un pas suivant n'attend que 400 ms
(`browser.actionTimeoutAfterCauseMs`) au lieu de 5 s : la réponse arrive dans le délai d'un changement ordinaire. La
cause reste dite dans la réponse des changements suivants tant que le fichier diffère de la version vue par la
référence, quel que soit le fichier changé ensuite. Chaque groupe donne les fonctions modifiées exécutées dans le
pas, ou dans un pas précédent (marquées `inEarlierStep`), y compris celles des fichiers changés par d'autres changements
depuis la version vue par la référence (marquées `change`, le numéro du changement) ; un écart déjà apparu à un pas
précédent garde les désignations de sa première apparition. Dans `uncovered`, le code d'un script dont la page a été
quittée pendant un pas où il agissait porte `pageLeft` (parcours et pas) : il a pu s'exécuter sans être mesuré. Une exécution en écart peut être proposée en remplacement par
`propose_replacement`, avec une explication pour chacun de ses écarts, pour chaque groupe, ou pour tous les écarts venant
d'un fichier (`{"file": "…", "explanation": "…"}`). Chaque écart y reçoit son origine : fichiers désignés, ou fichier servi
à l'adresse d'une requête, avec les changements qui les ont touchés. Une explication de fichier ne couvre un écart que si chacune de ses origines est un fichier expliqué ;
sinon le dépôt est refusé, avec cet écart, le fichier expliqué et ses autres origines. Avec `files` (les fichiers du proposant), les écarts
qui ne tiennent qu'aux fichiers des autres sont montrés comme tels au validateur ; un écart sans origine reste à
expliquer. Le proposant est prévenu d'une autre proposition en attente sur le parcours ; un remplacement sur une
exécution comparée à une référence remplacée depuis est refusé. La vue d'un remplacement dit en tête le nombre d'écarts et s'ils sont tous expliqués,
la version du code des pas, et les remplacements mesurés sur la même version du code (`siblings`) ; un fichier vu par la
référence et présent, que l'exécution n'a pas exécuté, est dit non vu (`notSeen`), pas retiré. `proposal_wait` rend la prochaine proposition en attente
(`{"after": <dernière vue>}`) dès qu'elle existe, et `proposal_read` avec `waitMs` attend sa décision et ne rend qu'elle
(statut, validateur, raison, référence née de la validation) ; sans `waitMs`, il rend la vue. Une attente d'outil est plafonnée à 120 s et le dit (`waitCappedMs`) ; `ctb proposals --wait`
et `ctb proposal <id> --wait` tiennent la durée demandée. `replay` rend la forme courte de `change_response` (`detail: true` : complète) et désigne les fonctions modifiées
exécutées sur les fichiers changés depuis la version vue par la référence (`designatedFiles`), comme un rejeu après
changement : une section ajoutée par un script reçoit ce script pour origine. Les autres outils sont `replay`, `deviation_read`, `proposal_read`, `coverage_read`, `query` (lecture seule
de la base du banc), `journeys`, `feedback` et `feedback_follow_up`. `coverage_read` suit la version vue par les
références ; une version vue autre que la courante compte par ses lignes inchangées dans la version courante ; pour une exécution proposée en attente de validation, `pendingProposals` donne ce qu'elle exécute en plus,
avec le numéro de la proposition. Chaque outil refuse un argument inconnu en donnant
les arguments admis.

### Retours d'expérience

Un agent dit par l'outil `feedback` ce qui a été lent, pénible, ambigu, manquant ou utile dans son usage du banc. Un
retour autre qu'utile naît ouvert et attend sa suite : corrigé avec le commit qui le corrige, non retenu avec sa raison,
ou ouvert de nouveau. Un retour utile qui portait une suggestion reçoit la suite corrigé. L'outil `feedback_follow_up` et la commande `ctb follow-up` la consignent :

```sh
ctb feedbacks                                   # retours ouverts (--all : tous avec leur suite, --json)
ctb follow-up <retour> --fixed <commit> --by "<nom>"
ctb follow-up <retour> --dismissed "<raison>" --by "<nom>"
ctb follow-up <retour> --reopen --by "<nom>"
ctb feedback-withdraw <retour> --by "<nom>"     # retire un retour d'essai et ses événements (son auteur seulement)
```

Chaque suite reste dans le fil de la boucle avec son auteur et son heure ; la rubrique Retours en montre l'histoire.

La rubrique Retours de l'écran montre chaque retour avec son état, les comptes des ouverts, corrigés, non retenus et
utiles, par nature et dans le temps, et se met à jour quand une suite est consignée. L'humain y dépose son propre retour
(nature, texte, son nom) et consigne la suite d'un retour : non retenu avec une raison, ou rouvert. Ces gestes suivent la
règle de la validation : nom obligatoire, requête acceptée seulement d'une page servie par l'écran.

En ligne de commande, `ctb query` passe une requête à l'outil `query` sans JSON à écrire : `ctb query "select …"`, ou
`ctb query <<'SQL'` suivi de la requête et de `SQL`. Une colonne ou une table inconnue rappelle les colonnes.

Un rejeu a un délai limite (`replay.runTimeoutMs`, 60 s ; `replay.stepTimeoutMs`, 20 s par pas). Il se termine en
`error`, avec son message en base et dans la réponse, quand ce délai est dépassé ou quand l'application ne répond plus.
L'attente de fin d'activité réseau après chaque action s'arrête après 60 ms de silence (`browser.quietMs`).
Pour éprouver ces délais, relancez le banc seul avec un délai court, par exemple
`CTB_STEP_TIMEOUT_MS=100 ctb restart-bench`, puis `ctb mcp replay '{"journey":"creation-livre"}'`.

Un navigateur qui ne démarre pas termine le rejeu en erreur « navigateur impossible à démarrer », en base, au bandeau et
dans la rubrique Direct. Une application qui ne répond plus pendant un rejeu le termine en erreur « application injoignable », sans écart de
comportement. Un changement après lequel l'application ne démarre plus est rendu avec `appDown` : le message et la
cause lue dans le journal de l'application (`.run/app-<projet>.log`), et une exécution en erreur par parcours.

### Validation

La validation est un geste à part, absent des outils MCP. Elle se fait dans l'écran de suivi (Boucle, filtre Propositions), ou
en ligne de commande :

```sh
ctb proposals                       # propositions en attente (--json pour la forme JSON)
ctb proposals --wait 60000 --after <id>   # attend la prochaine proposition en attente
ctb proposal <id>                   # vue courte : invariants et console sur tous les pas, référence comparée et son remplacement éventuel, sources
                                    # (déplacements au contenu identique), écarts par explication et origine,
                                    # comparaison avec la référence pour un réenregistrement, versions du code,
                                    # valeurs ignorées par règle, chaque pas par ce qui change (--json)
ctb proposal <id> --full            # chaque pas en entier ; --wait <ms> attend d'abord la décision
ctb validate <id> --by "<nom>" --reason "<raison>"
ctb reject <id> --by "<nom>" --reason "<raison>"
ctb withdraw <id> --by "<nom>"       # retire une proposition en attente : son proposant seulement (outil proposal_withdraw)
```

La vue d'une proposition sous compte (`ctb proposal`, `proposal_read`, écran) dit le compte et sa façon de connexion :
`Compte : administrateur, OAuth 2, password, http://127.0.0.1:4462`. L'adresse est réduite à son origine et à son chemin ;
identifiants, chaîne de requête et fragment retirés sont signalés par « paramètres masqués ». Le fichier des secrets
n'est pas lu.

La base enregistre l'identité de celui qui valide, la raison et la date. Une validation sous le nom du proposant est
refusée, tout comme un remplacement comparé à une référence qui n'est plus active. C'est une règle consignée, pas un verrou : le nom est déclaré, pas authentifié, et la commande comme l'écran restent
accessibles à quiconque dispose d'un terminal ou d'un navigateur sur la machine. L'écran n'écoute que sur `listen`, adresse de
boucle locale, et n'accepte une décision que d'une page servie par lui-même.

### Test classique de comparaison

Le parcours `creation-livre` existe aussi en test Playwright classique, lancé contre l'instance vivante :

```sh
cd sample-app && npx playwright test e2e/creation-livre.spec.js
```

## Affichage

À chaque rejeu d'un parcours de navigateur, après les mesures du pas, le banc relève la page selon la configuration
d'affichage du projet (`display` du contrat, ici `sample-app/bench/display.json`, relue à chaque rejeu), puis la rend à
sa largeur. Avec `thresholds`, il ajoute les deux largeurs qui encadrent chaque seuil `@media` des feuilles chargées. Une
largeur sous `touchBelow` se mesure en écran tactile émulé (`pointer: coarse`, `hover: none`).

Chaque pas de chaque parcours de navigateur rejoué est relevé à toutes les largeurs, `rehearse` compris (sans image).

Un défaut d'affichage se signale par règle, sans référence à valider : règle, largeur, élément, valeur mesurée, valeur
attendue. Une exécution avec un défaut n'est pas propre. `change_response` et `replay` les portent dans `display` ;
l'écran les montre sur le pas (rubriques Parcours et Direct) avec l'image de la page à la largeur fautive
(table `display_image`). Une exception (`rule`, `selector`, `reason`) fait taire sa règle sur les éléments désignés.

```sh
ctb display-rules          # règles en vigueur, paramètres, valeurs de référence, exceptions (--json ; outil MCP display_rules)
ctb display-check [parcours…]   # rejoue les parcours de navigateur et résume leurs défauts d'affichage
```

Le moteur (`bench/src/display/`) n'importe que ses propres modules ; le pilote de navigateur lui fournit la page.
Chaque parcours a son propre contexte de navigateur : la mesure d'un parcours ne change pas la largeur d'un autre.

## Projets

Un serveur de banc, une base et un écran servent plusieurs projets. Un projet est un dossier qui porte
`bench/contract.json` ; ses chemins (sources, démarrage, règles, invariants, affichage) se lisent depuis ce dossier.

```sh
ctb project init <dossier>  # écrit un contrat, des règles et des invariants conformes
ctb config check <dossier>  # vérifie les fichiers du projet, banc arrêté ou en marche
ctb project add <dossier>   # inscrit le projet, crée sa base dans la grappe du banc, lance son application
ctb project remove <nom>    # retire le projet et arrête son application ; son historique reste en base
```

`ctb project add` refuse un contrat fautif et un port déjà employé par un projet inscrit ou par le banc. Il inscrit le
projet, puis lance son application et attend sa santé ; une application qui ne répond pas fait échouer la commande, qui
arrête l'application lancée et rend au projet son inscription d'avant. Le banc vérifie le contrat, les règles et les
invariants d'un projet chaque fois qu'il le charge ; une faute nomme le fichier, la clé et la raison
([configuration](docs/configuration.md#chargement-et-inscription)).

Le banc tient un moteur par projet inscrit : contrat, couverture du serveur, surveillance des sources, sessions,
changements. Base, navigateur, fil du direct et limite des rejeux simultanés sont communs. Le banc rejoue aussi les
parcours d’un autre projet du produit quand leurs pas ou leur connexion traversent le projet modifié. Par exemple,
un changement du fournisseur d’identité peut rejouer une connexion de Carnets. La réponse identifie les deux projets.
Un chemin enregistré commence par le nom du projet (`sample-app/features/…`).

Les outils de travail sur un projet prennent `project`. Avec un seul projet inscrit, il est facultatif.
`session`, `run`, `deviation`, `proposal` ou `change` identifient aussi le projet.
`journeys` prend `product` et `project` comme filtres facultatifs. `query` lit toute la base ; chaque table porte `project_id`. Un nom de parcours appartient à un
seul projet. La commande prend `--project` (`display-check`, `display-rules`).

Le menu de l'écran liste les projets quand plusieurs sont inscrits ; « Tous les projets » nomme le projet de chaque
ligne et de chaque vignette. Le bandeau donne l'état de l'instance de chaque projet.

Projets d’exemple : `sample-app` (port 4460, inspecteur 9339, base `app`), `notes-app` (port 4461, inspecteur
9340, base `notes`) et `idp-app`, fournisseur d'identité de test OAuth 2 (port 4462, inspecteur 9341, sans base). Une
base est facultative dans un contrat.

Chaque application d’exemple a son dépôt Git et son fichier de verrouillage npm. Le dépôt du banc épingle les trois commits par ses sous-modules. Faites les commits de code dans le dépôt de l’application, puis mettez à jour le sous-module correspondant dans le dépôt du banc. Pour un nouveau checkout, les trois dépôts doivent être accessibles aux adresses relatives de `.gitmodules`.

`query` rend `limit` lignes (200 par défaut, 2000 au plus) à partir de `offset`, avec `total` et `next`.

## Produits et unités

Un produit regroupe des projets inscrits. La déclaration `bench/products/<produit>/product.json` porte le nom du produit, ses projets, ses unités et le dossier généré, relatif au dépôt de la déclaration. Chaque unité porte un nom, un libellé et `ci`. Avec `false`, l'unité reste au banc. `assignments` rattache les parcours existants par nom, compte compris.

```sh
ctb product add bench/products/bibliotheque/product.json  # Bibliothèque
ctb product add bench/products/carnets/product.json   # Carnets : notes-app et idp-app
ctb journeys --product carnets
ctb product remove carnets
```

`session_propose` demande `unit`. Un remplacement reprend l'unité du parcours. Le retrait du produit conserve ses références et ses projets.

### Baseline et CI

```sh
ctb baseline bibliotheque
ctb baseline carnets
```

La baseline rejoue toutes les références du produit sur le code courant. `ctb baseline`, l'outil `product_baseline` et la
tâche `POST /jobs/baseline` de l'API la lancent ; une seule tourne à la fois par produit. Chaque baseline est enregistrée
et numérotée : demandeur, versions attestées, état des sources de chaque projet, rejeux, issue `accepted`, `refused` ou
`error` et sa raison ; le manifeste (version 4) porte son numéro et l'état de chaque projet. Une source que Git ne suit
pas est nommée dans le résultat : aucun commit ne livre alors l'état attesté. Pour un projet qui déclare `coverage.server`, un pas sans couverture serveur fait refuser
la baseline, parcours et pas nommés. Le banc compare les scripts chargés par l’inspecteur et les fichiers publics servis aux sources déclarées. Il suit chaque instance et les écritures de sources jusqu’à la publication. Une version incertaine, une interruption ou un rejeu non propre conserve la projection précédente. La commande rend le numéro de la baseline et son issue, les empreintes des versions et les numéros des rejeux ; elle enregistre comme demandeur `ctb baseline (ligne de commande)`.

Le manifeste donne une empreinte à chaque test Hurl ou Playwright et une raison aux parcours laissés au banc. Les tests navigateur reprennent les gestes et les observations de la référence. Le banc conserve ses mesures d’affichage et de couverture par pas. Commitez la projection avec le code testé. Corrigez les parcours au banc.

```sh
node bench/bin/ci.ts bench/products/bibliotheque/product.json
node bench/bin/ci.ts bench/products/carnets/product.json
```

Avant de rejouer, la CI dit si les sources reçues sont l'état attesté par la baseline, ou nomme les fichiers qui en
diffèrent ; son issue ne dépend que des tests ([États des sources](docs/etats.md)).

La CI requiert Node, PostgreSQL, Hurl 8 et Chromium (`npx playwright install chromium`). Libérez les ports des applications avant le lancement. Le script crée une base PostgreSQL temporaire, vérifie le manifeste et démarre les applications. Il prend les secrets dans l'environnement, sous `CTB_SECRET_<nom>`. Les sorties arrivent dans `test-results/<produit>/junit.xml` et `lcov.info` du dossier d'état. Un échec nomme le parcours, le pas et la mesure, sans valeur observée.

| Produit | Variables d'environnement |
| --- | --- |
| Bibliothèque | `CTB_SECRET_reading_password` |
| Carnets | `CTB_SECRET_notes_client_secret`, `CTB_SECRET_alice_password`, `CTB_SECRET_bruno_password`, `CTB_SECRET_signing_seed` |

Carnets vérifie la clé publique du fournisseur d'identité. Fournissez la même graine de test au banc et à la CI.

### Rejeu à la main

```sh
ctb replay creation-livre                 # un parcours, contre sa référence active
ctb replay lecture-compte@lecteur --project sample-app
ctb replay --product bibliotheque         # chaque parcours à référence active du produit
```

La commande rejoue par l'outil `replay` du banc, sans baseline ni projection, et rend l'issue, le numéro du rejeu, sa
durée et les écarts regroupés ; code 0 quand tout est propre. Sur l'écran, « Rejouer » fait la même demande pour un
parcours. Le détail est dans [Exploitation](docs/exploitation.md#rejeu-à-la-main).

## Couverture

Chaque ligne significative d'un script entre dans une classe, la même pour `coverage_read`, l'écran, l'API et les
rapports :

- par un pas : exécutée par un pas ;
- au démarrage seulement : exécutée au chargement de l'application ;
- sans exécution attestée : ni par un pas ni au démarrage.

Pour un projet lancé avec `--inspect-wait`, le banc mesure ce qui s'exécute au démarrage, corps des fonctions
d'amorçage compris ; sinon, seules les lignes de niveau module d'un script chargé comptent au démarrage
([configuration](docs/configuration.md#mesure-du-démarrage), [rapports](docs/rapports.md#couverture)). Un rejeu propre
dont un pas manque de couverture serveur garde la version des sources vue par la référence et le dit dans
`coverageMissing`.

## Missions d'agents

Une mission lance un agent avec un rôle (`proposer`, `validator`, `responder`, `maintainer`), un objectif, des limites et
un jeton : `ctb mission create | list | show | stop | kit`, ou l'API sous la portée `missions:manage`. Le kit de lancement
porte la configuration MCP et le jeton ; l'agent commence par `mission_brief` et rend la main par `mission_end`
([missions](docs/missions.md)).

## API d'intégration

`ctb up` démarre l'API `/api/v1` en processus à part, sur `api.listen` et `ports.api` (4473). Elle rend en lecture
projets, parcours, exécutions, changements, propositions, baselines, couverture et rapports, et un flux d'événements avec
reprise. Elle inscrit des tâches de rejeu et de baseline, exécutées par le banc, et gère des missions. Chaque jeton a ses
portées (`bench:read`, `events:read`, `jobs:run`, `missions:manage`), lecture seule par défaut :
`ctb api create --label <nom> [--scopes …]` ([API](docs/api.md)).

## Rapports

`ctb report <run|change|baseline|product> <numéro ou nom> [--format json|junit|lcov|cobertura] [--out <fichier>]`, l'outil
`report` et l'API rendent le même rapport : contrat `ctb-report/1`, défauts d'affichage en échec dans le JUnit, couverture
en trois classes ([rapports](docs/rapports.md)).

## Contrat d'une application observée

Le banc ne connaît de l'application que ce que déclare son contrat (`sample-app/bench/contract.json`) :

- son adresse et sa route de santé ;
- sa commande de démarrage en mode surveillance : elle se recharge seule quand son code change ;
- ses traces : OpenTelemetry en OTLP/HTTP JSON vers l'adresse que le banc lui donne
  (`OTEL_EXPORTER_OTLP_TRACES_ENDPOINT`), avec la propagation W3C `traceparent`. Le banc ouvre la trace de chaque pas et
  injecte cet en-tête dans les requêtes de la page ; les spans du serveur (requêtes HTTP, SQL) s'y rattachent ;
- son adaptateur de couverture : ici l'inspecteur V8 de Node pour le serveur et la couverture V8 de Chromium pour le
  navigateur ; `--inspect-wait` dans la commande fait mesurer le démarrage ;
- ses répertoires de sources et la correspondance entre adresses de scripts et fichiers ;
- ses règles de classement et ses invariants ;
- sa configuration d'affichage ;
- le fichier de ses secrets, hors dépôt ;
- le fichier de ses comptes.

L'application n'importe rien du banc. Le contrat, ses règles et ses invariants ont un schéma publié dans `bench/schemas/`
([configuration](docs/configuration.md)).

## Rejeux simultanés

Après un changement, les parcours choisis sont rejoués à plusieurs en même temps : 4 par défaut,
`replay.parallel` pour une autre valeur (1 : un à la fois). La réponse est la même qu'un à la fois : mêmes parcours,
pas, écarts, défauts d'affichage et fonctions désignées.

La couverture du serveur se relève pour tout le processus. Chaque requête d'une page vers l'application est retenue par
Chromium jusqu'à ce que la page détienne la fenêtre exclusive du serveur ; un pas HTTP la prend pour sa requête. La
fenêtre est rendue quand les requêtes sont finies et leurs traces reçues : la couverture relevée alors revient au pas
seul. Relevé de la page, couverture du navigateur et mesure d'affichage se font hors de la fenêtre, en parallèle.

Mesures sur la machine de développement (10 cœurs), réponse à un changement, avant et après :

| Changement | Parcours | Un à la fois | 4 simultanés |
| --- | --- | --- | --- |
| ligne de niveau module de `features/tags/routes.js` | 12 | 24,8 à 27,7 s | 7,9 à 10,6 s |
| `public/style.css` | 10 | 24,2 à 24,9 s | 7,5 à 7,9 s |

| Rejeux simultanés | 1 | 2 | 3 | 4 | 6 |
| --- | --- | --- | --- | --- | --- |
| Réponse, `routes.js` | 25,2 à 25,8 s | 13,3 à 13,9 s | 10,2 à 10,3 s | 8,6 à 8,8 s | 6,8 à 8,0 s |
| Cœurs occupés par le banc et ses navigateurs, moyenne et pointe | 0,6 et 0,8 | 1,1 et 1,4 | 1,5 et 2,1 | 1,9 et 2,5 | 2,2 et 3,3 |
| Mémoire du banc et de ses navigateurs, pointe | 0,56 Go | 0,92 Go | 0,90 Go | 1,25 Go | 1,91 Go |

4 divise le délai par trois pour deux cœurs et 1,3 Go ; au-delà, le gain se réduit et la mémoire croît.

## Changements de code

Tous les fichiers des répertoires de sources du contrat sont suivis, feuilles de style comprises ; les fichiers cachés
sont ignorés. Un enregistrement qui arrive pendant le traitement d'un changement l'interrompt : le rejeu en cours se
termine en `interrupted`, le changement est consigné comme interrompu, et le changement suivant le reprend
(`includes`). La réponse porte alors sur le dernier état du code. La couverture d'un pas est calculée sur la source
réellement exécutée, lue par l'inspecteur et par Chromium. Un changement que le banc ne relie à aucun parcours, comme un
schéma SQL, est rendu dans `unlinked`.

Après un changement d'un script serveur, le banc attend le nouveau processus et sa route de santé jusqu'à
`replay.restartWaitMs` (60 s), sans se joindre à l'ancien processus, qui peut ainsi sortir. Un démarrage en échec dans le
journal de l'application est rendu sans attendre la fin du délai.

Au démarrage, le banc compare les versions de sources qu'il connaît aux fichiers. Un écart est consigné comme un
changement (`origin` : `startup`), avec sa réponse. Une exécution restée ouverte est close en `interrupted`, et un
changement interrompu avant l'arrêt est repris.

Le banc se détache de l'inspecteur dès que le processus observé se termine : sans cela, une application lancée avec
`--inspect` attend la déconnexion du débogueur et ne redémarre pas.

Chaque changement porte l'état des sources avant et après (`change.state`), un rejeu l'état de son départ. Un changement
de branche ou un retour à un commit est dit comme tel (`operation`). `ctb commit <projet | produit> <commit>` dit ce
que le banc sait de l'état que livre un commit, après regroupement ou réécriture comprise ([États des
sources](docs/etats.md)).

## Sélection des parcours

À chaque changement, le banc rejoue un parcours dans quatre cas :

- les lignes qu'il exécute changent entre la version du fichier vue à sa dernière exécution propre et la version
  courante ;
- un fichier revenu à la version de sa dernière exécution propre change sur des lignes qu'il exécute ;
- sa dernière exécution n'est pas propre et le changement touche un fichier qu'il traverse ;
- le fichier changé n'est pas un script et le parcours le charge (feuille de style, par exemple).

Le code de niveau module d'un fichier serveur s'exécute au démarrage de l'application ; il compte comme exercé.

Une ligne changée de niveau module d'un script serveur fait rejouer tous les parcours : sa valeur peut atteindre une page
sans qu'aucun pas n'exécute sa lecture (fonction appelée au chargement, ici ou par un autre module, copie dans une autre
valeur de niveau module, résultat mis en cache), et ce qui s'exécute au chargement n'est rattaché à aucun pas.

La version des sources vue par une référence est celle de son dernier passage propre : l'enregistrement validé, puis chaque rejeu sans écart ; la sélection des parcours, la part exercée et la vue reference_seen_source la suivent. L'éditeur de la rubrique Couverture montre cette version et sa différence avec la version courante.

## Limites connues

- Les outils des agents, l'écran et le récepteur de traces n'écoutent que sur la boucle locale (`listen` : 127.0.0.0/8 ou
  `::1`). L'API d'intégration écoute sur la boucle locale par défaut et n'admet une autre adresse qu'avec un jeton actif.
- Le banc en conteneur n'est joignable que de l'intérieur du conteneur (`docker compose exec bench …`).
- Un projet a une seule cible : une adresse, une application, une instance.
- Sans mission, l'identité d'un agent est déclarée par son nom et n'est pas prouvée.
- La décision sur une proposition, validation ou refus, se prend dans l'écran ou par `ctb validate` et `ctb reject` ; elle
  est absente des outils des agents et de l'API.
- Le banc ne relie aucun état à un commit : versions des sources par empreinte de contenu, sans référence Git.
- La mesure du démarrage ne vaut que pour un projet dont la commande porte `--inspect-wait`.
- La déclaration d'un produit est rangée dans le dépôt qui porte ses tests générés.
- Le paquet n'a pas de licence.
- La couverture navigateur d'un script dont la page est quittée pendant le pas peut manquer ; elle est relevée à la fin
  du pas.
