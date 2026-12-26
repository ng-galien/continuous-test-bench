# continuous-test-bench (CTB)

> **Lecture obligatoire avant d'écrire ou modifier un parcours** : [Comment écrire les tests — Guide obligatoire et pièges flaky](docs/comment-ecrire-les-tests.md).

Banc de test continu pour applications web et API : enregistrement de parcours de comportement (navigateur Playwright + HTTP Hurl), rejeu sélectif lié au code modifié sur une instance vivante, contrôle d'affichage multi-largeurs et génération de projection CI déterministe.

## Pourquoi CTB

Les suites E2E classiques sont lentes, fragiles et coûteuses à maintenir : elles repartent souvent d'une base réinitialisée, rejouent tout à chaque changement et cassent sur des compteurs figés ou des sélecteurs CSS.

CTB inverse cette approche :

- **Instance vivante supervisée** : l'application tourne en continu pendant le développement et se recharge sur changement de code. La base n'est **jamais réinitialisée** en cours de route : chaque parcours crée ses données dans son propre espace (variables uniques) et ne fait aucune assertion sur des compteurs globaux figés. Les services externes (paiement, OAuth/SSO, API tierces) sont bouchonnés en local.
- **Rejeu sélectif par couverture réelle** : à chaque modification de code, le banc ne rejoue que les parcours qui traversent réellement les lignes modifiées, grâce à la couverture V8 serveur (`v8-inspector`), la couverture navigateur (`chromium-v8`, avec résolution des sourcemaps) et les traces OpenTelemetry (OTLP/HTTP + propagation W3C `traceparent`).
- **Comparaison courte et ciblée** : en cas d'écart, CTB compare pas à pas l'exécution à sa référence active, regroupe les écarts par zone et désigne les fonctions modifiées exécutées dans le pas fautif. Un écart légitime se recalibre en une commande ; un écart inattendu est une régression.
- **Porte dure « 0 défaut d'affichage »** : chaque pas de navigateur est contrôlé à toutes les largeurs déclarées (`bench/display.json`). Un défaut d'affichage (débordement horizontal, chevauchement, cible tactile trop petite, texte illisible) bloque l'activation de la référence et la baseline.

## Écrire des parcours de comportement idempotents (sans reset DB)

C'est le changement de paradigme essentiel de CTB : **on teste une instance vivante dans la durée**, pas une base jetable remise à zéro avant chaque test.

- Réinitialiser la base en fin de test détruit l'état des parcours qui tournent en parallèle.
- Compter le total d'une table (`count == 3`) ou lire un index global (`items[0]`) casse dès que l'application vit.

Un parcours CTB valide un **comportement métier** sur **sa propre ressource**, jamais un comptage global figé. Les 6 règles clés (voir le guide complet des 8 pièges flaky et exemples Hurl/Playwright dans [docs/comment-ecrire-les-tests.md](docs/comment-ecrire-les-tests.md)) :

1. **Vérifier le comportement sur sa propre ressource, jamais un compteur ou un index global**
   - ❌ `jsonpath "$.workspaces" count == 2` ou `jsonpath "$.workspaces[0].slug" == "default"`
   - ✅ Créer avec une variable unique (`kind: "unique"`, ex. `{{workspace}}`), cibler par filtre `jsonpath "$.workspaces[?@.slug=='{{workspace}}']" count == 1`, vérifier la transition métier, puis supprimer et vérifier `count == 0` sur `{{workspace}}`.
2. **Idempotence stricte et nettoyage en fin de parcours (zéro reset DB)**
   - Aucun appel à un endpoint de reset dans un parcours. Tout objet créé (espace de travail, élément, commentaire, session, jeton) est nettoyé en fin de parcours. Un compte partagé ne subit aucune dérive irréversible (vérifier un delta ou l'idempotence plutôt qu'un solde fixe).
   - **Critère de preuve** : le lot complet doit passer **2 rejeux consécutifs propres sans redémarrer l'application**.
3. **Isolation de visibilité en exécution parallèle**
   - Créer les ressources temporaires en portée privée ou dans un groupe/compte dédié, afin de ne jamais faire apparaître fugacement un élément ou une bannière sur un parcours anonyme exécuté à la même seconde.
4. **Sélecteurs UI sémantiques découplés des compteurs + règles volatiles (`bench/rules.json`)**
   - ❌ Cliquer sur `button "Tous 17"` ou `tab "Archivés 0"` (casse dès qu'un compteur bouge).
   - ✅ Isoler le badge numérique (`aria-hidden="true"`) pour que le nom accessible reste `"Tous"` / `"Archivés"`, et déclarer les valeurs naturellement vivantes (horodatages, compteurs de lectures/vues) dans `bench/rules.json`.
5. **Bouchonnage local sans état global partagé**
   - Zéro appel Internet ni vrais identifiants tiers. Piloter les cas d'erreur ou de profil d'un bouchon **par requête** (en-tête ou paramètre, ex. `/__ctb/stubs/oauth/*`), jamais via un flag global qui polluerait les parcours parallèles.
6. **Assainir le code avant d'écrire des tests absurdes**
   - Quand la couverture révèle du code mort, des branches défensives impossibles ou de la logique mal factorisée (ex. ternaires de traduction `fr/en` dispersés dans le métier qui obligeraient à dupliquer les parcours par langue), **refactorisez ou supprimez d'abord le code fautif** (dictionnaires déclaratifs, retrait du code mort) au lieu d'inventer des pas de test artificiels pour gonfler le score.

## Architecture et source de vérité

**PostgreSQL** (grappe locale gérée par CTB dans `.data/pg`) est l'**unique source de vérité** du banc :

- parcours, descriptions et unités fonctionnelles ;
- références actives, captures et propositions ;
- exécutions, écarts, captures d'étapes (`step_screen`) et captures de défauts d'affichage (`display_image`) ;
- couverture V8 (serveur et navigateur), spans OTLP, changements de code et historiques de baselines.

Les fichiers de test ne sont jamais maintenus à la main. Quand le produit est prêt, `ctb baseline <produit>` rejoue l'ensemble des références actives sur le code courant, vérifie qu'il y a **0 écart**, **0 défaut d'affichage** et une couverture serveur attestée, puis génère la **projection CI déterministe** dans `bench/ci/` (`.hurl`, `.spec.ts`, `manifest.json`), exécutable en CI sans démarrer le banc (`node bench/bin/ci.ts`).

## Démarrage rapide

Prérequis : Node.js ≥ 24, PostgreSQL (`initdb`, `pg_ctl`, `postgres`, `psql`, `createdb`), Chromium de Playwright (`npx playwright install chromium`), et Hurl 8 (facultatif, pour `ctb hurl --run` et la CI HTTP). Voir [docs/installation.md](docs/installation.md).

Depuis le checkout (dans la suite, `ctb` désigne `node bench/bin/ctb.ts` ou le binaire installé) :

```sh
npm ci
npx playwright install chromium
ctb doctor                        # vérifie prérequis, configuration et ports
ctb up                            # démarre PostgreSQL, banc MCP/OTLP, API, applications et écran de suivi
ctb status                        # état réel du banc, de l'API, de l'écran et de chaque application
ctb restart-bench                 # relance le banc et l'écran sans arrêter PostgreSQL ni les applications
ctb app restart <projet>          # relance une application après un changement de contrat
ctb down                          # arrête tout proprement
```

Inscrire un projet et un produit :

```sh
ctb project init <dossier>        # crée contract.json, rules.json et invariants.json conformes
ctb config check <dossier>        # valide tous les fichiers bench/ sans démarrer le banc
ctb project add <dossier>         # inscrit le projet, crée sa base si besoin et lance son application
ctb product add <product.json>    # regroupe un ou plusieurs projets en produit et unités
```

## Workflow direct (développeurs et agents)

Le serveur MCP du banc écoute sur `http://127.0.0.1:4470/mcp`. Tous les outils sont aussi appelables en ligne de commande via `ctb mcp <outil> '<json>'` (`ctb mcp --list` pour la liste complète).

### 1. Parcours HTTP (Hurl)

Exporter un parcours existant (rejouable seul avec `hurl --test`) :

```sh
ctb hurl <parcours[@compte]> --project <projet>
ctb hurl <parcours[@compte]> --project <projet> --run
```

Injecter ou mettre à jour un parcours HTTP **en une seule commande** :

```sh
ctb hurl <parcours[@compte]> --apply <fichier.hurl | -> \
  --project <projet> --unit <unité> --by "<acteur>" --reason "<raison>"
```

Vérifier le fichier d'abord, sans jouer de requête ni écrire en base (outil MCP **`hurl_check`**) :

```sh
ctb hurl [<parcours[@compte]>] --check <fichier.hurl | -> --project <projet> [--vars '<json>']
```

La vérification rend d'un coup tous les refus que `--apply` opposerait à la lecture : alias, sections, assertions, captures, compte, variables inconnues ; `--apply` rend lui aussi tous ces refus en une fois, avant de jouer un pas. Une variable écrite dans une requête doit être déclarée (`--vars`, sinon les variables du parcours existant), capturée par un pas précédent, ou être un secret du projet : le banc ne la déclare pas d'office, car une faute de frappe dans le nom d'une capture deviendrait une valeur aléatoire. Le refus donne la ligne `--vars '…'` complète à ajouter.

Le même chemin direct existe en MCP via l'outil **`hurl_apply`**. Le banc :
1. retire automatiquement le bloc de connexion éventuellement exporté par `ctb hurl` ;
2. joue les requêtes en **double passe** contre l'application vivante avec des variables neuves ;
3. conserve strictement les `[Asserts]` et les commentaires `# … ignorée : …` écrits dans le fichier, et déduit les assertions manquantes (exacte `==`, liée `== "{{var}}"`, de forme `isInteger` / `isIsoDate` / `isUuid` / `matches`) ;
4. active directement la nouvelle référence en base (ajouter `--propose-only` ou `proposeOnly: true` pour laisser la proposition en attente de validation).

`--unit` range un **nouveau** parcours dans cette unité du produit. Un parcours existant garde son unité : sans `--unit` elle est reprise, et une autre unité est refusée, car l'unité d'un parcours existant appartient au fichier du produit (`"assignments": { "<parcours>": "<unité>" }`, puis `ctb product add <fichier>`). Dans `ctb journeys`, un parcours nominal montre son intention et ses pas ; un autre parcours montre son intention (`--intent`) si elle est donnée, sinon son titre (`--title`). Sans `--title`, un nouveau parcours prend l'intention pour titre.

Toute commande ou outil qui prend un nom de parcours (`describe`, `replay`, `retire`, `hurl`, `accept`, `display-check`) accepte le nom sans `@compte` quand un seul parcours porte ce nom ; sinon la réponse liste les candidats.

Les cookies d'un parcours HTTP suivent hurl 8, à l'enregistrement comme au rejeu : un `Set-Cookie` à `Max-Age=0` ou à `Expires` passée retire le cookie, le chemin du cookie borne son envoi, et un en-tête `Cookie` écrit dans la requête s'ajoute après les cookies reçus (la section `[Cookies]` est alors ignorée, comme par hurl).

### 2. Parcours Navigateur (Playwright)

Les sessions navigateur s'ouvrent **headless par défaut** (comportement aligné sur `ctb replay`). Passer `headed: true` à `session_open` ouvre une fenêtre visible pour observer ou déboguer.

```sh
# 1. Ouvrir la session (headless par défaut ; headed: true optionnel)
ctb mcp session_open '{"journey":"creation-livre","agent":"dev","title":"Créer un livre","variables":{"shelf":{"kind":"unique","prefix":"etagere"}}}'

# 2. Exécuter des actions sémantiques (unitaire ou en lot, jamais de coordonnées)
ctb mcp session_act '{"session":"<id>","actions":[{"goto":"/shelves/${shelf}"},{"click":{"role":"link","name":"Ajouter un livre"}}]}'

# 3. Enregistrer et activer la référence (auto-appliqué dès 0 défaut d'affichage)
ctb mcp session_propose '{"session":"<id>","agent":"dev","unit":"catalogue","reason":"Parcours vérifié"}'
```

- `session_targets {session, filter?}` rend les cibles actionnables de la page courante telles qu'un pas les désigne (rôle, nom exact, cadre) avec l'action prête ; une partie d'un nom couverte par une règle volatile de l'arbre (`aria`, un compteur) peut changer sans faire manquer la cible ; une cible introuvable est refusée avec les trois cibles les plus proches.
- `session_observe` renvoie l'arbre d'accessibilité complet sans enregistrer de pas ; `session_undo` retire le dernier pas ; `rehearse` rejoue la session à blanc avec des variables neuves sans rien écrire en base.
- `session_propose` **active automatiquement la référence** dès qu'il y a **0 défaut d'affichage** (sauf `proposeOnly: true`). Si un défaut d'affichage est présent, l'activation est refusée et la proposition reste bloquée.

### 3. Finition d'un jeu (`ctb finish`)

Un contrat de finition déclare les points attendus d'un jeu fini, chacun avec sa situation, sa capture ciblée et sa vérification, mesurée ou jugée. Le pilote de jeu pose chaque situation, en tire les captures et rend un verdict par point :

```sh
ctb finish <jeu>.game.json --sheet <dossier>         # règles communes et contrat du genre, un rapport
ctb finish <contrat.json> --sheet <dossier>          # rapport à côté du contrat, planche dans le dossier
ctb finish <contrat.json> --point <id> --sheet <dossier>   # un point seul, le temps de régler son cadrage
ctb finish <contrat.json> --answer <id> --verdict present|absent|defective --reason "<phrase>" --by "<nom>"
```

La fiche d'un jeu (`<jeu>.game.json`) le juge aussi sur le référentiel commun du projet : messages avec la page hôte, commandes à plusieurs doigts, pause et reprise, rotation, langues, thèmes, cibles tactiles, erreurs, poids. Elle ne demande que la page. La commande ne demande ni la base ni le banc en marche. Un verdict ne la fait jamais échouer. Fichiers et mesures : [docs/configuration.md](docs/configuration.md#finition-dun-jeu-benchfinish).

### 4. Recalibrer rapidement après une évolution légitime

Quand une évolution volontaire produit des écarts sur un ou plusieurs parcours (sans erreur ni défaut d'affichage), acceptez les exécutions en lot :

```sh
ctb accept <run_id...> --by "<acteur>" --reason "<raison>"
ctb accept --journey <parcours...> --project <projet> --by "<acteur>" --reason "<raison>"
```

En MCP, l'outil **`accept_runs`** fait exactement la même opération. Cette commande applique la porte dure **0 défaut d'affichage** et refuse toute exécution `failed` ou `error`.

### 5. Rejeu, affichage et baseline

```sh
ctb replay <parcours[@compte]> [--project <projet>]   # rejoue un parcours contre sa référence active
ctb replay --product <produit>                        # rejoue tous les parcours actifs du produit
ctb display-check [--project <projet>] [parcours…]    # contrôle les règles d'affichage multi-largeurs
ctb baseline <produit>                                # vérifie le lot complet et régénère bench/ci/
```

Le rejeu parallèle (`replay.parallel`, 4 par défaut) garantit des résultats déterministes et rapides :
- les exécutions partageant un même `@compte` sont **sérialisées** pour éviter les collisions de session ;
- un parcours déclaré exclusif (`ctb concurrency <parcours> --exclusive`) tourne seul dans son projet, et les parcours d'un même groupe d'état (`--group <nom>`) ne se chevauchent pas entre eux ;
- la couverture V8 serveur prend une fenêtre exclusive par requête, tandis que les relevés navigateur et d'affichage tournent en parallèle ;
- le contrôle `display-check` met en cache les résultats par empreinte d'écran ;
- la collecte des traces OTLP est synchronisée sur la fin des requêtes du pas.

### Trouver quoi couvrir

```sh
ctb coverage [--project <projet>]                                 # résumé : global, par côté, par dossier, 20 fichiers les moins couverts
ctb coverage <fichier> [--project <projet>] [--lines <n | a-b>]   # plages non couvertes d'un fichier, par fonction
ctb search "<texte>" [--project <projet>]                         # lignes des parcours actifs qui contiennent le texte
ctb texts [--project <projet>] [--out <dossier>]                  # texte de tous les parcours actifs
ctb journey <parcours> [--project <projet>]                       # référence active d'un parcours : description, pas, remise en état, concurrence, dernier rejeu propre
```

Sans fichier, `ctb coverage` résume le projet (outil **`coverage_read`** avec `summary: true`). Un script du navigateur servi sans carte de sources, ou un script serveur reçu différent du disque sans carte, rend ses lignes non rattachables : `ctb coverage`, `coverage_read` et `ctb status` le nomment avec sa raison, et les fichiers concernés sortent des taux.

`ctb coverage` (outil MCP **`coverage_lines`**) lit les mêmes captures que `coverage_read` et rend, pour un fichier, les plages de lignes sans exécution attestée et celles exécutées au démarrage seulement, chacune avec sa fonction englobante ; avec `--lines`, les parcours qui exécutent ces lignes et leurs pas.

`ctb search` (outil **`journey_search`**) dit si un comportement est déjà couvert : il cherche, sans casse, dans les pas des parcours actifs (méthode, chemin, en-têtes, corps et assertions d'un pas HTTP ; action, cible et texte d'un pas de navigateur) et rend parcours, numéro de pas et ligne ; il cherche aussi dans les valeurs observées par les 300 dernières exécutions du projet (variables résolues, arbre, textes, échanges HTTP) et rend parcours, rejeu et pas, pour savoir quel parcours a produit une valeur. `ctb texts` (outil **`journey_texts`**) affiche d'un coup le texte de tous les parcours actifs, ou l'écrit avec `--out`, un fichier par parcours.

### Retirer un parcours

```sh
ctb retire <parcours[@compte]> [--project <projet>] --by "<acteur>" --reason "<raison>"
```

Le même retrait existe en MCP via l'outil **`journey_retire`**. La référence active du parcours cesse d'être active. L'auteur et la raison sont consignés, et les références, exécutions et propositions restent en base. Le parcours ne figure plus dans `ctb journeys`, l'écran, `ctb replay --product` ni la baseline. Un nom inconnu est refusé, avec la liste des parcours actifs. Une nouvelle référence validée remet le parcours en service.

### 6. Validation manuelle optionnelle (`--propose-only`)

Si une équipe souhaite séparer proposition et validation (mode `--propose-only` / `proposeOnly: true` ou mission avec rôles), les commandes de revue restent disponibles :

```sh
ctb proposals [--wait <ms>]
ctb proposal <id> [--full]
ctb validate <id> --by "<nom>" --reason "<raison>"
ctb reject <id> --by "<nom>" --reason "<raison>"
ctb withdraw <id> --by "<nom>"
```

### 7. Auditer un site public externe

Un site en ligne s'observe par son adresse, en lecture seule, à un rythme lent et dans le respect de `robots.txt` :

```sh
ctb project init <dossier> --url https://site.example/   # contrat, règles et largeurs d'un site
ctb project add <dossier>
ctb site audit <projet>     # relève les pages, puis écrit le rapport
ctb site checks <projet>    # joue les contrôles mesurés que déclare le projet
ctb site report <projet>    # réécrit le rapport sans appeler le site
```

Réglages : [docs/configuration.md](docs/configuration.md#site-public-externe). Contenu et emplacement du rapport : [docs/rapports.md](docs/rapports.md#site-public-externe).

## Mesures, affichage et comptes

### Classes de mesures

Chaque pas navigateur mesure l'arbre d'accessibilité visible, les textes, les requêtes réseau, les erreurs console, la hauteur de page, la trace OTLP et la couverture V8. Chaque pas HTTP mesure le statut, les en-têtes retenus, le corps, les assertions Hurl, la durée et la couverture serveur.

| Classe | Mesures | Traitement |
| --- | --- | --- |
| **Invariant strict** | DOM/texte ajouté, manquant ou changé ; requête ajoutée, retirée ou de statut différent ; action impossible ; assertion Hurl en échec | signalé en écart |
| **Budget** | nombre de requêtes, durée du pas, hauteur de page | signalé au-delà de la tolérance déclarée |
| **Volatile** | valeurs dynamiques déclarées dans `rules.json` (dates, identifiants) | valeur ignorée, présence vérifiée |

**Invariants globaux** (vérifiés sur chaque pas, enregistrement compris) : aucune erreur console ni exception de page, aucune requête en erreur réseau ou HTTP ≥ 500, respect des budgets. Un pas HTTP dont le texte écrit son statut (`HTTP 503`, refus légitime du produit) attend ce statut : il ne viole pas l'invariant ; tout autre 5xx le viole. Une référence dont l'enregistrement viole un invariant (requête en échec, 5xx non écrit, erreur console) ne s'active pas, par `--apply`, `session_propose` ni `ctb validate`.

### Règles d'affichage (`bench/display.json`)

À chaque rejeu navigateur, CTB mesure la page sur chaque largeur configurée (plus les seuils `@media` si `thresholds` est activé ; émulation tactile `pointer: coarse` sous `touchBelow`) et vérifie les règles d'ergonomie et de mise en page : débordement horizontal, chevauchement, cibles tactiles, lisibilité, hauteurs de chrome, etc.

L'objectif standard d'un projet est **`"exceptions": []`**. Commandes : `ctb display-rules [--project <nom>]` et `ctb display-check [--project <nom>] [parcours…]`.

### Comptes et secrets

Un projet déclare ses comptes dans `bench/accounts.json` (`oauth`, `hurl`, `token`, `browser` ou anonyme `{}`). Les secrets proviennent d'un fichier hors dépôt (`secrets` dans le contrat) ou des variables `CTB_SECRET_<nom>`. Un parcours s'exécute sous un compte via `parcours@compte`.

Un parcours de navigateur peut faire agir un second compte pendant que sa page reste ouverte : un pas HTTP joué sous un
autre compte déclaré du projet. Par exemple, eve a le lecteur ouvert, dora démarre un partage en direct, puis eve voit
l'avis et le suit. Ce pas s'enregistre en session de navigateur par `session_act` avec un texte Hurl qui commence par
`# compte : dora`. Chaque requête devient un pas à la forme d'un pas HTTP, avec la clé `"as": "dora"`. Le compte
s'authentifie comme pour un parcours HTTP, une fois par rejeu, et la page n'est pas touchée. Au rejeu, ce pas :
- se compare comme un pas HTTP (statut, corps, captures), et ses captures deviennent des variables des pas suivants ;
- n'a pas de mesure d'affichage ;
- peut servir de pas de remise en état (`restore`).
Son compte se lit partout où le pas est montré : `ctb journey`, `ctb run`, la vue en direct, la fiche du parcours et la
trace du rejeu (nom du span et attribut `enduser.id`).

Le compte `as` peut aussi être celui du parcours : `# compte : alice` dans un parcours d'alice joue la requête par le
client HTTP à côté de la page, sous la session HTTP d'alice ; c'est la forme d'une remise en état que l'écran n'offre pas
(supprimer par l'API la suggestion qu'alice a envoyée par l'écran). Dans un parcours de navigateur, le texte nomme
toujours son compte en tête, celui du parcours compris. Un parcours HTTP accepte de même un pas sous un autre compte
déclaré : un texte `# compte : carole` dans la session d'un administrateur joue le refus 403 d'un membre au milieu du
parcours, avec `"as": "carole"`.

Le compte `as` doit être déclaré dans `bench/accounts.json`. L'enregistrement le refuse sinon, et `ctb config check` le
signale en faute pour les parcours en base, quand la base du banc est en marche. La
sélection par les sources ne change pas : la couverture serveur du pas compte dans celle du parcours. La concurrence non
plus : la déclaration reste celle du fichier du produit. `ctb config check` avertit un parcours à pas `as` qui reste
`"parallel"` sans groupe, et `ctb concurrency <parcours>` nomme ces comptes.

Les secrets, jetons, cookies et valeurs de forme JWT ne sont jamais écrits en base, dans les traces ni dans l'interface : ils restent uniquement en mémoire du banc et apparaissent masqués (`{{account_token}}`, `{{nom}}`).

## Contrat d'un projet (`bench/`)

Un projet observé ne dépend d'aucun package CTB ; il expose simplement ses fichiers déclaratifs sous `<projet>/bench/` (tous validés par schémas JSON dans `bench/schemas/`) :

| Fichier | Rôle |
| --- | --- |
| `bench/contract.json` | Adresse (`baseUrl`), route de santé (`health`), commande de démarrage optionnelle (`start`), OTLP (`traces`), adaptateurs de couverture (`v8-inspector`, `chromium-v8`), dossiers de sources (`sources`) |
| `bench/display.json` | Largeurs testées, seuils `@media`, règles d'affichage et `exceptions: []` |
| `bench/rules.json` | Règles de valeurs volatiles (dates, UUID, identifiants générés) |
| `bench/invariants.json` | Budgets globaux (requêtes, latence, hauteur) et invariants |
| `bench/accounts.json` | Comptes d'authentification (`oauth`, `hurl`, `token`, `browser`) — facultatif |
| `bench/secrets.json` | Valeurs secrètes locales (hors Git, surchargées par `CTB_SECRET_*`) — facultatif |
| `product.json` | Regroupement de projets en produit, unités fonctionnelles (`ci: true|false`), affectations des parcours (`assignments`), concurrence des parcours (`concurrency`) et dossier de projection `bench/ci/` |

Détails et schémas : [docs/configuration.md](docs/configuration.md).

## Écran de suivi (Workbench web)

Lancé par `ctb up` sur `http://127.0.0.1:4472/` (ou au premier plan via `ctb screen`), l'écran lit la base PostgreSQL et le flux SSE temps réel (`/api/live`), sans aucune dépendance externe (Monaco et polices servis localement).

**Vues par projet** (ou « Tous les projets ») :
- **Vue d'ensemble** : indicateurs clés, santé des instances, points ouverts, activité récente et exécution en cours.
- **Exécutions en direct** : flux temps réel des rejeux et sessions, vignettes des exécutions simultanées, tiroir latéral d'inspection des pas, traces serveur/SQL et **comparateur d'écarts**.
- **Changements & rejeux** : historique des modifications de code détectées, délais de réponse, bilans par changement et propositions éventuelles.
- **Jugements** : critères qualitatifs du projet et jugements du produit par priorité, chacun à côté de l'écran jugé et de sa zone, avec sa suite ; filtre par critère et par état.
- **Parcours de test** : liste par produit et unité fonctionnelle, bouton « Rejouer », et **explorateur visuel pas-à-pas** affichant les captures (`step_screen`) du dernier rejeu propre.
- **Couverture du code** : arborescence des fichiers avec couverture en trois classes (*par un pas*, *au démarrage seulement*, *sans exécution attestée*), **curseur de seuil** et **tri des points faibles**, éditeur Monaco annoté ligne par ligne avec diff contre la version vue par la référence.

**Vues du banc** : **Agents connectés** et **Retours sur le banc**. Recherche globale accessible partout avec `Cmd+K` / `Ctrl+K`.

**Sémantique des statuts** :
- **Conforme** (vert) : 0 écart et 0 défaut d'affichage ;
- **Écart** (ambre) : écart de comportement ou défaut d'affichage détecté ;
- **Échec / Erreur** (rouge) : action impossible, invariant global violé, dépassement de délai ou application injoignable.

## Projection CI

```sh
ctb baseline <produit>                          # valide le lot complet et écrit bench/ci/
node bench/bin/ci.ts <chemin/product.json>      # rejoue bench/ci/ en autonomie (JUnit + LCOV)
node bench/bin/ci.ts --external <product.json>  # même rejeu contre une application déjà démarrée
```

La CI vérifie d'abord la concordance entre les sources reçues et l'état attesté dans `manifest.json`, puis exécute les tests Hurl et Playwright générés. Les secrets sont fournis via `CTB_SECRET_<nom>`.

## Notices détaillées

| Notice | Contenu |
| --- | --- |
| [**Comment écrire les tests**](docs/comment-ecrire-les-tests.md) | **Lecture obligatoire** : 8 pièges flaky sur instance vivante, patterns `❌` / `✅` et checklist |
| [Installation](docs/installation.md) | Prérequis, installation depuis checkout, paquet npm ou image Docker |
| [Exploitation](docs/exploitation.md) | Dossier d'état, configuration (`ctb.config.json` / `CTB_*`), cycle de vie, santé, mode sidecar |
| [Configuration d'un projet](docs/configuration.md) | Schémas de `bench/`, cible gérée vs externe, mesure du démarrage, secrets |
| [Instrumentation](docs/instrumentation.md) | SDK OpenTelemetry par runtime, attributs exploités, propagation, export OTLP |
| [Missions d'agents](docs/missions.md) | Rôles encadrés, jetons de mission, kit de lancement, mode déclaré |
| [API d'intégration](docs/api.md) | API HTTP `/api/v1`, WebSocket JSON-RPC 2.0, uplink, tâches et jetons à portées |
| [Rapports](docs/rapports.md) | Contrat `ctb-report/1`, CTRF, coverage-summary, JUnit, LCOV, Cobertura |
| [États des sources](docs/etats.md) | Empreintes d'arbre Git (`refs/ctb/states/`), sources non suivies, `ctb commit` et `ctb state` |

## Vérifications du code du banc

```sh
npm run typecheck                        # vérification TypeScript sans émission
npm test -- bench/test/<fichier>.test.ts # exécution d'un fichier de test ciblé
npm run gate                             # porte complète : typecheck, tests, architecture, public, build, package
npm run gate:fast                        # porte rapide (sans les tests)
npm run package:files                    # vérifie la liste des fichiers publiés (scripts/package-files.txt)
```
