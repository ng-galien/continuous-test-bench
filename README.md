# continuous-test-bench

Banc de test continu piloté par des agents.

## Cible

Gagner du temps et étendre la couverture en continu, sur une instance vivante calée sur la boucle de développement.

- L'application observée tourne en continu pendant que le code change. Elle n'est jamais remise à zéro : chaque parcours
  crée ses données dans son propre espace.
- Un agent vérifie un parcours en pilotant le navigateur par le banc. Une fois validé, l'enregistrement devient la
  référence du parcours. Personne n'écrit ni ne réaligne de test pour ce parcours.
- À chaque changement de code, le banc rejoue seulement les parcours qui traversent le code modifié. Il répond par une
  comparaison courte, pas par pas, qui désigne les fonctions modifiées exécutées dans le pas en écart, et il signale le
  code modifié qu'aucun parcours n'exerce.
- Un écart validé remplace la référence. Un écart non validé est une régression.

## Classes de mesures

Chaque pas mesure la structure du DOM visible (arbre d'accessibilité), les textes, les requêtes réseau, les erreurs
console et la hauteur de page. Il conserve aussi la trace de bout en bout et les fonctions exécutées dans le navigateur
et sur le serveur. Aucune capture d'écran n'est prise.

| Classe | Mesures | Traitement d'un écart |
| --- | --- | --- |
| Invariant strict | nœud ou texte ajouté, manquant ou changé ; requête ajoutée, retirée ou de statut changé ; action impossible | signalé |
| Budget | nombre de requêtes, durée du pas, hauteur de page | signalé au-delà de la tolérance déclarée |
| Volatile | valeurs désignées par les règles (dates, identifiants) | valeur ignorée, présence de l'élément vérifiée |

Les invariants globaux s'appliquent à chaque pas de chaque parcours, enregistrement compris : aucune erreur console ni
erreur de page, aucune requête en échec (erreur réseau ou statut 500 et plus), budgets de requêtes et de latence par
pas. Les messages « Failed to load resource » de Chromium ne comptent pas comme erreurs console : ils doublent la
mesure réseau.

Les règles et les invariants sont des fichiers JSON déclaratifs de l'application observée
(`sample-app/bench/rules.json`, `sample-app/bench/invariants.json`). Ils sont stockés en base avec leur version.

## Mode d'emploi

Prérequis : Node 24 ou plus, et un serveur PostgreSQL installé (`initdb`, `pg_ctl`, `postgres`) ; s'il n'est pas dans
le `PATH`, indiquez son répertoire par `CTB_PG_BIN`.

```sh
npm install
node bench/bin/ctb.ts up        # base jetable, banc et application de test en marche
node bench/bin/ctb.ts status
node bench/bin/ctb.ts down
```

Dans la suite, `ctb` désigne `node bench/bin/ctb.ts`.

`up` crée sous `.data/` un cluster PostgreSQL propre au projet. Il n'écoute que sur une socket Unix et porte deux bases :
`bench` pour le banc, `app` pour l'application de test. Supprimer `.data/` efface tout. Les journaux sont dans `.run/`.

### Agents : le serveur MCP

Le banc sert ses outils en MCP sur `http://127.0.0.1:4470/mcp`. Le fichier `.mcp.json` du dépôt l'inscrit pour un agent
qui travaille dans ce dépôt. Sans client MCP, `node bench/bin/ctb.ts mcp <outil> '<arguments JSON>'` appelle le même
outil, et `ctb mcp --list` liste les outils.

Enregistrer un parcours :

```sh
ctb mcp session_open '{"journey":"creation-livre","agent":"dev","title":"Créer un livre","variables":{"shelf":{"kind":"unique","prefix":"etagere"}}}'
ctb mcp session_act '{"session":"<id>","action":{"goto":"/shelves/${shelf}"}}'
ctb mcp session_act '{"session":"<id>","action":{"click":{"role":"link","name":"Ajouter un livre"}}}'
ctb mcp session_propose '{"session":"<id>","agent":"dev","reason":"Parcours vérifié : …"}'
```

La fenêtre du navigateur est visible pendant la session. Chaque action renvoie les mesures du pas, les écarts aux
invariants globaux, l'identifiant de trace et les fonctions exécutées.

Après un changement de code, `change_response` donne la réponse du banc, ou l'attend (`{"after": <dernier changement lu>}`).
Une exécution en écart peut être proposée en remplacement par `propose_replacement`, avec une explication pour chacun de
ses écarts. Les autres outils sont `replay`, `deviation_read`, `proposal_read`, `coverage_read`, `query` (lecture seule
de la base du banc), `journeys` et `feedback`, par lequel un agent dit ce qui a été lent, pénible, ambigu, manquant ou
utile dans son usage du banc.

### Validation

La validation est un geste à part, absent des outils MCP :

```sh
ctb proposals                       # propositions en attente
ctb proposal <id>                   # pas, mesures, écarts et explications
ctb validate <id> --by "<nom>" --reason "<raison>"
ctb reject <id> --by "<nom>" --reason "<raison>"
```

La base enregistre l'identité de celui qui valide, la raison et la date. Une validation sous le nom du proposant est
refusée. C'est une règle consignée, pas un verrou : le nom est déclaré, pas authentifié, et la commande reste accessible
à quiconque dispose d'un terminal sur la machine.

### Test classique de comparaison

Le parcours `creation-livre` existe aussi en test Playwright classique, lancé contre l'instance vivante :

```sh
cd sample-app && npx playwright test e2e/creation-livre.spec.js
```

## Contrat d'une application observée

Le banc ne connaît de l'application que ce que déclare son contrat (`sample-app/bench/contract.json`) :

- son adresse et sa route de santé ;
- sa commande de démarrage en mode surveillance : elle se recharge seule quand son code change ;
- ses traces : OpenTelemetry en OTLP/HTTP JSON vers l'adresse que le banc lui donne
  (`OTEL_EXPORTER_OTLP_TRACES_ENDPOINT`), avec la propagation W3C `traceparent`. Le banc ouvre la trace de chaque pas et
  injecte cet en-tête dans les requêtes de la page ; les spans du serveur (requêtes HTTP, SQL) s'y rattachent ;
- son adaptateur de couverture : ici l'inspecteur V8 de Node pour le serveur et la couverture V8 de Chromium pour le
  navigateur ;
- ses répertoires de sources et la correspondance entre adresses de scripts et fichiers ;
- ses règles de classement et ses invariants.

L'application n'importe rien du banc.

## Limites connues

- Les rejeux se font un à la fois : la couverture du serveur est relevée pour tout le processus et ne s'attribue pas à
  un parcours quand deux rejeux tournent ensemble.
- La couverture navigateur d'un script dont la page est quittée pendant le pas peut manquer ; elle est relevée à la fin
  du pas.
- La sélection compare la couverture de la dernière exécution propre de chaque référence à la version courante des
  fichiers.
