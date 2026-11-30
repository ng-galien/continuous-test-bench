# Configuration d'un projet

Un projet observé par le banc porte ses fichiers dans `<projet>/bench/`. Chaque fichier a un schéma ; une clé inconnue est refusée.

| Fichier | Nommé par | Schéma publié | Version |
|---|---|---|---|
| `bench/contract.json` | — | `bench/schemas/contract.schema.json` | 1, facultative |
| règles | `rules` | `bench/schemas/rules.schema.json` | 1, obligatoire |
| invariants | `invariants` | `bench/schemas/invariants.schema.json` | 1, obligatoire |
| affichage | `display` (facultatif) | `bench/schemas/display.schema.json` | 1, obligatoire |
| comptes | `accounts` (facultatif) | `bench/schemas/accounts.schema.json` | 1, facultative |
| secrets | `secrets` (facultatif) | — | — |
| déclaration d'un produit | `--product` | `bench/schemas/product.schema.json` | selon `bench/src/product-spec.ts` |

Un fichier désigne son schéma par la clé `$schema`, sans effet sur la lecture. Les schémas se produisent depuis le code :
`node bench/bin/config-check.ts --write-schemas`.

## Contrat

Chemins relatifs au dossier du projet, sans en sortir. Les fichiers et dossiers nommés existent : `start.cwd`, `sources[].dir`,
`rules`, `invariants`, `display`, `accounts`. Les gabarits `${NOM}` de `start.env` se limitent aux noms que fournit le banc :
`PGHOST`, `PGPORT`, `PGUSER`, `CTB_PG_PORT`, `OTLP_TRACES_ENDPOINT`.

Ports : le port de `baseUrl` est celui de `start.env.APP_PORT` quand il est donné ; le port de `--inspect=` dans `start.command`
est celui de `coverage.server.address`. Un port n'est employé que par un projet et jamais par le banc (base 5470, MCP 4470,
OTLP 4471, écran 4472, API 4473, ou leurs variables `CTB_*_PORT`).

`traces.protocol`, `traces.propagation` et `coverage.browser.adapter` sont admis et sans effet.

## Secrets

Deux sources, par nom : le fichier JSON que nomme `secrets` (`{"nom": "valeur"}`, hors dépôt) et les variables
d'environnement `CTB_SECRET_<nom>`. Un secret présent aux deux endroits prend la valeur de l'environnement. Un fichier nommé
absent n'apporte aucun secret ; illisible, au JSON invalide ou à valeur non textuelle, il est une faute qui le nomme.

Secrets attendus : les `{{nom}}` du fichier des comptes et des fichiers `.hurl` qu'il nomme (hors captures, `account_token`
et `account_cookie`), et `ciSecrets`. La vérification les liste attendus, présents (avec leur source) et manquants, sans
aucune valeur.

## Commandes

```
node bench/bin/config-check.ts <dossier de projet>… [--product <product.json>] [--json]
```

Vérifie les projets donnés et une déclaration de produit, banc arrêté ou en marche : une ligne par fichier, `conforme`, ou
`fautif : <clé> : <raison>` ; secrets par nom ; collisions de ports entre les projets donnés et avec le banc. Code de sortie
1 sur faute ; `--json` rend le même verdict en JSON.

```
node bench/bin/project-init.ts <dossier> [--name <nom>] [--port <port>]
```

Écrit `bench/contract.json`, `bench/rules.json` et `bench/invariants.json` conformes, avec `$schema` ; un fichier déjà
présent est gardé. Le nom vient du dossier, le port par défaut est 4460.
