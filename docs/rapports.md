# Rapports de test et de couverture

Le banc assemble ses rapports depuis sa base, en lecture seule, dans un contrat JSON versionné, `ctb-report/1`, et les convertit en formats standards du marché : **CTRF** (JSON de tests), **coverage-summary** (résumé JSON compatible Istanbul + classes CTB), **JUnit XML**, **LCOV** et **Cobertura XML**. Le code est dans `bench/src/report/`, avec un point d'entrée unique : `bench/src/report/index.ts`.

## Fonctions

```ts
type ReportContext = { pool: pg.Pool; publicUrl: string; contractOf: (project: string) => Contract | undefined };

runReport(ctx, runId: number): Promise<Report>          // une exécution close
changeReport(ctx, changeId: number): Promise<Report>    // les exécutions closes d'un changement, ses fichiers, sa réponse
productReport(ctx, product: string): Promise<Report>    // par unité, la dernière exécution close de chaque parcours, sinon sa référence active
baselineReport(ctx, baselineId: number): Promise<Report> // les rejeux d'une baseline, sa demande, son issue, ses versions
cumulatedCoverage(ctx, captureIds: number[]): Promise<ReportCoverage>
projectCoverage(ctx, project) / productCoverage(ctx, product)   // captures de sélection des références actives

render(report, format)              // json | ctrf | coverage-summary | junit | lcov | cobertura : {contentType, extension, body}
renderCoverage(value, kind, format) // json | coverage-summary | lcov | cobertura
dbReportContext(pool)               // contexte bâti depuis la base : contrats des projets inscrits, adresse de l'écran

toCtrf(report): CtrfReport
toCoverageSummary(coverage): CoverageSummary
toJUnit(report): string
toLcov(report): string
toCobertura(report): string

reportSchema / ctrfSchema / coverageSummarySchema
validateReport(report): string[]    // erreurs ; vide pour un rapport valide
validateCtrf(document): string[]    // erreurs ; vide pour un document CTRF valide
```

`pool` peut être celui du rôle `bench_reader`. `publicUrl` est l'adresse publique de l'écran : toutes les adresses du rapport sont bâties sur elle. `contractOf` rend le contrat d'un projet, dont les sources déclarées délimitent sa couverture.

## Contrat `ctb-report/1`

| Champ | Contenu |
|---|---|
| `format` | `"ctb-report/1"` |
| `subject` | `{kind: "run", run, project, journey}`, `{kind: "change", change, project}`, `{kind: "product", product, label}` ou `{kind: "baseline", baseline, product}`. |
| `identity` | `bench` (nom et version du paquet) ; `generatedAt` ; `rules`, empreintes des règles de comparaison des captures (`project`, `algorithm`, `value`) ; `projects`, empreintes nommées par projet (`name`, `algorithm`, `value`). L'empreinte `sources` est le sha256 des lignes `chemin\tversion\n` des sources courantes du projet, triées par chemin. La liste est ouverte à d'autres noms. |
| `summary` | `journeys` et le nombre de parcours par issue : `clean`, `deviations`, `failed`, `interrupted`, `error`, `notReplayed`. |
| `change` | Seulement pour un changement : fichiers changés (fonctions, lignes) et réponse du banc quand elle existe. |
| `baseline` | Seulement pour une baseline : `id`, `product`, `requestedBy`, `startedAt`, `finishedAt`, `outcome` (`accepted`, `refused`, `error`, `null` en cours), `reason`, `versions`. |
| `journeys[]` | Projet, nom, titre, unité du produit, issue, exécution (`run`) ou `null`, référence, capture, durée, pas (action décrite, issue, durée, erreur, valeurs volatiles ignorées, `displayDefects`), écarts, `fromCause`, `display` (`defects`, `steps` : défauts d'affichage de l'exécution, absent sans défaut), `link`, et la description du parcours : `nature` (`nominal` ou `other`), `intent` (action de l'utilisateur en une phrase, ou `null`) et `walkthrough` (`ordinal`, `label`, `action`, `screen`), décrits dans [api.md](api.md#parcours-nominaux-et-description-dun-parcours). |
| `journeys[].deviations[]` | Écarts identiques regroupés : `ids`, `steps`, `measure`, `class` (`strict`, `budget`, `invariant`), `kind`, `reference`, `observed`, `changedFunctions`, `summary` et `link`. |
| `causes[]` | Causes communes à plusieurs écarts (fichier supprimé, script chargé sans s'exécuter) et parcours touchés. |
| `judgments[]` | Jugements qualitatifs ouverts, du plus prioritaire au moins prioritaire ; ceux des parcours d'une exécution ou d'un changement, tous ceux des projets d'un produit ou d'une baseline ; absent sans jugement ouvert. `id`, `project`, `criterion`, `severity`, `priority`, `status`, `observation`, `evidence`, `ownerWords`, `author`, `role`, `journey`, `run`, `step`, `measuredBy`, `link`. Repris dans `extra` de CTRF et dans la sortie des cas JUnit ; ils ne changent pas l'issue. |
| `coverage` | Couverture cumulée des captures du rapport (voir plus bas). Pour un produit, celle des références actives de ses projets (`productCoverage`), la même que `coverage_read` et l'écran, quelle que soit la dernière exécution de chaque parcours. |
| `links` | `screen`, adresse du rapport à l'écran, et `publicUrl`. |

## Couverture

`cumulatedCoverage` vaut pour n'importe quel ensemble de captures. Les fichiers comptés sont tous les scripts déclarés dans les sources des projets des captures, à leur version courante, chargés ou non. Les autres fichiers déclarés (feuilles de style, SQL, JSON) sont dans `otherFiles` et restent hors des taux, du LCOV et du Cobertura.

Chaque ligne significative d'un script entre dans une des trois classes suivantes. Ce sont les classes de `coverage_read` et de l'écran. Dans un fichier TypeScript (`.ts`, `.tsx`, `.mts`, `.cts`), une ligne qui ne porte que du type (interface, alias, `import type`, `declare`, annotation sur sa propre ligne) n'est pas significative : elle est effacée avant l'exécution ; quand les types du fichier ne peuvent pas être effacés (`enum`, `namespace`, JSX, source invalide), ses lignes sont comptées comme celles d'un fichier JavaScript.

- `byStep` : la ligne a été exécutée par un pas d'une des captures. Une ligne vue sur une version antérieure compte à sa place dans la version courante si elle y est restée identique.
- `startupOnly` : ligne de niveau module d'un script serveur que le processus observé a chargé à sa version courante, d'après `serverLoaded` dans `bench_state.projects`. Pour un projet lancé avec `--inspect-wait`, ce sont les lignes mesurées au démarrage (`serverLoaded.startup`), corps des fonctions d'amorçage compris ([configuration](configuration.md#mesure-du-démarrage)).
- `notAttested` : aucune exécution n'est attestée, ni par un pas ni au démarrage. Cela comprend tout le côté navigateur non exécuté par un pas, ainsi que les scripts serveur jamais chargés ou chargés à une autre version. Le corps d'une fonction appelée au chargement d'un script serveur n'est pas mesuré tant que l'inspecteur se joint après le démarrage : il est notAttested même s'il a été exécuté.

`exercised = byStep + startupOnly`. Ces deux comptes sont donnés par fichier, par fonction et au total, avec `exercisedShare` et `byStepShare` en pour cent à une décimale. Pour l'ensemble des captures des références actives, les chiffres sont ceux de `coverageMap`.

## Conversions

- **CTRF** (`ctrf`, `application/json`, schéma `/api/v1/schemas/ctrf`) : format JSON standard ouvert (*Common Test Report Format*). `results.tool` identifie le banc, `results.summary` agrège les comptes `passed`, `failed`, `skipped`, `other`, `results.tests[]` porte chaque parcours (durée, suite `[projet, unité]`, message d'écart ou défaut d'affichage), et `results.extra` transporte le sujet, l'identité des sources (`git-tree-sha1`), la couverture totale et les liens écran.
- **Résumé de couverture JSON** (`coverage-summary`, `application/json`, schéma `/api/v1/schemas/coverage-summary`) : compatible Istanbul `coverage-summary.json` (`total` et une entrée par fichier avec `lines` et `functions`), complété sur chaque entrée par `ctb` (`byStep`, `startupOnly`, `notAttested`, `byStepPct`).
- **JUnit XML** : une `testsuite` par unité du produit (par projet pour un parcours sans unité) et un `testcase` par parcours.
  - Chaque groupe d'écarts produit un `failure` : son `type` est la classe, son `message` le résumé du groupe.
  - Les écarts d'une cause commune produisent un `failure` de type `cause`.
  - Les défauts d'affichage d'une exécution produisent un `failure` de type `display` : un parcours en écart par ses seuls défauts d'affichage ne paraît pas passé.
  - Une exécution en échec, en erreur ou interrompue produit un `error`.
  - Un parcours non rejoué produit un `skipped`.
  - L'adresse du parcours est dans `system-out`.
- **LCOV** : un enregistrement par script, avec `FN`, `FNDA`, `FNF` et `FNH`.
  - `DA` vaut 1 pour une ligne `byStep` ou `startupOnly`, 0 pour une ligne `notAttested`.
  - `LF` est le nombre de lignes significatives et `LH` celui des lignes exercées.
- **Cobertura XML** : un paquet par projet et côté (`notes-app/server`), une classe par script et une méthode par fonction. `line-rate` suit les mêmes lignes exercées, par fichier, par paquet et au total.

## Adresses à l'écran

| Objet | Adresse |
|---|---|
| Exécution | `<publicUrl>/#/<projet>/boucle/rejeu-<n>` |
| Changement | `<publicUrl>/#/<projet>/boucle/changement-<n>` |
| Produit | `<publicUrl>/#/tous/synthese` |
| Parcours | `<publicUrl>/#/<projet>/parcours/<parcours>` |
| Jugement | `<publicUrl>/#/<projet>/jugements/<n>` |
| Écart | adresse de son exécution suivie de `?ecart=<id>` |
| Fichier | `<publicUrl>/#/<projet>/couverture/<chemin sans le projet>` |

## Site public externe

```
ctb site audit <projet>     relève le site, puis écrit le rapport
ctb site checks <projet>    joue les contrôles mesurés du projet, ou ceux de --only <id,id>, et réécrit le rapport
ctb site report <projet>    réécrit le rapport depuis le dernier relevé et les derniers rejeux, sans appeler le site
```

`ctb site audit` ouvre une à une les pages du plan du site, celles de `site.pages`, puis les liens internes qu'elles portent, au
rythme de `site.pageDelayMs`, sans un geste ; il vérifie chaque lien une fois. Il attend la fin du parcours ou de la session
en cours sur le site, et aucun autre ne part avant sa fin. Une page est prête quand son contenu ne change plus, jamais quand son réseau se tait.

Le rapport est rangé dans l'état local du banc, `sites/<projet>/` : `rapport.html` (une page autonome, images comprises),
`rapport.txt`, `resume.json` (lu par la vue d'ensemble de l'écran) et `releve.json`. Il porte des captures du site : il reste sur la machine et n'entre dans
aucun dépôt.

| Partie | Contenu |
|---|---|
| Constats | tous, `bloquant`, `majeur` puis `mineur`, avec leurs endroits et leurs détails |
| Parcours | verdict, pas, écrans, écarts et défauts d'affichage de la dernière exécution ; une exécution en écart est recomparée avec les règles en vigueur sur ses mesures gardées, et le rapport le dit |
| Couverture fonctionnelle | pages visitées, commandes actionnées par page, liens vérifiés, états atteints (fenêtres, titres, onglets, commandes enfoncées) |
| Affichage | défauts encadrés sur la capture de chaque largeur de `bench/display.json` |
| Vitesse et poids | TTFB, FCP, LCP, CLS et poids par page, INP des gestes des parcours ; seuils « bon » des Web Vitals |
| Accessibilité | toutes les règles d'axe-core, niveau WCAG de chacune, éléments en défaut |
| Liens, Sécurité passive | liens morts ou à vérifier à la main ; en-têtes, contenu mixte, cookies, hôtes tiers, lus dans les réponses reçues |
| Tolérances | chaque règle volatile ou exception, son motif, et les constats qu'elle couvre |
| Non couvert | pages et commandes sans parcours, points non concluants, limites de la mesure |

### Contrôles mesurés

`site.checks` nomme un fichier TypeScript du projet, `.mts`, qui exporte par défaut une `CheckSheet` (`bench/src/site/checks/model.ts`) :

| Clé | Contenu |
|---|---|
| `checks` | un défaut guetté : priorité 1 à 3, écran, ce qu'on voit, pourquoi c'est un défaut, attendu, et un seuil `min` ou `max` |
| `manual` | un défaut qu'aucune mesure ne juge, avec la raison |
| `scenes` | une visite du site à un format d'écran, et les contrôles qu'elle mesure ou photographie |
| `layers` | couches que le site superpose par construction : leur recouvrement mutuel est admis, celui de tout autre élément reste un défaut |
| `story` | le jugement d'ensemble : verdict, méthode, points forts, parcours de visiteurs, propositions, points non vérifiés |

Une scène passe par `Stage` : ouvrir, cliquer, doubler une réponse, ralentir ou couper le réseau, changer la date, mesurer
(`contrast`, `inset`, `clipped`, `textSize`, `targetSide`, `whole`, `crossed`, `matches`). Un contrôle est « tenu », « en défaut » ou
« non mesuré » ; une scène qui échoue laisse ses contrôles « non mesurés », avec la raison. La commande refuse un contrôle qu'aucune scène ne mesure.

Chaque contrôle garde, à chaque format d'écran, trois au plus, sa mesure et sa capture, qu'il soit tenu ou en défaut. Les
deux rapports les montrent : un contrôle « tenu » qui mesure à côté de son sujet se reconnaît à l'image. Un relevé fait avant
cette version se rejoue par `ctb site checks <projet>` pour recevoir les captures des contrôles tenus.

Les mots propres au site viennent du projet, par `story` et par la fiche ; les phrases que le banc écrit valent pour tout site.

Avec une `story`, le banc écrit aussi `<projet>-rapport-complet.html` : le rapport d'un lecteur qui n'a rien suivi, en un seul fichier,
toutes les captures en pleine taille, sans appel au réseau.

## Lire un rapport

Le même rapport se lit de trois façons, en lecture sur la base du banc :
- par l'API : `GET /api/v1/runs/{id}/report`, `/changes/{id}/report`, `/baselines/{id}/report` et `/products/{name}/report`, avec `?format=json|ctrf|coverage-summary|junit|lcov|cobertura` ([api.md](api.md)) ;
- par le transport WebSocket JSON-RPC 2.0 (`report.get`, `coverage.get`) ;
- par l'outil des agents `report`, avec un seul de `run`, `change`, `baseline` et `product`, et `format` ;
- par la commande `node bench/bin/report.ts <run|change|baseline|product> <numéro ou nom> [--format json|ctrf|coverage-summary|junit|lcov|cobertura] [--out <fichier>]`, ou `ctb report`.

Les adresses d'écran partent de `CTB_PUBLIC_URL`, sinon de l'écran à l'adresse d'écoute du banc.
