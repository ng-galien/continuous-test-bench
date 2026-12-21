# États des sources

## Ce qu'est un état

L'état d'un projet est l'ensemble exact de ses fichiers sources à un instant, commités ou non. Les fichiers sources sont
ceux que le contrat du projet déclare (`sources` : dossiers, extensions, exclusions), pas ceux que Git suit. Seul le
contrat décide : un fichier qu'il exclut ou qui est hors de ses dossiers ne change pas l'état, un fichier qu'il couvre
le change, quelle que soit sa nature. Dans sample-app, la source `.` exclut `e2e` : un test ajouté sous `e2e/` ne change
pas l'état ; elle n'exclut pas `README.md` : modifier ce README change l'état. Les fichiers et dossiers cachés et
`node_modules` ne sont jamais des sources.

L'identité d'un état est l'empreinte de l'arbre Git formé par ces seuls fichiers, à leur chemin dans le dépôt du projet,
avec leur mode (exécutable, lien symbolique) et leur contenu octet pour octet. L'algorithme est celui du dépôt (`sha1`
ou `sha256`) ; hors de tout dépôt, `sha1` et les chemins depuis le dossier du projet. Deux états de même contenu ont la
même identité, et le même calcul sur un commit rend l'identité de l'état que ce commit livre. Un regroupement de commits
ou un message réécrit ne la change pas : seul le contenu compte.

L'état d'un produit est la liste des états de ses projets.

## Où les états sont portés

| Objet | État porté |
| --- | --- |
| Changement de code | état d'avant et état d'après (`change.state` de la réponse, `sourceStates` de `GET /changes/{id}`) |
| Rejeu | état du projet au départ du rejeu (`state` de l'outil `replay`, `sourceState` de `GET /runs/{id}`) |
| Référence validée | état du projet à l'ouverture de sa capture |
| Baseline | état de chaque projet (`states` de `ctb baseline` et de `product_baseline`, `sourceStates` de `GET /baselines/{id}`) |
| Manifeste de la CI (version 4) | état, fichiers et sources non suivies de chaque projet de la baseline |
| Rapport `ctb-report/1` | empreinte nommée `state` (algorithme `git-tree-sha1` ou `git-tree-sha256`) et dépôt observé, par projet |

Les empreintes par fichier du banc restent en place : la sélection des parcours et la couverture n'en changent pas.

L'empreinte en service de chaque fichier suit le dernier changement observé, même interrompu (éditions continues, session
ouverte, relance du banc) ; un changement reporté mesure son écart depuis la version d'avant le premier changement
interrompu qu'il reprend. La couverture et la sélection d'un parcours se lisent sur sa mesure de sélection : chaque rejeu
propre la remplace, sans toucher à la capture de référence comparée. Mesuré en partie (couverture serveur absente à un pas,
script sans détail de blocs), il reprend de la mesure précédente les entrées des seuls fichiers inchangés depuis (champ
`carriedFrom`) et le dit dans `ctb run` ; un fichier modifié depuis n'est pas repris.

## Garde dans le dépôt du projet

Chaque état observé est gardé dans le dépôt Git du projet, sous la référence privée `refs/ctb/states/<projet>` : un
commit par état, chaîné au précédent, auteur `continuous-test-bench`. Le banc y écrit seulement des objets Git et cette
référence ; il ne touche ni l'index, ni les branches, ni `HEAD`, ni le dossier de travail, ni la configuration, et aucun
crochet ne s'exécute. La référence est hors de `refs/heads` et `refs/tags` : `git push`, `--all` et `--tags` ne
l'emportent pas, seul `--mirror` le ferait. Le contenu d'un état se relit dans le dépôt :

```sh
git show refs/ctb/states/sample-app:server.js
git log --format='%h %T %cd' refs/ctb/states/sample-app
```

Un projet hors de tout dépôt Git est dit sans dépôt ; il garde son état nommé, et le contenu de ses fichiers reste dans
la base du banc.

## Sources que Git ne suit pas

Un fichier source que Git ne suit pas ou ignore fait partie de l'état. Tant qu'il reste hors du suivi de Git, aucun
commit ne livre cet état. Le banc le dit avec les fichiers nommés, au moment où il observe l'état : dans `ctb status`,
dans la réponse au changement, dans le résultat de `ctb baseline` et de `product_baseline`, que la baseline soit
acceptée ou refusée. La baseline n'est pas refusée pour autant.

Le manifeste garde la liste de ces fichiers. Une lecture faite plus tard (fiche de baseline, `ctb commit`, `ctb state`,
CI) dit le constat d'alors et le suivi de Git d'aujourd'hui : fichiers suivis par Git maintenant, ou toujours hors de son
suivi. La CI, qui reçoit un checkout sans eux, les nomme à part :

```
Sources de sample-app différentes de l'état de la baseline 4 (état attesté f48109d48d16, reçu 222293f39b5d) :
  absents, hors du suivi de Git à la baseline : public/locale.txt ; toujours hors du suivi de Git : public/locale.txt
  contenu différent : public/style.css
```

Pour qu'un commit livre l'état attesté, commitez ces fichiers ou retirez-les des sources du contrat.

## CI

Avant de rejouer, la CI calcule l'état de chaque projet reçu et le compare à celui du manifeste : « sources conformes à
la baseline », ou l'écart avec les fichiers absents parce que non suivis par Git, au contenu différent, ajoutés,
retirés. Elle rejoue ensuite comme d'habitude ; son code de sortie ne dépend que des tests. Un manifeste des versions 1
à 3 est lu sans cette comparaison.

## Dépôt observé

`ctb status`, `GET /projects/{projet}` et le rapport donnent par projet l'adresse distante (sans identifiants), la
branche, le commit courant, et si le dossier du projet est exactement ce commit. `ctb status` dit aussi si le commit
courant livre l'état observé.

Un changement dont l'état d'arrivée est celui du commit courant, quand ce commit ou la branche viennent de changer, est
dit changement de branche ou retour à un commit (`operation`) ; quand le commit n'a pas bougé et que le dossier revient
à son état, retour au commit courant. Le changement est traité comme les autres. Une écriture commitée avant la fin du
silence qui clôt un changement, juste après un changement de branche, est qualifiée de la même façon.

## Interroger le banc pour un commit

```sh
ctb commit sample-app HEAD          # un projet : le commit de son dépôt
ctb commit bibliotheque main        # un produit : le commit du dépôt du produit, sous-modules épinglés
ctb state sample-app                # état courant et dépôt
ctb state sample-app <état>         # fichiers d'un état
ctb state sample-app <état> <état>  # fichiers modifiés, ajoutés, retirés de l'un à l'autre
```

Les mêmes lectures se font par l'API : `GET /projects/{projet}/commits/{commit}`,
`GET /products/{produit}/commits/{commit}`, `GET /projects/{projet}/states/{état}?against=<état>`.

La réponse donne l'état que livre le commit, puis ce que le banc en sait : changements arrivés à cet état ou partis de
lui, rejeux et leurs issues, références validées, baselines acceptées ou refusées. Pour un état jamais vu, elle donne
l'état connu le plus proche et les fichiers qui les séparent. Pour un produit, l'état de chaque projet est lu au même
commit s'il est dans le dépôt du produit, au commit épinglé s'il en est un sous-module, et la réponse donne les
baselines dont tous les états coïncident. La lecture ne bloque rien et ne décide rien.
