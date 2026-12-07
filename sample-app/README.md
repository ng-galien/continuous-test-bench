# Application de test : une fonctionnalité par dossier

Gestion d'étagères de livres servie sur `http://127.0.0.1:4460`. Chaque fonctionnalité a un nom (`shelf`, `books`, …)
et deux dossiers à elle :

| Dossier | Contenu | Côté |
| --- | --- | --- |
| `features/<nom>/` | `routes.js` (routes, liens, scripts ajoutés aux pages des autres), `schema.sql`, modules serveur | serveur |
| `public/<nom>/` | scripts de page (`*.js`) et feuilles de style (`*.css`), servis sous `/static/<nom>/` | navigateur |

Une fonctionnalité n'écrit que dans ses deux dossiers. Le socle n'est modifié par personne : `server.js` (santé,
fichiers statiques, aiguillage), `lib/` (`http.js`, `page.js`, `features.js`), `db.js`, `schema.sql` (table `book`),
`public/style.css`. Le contrat du banc (`bench/`) ne change pas.

Le socle relit `features/` à chaque requête : un dossier nouveau est chargé sans redémarrage, et le serveur redémarre
seul dès qu'un `routes.js` déjà chargé change.

## Routes : `features/<nom>/routes.js`

```js
const { pool } = require('../../db');
const { escapeHtml, sendJson, readJson } = require('../../lib/http');
const { nav, render } = require('../../lib/page');

module.exports = {
  routes: {
    'GET /loans': ({ res }) => render(res, {
      name: 'loans',                    // nom de la page, cible des scripts ajoutés par d'autres
      title: 'Livres prêtés',
      body: `<h1>Livres prêtés</h1>\n<table id="loans"></table>`,
      script: '/static/loans/loans.js',
    }),
    'POST /api/books/:id/loan': async ({ req, res, params }) => sendJson(res, 201, await lend(params.id, await readJson(req))),
  },
  links: [{ slot: 'shelf', label: 'Livres prêtés', href: () => '/loans' }],
  scripts: [{ page: 'book', src: 'loan-status.js' }],
};
```

- Clé d'une route : `MÉTHODE /chemin`, `:nom` capture un segment décodé dans `params`. Le gestionnaire reçoit
  `{ req, res, params, url }`. Un segment littéral passe avant un paramètre (`/shelves/new` avant `/shelves/:shelf`).
- Deux fonctionnalités qui déclarent la même route : le serveur refuse de démarrer (ou répond 500 si la seconde
  arrive en marche) et nomme les deux dans son journal.

## Scripts et styles : `public/<nom>/`

- Un script de page est servi à `/static/<nom>/<fichier>.js` ; la page le désigne par `script`.
- `scripts: [{ page, src }]` ajoute un script de `public/<nom>/` à la page `page` d'une autre fonctionnalité, sans
  toucher à son fichier. Pages existantes : `shelf` (étagère), `book-new` (formulaire), `book` (fiche du livre).
- Toute feuille `public/<nom>/*.css` est chargée sur toutes les pages, après `public/style.css`. Préfixer ses sélecteurs
  par un identifiant ou une classe de la fonctionnalité.

## Liens vers sa page

Une page expose des emplacements de liens par `nav('<emplacement>', params)` ; une fonctionnalité y ajoute les siens par
`links: [{ slot, label, href(params) }]`. Un emplacement sans lien ne rend rien. Emplacements existants :

| Emplacement | Page | `params` |
| --- | --- | --- |
| `shelf` | étagère `/shelves/:shelf`, en tête de page (porte « Ajouter un livre » de `books`) | `{ shelf }` |
| `book` | fiche `/books/:id`, sous la date de consultation | `{ id }` |

Une fonctionnalité qui crée une page peut y ouvrir ses propres emplacements de la même façon.

## Schéma : `features/<nom>/schema.sql`

Appliqué au démarrage, puis à la première requête qui suit un changement du fichier, après `schema.sql` du socle, fonctionnalités par ordre alphabétique.
Il ne dépend que du socle et se rejoue sans erreur sur une base qui l'a déjà : `create table if not exists`,
`alter table book add column if not exists`. Les données ne sont jamais remises à zéro.
