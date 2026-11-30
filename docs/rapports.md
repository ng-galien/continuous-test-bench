# Rapports de test et de couverture

Le banc assemble ses rapports depuis sa base, en lecture seule, dans un contrat JSON versionné, `ctb-report/1`, et les convertit en JUnit XML, LCOV et Cobertura XML. Le code est dans `bench/src/report/`, avec un point d'entrée unique : `bench/src/report/index.ts`.

## Fonctions

```ts
type ReportContext = { pool: pg.Pool; publicUrl: string; contractOf: (project: string) => Contract | undefined };

runReport(ctx, runId: number): Promise<Report>          // une exécution close
changeReport(ctx, changeId: number): Promise<Report>    // les exécutions closes d'un changement, ses fichiers, sa réponse
productReport(ctx, product: string): Promise<Report>    // par unité, la dernière exécution close de chaque parcours, sinon sa référence active
cumulatedCoverage(ctx, captureIds: number[]): Promise<ReportCoverage>

toJUnit(report): string
toLcov(report): string
toCobertura(report): string

reportSchema                       // schéma JSON de ctb-report/1
validateReport(report): string[]   // erreurs ; vide pour un rapport valide
```

`pool` peut être celui du rôle `bench_reader`. `publicUrl` est l'adresse publique de l'écran : toutes les adresses du rapport sont bâties sur elle. `contractOf` rend le contrat d'un projet, dont les sources déclarées délimitent sa couverture.

## Contrat `ctb-report/1`

| Champ | Contenu |
|---|---|
| `format` | `"ctb-report/1"` |
| `subject` | `{kind: "run", run, project, journey}`, `{kind: "change", change, project}` ou `{kind: "product", product, label}`. `{kind: "baseline", …}` est réservé : le format le prévoit, aucun rapport ne le produit encore. |
| `identity` | `bench` (nom et version du paquet) ; `generatedAt` ; `rules`, empreintes des règles de comparaison des captures (`project`, `algorithm`, `value`) ; `projects`, empreintes nommées par projet (`name`, `algorithm`, `value`). L'empreinte `sources` est le sha256 des lignes `chemin\tversion\n` des sources courantes du projet, triées par chemin. La liste est ouverte à d'autres noms. |
| `summary` | `journeys` et le nombre de parcours par issue : `clean`, `deviations`, `failed`, `interrupted`, `error`, `notReplayed`. |
| `change` | Seulement pour un changement : fichiers changés (fonctions, lignes) et réponse du banc quand elle existe. |
| `journeys[]` | Projet, nom, titre, unité du produit, issue, exécution (`run`) ou `null`, référence, capture, durée, pas (action décrite, issue, durée, erreur, valeurs volatiles ignorées), écarts, `fromCause` et `link`. |
| `journeys[].deviations[]` | Écarts identiques regroupés : `ids`, `steps`, `measure`, `class` (`strict`, `budget`, `invariant`), `kind`, `reference`, `observed`, `changedFunctions`, `summary` et `link`. |
| `causes[]` | Causes communes à plusieurs écarts (fichier supprimé, script chargé sans s'exécuter) et parcours touchés. |
| `coverage` | Couverture cumulée des captures du rapport (voir plus bas). |
| `links` | `screen`, adresse du rapport à l'écran, et `publicUrl`. |

## Couverture

`cumulatedCoverage` vaut pour n'importe quel ensemble de captures. Les fichiers comptés sont tous les scripts déclarés dans les sources des projets des captures, à leur version courante, chargés ou non. Les autres fichiers déclarés (feuilles de style, SQL, JSON) sont dans `otherFiles` et restent hors des taux, du LCOV et du Cobertura.

Chaque ligne significative d'un script entre dans une des trois classes suivantes. Ce sont les classes de `coverage_read` et de l'écran.

- `byStep` : la ligne a été exécutée par un pas d'une des captures. Une ligne vue sur une version antérieure compte à sa place dans la version courante si elle y est restée identique.
- `startupOnly` : ligne de niveau module d'un script serveur que le processus observé a chargé à sa version courante, d'après `serverLoaded` dans `bench_state.projects`.
- `notAttested` : aucune exécution n'est attestée, ni par un pas ni au démarrage. Cela comprend tout le côté navigateur non exécuté par un pas, ainsi que les scripts serveur jamais chargés ou chargés à une autre version. Le corps d'une fonction appelée au chargement d'un script serveur n'est pas mesuré tant que l'inspecteur se joint après le démarrage : il est notAttested même s'il a été exécuté.

`exercised = byStep + startupOnly`. Ces deux comptes sont donnés par fichier, par fonction et au total, avec `exercisedShare` et `byStepShare` en pour cent à une décimale. Pour l'ensemble des captures des références actives, les chiffres sont ceux de `coverageMap`.

## Conversions

- **JUnit XML** : une `testsuite` par unité du produit (par projet pour un parcours sans unité) et un `testcase` par parcours.
  - Chaque groupe d'écarts produit un `failure` : son `type` est la classe, son `message` le résumé du groupe.
  - Les écarts d'une cause commune produisent un `failure` de type `cause`.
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
| Écart | adresse de son exécution suivie de `?ecart=<id>` |
| Fichier | `<publicUrl>/#/<projet>/couverture/<chemin sans le projet>` |
