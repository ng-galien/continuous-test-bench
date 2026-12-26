# Configuration d'un projet

Un projet observé par le banc porte ses fichiers dans `<projet>/bench/`. Chaque fichier a un schéma ; une clé inconnue est refusée.

| Fichier | Nommé par | Schéma publié | Version |
|---|---|---|---|
| `bench/contract.json` | — | `bench/schemas/contract.schema.json` | 1, facultative |
| règles | `rules` | `bench/schemas/rules.schema.json` | 1, obligatoire |
| invariants | `invariants` | `bench/schemas/invariants.schema.json` | 1, obligatoire |
| affichage | `display` (facultatif) | `bench/schemas/display.schema.json` | 1, obligatoire |
| critères qualitatifs | `criteria` (facultatif) | `bench/schemas/criteria.schema.json` | 1, obligatoire |
| comptes | `accounts` (facultatif) | `bench/schemas/accounts.schema.json` | 1, facultative |
| secrets | `secrets` (facultatif) | — | — |
| finition d'un jeu | `ctb finish` | `bench/schemas/finish.schema.json`, `finish-genre.schema.json`, `finish-answers.schema.json`, `finish-rules.schema.json`, `finish-game.schema.json` | 1, obligatoire |
| déclaration d'un produit | `--product` | `bench/schemas/product.schema.json` | selon `bench/src/product-spec.ts` |

Un fichier désigne son schéma par la clé `$schema`, sans effet sur la lecture. Les schémas se produisent depuis le code :
`node bench/bin/config-check.ts --write-schemas`.

## Contrat

Chemins relatifs au dossier du projet, sans en sortir. Les fichiers et dossiers nommés existent : `start.cwd` (lorsque `start`
est présent), `sources[].dir`, `rules`, `invariants`, `display`, `criteria`, `accounts`, `browser.initScripts[]`. Les gabarits `${NOM}` de `start.env` se limitent
aux noms que fournit le banc : `PGHOST`, `PGPORT`, `PGUSER`, `CTB_PG_PORT`, `OTLP_TRACES_ENDPOINT`.

### Fichiers écartés d'une source

`sources[].exclude` liste des chemins relatifs au dossier de la source. Une entrée sans `*`, `?` ni `[` est un chemin exact
ou un préfixe de dossier (`public` écarte `public/…`). Une entrée qui en contient est un motif glob : `*` reste dans un
segment, `**` couvre zéro ou plusieurs dossiers, et un motif qui désigne un dossier écarte tout ce qu'il contient.

```json
"exclude": ["bench", "**/*.test.ts", "**/*.test.tsx", "**/__tests__/**", "**/fixtures"]
```

Un fichier écarté n'est pas une source : ni lignes significatives, ni couverture, ni sélection des parcours, ni rapport.
`ctb config check` refuse un chemin absolu, un segment vide, `.` ou `..`, des crochets déséquilibrés et un `**` collé à
un autre texte (`**.test.ts`).
`ctb project init` écrit par défaut `"exclude": ["bench", "package.json", "package-lock.json", "**/*.test.ts", "**/*.test.tsx", "**/*.spec.ts", "**/__tests__/**"]` : les fichiers de test usuels ne sont pas des sources.

### Scripts initiaux du navigateur

`browser.initScripts` liste des fichiers JavaScript (`.js`) du projet, relatifs à son dossier :

```json
"browser": { "initScripts": ["bench/speech-double.js"] }
```

Le banc installe chacun, dans l'ordre, par `addInitScript` dans chaque contexte de navigateur qu'il ouvre pour le
projet : session d'enregistrement, rejeu, `display-check`, baseline et connexion de navigateur d'un compte. Le script
s'exécute dans chaque page avant les scripts de la page ; il est relu à chaque ouverture. La projection Playwright de
`ctb baseline` embarque le texte des scripts dans le test projeté, qui les installe de la même façon. Playwright exécute
aussi un script initial dans chaque iframe de la page, iframe sandboxée comprise : c'est au script de choisir sa fenêtre
(par exemple `if (window !== window.top) return;` pour ne poser la doublure que dans la page, ou l'inverse).

Un script initial n'est pas une source mesurée, même placé dans un dossier de `sources` : ni lignes significatives, ni
« sans exécution attestée ». Son changement fait rejouer tous les parcours de navigateur du projet. Le banc ne connaît
pas le contenu du script : le comportement d'une doublure se choisit dans le parcours par ce que le script lit (paramètre
d'adresse, valeur de la page). `ctb config check` refuse un fichier absent, un chemin hors du projet, un fichier non
`.js` et une entrée qui n'est pas une liste de chemins.

### Pages dessinées sur la carte graphique

`browser.gpu` (vrai d'office pour un site externe, faux ailleurs) déclare que les pages du projet se dessinent sur la carte graphique : jeu ou scène 3D.

```json
"browser": { "gpu": true }
```

Sessions d'enregistrement, rejeux, rejeux d'essai, mesures d'affichage et connexions de navigateur d'un compte ouvrent
alors un Chromium à part, sans son, avec les mêmes arguments que `ctb finish` (WebGPU et WebGL matériel) et la même
mesure de couverture. Les autres projets gardent le navigateur ordinaire, en WebGL 2 logiciel et sans WebGPU.

Pour ces projets, deux comparaisons ne comptent pas les nombres affichés, qu'un chronomètre ou une vitesse change à
chaque image : l'attente d'un écran stable à l'enregistrement, qui irait sinon jusqu'à `browser.screenWaitMs`, et l'arbre
d'accessibilité d'avant et d'après la mesure d'affichage. Un texte qui apparaît ou disparaît compte toujours. Au rejeu, l'écran attendu est
celui de la référence : un nombre qui varie d'une exécution à l'autre se déclare dans les règles volatiles.

### Horloge tenue par le banc

`"browser": { "clock": "stepped" }` remet au banc le temps des pages : `requestAnimationFrame`, `performance.now`, `Date`,
`setTimeout` et `setInterval` n'avancent que pendant un geste et l'attente qui le suit, par images de 1/60 s. Entre deux pas
et pendant la mesure d'affichage, la page est immobile.

- La référence garde le temps de page joué par chaque pas (`playedMs`) et le rejeu joue le même : une session, où l'auteur
  réfléchit entre deux gestes, et un rejeu, qui les enchaîne, ont le même rythme. Aucun premier rejeu à accepter pour caler
  la référence.
- Une référence enregistrée avant ce réglage n'a pas de `playedMs` : réenregistrez le parcours.
- Les animations CSS, la Web Audio, les Workers, les iframes d'une autre origine et le réseau gardent leur temps ; le hasard
  de la page reste le sien : semez-le par un script initial ou par l'adresse.
- Les connexions de compte et la projection Playwright gardent le temps ordinaire.

### États déclarés

`"browser": { "states": "bench/states.json" }` nomme les états où un pas peut mettre la page (`states.schema.json`) :

```json
{
  "version": 1,
  "states": {
    "près de l'arrivée": {
      "description": "Coureur lancé à dix mètres de la ligne",
      "calls": [{ "call": "sonde.poser", "with": [{ "at": 1590 }] }, { "call": "sonde.relancer" }]
    }
  }
}
```

Le pas `{"state": "près de l'arrivée"}` appelle ces fonctions de la page dans l'ordre, chacune attendue, au plus
`steps.waitMs`. `call` est un chemin depuis `window`, `with` des valeurs JSON : ni expression ni code. Un nom inconnu et une
fonction absente de la page arrêtent le pas. Le parcours ne garde que le nom : une modification du fichier s'applique au
rejeu suivant.

`browser.doubles` nomme le fichier des réponses doublées du projet (schéma `doubles`) : des jeux nommés, chacun avec sa situation et ses réponses, reconnues par une expression régulière sur l'adresse. Un jeu ne vaut que pour le parcours qui le pose. Une réponse doublée en 4xx, en 5xx ou en panne de réseau est voulue par le parcours : elle ne viole pas `failedRequests`, ne fait pas dire l'application injoignable et n'est pas un constat du site ; une requête qui échoue sans double reste une faute, et ce que la page affiche ou écrit à la console face à la panne reste jugé.

```json
{ "version": 1, "doubles": { "stock en panne": { "description": "service de stock coupé", "responses": [{ "url": "/stock$", "status": 503 }] } } }
```

`failure` (`refused`, `offline`, `timeout`, `pending`) remplace la réponse par une panne.

`site.ready` dit à quoi se voit une scène prête : `{ "gone": ["#attente"], "maxMs": 20000 }`. Le banc n'attend plus le silence du réseau, qu'un flux ouvert ne donne jamais.

### Gestes de souris et de défilement

| Pas | Effet |
|---|---|
| `{"hover": {"role": "button", "name": "Aide"}}` | survole la cible, désignée comme pour `click` (`frame`, `within`, `nth`) ; le pointeur y reste jusqu'au geste suivant |
| `{"wheel": {"by": -300, "at": [0.5, 0.5], "zoom": true}}` | tourne la molette de `by` pixels, positif vers le bas, cran par cran de 100, sur la plus grande surface dessinée ou sur `on` (`role`, `name`) ; `at`, point en parts de la surface, son milieu par défaut ; `zoom` tient la touche Ctrl, comme un pincement du pavé tactile |
| `{"scroll": {"to": "end", "on": {"role": "dialog", "name": "Conditions"}}}` | fait défiler la plus grande zone défilante du conteneur `on`, ou la page sans `on` : `to` (`start`, `end`), ou `by` en pixels, négatif vers le haut |
| `{"click": {"role": "summary", "name": "Détails"}}` | déplie ou replie un bloc `<details>` par son titre, que l'arbre d'accessibilité ne nomme pas comme une commande ; vaut aussi pour `hover` et `hold` |

Une zone qui n'a rien à faire défiler, un défilement `by` déjà au bout et un point que recouvre une commande arrêtent le pas.
`session_targets` rend les titres dépliables avec leur action. Les tests générés jouent `hover` ; ils refusent un parcours qui
porte `wheel`, `scroll` ou un titre `summary`, comme `pointer` et `viewport`.

### Durées d'un pas

```json
"steps": { "waitMs": 45000, "budgetMs": 50000 }
```

| Clé | Sans elle | Bornes |
| --- | --- | --- |
| `waitMs` | 17 s : `replay.stepTimeoutMs` moins 3 s | 1 000 à 50 000 |
| `budgetMs` | `latencyPerStepMs` des invariants | 1 000 à 55 000 |

`waitMs` est le plafond d'une attente (`wait`) et d'une mise en état (`state`) ; le délai d'un pas du projet s'allonge
d'autant. `budgetMs` ne vaut que pour `wait`, `hold` et `state` : les autres pas gardent `latencyPerStepMs`.

### Cible gérée et cible externe

Le bloc `start` est facultatif, ainsi que ses variables `start.env` :

- **Avec `start` (cible gérée)** : `ctb up`, `ctb project add` et `bench/bin/ci.ts` lancent et arrêtent le processus
  applicatif localement. Le port de `baseUrl` doit concorder avec `start.env.APP_PORT` quand il est donné, et le port de
  `--inspect=`, `--inspect-brk=` ou `--inspect-wait=` dans `start.command` doit concorder avec `coverage.server.address`.
  `start.state: "process"` déclare que l'état de l'application vit dans son processus (base en mémoire, graine au
  démarrage) : quand `ctb restart-bench` a coupé un rejeu sans que sa remise en état soit jouée en entier, il relance
  l'application, et le dit, plutôt que de la garder en marche avec un état modifié.
- **Sans `start` (cible externe / sidecar)** : l'application est démarrée et gérée hors de CTB (autre conteneur du même pod,
  serveur déjà en marche, environnement CI). `ctb up` et `ctb project add` vérifient `baseUrl + health` sans lancer de
  processus ; `ctb down` et `ctb project remove` laissent le processus externe intact ; `ctb status` indique l'état
  `externe, en marche` ou `externe, injoignable`. Pour l'attestation de baseline V8, `runtime.cwd` est comparé au dossier du
  projet (`contract.dir`). Les ports de `baseUrl` et de `coverage.server.address` (s'il est renseigné) participent toujours à
  la détection de collisions.

La route `health` distingue trois états. Sans réponse, l'application est injoignable. Une réponse 2xx la dit prête. Une
réponse d'un autre statut la dit en construction cassée : un serveur à rechargement à chaud dont la reconstruction a
échoué répond par exemple 503 avec le texte de l'erreur. Le banc publie alors ce texte (`ctb status`, `--wait-ready`),
attend au plus `CTB_BROKEN_WAIT_MS` (60 s par défaut) avant chaque rejeu, puis le clôt « application en construction
cassée : <erreur> », interrompu (`interrupted`) : ni écart ni échec n'est imputé au parcours, et le rejeu
ne compte pas dans sa part de rejeux propres. Quand le corps de la santé porte une pile, le banc en tire le fichier et le
message (`HTTP 503 · boutique/store/lib/x.ts:12 · SyntaxError: …`) ; `ctb status` dit « construction cassée depuis
<heure> (<fichier, message>) ». Une réponse 5xx ou un pas impossible pendant un rejeu relit la santé de la même façon : un
rejeu surpris en cours de route par une construction cassée (même brève, vue par la surveillance pendant le pas) est
interrompu, joue sa remise en état dès que la santé répond de nouveau 2xx (au plus `CTB_RESTORE_WAIT_MS`, 10 min par défaut,
abandon à l'arrêt du banc), puis, demandé par un agent (`ctb replay`, outil `replay`), il est rejoué une fois : la réponse
est celle du second rejeu, avec `retriedAfter` (rejeu interrompu, cause, remise en état). Un rejeu après changement
interrompu ainsi laisse le changement reporté au suivant, qui rejoue ses parcours.
Une application injoignable au début d'un rejeu (redémarrage, relance du banc), ou dont la connexion d'un compte est
refusée faute de réponse, est attendue de la même façon ; au-delà, le rejeu sort en erreur « application injoignable … au
début du rejeu », sans écart imputé au parcours.

Pendant un enregistrement, une application qui cesse de répondre puis revient avant `sessions.restartWaitMs` (reconstruction,
redémarrage) est une indisponibilité brève, non une panne. Un pas qui a reçu toutes ses réponses est gardé, avec un
avertissement. Un pas coupé est rejoué de lui-même quand il est sans second effet (`goto`, `reload`, `GET`, `HEAD`), au plus
`sessions.outageRetries` fois ; un autre pas est refusé, page remise à l'adresse du pas précédent, à renvoyer. Sans retour
dans le délai, la réponse dit l'application en panne.

Un port n'est employé que par un projet et jamais par le banc (base 5470, MCP 4470, OTLP 4471, écran 4472, API 4473, ou les
ports de la configuration du banc).

`traces` est facultatif : sans lui, le banc n'attend aucune trace de l'application après un pas et n'en signale pas le manque.
`traces.serviceName` (facultatif) nomme le service OTLP utilisé pour la corrélation inter-projets (ordre de priorité :
`traces.serviceName`, sinon `start.env.OTEL_SERVICE_NAME`, sinon `name`). `traces.protocol`, `traces.propagation` et
`coverage.browser.adapter` (`chromium-v8`) sont déclarés dans le contrat ; côté navigateur, les sourcemaps inline ou liés
des bundles compilés sont résolus automatiquement vers les fichiers sources déclarés dans `sources`.
La couverture d'un document qui part pendant un pas (navigation, rechargement, `location.reload()`) est relevée pendant son
`beforeunload` et comptée dans le pas. Chromium est lancé sans cache de code (`--v8-cache-options=none`), qui ferait perdre
le détail des blocs d'un script chargé plusieurs fois ; un fichier mesuré sans ce détail est seul sans taux, et la
lecture de couverture nomme la capture et le rejeu qui la remplace.

Pour une exécution locale déterministe sans dépendance réseau externe, les services tiers (paiement, SSO, API distantes)
sont bouchonnés par l'application ou un serveur local dédié ; la base de l'application n'est jamais réinitialisée entre
deux parcours.

### Site public externe

La clé `site` fait du projet un site public observé par son adresse : ni commande, ni base, ni comptes, ni sources
(`"sources": []`, `"coverage": {}`). Sa couverture est fonctionnelle, décrite dans
[les rapports](rapports.md#site-public-externe).

```
ctb project init <dossier> --url https://site.example/accueil.htm
ctb project add <dossier>
```

| Clé de `site` | Effet |
|---|---|
| `sitemap` | plan du site ; sinon celui que nomme `robots.txt`, sinon `/sitemap.xml` |
| `pages` | pages à contrôler en plus du plan, adresses à paramètres comprises |
| `maxPages` | pages contrôlées au plus ; 50 par défaut |
| `pageDelayMs` | écart minimal entre deux pages demandées au site ; 2000 par défaut, 1000 au moins |
| `allowWrites` | seules écritures admises, `{ "method": "POST", "path": "/…" }` ; vide par défaut |
| `controls` | familles de commandes comptées pour une seule : `{ "name", "role"?, "pattern", "leftOut"? }` sur le nom accessible ; `leftOut` : motif pour lequel aucun parcours ne les actionne, écrit dans le rapport |

Ce que le banc garantit dans la page, avant qu'une requête parte vers l'origine du site :

- toute méthode autre que `GET`, `HEAD` et `OPTIONS` est refusée hors de `allowWrites`, de même qu'un envoi de formulaire ;
- une page que `robots.txt` ferme à tous n'est pas demandée ; un `robots.txt` illisible ferme tout ;
- un seul parcours ou une seule session à la fois, une seule page : une fenêtre ouverte par la page est refermée ;
- le navigateur garde son identité de Chromium et ses requêtes ne portent aucun en-tête du banc.

Un refus est écrit dans les avertissements du pas. La santé du site (`health`, `/robots.txt` par défaut) est lue toutes les
dix minutes, chaque minute tant qu'il ne répond pas ; `ctb status` et `ctb doctor` disent s'il est joignable, et un site
injoignable n'empêche pas le banc de démarrer. La garde couvre l'origine de `baseUrl`, pas les autres hôtes que la page appelle.

Les défauts d'affichage d'un site sont des constats de son rapport : ils tiennent un rejeu en écart, mais n'empêchent pas une
référence. `session_propose` la laisse en attente, et un autre que son proposant la valide après lecture des écrans
(`ctb validate`). Un parcours HTTP du site suit la même règle, défaut ou non : `session_propose` et `ctb hurl --apply` le
laissent en attente, et un autre que son proposant le valide après lecture des échanges. Un parcours s'inscrit dans une unité : `ctb product add <product.json>` avant le premier `session_propose`.

Un `bench/display.json` de site mesure aussi le petit téléphone (320) et le téléphone couché (568 × 320, 844 × 390) :
`heights.at` donne sa hauteur à une largeur précise de `widths`.

### Contenu vivant

Une règle de `bench/rules.json` avec `"whole": true` dit vivante la ligne entière (`aria`, `text`), le message (`console`)
ou la requête (`network`) où son motif se trouve : repères d'une carte, tuiles, flux. Ce contenu n'est ni comparé, ni
attendu avant la mesure, ni compté par les invariants ; dans l'arbre, ses descendants non plus. Chaque comparaison nomme la règle et ce
qu'elle a écarté, et un pas dont des requêtes vivantes échouent en porte le nombre en avertissement.

## Affichage (`bench/display.json`)

Le fichier désigné par `display` définit les largeurs vérifiées, les seuils `@media` (`thresholds`), le seuil tactile
(`touchBelow`), les règles d'ergonomie actives et la liste `exceptions` (recommandation : `"exceptions": []`). Chaque
défaut d'affichage bloque l'auto-activation d'une référence (`session_propose`), l'acceptation en lot (`ctb accept` /
`accept_runs`) et la génération de baseline (`ctb baseline`).

Une zone défilante ne donne à mesurer que ce qu'elle montre : un élément entièrement sorti de sa vue n'est pas relevé. Pour
mesurer la suite, le parcours la fait défiler. La page elle-même se mesure en entier. Une fenêtre modale ouverte est mesurée
seule, et `chrome-height` part de son premier texte ou de sa première commande. Une
fenêtre fermée qui garde `aria-modal="true"` sans `aria-hidden` ni `inert` ne compte pas : la page est mesurée, et un
indicateur `display-measure` nomme l'élément.

Les règles de placement (`overlap`, `off-screen`, `edge-margin`, `hidden-name`) mesurent la partie affichée d'un texte :
un texte rogné par son propre `overflow: hidden` ou `clip` (points de suspension compris) ou par un ancêtre compte pour sa
boîte visible, pas pour l'étendue de son texte entier. Un texte tronqué voisin d'un bouton n'est donc pas un
chevauchement ; un texte qui déborde réellement sur un bouton en reste un.

`touch-target` mesure la zone qui répond au doigt, par essai de pointage autour du centre de la commande : un pseudo-élément
(`::after` à marge négative) ou une étiquette qui l'élargit compte, une commande voisine qui en prend une part la réduit. Une
commande hors de la fenêtre est amenée dans la vue le temps de l'essai, puis la page revient à sa place. Une commande
dessinée à la taille minimale n'est pas essayée ; une commande dont le centre ne répond pas garde sa boîte dessinée, et
relève de `covered-target`.

`clipped-content` juge chaque sens à part : le sens qui défile n'est jamais une coupe, même dans une fenêtre modale qui masque
son débordement ; une ligne entamée en bas d'une liste s'atteint en défilant.

Les règles qui jugent une couleur (`warm-tint`, `button-form`, `state-pill`, `form-field`, `design`…) lisent toute notation CSS :
nom, hexadécimal, `rgb`, `hsl`, `hwb`, `lab`, `lch`, `oklab`, `oklch` et `color()`, ramenée à la couleur sRGB que l'écran peint.
Une valeur de référence (`design`, `form-field`) s'écrit toujours en `#RRGGBB`.

La capture d'un pas est prise avant sa mesure d'affichage : elle montre l'écran au format du parcours, menu ouvert et scène à
sa taille, avant que le balayage des largeurs ne redimensionne la page. L'image pleine page d'une largeur en défaut fait
d'abord défiler la page quand un bloc transparent ou une image différée y attend sous l'écran, puis la remet à sa place.

Avant de relever l'état d'un pas (arbre d'accessibilité, texte, mesure d'affichage, capture), le banc attend la fin des
animations et transitions CSS de durée finie en cours dans la page, ses cadres et ses racines d'ombre ouvertes, et celles
qu'elles enchaînent : un panneau qui s'ouvre en 300 ms est relevé ouvert. Une animation infinie (indicateur de
chargement, balayage décoratif) n'est pas attendue. La même attente précède la mesure sur la page de mesure à part et
chaque largeur mesurée, un changement de largeur pouvant lancer des transitions. L'attente porte sur l'état des
animations et s'arrête au plafond `browser.renderingWaitMs` (2000 ms par défaut, voir [exploitation](exploitation.md)).
Le temps passé est rangé dans `measures.settle.renderingMs` pour le pas et dans `display.settle` pour la mesure
d'affichage ; `ctb run` montre l'un et l'autre (« rendu », « animations avant la mesure d'affichage ») et dit le plafond
atteint.

Les largeurs se mesurent sur la page du parcours, puis le banc vérifie que son arbre d'accessibilité est celui d'avant
la mesure ; sinon le pas porte un défaut `display-measure` et les mesures suivantes se font à part. Une application qui
change d'état selon la largeur déclare `"measure": "apart"` : chaque mesure se fait dans un contexte isolé amené à l'état
du parcours en rejouant ses pas, avec les réponses HTTP et les trames WebSocket reçues par la page du parcours ; aucune
écriture n'est envoyée deux fois au serveur. Une trame reçue après une écriture WebSocket est rendue quand la page de mesure
a fait la même écriture, avec les identifiants que celle-ci a tirés (un `requestId` aléatoire, par exemple) : chaîne JSON
du même chemin entre les deux écritures de même rang, ou jeton de même rang hors JSON, six caractères au moins. Un
formulaire fermé à l'accusé du serveur l'est donc aussi sur la page de mesure. La comparaison de l'arbre d'avant et d'après la mesure applique les règles
volatiles de `bench/rules.json`, comme la comparaison des rejeux : un chronomètre déclaré volatil ne fait pas de défaut.
La page de mesure sert d'un pas à l'autre et ne rejoue que les pas qui lui manquent ; une mesure qui l'a changée la fait
remplacer par une page neuve, reconstruite pendant le pas suivant du parcours. Une notification qu'elle rejoue dans une
zone passagère est masquée pendant la mesure au lieu d'être attendue. `display.apart` dit, pour chaque mesure à part, le
temps pour amener la page de mesure à l'état du parcours (`followMs`), les pas rejoués, les pages ouvertes et, le cas
échéant, la différence qui a fait reconstruire la page de mesure (`rebuiltFor`).

Sur un site public externe (`site`), `"measure": "apart"` est sans effet : le banc n'y ouvre qu'une page à la fois, et la page
de mesure le chargerait une seconde fois. `ctb config check`, `ctb site` et le premier pas d'une session le disent ; les
largeurs se mesurent sur la page du parcours, et un site que la mesure change porte le défaut `display-measure`.

Une notification qui se retire seule (toast) se déclare comme zone passagère :
`"transientSelectors": ["#atelier-toast-region"]`, et au besoin `"transientWaitMs": 5000` (attente au plus, défaut
5000 ms). Pour chaque zone déclarée :

- le texte de chaque notification apparue pendant le pas (enfant de la zone, sous-arbres `aria-hidden` exclus, donc sans
  la croix de fermeture en icône) est relevé dès son apparition et rangé dans `measures.transient`, comparé à la
  référence comme le texte de la page (écart `transient` : notification absente, en plus ou autre) ;
- la zone est retirée de l'arbre d'accessibilité et du texte comparés, et ignorée par les règles d'affichage ;
- à la fin du pas, le banc attend qu'elle soit vide ; l'attente est rangée dans `measures.settle.transientMs`, montrée
  par `ctb run`, et `transientCapped` dit une notification encore affichée au plafond. La mesure d'affichage ne voit donc
  rien disparaître, et le pas suivant commence sans notification : un parcours n'a pas à fermer la notification.

Une référence enregistrée avant la déclaration n'a pas de `transient` : ses notifications ne sont pas comparées tant
qu'elle n'est pas réenregistrée.

Le banc ajoute l'en-tête `traceparent` du pas aux requêtes que la page envoie à `baseUrl`, et à aucune autre origine.
Une application dont une partie est servie sur une autre origine (API, service) la déclare dans `traces.origins` :
`"traces": { "protocol": "otlp-http-json", "propagation": "w3c-traceparent", "origins": ["http://127.0.0.1:4890"] }`.
Ses requêtes reçoivent alors `traceparent` et ses traces se rattachent au pas. Le cache du navigateur et les contrôles
CORS préalables restent ceux du navigateur et des serveurs ; le serveur d'une origine déclarée doit admettre l'en-tête
`traceparent` dans ses réponses CORS (`Access-Control-Allow-Headers`).

L'instrumentation de l'application (SDK OpenTelemetry du runtime, attributs exploités, propagation, export) est décrite
dans [Instrumenter une application pour le banc](instrumentation.md).

## Critères qualitatifs (`bench/criteria.json`)

Clé facultative `criteria` du contrat : ce au regard de quoi le produit est jugé, par familles. Chaque critère porte un identifiant, un libellé et une phrase de ce qu'on regarde ; un identifiant de famille ou de critère en double est refusé. Schéma `criteria.schema.json`.

```json
{
  "version": 1,
  "families": [
    {
      "id": "qualite-percue",
      "label": "Qualité perçue",
      "criteria": [{ "id": "images", "label": "Images et pictogrammes", "look": "Chaque image représente son sujet avec soin." }]
    }
  ]
}
```

Les jugements s'y rattachent : voir « Juger un produit » dans [comment-ecrire-les-tests.md](comment-ecrire-les-tests.md).

## Finition (`finish`)

Clé facultative `finish` du contrat : la fiche ou le contrat de finition que joue `ctb finish`, relatif au dossier du projet ; le fichier peut se trouver ailleurs dans le dépôt. La vue d'ensemble du projet à l'écran lit le rapport rangé à côté (`<fiche>.report.json`).

## Finition d'un jeu (`bench/finish/`)

| Fichier | Contenu | Schéma |
| --- | --- | --- |
| `<jeu>.json` | contrat : page, prise de mise au point, points, entrées sans objet | `finish.schema.json` |
| `<genre>.json` | référentiel : ce que contient un jeu fini de ce genre | `finish-genre.schema.json` |
| `<jeu>.answers.json` | réponses aux points jugés, écrites par `ctb finish --answer` | `finish-answers.schema.json` |
| `<jeu>.report.json` | dernier rapport, comparé au suivant, avec l'empreinte de la page, du contrat et du référentiel | |

**Prise.** Le jeu expose sous le nom `page.probe`, quand son adresse le demande : `pose(args)`, `step(n, secondes)`, `draw()`, `look({from, to, fov})`, `only(parties, gris, sauf)`, `spot(point)` et `read()` ; `render()`, facultatif, rend ses compteurs de dessin. L'état lu porte `engine`, comparé à `page.engine`. Les points et la caméra sont en mètres dans le repère de l'objet suivi : droite, haut, arrière.

**Vue.** `pose` place le jeu ; `play` tient des touches et avance la simulation, jusqu'à un état avec `until` ; `expect` refuse une situation non établie ; `look` place la caméra ; `only` ou `without` choisit les parties dessinées ; `zone` délimite la mesure ; `burst` prend une rafale ; `screen` capture un élément de la page à la place du canvas ; `control` rejoue la vue sans l'élément attendu ; `control.poseFrom` y pose le jeu d'après l'état atteint par la vue, pour comparer une zone avec et sans passage (trace au sol) ; `present` et `absent` portent un seuil propre à la vue ; `inverse` décrit la situation contraire.

| Mesure | Valeur |
| --- | --- |
| `gap` | part de la zone où le fond se voit à travers les parties seules |
| `change` | part de la zone qui s'écarte du témoin : `any`, `lighter`, `darker`, `redder` |
| `motion` | part de la zone qui change au long d'une rafale |
| `state` | valeur de l'état lu, ou son écart avec le témoin |
| `distance` | distance entre deux points de l'état lu, `from` et `to` |
| `render` | `calls`, `triangles` ou `frame-ms` rendus par `render()` ; non établi si la prise ne les donne pas |
| `sound` | son que la page envoie à sa sortie : `level` et `peak` en dB, `centroid` en Hz, `band` en part de l'énergie |
| `text` | taille en pixels du texte visible, 0 s'il manque |
| `contrast` | contraste du texte avec ce qu'il recouvre |

Un point est présent quand toutes ses vues sont dans `present`, absent quand toutes sont dans `absent`, défectueux sinon. Un point jugé porte une `question` ; sa réponse vaut tant qu'aucune des 144 cases de clarté de ses captures ne bouge de plus de 2 niveaux sur 255, puis le point redevient « à juger ». Le niveau de finition est la part acquise des points et des entrées non couvertes, un point essentiel pesant 3, attendu 2, finition 1.

Un point dont une situation n'est pas établie, ou dont une mesure manque, est « non établi » avec sa raison ; les points suivants sont joués.

**Verdict.** `ctb finish` sort avec 0 quand tous les points et règles exigés sont respectés et établis, 1 quand l'un ne l'est pas, 2 quand le rapport n'a pas pu être produit. Sont exigés les niveaux essentiel et attendu ; `--require essential|expected|polish` change le niveau, `--report-only` sort avec 0 dès que le rapport est produit. Une règle déclarée non mesurée ne compte pas.

**Contre-épreuve.** `--inverse` joue la situation `inverse` des points qui en déclarent une et dit si les seuils séparent « présent » d'« absent » ; une situation contraire qui ne tombe pas dans `absent` est un seuil aveugle, code 1.

**Son.** Le niveau et le spectre se lisent dans la page, sur un nœud d'analyse branché devant la sortie de chaque `AudioContext` ; Chromium est ouvert sans son. `during` prend le son pendant une suite de commandes, `against` le compare au témoin. Un contexte resté en pause rend la mesure non établie, pas un silence. Un son joué par un élément `<audio>` hors Web Audio n'est pas entendu.

**Planche.** `--sheet <dossier>` écrit `finition.html` et ses pages `finition-1.png`, `finition-2.png`…

**Répétabilité.** Le hasard repart de `seed` à la pose et à chaque pas ; une image est prise quand deux dessins successifs, simulation figée, sont égaux à `tolerance` près. Ce pilote ouvre Chromium sans son sur la carte graphique, où WebGPU est disponible ; le navigateur des parcours dessine en WebGL 2 logiciel, sauf pour un projet qui déclare `browser.gpu`. Un moteur différent de `page.engine` est refusé.

### Contrat commun à tous les jeux d'un projet

| Fichier | Contenu | Schéma |
| --- | --- | --- |
| `<commun>.json` | référentiel commun : règles, scènes, écrans, page hôte, mesures et bornes | `finish-rules.schema.json` |
| `<jeu>.game.json` | fiche : page, éléments et suites de commandes du jeu, natures, contrat de finition du genre (`finish`) | `finish-game.schema.json` |
| `<jeu>.game.report.json` | rapport : part `common`, part `genre` | |

`ctb finish <jeu>.game.json` juge le jeu sur les deux contrats. Le référentiel commun ne demande que la page : aucune prise de mise au point. `--only common` ou `--only genre` joue une part et reprend l'autre du dernier rapport ; `--point <règle>` ne joue que les scènes de cette règle et n'écrit pas de rapport : une règle de `faults` joue toutes les scènes des règles qui concernent le jeu, et une règle sans objet ou non mesurée, dont rien ne se joue, est dite non tenue (code 1) ; `--sheet <dossier>` garde une image par scène.

**Page hôte.** Le jeu tourne dans un cadre au `sandbox` déclaré par `host`. L'hôte garde les messages reçus, envoie `onLoad` au chargement du cadre et répond selon `replies` ; `"$saved"` y vaut l'état rendu au jeu. `host.save` désigne le message de sauvegarde et le chemin de l'état. `"framed": false` ouvre la page seule ; `host` est facultatif quand toutes les scènes le portent.

**Scène.** Une scène ouvre la page sur un `screen`, avec `query`, `saved` (dernière sauvegarde d'une scène, ou état de la fiche s'il existe), `reducedMotion` et `safeArea` ; avec `after`, elle suit une autre scène sur la même page. Ses commandes : `do` (suite nommée), `tap`, `touch`, `down` et `up`, `finger` et `lift` (plusieurs doigts), `run`, `until`, `send`, `resize`, `hidden`, `note`, `keep`, `restyle`, `forget`, `call`. Le jeu tourne en temps réel.

`tap` amène l'élément dans la vue avant de le toucher : un défilement cassé n'y paraît pas. `touch` touche l'élément là où il est, au milieu de sa partie visible, et échoue, en nommant la raison, quand il est hors de la vue ou recouvert. Une liste qui doit défiler au doigt se prouve par un glissement (`finger` en plusieurs points, `lift`), puis `until` sur la mesure `reachable`, puis `touch`. `keep` garde l'image et les couleurs d'un élément pour les mesures `color` et `changed` ; `restyle` impose des propriétés CSS, pour provoquer un défaut.

| Mesure | Valeur |
| --- | --- |
| `count`, `present` | éléments visibles, éléments de la page ; `pattern` filtre leur texte |
| `box` | place au pire des éléments visibles : `side`, `touch` (petit côté de la zone qui répond au doigt, élargie ou non), `height`, `height-share`, `aside`, `above`, `outside`, `cover`, `gap`, `stretch` (déformation d'un canvas), `alpha` |
| `style` | éléments dont le style calculé s'écarte du motif |
| `scroll` | pixels du document hors de la fenêtre |
| `number`, `moves` | nombre affiché ou son écart avec une valeur notée ; changements du texte pendant une durée |
| `words`, `same-words` | textes affichés qui suivent un motif ; part des textes affichés aussi dans une autre scène |
| `unnamed`, `contrast`, `brightness`, `animated` | commandes sans nom, plus faible contraste, clarté à l'image, éléments animés |
| `message` | messages reçus par l'hôte : nombre, octets du plus gros, valeurs hors d'un motif |
| `storage` | entrées du stockage local qui suivent un motif |
| `unblocked`, `reach` | part des glissements laissés au navigateur, écart entre un doigt et un élément |
| `reachable` | part des éléments affichés qu'un doigt atteint là où ils sont : au moins 24 px visibles, ou l'élément entier, et à découvert ; le détail nomme les autres |
| `color` | plus petit écart entre la couleur des éléments (`property`, fond par défaut, tel que peint) et celle d'un autre (`to.target`) ou d'un état gardé (`to.kept`) : `distance` perçue (oklab, 0 à 100) ou `contrast` (1 à 21) |
| `changed` | part de l'image d'un élément qui diffère de son état gardé (`since`) ; 1 quand sa taille a changé |
| `display` | défauts d'affichage des règles nommées, aux largeurs du fichier `display` du référentiel |
| `faults` | erreurs, requêtes en échec, requêtes vers une autre origine, sur toutes les scènes ; sans `scene` ; non établi, sauf faute relevée, quand une scène n'a pas pu se jouer |
| `sound` | son de la page, comme pour la finition ; `peak` garde le plus fort depuis `forget` |
| `weight`, `source` | octets compressés (gzip 9), passages du texte de `page.file` ; sans `scene` |

**Contre-épreuve.** `inverse` d'une vérification donne la situation où la mesure ne doit plus tenir : `scene`, une autre scène, ou `steps`, des commandes jouées à la suite de la sienne. `ctb finish <jeu>.game.json --inverse` prend la mesure dans les deux situations, sur une page neuve : la contraire doit sortir de `expected`, ou tomber dans `absent` s'il est donné. Seuil aveugle ou situation non établie : code 1. Une mesure sans scène n'en a pas.

```json
{ "label": "Mode actif visible", "scene": "pressed",
  "measure": { "kind": "color", "target": "mode", "to": { "kept": "idle" }, "read": "distance" },
  "expected": { "atLeast": 10 }, "inverse": { "steps": [{ "touch": "mode" }] } }
```

Une règle est respectée quand toutes ses vérifications tombent dans `expected`, non respectée dès qu'une mesure en sort, non établie quand une scène ou une mesure n'a pas pu se prendre : la raison nomme la commande. `traits` réserve une règle aux jeux de cette nature ; `notApplicable` en écarte une avec sa raison ; `unmeasured` dit pourquoi une règle n'a pas de mesure. La part respectée pèse les niveaux comme la finition, règles sans objet et non mesurées exclues.

## Mesure du démarrage

Avec `--inspect-wait=<adresse>` dans `start.command`, l'application attend un débogueur avant d'exécuter son premier code. Le
banc s'y joint, lance la couverture précise, puis libère l'application. Ce qui s'exécute jusqu'à la première réponse de la
route de santé est la couverture du démarrage : publiée dans `bench_state.projects[].serverLoaded.startup`, attribuée à aucun
pas, et classée « au démarrage seulement » par `coverage_read`, l'écran et les rapports.

- L'application reste figée tant que le banc ne s'y joint pas : banc arrêté, ou redémarrage par `--watch` pendant que le banc
  est arrêté.
- Les lignes de la route de santé, appelée par le banc, comptent avec le démarrage.
- `ctb up` démarre le banc avant les applications ; `ctb project add` inscrit le projet avant de lancer son application.

Avec `--inspect` ou `--inspect-brk`, le banc se joint à un processus déjà en marche : aucune mesure du démarrage, une ligne
de niveau module d'un script chargé est classée au démarrage seulement, le corps d'une fonction d'amorçage est sans
exécution attestée.

V8 ne compte les blocs (branches) que des fonctions compilées après le début de la couverture précise. Une fonction
compilée avant la jonction du banc (application lancée avec `--inspect`, ou banc relancé sans relancer l'application) n'est
connue que par son appel : aucune de ses lignes n'est attestée, et un changement dans son étendue fait rejouer les
parcours qui l'ont appelée. Relancer l'application avec `--inspect-wait` rend l'attestation à la ligne.

Un module serveur dont le texte exécuté diffère du fichier (transpilé par `tsx`, types retirés) se lit par sa carte de
sources, en ligne ou voisine, au démarrage comme aux pas, paquets du dépôt résolus par lien compris. Un module qui ne s'y
rattache pas n'a pas son texte transpilé enregistré comme couverture du fichier : `serverLoaded.unmapped` donne son
chemin et la raison.

## Chargement et inscription

Le banc vérifie le contrat d'un projet chaque fois qu'il le charge, et `ctb project add` avant de l'inscrire ; les règles et
les invariants sont vérifiés à leur lecture. Une faute arrête le chargement et nomme le fichier, la clé et la raison :
`Contrat fautif : notes/bench/contract.json : health : chemin commençant par / attendu.` L'inscription refuse aussi un port
déjà employé par un projet inscrit ou par le banc, port de l'API compris.

## Secrets

Deux sources, par nom : le fichier JSON que nomme `secrets` (`{"nom": "valeur"}`, hors dépôt) et les variables
d'environnement `CTB_SECRET_<nom>`. Un secret présent aux deux endroits prend la valeur de l'environnement. Un fichier nommé
absent n'apporte aucun secret ; illisible, au JSON invalide ou à valeur non textuelle, il est une faute qui le nomme.

Le moteur, `ctb hurl --run`, la CI (`bench/bin/ci.ts`) et le test projeté lisent les secrets de cette seule façon ; le
test projeté reçoit de la CI les variables `CTB_SECRET_<nom>`.

Secrets attendus : les `{{nom}}` du fichier des comptes et des fichiers `.hurl` qu'il nomme (hors captures, `account_token`
et `account_cookie`), et `ciSecrets`. La vérification les liste attendus, présents (avec leur source) et manquants, sans
aucune valeur.

## Commandes

```
ctb config check <dossier de projet>… [--product <product.json>] [--json]
```

Vérifie les projets donnés et une déclaration de produit, banc arrêté ou en marche : une ligne par fichier, `conforme`, ou
`fautif : <clé> : <raison>` ; secrets par nom ; collisions de ports entre les projets donnés et avec le banc. Code de sortie
1 sur faute ; `--json` rend le même verdict en JSON.

```
ctb project init <dossier> [--name <nom>] [--port <port> | --url <adresse>]
```

Écrit `bench/contract.json`, `bench/rules.json` et `bench/invariants.json` conformes, avec `$schema` ; un fichier déjà
présent est gardé. Le nom vient du dossier, le port par défaut est 4460. Avec `--url`, écrit ceux d'un site public externe et
son `bench/display.json`.

Les deux commandes se lancent aussi directement : `node bench/bin/config-check.ts`, `node bench/bin/project-init.ts`.

## API d'intégration

`ctb up` démarre l'API sur `api.listen` (127.0.0.1 par défaut) et `ports.api` (4473) ; les clés et variables sont dans
[exploitation](exploitation.md). Hors de la boucle locale, l'API refuse de démarrer tant qu'aucun jeton actif n'existe ;
avec un jeton actif, elle écoute à l'adresse réglée et `ctb status` le signale. Cette règle est provisoire : un banc
joignable hors de la machine attend la décision du propriétaire.
