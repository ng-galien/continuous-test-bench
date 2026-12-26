# Journal des versions

Ce journal suit le format [Keep a Changelog](https://keepachangelog.com/fr/1.1.0/) ; les numéros de version suivent [Semantic Versioning](https://semver.org/lang/fr/).

## Non publié

### Ajouté

- Porte : l'étape `public` refuse un chemin de machine, une adresse de réseau privé et toute image non prévue dans les fichiers du dépôt, reconnus à leur forme.
- Pas de navigateur `hover` (survol), `wheel` (molette, zoom avec Ctrl), `scroll` (page ou fenêtre) et cible `summary` (titre d'un bloc dépliable) ; `session_targets` rend ces titres.
- Site public externe : clé `site` du contrat, `ctb project init --url` ; lecture seule, `robots.txt` et rythme tenus par une garde dans la page.
- Site public externe : `ctb site audit` et `ctb site report`, relevé des pages (affichage, vitesse, accessibilité, liens, balises, sécurité passive), couverture fonctionnelle et rapport HTML autonome ; constats à la vue d'ensemble de l'écran.
- Site public externe : contrôles mesurés déclarés par le projet (`site.checks`, un fichier TypeScript : seuil, écran, scène), joués par `ctb site audit` et `ctb site checks [--only]` ; un contrôle qui demande une personne porte sa raison.
- Site public externe : rapport pour le lecteur, en un seul fichier, toutes les captures dedans ; couches superposées par construction admises par une règle nommée.
- Pas de navigateur `viewport` : format d'écran du parcours, au doigt ou à la souris, à l'enregistrement et au rejeu.
- Pas de navigateur `pointer` (clic et glisser au point d'une carte), `double` (réponses doublées du seul parcours, `browser.doubles`, schéma `doubles`) et `date` (date de la page).
- Site externe : dessin sur la carte graphique d'office ; `site.ready`, signal de scène prête à la place du silence du réseau.
- `npm run build` construit à côté de `dist/`, puis échange les deux dossiers.
- `ctb proposal <id> --screen <pas>` et `--screens <dossier>` : écrans d'un enregistrement gardés jusqu'à la décision ; une ligne écartée n'est plus dite comparée.
- Règle volatile écrite pour l'arbre seul ou pour le texte seul : signalée au pas et à la proposition avec la ligne qu'elle laisse en écart.
- `ctb project init` écrit aussi `product.json`.
- Règles volatiles : `whole`, contenu vivant laissé hors de la comparaison.
- Jugements qualitatifs : critères déclarés par projet (`criteria`, schéma `criteria`), jugement d'un écran, d'une zone, d'une image ou d'une unité avec gravité, priorité, preuve et mots du propriétaire, suite tracée jusqu'à la revérification par un autre auteur ; `ctb criteria`, `ctb judge`, `ctb judgments`, `ctb judgment`, `ctb judgment-follow-up`, `ctb judgment-withdraw`, outils `criteria`, `judgments`, `judge`, `judgment_follow_up` (migration 0097).
- Écran : rubrique Jugements, zones jugées sur les écrans d'un parcours et d'un rejeu, jugements ouverts à côté des parcours conformes ; écrans d'un rejeu sur sa page.
- Jugements ouverts dans `ctb status`, `ctb finish` et les rapports (`judgments` de `ctb-report/1`, `extra` de CTRF, sortie des cas JUnit).
- `ctb run <rejeu> --sheet` : tous les écrans d'un rejeu en une planche.
- Jugements : un défaut vu sur plusieurs écrans ou plusieurs parcours est un seul jugement (`ctb judge` avec plusieurs écrans, `ctb judgment-screen`, `ctb judgment-merge`) ; un jugement corrigé se compte à part des ouverts et passe après eux ; une revérification montre un rejeu ou une image postérieurs à la correction ; `--journey` prend l'écran du dernier rejeu du parcours.
- Contrat : clé `label`, libellé du projet à l'écran. Vue multi-projets : le bandeau tient dans la largeur quel que soit le nombre d'applications. Vue d'ensemble d'un projet jugé : vignette de l'écran de chaque constat, une colonne par famille.
- `ctb restart-bench` relance aussi l'API, rend la main quand le banc, les applications et l'écran répondent, et nomme les commandes restées sur le code d'avant.
- Contrat : clé `finish`, fiche de finition du projet ; la vue d'ensemble d'un projet qui déclare des critères montre ses jugements ouverts par famille et par priorité, ses parcours, sa finition, puis la couverture du code. Menu : projets d'un même produit regroupés sous son libellé.
- Contrat : `browser.clock` à `stepped`, temps des pages tenu par le banc ; page immobile pendant la mesure d'affichage et entre les pas, même temps joué à l'enregistrement et au rejeu, sans premier rejeu à accepter.
- Pas de navigateur `state` : met la page dans un état déclaré par le projet (`browser.states`, schéma `states`).
- Contrat : `steps.waitMs` et `steps.budgetMs`, plafond d'une attente et durée admise d'un pas qui laisse passer le temps.
- Finition d'un jeu : verdict « non établi » sans arrêt de l'exécution, code de sortie au verdict (`--require`, `--report-only`), empreintes de la page et des fichiers, contre-épreuve `--inverse`, mesures `distance`, `render` et `sound`, seuils par vue, témoin posé d'après l'état atteint, planche en pages.
- Contrôle d'affichage : une fenêtre fermée encore marquée `aria-modal` n'est plus prise pour la fenêtre ouverte ; elle est signalée par un indicateur `display-measure`.
- Contrôle d'affichage : un élément se mesure dans ce que ses zones défilantes laissent voir ; sorti de la vue, il ne se mesure pas. `chrome-height` part du premier élément d'une fenêtre modale ouverte. Le contraste de `ctb finish` suit la même visibilité.
- Contrat : `browser.gpu`, pages dessinées sur la carte graphique ; sessions, rejeux, rejeux d'essai et mesures d'affichage ouvrent un Chromium sans son avec WebGPU et WebGL matériel, aux mêmes arguments que `ctb finish` ; un écran dont seuls les nombres changent y compte pour stable à l'enregistrement et pour inchangé par la mesure d'affichage. `browser.initScripts` devient facultatif.
- Finition d'un jeu : `ctb finish <contrat>` pose des situations par la prise de mise au point du jeu, prend des captures ciblées sur la carte graphique, mesure ou fait juger chaque point et rend un rapport par niveau, une planche et les entrées non couvertes du référentiel du genre ; schémas `finish`, `finish-genre` et `finish-answers`.
- Contrat commun à tous les jeux d'un projet : `ctb finish <jeu>.game.json` vérifie chaque règle d'un référentiel sur la seule page du jeu, dans une page hôte tenue par le banc, et réunit ce verdict et celui du genre dans un rapport ; schémas `finish-rules` et `finish-game`.
- Contrôle d'affichage : `covered-target` prend les coins d'une commande arrondie dans son arrondi.
- Iframes : l'arbre d'accessibilité d'un pas, `session_observe`, l'attente d'écran et la projection Playwright imbriquent le contenu des iframes de la page (sandboxée d'origine opaque, autre origine ; 3 niveaux) ; `click`, `fill`, `select` et `press` cherchent leur cible dans la page et tous ses cadres, refusent une cible présente dans plusieurs cadres et acceptent `frame` (titre, nom ou rang) ; la couverture du navigateur compte aussi les iframes que Chromium exécute dans un autre processus.
- Contrôle d'affichage : une mesure interrompue par une erreur devient le défaut `display-measure` du pas, jamais un contrôle propre ; le retour de l'émulation tactile à la souris n'échoue plus (« Touch points must be between 1 and 16 »).
- Parcours nominaux : nature `nominal` ou `other`, action de l'utilisateur en une phrase et libellé de chaque pas, déclarés à la proposition d'une référence et confirmés à sa validation ; écran de chaque pas du dernier rejeu propre d'un nominal de navigateur ; `ctb describe`, `POST /projects/{project}/journeys/{name}/description`, méthodes JSON-RPC `journeys.list`, `journeys.get`, `journeys.screen`, `journeys.describe`, portée `journeys:write`, événement `journey-described` ; champs `nature`, `intent`, `walkthrough` dans la liste des parcours, l'API et `ctb-report/1` ; séparation des nominaux à l'écran de suivi.
- Écran attendu d'un pas rejoué : le banc attend, au plus `browser.screenWaitMs` (5 s) par pas, que l'adresse, l'arbre d'accessibilité et le texte de la référence soient affichés avant de comparer le pas ; après un pas resté en écart, les pas suivants n'attendent plus, et l'attente ne compte pas dans la durée du pas ; un rejeu en erreur après des pas comparés (délai limite) garde ses écarts ; un pas enregistré se clôt sur un écran stable, et une requête de la page encore retenue par le banc compte comme en cours.
- `intent: null` ou vide efface la phrase d'un parcours, un libellé `null` ou vide efface ce libellé, par les trois voies de description.
- En-tête `traceparent` ajouté aux seules requêtes de l'application, à leur passage par la retenue du banc : plus de route Playwright, le cache du navigateur et les contrôles CORS préalables restent ceux du navigateur et du serveur.
- Validation d'une proposition de référence : la description du parcours n'est remplacée que si le proposant en a déclaré une (colonne `proposal.described`, migrations `0081` et `0082`) ; le validateur peut déclarer la description en validant (`ctb validate … --nature`, `--intent`, `--step`).
- Contrat : `traces.origins`, autres origines de l'application qui reçoivent `traceparent`.
- Écrans de pas : seuls ceux du dernier rejeu propre de la référence active se montrent ; un rejeu en cours ou en écart n'efface ni ne remplace ceux d'un autre ; un échec d'écriture d'un écran laisse le rejeu aller à son résultat.
- Paquet construit : `npm run build` produit `dist/` en JavaScript avec ses ressources (migrations SQL, page de l'écran, schémas, rôles) ; le binaire `ctb` du paquet est `dist/bin/ctb.js`.
- Liste exacte des fichiers du paquet contrôlée par `npm run package:files` contre `scripts/package-files.txt`.
- Porte du code du banc (typage, tests du banc fichier par fichier, règles d'architecture, construction, fichiers du paquet) : `node scripts/gate.ts` en local, workflow « Code du banc » en CI.
- Version de Node fixée par `.nvmrc` ; suivi des mises à jour des dépendances npm et des actions.
- Image de conteneur (`Dockerfile`) et composition (`compose.yaml`).
- Notices d'installation et d'exploitation dans `docs/`.
- Configuration du banc validée : fichier `ctb.config.json` ou `CTB_CONFIG`, variables `CTB_*`, dossier d'état réglable ; `ctb config` affiche chaque valeur et son origine. Tous les réglages du banc, du moteur, des missions, des tâches et de l'API y ont leur clé.
- Migrations numérotées de la base (`bench/sql/migrations/`), inscrites dans `schema_migration` ; démarrage refusé sur une base plus récente ou une migration appliquée modifiée.
- Routes `/health` et `/ready` du serveur des outils ; `ctb --version`, `ctb doctor` ; arrêt borné.
- Schémas publiés du contrat, des règles, des invariants, de l'affichage, des comptes et du produit ; `ctb config check` et `ctb project init` ; secrets lus par une seule fonction.
- Missions d'agents : rôle, objectif, limites, jeton ; outils par rôle, `mission_brief`, `mission_end`, kit de lancement ; `ctb mission`.
- Plafonds des sessions et des rejeux d'agents, pour le banc et par mission.
- Rejeu à la main : `ctb replay <parcours>` et `ctb replay --product <produit>` ; « Rejouer » sur la ligne et la page d'un parcours à l'écran, demande inscrite comme tâche du banc sous le demandeur `écran`.
- API d'intégration `/api/v1`, démarrée par `ctb up` : lectures, flux d'événements avec reprise, rapports, couverture, baselines, tâches de rejeu et de baseline exécutées par le banc, missions ; jetons à portées, lecture seule par défaut ; `ctb api`.
- Rapports `ctb-report/1` d'une exécution, d'un changement, d'une baseline et d'un produit, en JSON, JUnit, LCOV et Cobertura ; `ctb report` et l'outil `report`.
- Baselines enregistrées et numérotées, avec demandeur, versions attestées et rejeux ; manifeste en version 3.
- Couverture en trois classes : par un pas, au démarrage seulement, sans exécution attestée ; mesure du démarrage pour un projet lancé avec `--inspect-wait`.
- Écran : trois classes de couverture, comptes d'un parcours sur toute son histoire, ligne Compte d'un parcours de navigateur et d'une proposition, adresse d'un écart.
- Ligne Compte d'une proposition sous compte dans `ctb proposal` et `proposal_read`, adresse réduite, sans valeur secrète.
- Couverture d'un projet et d'un produit par l'API en JSON, LCOV ou Cobertura (`?format=`).
- État nommé des sources de chaque projet : empreinte de l'arbre Git de ses fichiers sources, commités ou non, gardé dans le dépôt du projet sous `refs/ctb/states/<projet>` sans toucher index, branches ni dossier de travail ; porté par chaque changement (avant, après), rejeu, référence, baseline et rapport (notice `docs/etats.md`, migration 0050).
- Dépôt observé par projet (adresse distante, branche, commit, dossier propre) dans `ctb status`, la fiche de projet de l'API et le rapport ; sources non suivies par Git nommées, avec leur conséquence.
- Lecture d'un commit : `ctb commit <projet | produit> <commit>`, `GET /projects/{projet}/commits/{commit}`, `GET /products/{produit}/commits/{commit}` ; états lus et comparés par `ctb state` et `GET /projects/{projet}/states/{état}`.
- Changement de branche et retour à un commit dits comme tels dans la réponse au changement (`operation`).

### Modifié

- Contrat de projet : `traces` et `start.env` sont facultatifs, comme le dit la documentation ; sans `traces`, aucune trace n'est attendue. Référentiel commun de `ctb finish` : `host` est facultatif quand toutes les scènes sont `"framed": false`.
- Enregistrement : une indisponibilité brève de l'application (reconstruction) se distingue d'une panne ; un pas sans second effet est rejoué de lui-même (`sessions.outageRetries`, 2 par défaut), un pas qui a reçu toutes ses réponses est gardé avec un avertissement.
- `clipped-content` ne signale plus la dernière ligne entamée d'une liste défilante dans une fenêtre modale : le sens qui défile n'est pas une coupe.
- `ctb finish`, référentiel commun : contre-épreuve des vérifications (`inverse`, jouée par `--inverse`), commande `touch` sans défilement automatique, commandes `keep` et `restyle`, mesures `reachable` (atteint au doigt), `color` (deux couleurs) et `changed` (deux états) ; un geste fait dès l'ouverture d'une scène n'est plus perdu avant la première image.
- `touch-target` mesure la zone qui répond réellement au doigt, par essai de pointage : pseudo-élément élargi et étiquette compris, commande voisine déduite.
- `ctb finish --point` sur une règle de `faults` joue les scènes du jeu au lieu de répondre « respecté » sans rien jouer ; une règle demandée dont rien ne se joue est dite non tenue, et des fautes relevées sans toutes leurs scènes sont non établies.
- Contrôle d'affichage : toutes les notations de couleur CSS se lisent, d'un seul lecteur (`oklch`, `oklab`, `lch`, `lab`, `hsl`, `hwb`, `color()`, hexadécimal, noms) ; `warm-tint`, `design`, `form-field` et les mesures de contraste ne lisent plus de travers une couleur `oklch`.
- Site public externe : un parcours HTTP se valide par un autre que son proposant, comme un parcours de navigateur dont l'affichage est en défaut ; son dépôt le laisse en attente.
- Les adresses `blob:` fabriquées par une page sont écartées de la comparaison et des tests générés, sans règle à écrire.
- Rapport de site pour le lecteur : les phrases du banc valent pour tout site ; les mots du métier viennent du projet.
- Une panne simulée par une réponse doublée (4xx, 5xx, réseau coupé) ne compte plus comme une requête en échec du site ; une vraie panne au même pas reste une faute.
- `"measure": "apart"` sur un site externe, sans effet, est signalé par `ctb config check`, `ctb site` et le premier pas d'une session ; le défaut `display-measure` ne le conseille plus sur un site.
- Site public externe : un contrôle mesuré tenu garde sa mesure et sa capture comme un contrôle en défaut ; le rapport ordinaire et son résumé en texte montrent aussi les contrôles.
- Capture d'un pas prise avant la mesure d'affichage, au format du parcours ; image pleine page d'une largeur en défaut sans blocs restés cachés faute de défilement.
- Manifeste des tests générés en version 4 : état des sources de chaque projet de la baseline ; la CI dit avant de rejouer si les sources reçues sont cet état ou nomme les fichiers qui en diffèrent, sans changer son issue. Les versions 1 à 3 restent lues.

- Le workflow des parcours des produits d'exemple s'appelle « Parcours des produits d'exemple » (`.github/workflows/parcours-produits-exemple.yml`).
- Le serveur des outils, le récepteur de traces, l'écran et leurs clients emploient l'adresse `listen`, de boucle locale.
- Un projet est validé à chaque chargement et à son inscription ; `ctb project add` refuse un port déjà employé, inscrit le projet avant de lancer son application et rend l'état d'avant si elle ne répond pas.
- Masquage étendu aux captures et variables nommées ou employées comme des accréditations, aux cookies et aux valeurs de forme JWT.
- Attente du redémarrage réglable (`replay.restartWaitMs`), sans se joindre à l'ancien processus ; une exception close l'exécution en erreur.
- Un rejeu propre sans couverture serveur garde la version vue par la référence (`coverageMissing`) ; une baseline d'un projet qui déclare une couverture serveur est alors refusée.
- `npm test` lance les fichiers nommés, un à la fois ; la suite entière passe par `npm run gate -- tests`.
- `ctb product add` dit la règle d'un libellé d'unité refusé.
- Le module des rapports se charge sans Playwright, chargé au premier lancement d'un navigateur.
- Dans la liste des parcours de l'écran, le nom d'un parcours et son étiquette de compte tiennent sur une ligne.
- `ctb doctor` vérifie la révision de Chromium qu'attend Playwright ; `ctb --version` dit une faute de configuration.
- Les descriptions des outils des agents disent l'argument `project`.
- Le workflow du code du banc installe Chromium avant les tests.
- Quand la base change en continu, l'écran recalcule son instantané au plus une fois par seconde ; le dernier état est envoyé une fois l'activité retombée, une action à l'écran rafraîchit aussitôt.

## 0.1.0 — 2026-11-30

État du banc avant sa première version publiée : parcours enregistrés en session par des agents, rejoués à chaque changement de code sur une instance vivante ; serveur MCP, écran de suivi, propositions et validation humaine, retours d'expérience, couverture du code, projets, produits et unités fonctionnelles, baselines rejouées en CI.
