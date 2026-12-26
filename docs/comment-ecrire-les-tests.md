# Comment écrire les tests — Guide obligatoire

> **Lecture obligatoire** pour tout développeur ou agent avant d'écrire, modifier ou recalibrer un parcours CTB.

Sur **continuous-test-bench**, l'application tourne **en continu** sur une **instance vivante** et rejoue plusieurs parcours **en parallèle**, **sans jamais réinitialiser la base de données**. Un parcours qui repose sur une base vierge, un compteur global ou un ordre SQL implicite est garanti de devenir *flaky* dès le 2e passage.

Un parcours CTB valide un **comportement métier** sur **sa propre ressource isolée**, de façon **strictement idempotente**.

---

## À quoi sert le banc : challenger la qualité

Le banc est un outil d'amélioration continue, pas un tampon de conformité.

- Un parcours **propre** prouve que les écrans n'ont pas changé par rapport à leur référence. Un contrat de finition **tenu** prouve les points qui y sont écrits. Aucun des deux ne dit que le produit est bon : un rapport précise toujours ce que la mesure couvre.
- À chaque livraison, un relecteur distinct de l'exécutant utilise le produit comme un utilisateur exigeant et juge les **critères qualitatifs** : l'intérêt d'usage (pour un jeu : variété, difficulté, réalisme, enjeu) et la qualité perçue (images, pictogrammes, son, sensations, rythme, tout ce qui paraît pauvre).
- Il classe ce qui ne va pas par priorité, et les corrections partent aussitôt, sans attendre qu'un défaut soit signalé.
- Les critères sont déclarés par le projet (`bench/criteria.json`, `ctb criteria <projet>`) et chaque constat s'enregistre dans le banc : `ctb judge <projet> …`. L'écran du banc les montre sous « Jugements », et sur les écrans du parcours et du rejeu jugés.
- Chaque défaut qualitatif trouvé devient un **point mesuré** du contrat, avec sa contre-épreuve, pour que le banc l'attrape seul la fois suivante.
- Une référence est acceptée par un relecteur distinct de l'exécutant, après lecture des écrans : une référence fausse rend un défaut invisible.

### Méthode de jugement

La méthode se corrige à chaque défaut manqué : elle est écrite ici et dans les critères du projet, et les deux changent ensemble.

1. **La scène d'abord, sans liste.** Le relecteur ouvre chaque écran comme quelqu'un qui découvre le produit et dit ce qui saute aux yeux : absurde, à la mauvaise échelle, mal placé, flottant, coupé, traversé, vide, bâclé. Les critères de la famille « Cohérence de la scène » nomment ces regards. Une liste de points à confirmer ne se lit qu'après.
2. **Puis l'usage** (pour un jeu : gameplay) **et la qualité perçue**, critère par critère. Un critère non regardé se dit « non regardé », jamais « bon ».
3. **Un second regard indépendant** repasse sur les mêmes écrans et cherche ce que le premier a manqué.
4. **Rien n'est acquis.** Un critère jugé bon vaut pour la version jugée ; à chaque livraison il se rejuge sur les écrans du jour. Un point mesuré qui passe ne clôt pas le critère.
5. **Un défaut manqué corrige la méthode.** Quand le propriétaire ou un utilisateur trouve un défaut qu'aucun relecteur n'avait vu, on écrit pourquoi il a été manqué, puis on ajoute ou on précise le critère (son champ `look`) pour que le regard suivant le trouve. Le défaut devient aussi un point mesuré quand il se mesure.
6. **Le défaut part en correction** sans attendre, et se revérifie sur l'écran corrigé par un autre que celui qui a corrigé.

### Juger un produit

1. `ctb criteria <projet>` : ce qu'il faut regarder.
2. `ctb run <rejeu> --sheet --out planche.png` : tous les écrans d'un rejeu en une image, avec le libellé de chaque pas ; le banc garde les écrans du dernier rejeu propre et des trois derniers rejeux non propres de chaque parcours. Un rejeu joué par un banc d'avant cette règle n'a pas d'écran : `ctb judge --journey <parcours> --step <pas>` prend l'écran du dernier rejeu du parcours et refuse quand il n'en a pas, sans retomber sur un rejeu plus ancien.
3. `ctb judgments <projet>` : ce qui est déjà connu, les ouverts d'abord, puis les corrigés à revérifier, comptés à part. Un défaut déjà enregistré vu sur un autre écran ne fait pas un autre jugement : `ctb judgment-screen <jugement> --run <rejeu> --step <pas> [--zone …] [--note "…"] --by "<nom>"` lui rattache l'écran. `ctb judge` accepte plusieurs écrans d'emblée (`--step` répété sur un même rejeu ou un même parcours, `--run`, `--journey` ou `--image` répétés, chaque `--zone` après l'écran qu'elle désigne). Des jugements déjà enregistrés pour un même défaut se réunissent : `ctb judgment-merge <jugement gardé> <jugement>… --by "<nom>"`, écrans et suite compris.
4. `ctb judge <projet> --criterion <critère> --verdict défaut --severity majeur --priority 1 --says "<ce que l'utilisateur constate>" --run <rejeu> --step <pas> --zone x,y,largeur,hauteur --evidence "<preuve>" --measure "<mesure proposée>" --by "<nom>" --role critique`. Sans parcours : `--image <fichier>` ou `--unit <unité>`. Les mots du propriétaire vont tels quels dans `--owner-words`.

La suite d'un jugement :

| État | Commande |
|---|---|
| ouvert | `ctb judge`, ou `ctb judgment-follow-up <jugement> --reopen "<raison>" --by "<nom>"` |
| correction lancée | `ctb judgment-follow-up <jugement> --started --by "<nom>"` |
| corrigé | `ctb judgment-follow-up <jugement> --fixed "<commit ou changement>" --measured-by point:<jeu>/<point> --by "<nom>"` |
| revérifié | `ctb judge <projet> --recheck <jugement> --verdict satisfaisant --says "…" --run <rejeu> --step <pas> --by "<autre nom>" --role relecteur` ; le rejeu a commencé après la correction, ou l'image jointe date d'après elle, sinon la revérification est refusée |
| non retenu | `ctb judgment-follow-up <jugement> --dismissed "<raison>" --by "<nom>"` |

Un jugement corrigé se revérifie par un autre auteur que celui de la correction ; un défaut encore là le rouvre. L'image jugée est copiée avec le jugement : elle reste quand le rejeu perd ses écrans.

---

## Les 8 pièges (gotchas) qui rendent un test flaky

### Gotcha 1 — Effet de bord non restauré sur l'état du compte

- **Symptôme** : le 1er rejeu passe (`Conforme`), le 2e échoue dès le pas 2 parce que la page affiche un autre contexte que celui attendu.
- **Cause** : le parcours modifie un état persistant attaché au compte partagé (`active_workspace_id`, préférence de langue/thème, profil) sans le restaurer. Exemple classique : supprimer un espace de travail temporaire réinitialise `active_workspace_id = ""` (*Tous*) au lieu de restaurer l'espace initial (`Workspace Alpha`).
- **Règle** : tout parcours exécuté sous un compte partagé doit laisser ce compte dans **l'état exact où il l'a trouvé** (ou s'exécuter sur un compte jetable dédié).

```json
// ❌ Flaky : crée un espace temporaire, le sélectionne, puis le supprime -> le compte reste sur "Tous"
[
  {"click": {"role": "button", "name": "Créer un espace"}},
  {"fill": {"label": "Nom", "value": "${workspace}"}},
  {"click": {"role": "button", "name": "Supprimer cet espace"}}
]

// ✅ Solide : restaure explicitement le contexte initial du compte avant de terminer
[
  {"click": {"role": "button", "name": "Créer un espace"}},
  {"fill": {"label": "Nom", "value": "${workspace}"}},
  {"click": {"role": "button", "name": "Supprimer cet espace"}},
  {"select": {"label": "Espace actif", "option": "Workspace Alpha"}}
]
```

---

### Gotcha 2 — Requêtes SQL sans `ORDER BY` déterministe (tie-breaker manquant)

- **Symptôme** : deux cartes ou deux lignes de tableau échangent aléatoirement leur position d'un rejeu à l'autre après un `UPDATE` ou un `DELETE`.
- **Cause** : une requête SQL trie sur une colonne non unique (`ORDER BY created_at DESC`, `ORDER BY score DESC`) ou utilise `GROUP_CONCAT(...)` sans critère de départage. Deux lignes créées dans la même seconde (ou au jeu de données initial) ont un ordre indéterminé en SQLite et PostgreSQL.
- **Règle** : ne contournez jamais un ordre instable dans le test ; **corrigez d'abord le `ORDER BY` dans le code applicatif** en ajoutant un tie-breaker unique (`, id ASC` ou `, slug ASC`).

```sql
-- ❌ Flaky : ordre indéterminé dès que deux lignes ont le même timestamp ou le même score
SELECT slug, title FROM items ORDER BY views DESC, created_at DESC;

-- ✅ Solide : tie-breaker unique garanti déterministe
SELECT slug, title FROM items ORDER BY views DESC, created_at DESC, slug ASC;
```

---

### Gotcha 3 — Fuite de visibilité entre parcours parallèles

- **Symptôme** : un parcours anonyme (`/`, `/catalog`, `/login`) échoue par intermittence avec un nœud DOM supplémentaire (nouvelle carte publique ou bannière globale) alors qu'il passe seul.
- **Cause** : un autre parcours tournant à la même seconde sous `@admin` publie une ressource temporaire en `public` ou active un état global visible publiquement.
- **Règle** : créez toute ressource temporaire en **portée privée** (`visibility: "private"`), dans un **groupe dédié** ou sous un **`@compte` dédié**. (CTB sérialise automatiquement les parcours qui partagent le même `@compte`, mais exécute en parallèle les comptes distincts et les parcours anonymes. Un état global que le parcours ne peut pas isoler se déclare : voir « État global du serveur ».)

```hurl
# ❌ Flaky : apparaît fugacement sur la page d'accueil des parcours anonymes parallèles
POST http://127.0.0.1:4460/api/items
{"slug": "{{item}}", "visibility": "public", "title": "Test {{item}}"}

# ✅ Solide : isolé en portée privée + supprimé en fin de parcours
POST http://127.0.0.1:4460/api/items
{"slug": "{{item}}", "visibility": "private", "title": "Test {{item}}"}
```

---

### Gotcha 4 — Compteurs monotones vivants (`views`, solde, classement, `last_used_at`)

- **Symptôme** : le parcours casse au 2e passage sur un chiffre incrémenté (`5` → `10`, `17` → `18`), un solde de compte ou un classement qui a grossi.
- **Cause** : un test de facturation crédite `+5` sur `@admin` à chaque passage, un test métier incrémente un compteur de vues ou ajoute une entrée sur une ressource partagée, ou une assertion vérifie un total global (`count == 2`, `items[0]`).
- **Règle** :
  1. Ne jamais asserter un compteur global fixe ni un index de liste global (`items[0]`). Filtrez sur votre propre ressource (`?@.slug=='{{workspace}}'`).
  2. Exercer facturation, crédits et scores sur un profil ou une ressource dédiée nettoyée en fin de parcours (ou vérifier l'idempotence d'un événement rejoué plutôt qu'un solde absolu).
  3. Côté UI, découpler les compteurs du nom accessible (`<span aria-hidden="true">17</span>`) pour cliquer sur `button "Tous"` et non `button "Tous 17"`.
  4. Déclarer les valeurs naturellement vivantes (horodatages, compteurs de vues/lectures, `last_used_at`) dans `bench/rules.json`.

```hurl
# ❌ Flaky : dépend du nombre total d'espaces et de la position 0
GET http://127.0.0.1:4460/api/workspaces
HTTP 200
[Asserts]
jsonpath "$.workspaces" count == 2
jsonpath "$.workspaces[0].slug" == "workspace-test"

# ✅ Solide : vérifie sa propre ressource unique, puis sa disparition après DELETE
GET http://127.0.0.1:4460/api/workspaces
HTTP 200
[Asserts]
jsonpath "$.workspaces[?@.slug=='{{workspace}}']" count == 1
```

---

### Gotcha 5 — Variables uniques (`${nom}`), préfixes minuscules, `text-transform: uppercase` et UUIDs serveur

- **Symptôme** : `session_open` rejette le préfixe de variable, ou le 2e rejeu signale un écart sur un texte en majuscules (`GÉRER « WORKSPACE-A1B2C3D4 »`) ou sur une URL contenant un UUID/jeton généré côté serveur (`/api/workspaces/550e8400-...`, `pat_9f2a...`).
- **Cause** :
  - Les préfixes de `variables` dans `session_open` doivent respecter `^[a-z0-9-]+$` (minuscules uniquement).
  - CTB remplace automatiquement la valeur brute de `${nom}` par son gabarit, mais si le CSS transforme l'affichage en majuscules (`text-transform: uppercase`) ou si le serveur génère un identifiant/jeton aléatoire non lié à une variable de session, la valeur change à chaque passage.
- **Règle** : utilisez des préfixes `^[a-z0-9-]+$` et ajoutez une règle volatile dans `bench/rules.json` pour les UUIDs, jetons générés (`pat_...`) ou formes transformées en majuscules.

```json
// ✅ bench/rules.json — exemple de règles volatiles pour identifiants générés
{
  "version": 1,
  "volatile": [
    { "name": "uuid-dans-url", "measure": "network", "pattern": "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}" },
    { "name": "pat-token", "measure": "text", "pattern": "pat_[0-9a-f]+" }
  ]
}
```

---

### Gotcha 6 — Parcours « monstres » de 30–50 pas et sessions non fermées

- **Symptôme** : un parcours géant devient impossible à diagnostiquer, accumule des effets de bord croisés, et laisse la base à moitié mutée quand un script d'enregistrement plante au pas 25.
- **Cause** : vouloir couvrir 5 fonctionnalités dans un seul parcours UI, ou oublier de fermer la session ouverte en cas d'exception.
- **Règle** :
  - Écrire des parcours **courts et ciblés (5 à 15 pas)**, chacun focalisé sur un comportement métier précis.
  - Dans tout script d'enregistrement automatisé, envelopper la session dans un `try / finally` appelant `session_close` (et nettoyer les ressources créées si la session échoue avant la fin).

---

### Gotcha 7 — Code mort ou mal factorisé (ex. ternaires i18n `lang === 'en' ?` inline)

- **Symptôme** : tentation de dupliquer tous les parcours en FR et en EN, ou d'ajouter des clics artificiels pour atteindre des branches défensives inatteignables dans la couverture V8.
- **Cause** : la couverture met en évidence un défaut de conception du code (code mort, garde impossible, logique de traduction dupliquée dans le métier), pas un manque de tests.
- **Règle** : **assainissez le code avant d'écrire des tests absurdes**. Remplacez les ternaires i18n dispersés par des dictionnaires déclaratifs et supprimez le code mort au lieu d'inventer des parcours redondants.

---

### Gotcha 8 — L'illusion de la passe unique après redémarrage

- **Symptôme** : un parcours passe au vert juste après un redémarrage du serveur, puis casse 10 minutes plus tard en rejeu continu ou en baseline.
- **Cause** : un passage unique sur un serveur fraîchement démarré masque les fuites d'état (Gotchas 1, 3, 4 et 5).
- **Règle (porte obligatoire)** : ne considérez **jamais** un parcours ou un lot comme stable après un seul passage. Exécutez **au moins 2 à 3 `ctb replay` consécutifs sans redémarrer l'application** :

```sh
# Preuve d'idempotence sur un parcours
ctb replay <parcours> --project <projet> && ctb replay <parcours> --project <projet>

# Preuve d'idempotence sur tout le produit (sans redémarrer l'application)
ctb replay --product <produit> && ctb replay --product <produit>
```

---

## Rappel — Refus légitime en 5xx

Un refus voulu du produit en 5xx (service tiers non configuré, secret absent) s'écrit sur la ligne de statut du pas : `HTTP 503`. Ce statut écrit est attendu et ne viole pas l'invariant « aucune réponse 500 ou plus » ; un 5xx non écrit le viole, et la référence ne s'active pas.

---

## Rappel — Bouchonnage local sans état global

- Zéro appel Internet et zéro identifiant tiers réel (fournisseurs de paiement, OAuth/SSO tiers, API externes) dans un parcours.
- Les cas d'erreur ou profils d'un bouchon local (ex. `/__ctb/stubs/oauth/*`) doivent être pilotés **par requête** (en-tête HTTP ou paramètre), jamais via un flag global partagé qui polluerait les parcours parallèles.

---

## Rappel — Script initial du navigateur

- Le Chromium sans fenêtre du banc n'a ni micro, ni reconnaissance vocale, ni certaines autres interfaces d'un navigateur réel. Quand le produit en lit une, le projet fournit une doublure dans un script initial (`browser.initScripts` du contrat, voir [configuration](configuration.md)), installée dans chaque page avant ses scripts, au banc comme en CI.
- Le script initial pose seulement l'interface absente du navigateur de test. Il ne modifie jamais le code ni les données du produit, et ne sert pas à contourner un défaut.
- Le parcours choisit le comportement de la doublure par ce que le script lit (paramètre d'adresse, valeur de la page), par pas, jamais par un état global partagé entre parcours.
- Le script initial s'exécute aussi dans chaque iframe de la page (page publiée dans un lecteur, iframe sandboxée comprise). Il teste lui-même sa fenêtre (`window === window.top`) quand la doublure ne vaut que pour la page ou que pour le cadre.

---

## Rappel — Agir dans un iframe

- L'arbre d'accessibilité d'un pas, `session_observe` et la référence comprennent le contenu des iframes de la page, à leur place : la ligne `- iframe:` porte, indenté dessous, l'arbre du cadre. Iframe sandboxée d'origine opaque et iframe d'une autre origine comprises, jusqu'à 3 niveaux d'imbrication ; un cadre plus profond reste une ligne `- iframe`. Le texte affiché (`text`) reste celui de la page principale.
- `click`, `fill`, `select` et `press` (avec `label`) cherchent leur cible dans la page et dans tous ses cadres. Une cible présente dans un seul cadre y est prise : rien à ajouter au pas.
- Une cible présente dans plusieurs cadres est refusée avec la liste des cadres. Précisez alors le cadre par `frame` : le titre de l'iframe (`title`), son nom (`name`), ou son rang (0 : la page ; puis les iframes dans l'ordre du document, en profondeur d'abord). Préférez le titre, stable quand la page change.

```json
{"click": {"role": "button", "name": "Dicter Invité"}}
{"fill": {"label": "Invité", "value": "Alice", "frame": "Jeu"}}
{"click": {"role": "button", "name": "Fermer", "frame": 0}}
```

- Deux cibles de même nom : quand un dialogue modal est ouvert (`aria-modal="true"` ou `<dialog open>`), la cible du dialogue est prise, le contenu derrière étant inerte pour l'utilisateur. Ailleurs, `click`, `hold`, `fill` et `select` acceptent `"within": {"role": "article", "name": "Note de Bob"}`, le conteneur nommé qui contient la cible, ou `"nth": 2`, son rang dans l'ordre du document ; `session_targets` donne ce rang à chaque cible en double. Sans l'un ni l'autre, le refus dit combien de cibles portent ce nom.
- Survol, molette, défilement dans une fenêtre et titre d'un bloc dépliable ont leur pas : `hover`, `wheel`, `scroll`, et `click` sur le rôle `summary` ([configuration.md](configuration.md#gestes-de-souris-et-de-défilement)).
- Un bouton qui n'agit qu'après un appui tenu (« Hold to delete ») se joue par `hold`, même désignation que `click`, `frame` compris : `{"hold": {"role": "button", "name": "Hold to delete", "ms": 1500}}`. Le pointeur est posé au centre de la cible, enfoncé `ms` millisecondes (100 à 10000), puis relâché ; le pas attend les requêtes lancées pendant l'appui et au relâchement. Choisissez une durée nettement supérieure à celle que l'application exige.

- Un import de fichier se joue par `upload`. Les fichiers sont rangés dans le dossier `bench/` du projet (par exemple `bench/fixtures/photo.png`) et nommés par leur chemin relatif à ce dossier ; un chemin qui en sort (absolu, `..`, lien vers l'extérieur) est refusé, et `ctb config check` refuse un fichier absent. La cible est le champ de fichier par son nom accessible (`label`), ou le bouton qui ouvre le sélecteur de fichiers (`role` et `name`) ; `frame` comme ailleurs. Le glisser-déposer n'est pas traité : visez le champ ou le bouton de la même zone. Taille et type sont lus du fichier au moment du pas et montrés par `ctb run` ; le pas est comparé comme les autres, un nom de fichier que le serveur tire au hasard se déclare dans les règles volatiles. La page de mesure à part dépose les mêmes fichiers, et l'envoi qui suit reçoit la réponse observée sur la page du parcours.

```json
{"upload": {"files": ["fixtures/photo.png"], "label": "Upload images"}}
{"upload": {"files": ["fixtures/a.png", "fixtures/b.jpg"], "role": "button", "name": "Drag or click to import"}}
```

- Une requête lancée après une minuterie ou une notification (envoi groupé, enregistrement de la partie), ou un état qui s'installe après le pas, s'attend par un pas `wait`. Ce pas attend, sans durée fixe, que tous ses critères soient remplis : élément visible (`visible`), élément disparu (`gone`), requête répondue pendant le pas (`request` : méthode, chemin, statut facultatif). Un élément se désigne par `role` et `name`, ou par `text` ; `frame` s'utilise comme ailleurs. Le plafond est `maxMs`, 10 s par défaut, borné au délai d'un pas. Les requêtes observées pendant ce pas lui appartiennent. En échec, le message nomme le critère manquant. `ctb run` affiche « attendre GET /api/apps/2048/state → 200 et texte « Partie enregistrée » visible (8 s au plus) ».

```json
{"wait": {"request": {"method": "GET", "path": "/api/apps/2048/state", "status": 200}, "visible": {"text": "Partie enregistrée"}, "maxMs": 8000}}
{"wait": {"gone": {"text": "Chargement"}}}
```

- Les requêtes, trames WebSocket, erreurs de console et scripts d'un cadre comptent dans le pas comme ceux de la page : stabilisation, réseau, couverture du navigateur. Les règles d'affichage (`display-check`) mesurent la page principale ; un iframe y est une boîte comme une image, son contenu n'est pas contrôlé.

---

## Rappel — Parcours d'un site public externe

- Attendez un élément visible (`wait`), jamais le silence du réseau : un flux ouvert ne se tait pas.
- Partez d'une adresse qui réduit le contenu vivant quand le site en offre ; le reste est une règle nommée et justifiée de `rules.json`, sur `aria` **et** `text`.
- Une adresse que la page fabrique (`blob:`) change à chaque ouverture : le banc l'écarte de la comparaison, sans règle à écrire.
- Écrivez la règle avant de rejouer. Après coup, `ctb site report <projet>` recompare les mesures gardées, sans appeler le site.
- Un autre que le proposant valide la référence : `ctb proposal <id> --full`, puis `ctb validate <id> --by "<nom>" --reason "<raison>"`.
- Un parcours de téléphone commence par son format : `{"viewport": {"width": 390, "height": 844, "touch": true}}`, avant la première adresse ; un second pas `viewport` couche l'appareil. Sans lui, la page fait 1100 × 800, à la souris.
- Une carte ou une scène se touche au point : `{"pointer": {"at": [0.5, 0.4]}}`, en parts de la plus grande surface dessinée ; `to` fait glisser, `count: 2` double-clique, `on: {role, name}` désigne une autre surface. Un point que recouvre une commande est refusé.
- Un parcours joue une situation que le site ne montre pas sur demande : `{"double": "stock en panne"}` pose un jeu de `browser.doubles` pour la suite de ce seul parcours, `{"double": null}` rend les vraies réponses. Les données sont inventées, jamais copiées du site.
- `{"date": "2026-07-14T10:00:00+02:00"}` place la page à cette date, d'où le temps avance ; le pas se met avant la première adresse.

## Rappel — Pas HTTP sous un autre compte dans un parcours de navigateur

- Un second compte agit pendant que la page du parcours reste ouverte : l'admin partage un jeu, le spectateur le voit apparaître.
- Le pas s'écrit en texte Hurl, dans le champ `hurl` de `session_act`, jamais dans `action`.
- La première ligne est `# compte : <nom>`, un compte déclaré du projet (celui du parcours compris). Sans elle, le texte est refusé.
- La ligne `# …` juste au-dessus d'une requête donne le libellé du pas. Chaque requête devient un pas `as`.
- Le cookie ou le jeton du compte est ajouté par le banc. Ne l'écrivez pas.
- Une capture (`[Captures]`) devient une variable du parcours : `{{live_id}}` dans un texte Hurl suivant, `${live_id}` dans une action de navigateur.

Exemple : `suivi-en-direct-invite@bob`, projet `boutique`. Bob est sur l'accueil ; l'admin relance le partage :

```json
{"session": "<session>", "hurl": "# compte : admin\n\n# L'admin relance le partage\nPOST http://127.0.0.1:4460/api/live\n{\"slug\": \"sudoku\", \"target_type\": \"group\", \"target_id\": \"groupe-alpha\"}\nHTTP 200\n[Captures]\nlive_id: jsonpath \"$.id\""}
```

Le texte Hurl, lisible :

```hurl
# compte : admin

# L'admin relance le partage
POST http://127.0.0.1:4460/api/live
{"slug": "sudoku", "target_type": "group", "target_id": "groupe-alpha"}
HTTP 200
[Captures]
live_id: jsonpath "$.id"
```

Bob ouvre ensuite le partage dans sa page (`{"goto": "/watch/${live_id}"}`), puis l'admin l'arrête :

```hurl
# compte : admin

# L'admin arrête le partage
DELETE http://127.0.0.1:4460/api/live/{{live_id}}
HTTP 200
[Asserts]
jsonpath "$.ok" == true
```

`ctb journey suivi-en-direct-invite@bob --project boutique` montre ces pas : « L'admin relance le partage (POST /api/live) · compte admin ».

---

## Rappel — État global du serveur

- Certains réglages sont globaux et le parcours ne peut pas les isoler : sans compte, ou diffusés à toutes les pages ouvertes (langue, thème, position d'une barre). Pendant qu'un parcours les change, les autres parcours voient l'état changé.
- Déclarez alors la concurrence du parcours, sans le réenregistrer : `ctb concurrency <parcours> --exclusive --by "<nom>"` (le parcours tourne seul dans son projet), ou `--group <nom>` (les parcours du groupe ne se chevauchent pas entre eux et tournent avec le reste). `--parallel` retire la déclaration ; sans option, la commande la lit. L'outil MCP `journey_concurrency` fait de même ; `ctb journeys` l'affiche.
- Le banc la respecte pour tout rejeu du projet : après un changement de source, `ctb replay`, `ctb replay --product`, `display-check`, `baseline` et les rejeux de l'API. Un rejeu qui doit attendre est consigné (`replay-waiting`). La projection CI rejoue ses tests un par un.
- Une session d'enregistrement tient la même place que le rejeu de son parcours : une session d'un parcours exclusif fait attendre tous les rejeux et sessions du projet jusqu'à sa fermeture, celle d'un groupe les parcours du groupe, celle d'un `parcours@compte` les rejeux et sessions du même compte. Une session dont la place est tenue attend au plus `replay.runTimeoutMs`, puis est refusée en nommant la session ou le rejeu qui la tient. Une session sans action depuis `limits.sessionCloseIdleMs` (300 s par défaut) est fermée par le banc et rend sa place.
- Préférez un groupe d'état à l'exclusivité quand seuls quelques parcours touchent le même réglage.
- La déclaration vit dans le fichier du produit, à côté des affectations : `"concurrency": { "<parcours>": "exclusive" | "parallel" | { "group": "<nom>" } }`, posée par `ctb product add` (un parcours absent du fichier garde celle de la base). `ctb concurrency` dit quand la base et le fichier divergent et donne la ligne à écrire ; `ctb hurl --apply --exclusive | --group <nom>` et `session_propose` (`exclusive`, `group`) la posent à l'activation de la référence. La projection CI et la baseline n'en dépendent pas.
- Le parcours remet quand même l'état de départ en dernier pas (Gotcha 1) : la déclaration évite le chevauchement, pas la dérive.
- Déclarez ces derniers pas comme remise en état : `ctb restore <parcours> --last <n> --by "<nom>"` (outil MCP `journey_restore`, ou `restore` dans `session_propose` et `ctb hurl --apply --restore <n>`). Le banc les joue même quand un pas précédent a échoué : au rejeu, au rejeu d'essai et dans la projection CI (Playwright les joue après l'échec puis rend cet échec ; Hurl joue la suite du fichier avec `--continue-on-error`). `ctb run` dit s'ils ont été joués ; `--last 0` retire la déclaration, qui survit à un réenregistrement.
- Hors rejeu, le banc joue aussi la remise en état de la référence active du parcours, avec les valeurs de l'exécution, quand celle-ci a écrit (requête autre que GET, HEAD, OPTIONS) et ne finit pas déjà par ces gestes : à la fermeture d'une session sans proposition (`session_close`, ou fermeture pour inactivité), après un rejeu d'essai (`rehearse`) et après le second passage d'un texte Hurl de session. Sans remise en état active, la réponse nomme les écritures laissées (`notUndone`). Chaque rejeu d'essai et second passage est inscrit (événements `rehearsal-finished`, `session-second-pass`) avec sa session ou sa proposition, sa capture et ses valeurs, pour retrouver l'origine d'une donnée.

---

## Rappel — Avant d'écrire un parcours

- Un corps entre accents graves suit hurl 8 : `\"` y devient `"`, `\\` devient `\`, `\n` un saut de ligne ; un JSON qui contient `\"` s'écrit entre ``` sur ses propres lignes (envoyé tel quel, chaque ligne suivie de son saut de ligne). Un échec de capture ou d'assertion cite le statut reçu et le début du corps.
- Des accolades doubles littérales (gabarit `{{ title }}`) se lisent comme une variable, chez hurl 8 comme au banc. Échappez la première accolade : `\u007b{ title }}` dans un corps JSON (envoyé tel quel, le serveur le lit `{{`), `\u{7b}{ title }}` dans un en-tête, une valeur de `[Query]`, `[Form]`, `[Cookies]` ou un corps `` `…` ``. Un corps ``` ne peut pas les écrire.
- Dans un en-tête et dans `[Query]`, `[Form]` et `[Cookies]`, des guillemets font partie de la valeur, comme chez hurl 8 : `q: "a b"` envoie `"a b"`. Les échappements `\t`, `\n`, `\\`, `\#` et `\"` y sont décodés, et un échappement inconnu est refusé.
- Une réponse binaire (PDF, zip, image, ou tout corps à octet nul ou d'UTF-8 invalide) est enregistrée et affichée par son type, sa taille, son empreinte sha256 et ses premiers octets en hexadécimal, jamais par son texte. Au rejeu, le statut et le type de contenu sont stricts. La taille et l'empreinte ne sont jugées que par une assertion écrite, car un export produit à la demande porte souvent sa date : `bytes startsWith hex,255044462d;`, `bytes count == 14103`, `bytes contains hex,…;`, `sha256 == hex,…;`, `md5 == hex,…;`. Un corps de requête binaire s'écrit `hex,…;` ou `base64,…;`.
- `ctb hurl --check <fichier.hurl> --project <projet>` rend tous les refus d'un fichier Hurl d'un coup (alias de plus de 40 caractères, variables à déclarer avec la ligne `--vars` à ajouter) avant `--apply`.
- `ctb coverage <fichier> --project <projet>` donne les plages de lignes sans exécution attestée, avec leur fonction : c'est la liste des comportements à couvrir. `--lines <a-b>` dit quels parcours exécutent déjà ces lignes.
- Avant d'écrire un parcours, `ctb search "<chemin ou libellé>" --project <projet>` dit si un parcours actif fait déjà cette requête ou cette action ; `ctb texts --project <projet>` affiche tous les parcours d'un coup.

---

## Checklist avant de valider ou livrer un parcours

- [ ] **Zéro reset DB** : aucun appel à un endpoint de réinitialisation.
- [ ] **Ressource unique + nettoyage** : variables `kind: "unique"` (`^[a-z0-9-]+$`), assertions filtrées sur cette ressource, suppression en fin de parcours.
- [ ] **Compte restauré** : aucun changement persistant laissé sur un compte partagé (`active_workspace_id`, langue, thème, solde).
- [ ] **Isolation parallèle** : ressources temporaires créées en portée privée ou sur un compte/groupe dédié.
- [ ] **Sélecteurs stables + `bench/rules.json`** : aucun compteur dans le nom accessible cliqué ; valeurs vivantes (dates, vues, UUIDs, jetons) déclarées dans `bench/rules.json`.
- [ ] **Parcours court** : 5 à 15 pas ciblés ; `session_close` garanti en `finally` dans les scripts.
- [ ] **0 défaut d'affichage** : `ctb display-check --project <projet>` propre (`exceptions: []`).
- [ ] **Preuve d'idempotence** : 2 à 3 `ctb replay` consécutifs `Conforme` **sans redémarrer l'application**.
