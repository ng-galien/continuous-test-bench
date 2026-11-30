# Installation du banc

## Prérequis

| Outil | Version | Emploi |
|---|---|---|
| Node.js | 24 ou plus (`.nvmrc` : 24) | banc, écran, commande `ctb` |
| PostgreSQL | `initdb`, `pg_ctl`, `postgres`, `psql`, `createdb` | base du banc, grappe gérée par le banc dans son dossier d'état |
| Chromium de Playwright | celui de la version de `playwright` du paquet | sessions et rejeux de navigateur |
| Hurl | 8 | `ctb hurl --run`, CI des parcours HTTP (facultatif) |
| git | — | changements de code des projets observés |

Le répertoire des binaires PostgreSQL se règle par `CTB_PG_BIN` ou la clé `database.bin` (voir [exploitation](exploitation.md)).

`ctb doctor` liste les prérequis présents et absents, la configuration lue, le dossier d'état et les ports libres.

## Depuis le checkout

```sh
git clone --recurse-submodules <dépôt> continuous-test-bench
cd continuous-test-bench
npm ci
npx playwright install chromium
npm run build
node dist/bin/ctb.js --version
node dist/bin/ctb.js doctor
```

Le code source s'exécute aussi sans construction : `node bench/bin/ctb.ts <commande>` (ou `npm run ctb -- <commande>`).
Dans un checkout, le dossier d'état par défaut est la racine du checkout (`.data`, `.run`, `test-results`).

## Depuis l'archive du paquet

```sh
# dans le checkout : construit dist/ puis produit continuous-test-bench-<version>.tgz
npm pack

# dans le dossier d'installation
npm install /chemin/continuous-test-bench-<version>.tgz
npx playwright install chromium
npx ctb help
npx ctb doctor
```

Hors d'un checkout, le dossier d'état par défaut est `$XDG_STATE_HOME/continuous-test-bench`, sinon
`~/.local/state/continuous-test-bench` ; `CTB_STATE_DIR` le change.

Limite actuelle : installé depuis l'archive, `ctb` lit encore ses migrations et la page de l'écran sous `bench/` à la racine
du paquet, qui n'en contient que `dist/`. `ctb help`, `ctb config` et `ctb doctor` répondent ; `ctb --version`,
`ctb up` et `ctb screen` échouent tant que ces chemins ne sont pas lus depuis `dist/`.

## Image de conteneur

```sh
docker compose build
docker compose up -d
docker compose exec bench ctb status
```

L'image (`Dockerfile`) contient Node 24, PostgreSQL 17, Hurl 8, git, Chromium de Playwright et le paquet installé
globalement. Le banc y tourne sous l'utilisateur `node`, son dossier d'état est le volume `/var/lib/ctb`, et le conteneur
lance `ctb up` puis suit le journal du banc ; `docker compose stop` l'arrête par `ctb down`.

Dans ce passage, le banc en conteneur n'est joignable que de l'intérieur du conteneur (`docker compose exec bench …`) :
il écoute sur la boucle locale et la composition ne publie aucun port. L'accès depuis l'hôte attend la décision sur un banc
joignable hors de la machine. La limite de l'archive ci-dessus vaut aussi pour l'image.
