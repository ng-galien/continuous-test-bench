# Journal des versions

Ce journal suit le format [Keep a Changelog](https://keepachangelog.com/fr/1.1.0/) ; les numéros de version suivent [Semantic Versioning](https://semver.org/lang/fr/).

## Non publié

### Ajouté

- Paquet construit : `npm run build` produit `dist/` en JavaScript avec ses ressources (migrations SQL, page de l'écran, schémas, rôles) ; le binaire `ctb` du paquet est `dist/bin/ctb.js`.
- Liste exacte des fichiers du paquet contrôlée par `npm run package:files` contre `scripts/package-files.txt`.
- Porte du code du banc (typage, tests du banc fichier par fichier, règles d'architecture, construction, fichiers du paquet) : `node scripts/gate.ts` en local, workflow « Code du banc » en CI.
- Version de Node fixée par `.nvmrc` ; suivi des mises à jour des dépendances npm et des actions.
- Image de conteneur (`Dockerfile`) et composition (`compose.yaml`).
- Notices d'installation et d'exploitation dans `docs/`.

### Modifié

- Le workflow des parcours des produits d'exemple s'appelle « Parcours des produits d'exemple » (`.github/workflows/parcours-produits-exemple.yml`).

## 0.1.0 — 2026-11-30

État du banc avant sa première version publiée : parcours enregistrés en session par des agents, rejoués à chaque changement de code sur une instance vivante ; serveur MCP, écran de suivi, propositions et validation humaine, retours d'expérience, couverture du code, projets, produits et unités fonctionnelles, baselines rejouées en CI.
