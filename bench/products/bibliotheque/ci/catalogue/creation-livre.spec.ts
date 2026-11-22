// Généré par le banc. Ne pas modifier à la main.

import { test } from '@playwright/test';
import { browserOptions, browserProjection } from '../_browser.ts';

test.use(browserOptions);

test("creation-livre", async ({ page, browser }) => {
  test.setTimeout(60000);
  const runner = await browserProjection(page, browser, {"variables":{"shelf":{"kind":"unique","prefix":"etagere"}},"rules":[{"name":"date-heure","pattern":"\\d{2}/\\d{2}/\\d{4} \\d{2}:\\d{2}:\\d{2}","measures":["aria","text","body"]},{"name":"identifiant-livre","pattern":"(?<=/books/)\\d+","measures":["aria","text","network","url","body"]}]});
  await runner.step(1, () => page.goto("http://127.0.0.1:4460" + runner.value("/shelves/${shelf}")),
    {
      "url": "http://127.0.0.1:4460/shelves/${shelf}",
      "aria": [
        "- main:",
        "  - heading \"Étagère ${shelf}\" [level=1]",
        "  - navigation:",
        "    - link \"Ajouter un livre\":",
        "      - /url: /shelves/${shelf}/new",
        "    - link \"Livres prêtés\":",
        "      - /url: /shelves/${shelf}/loans",
        "    - link \"Étiquettes\":",
        "      - /url: /shelves/${shelf}/tags",
        "  - search:",
        "    - text: Rechercher un titre ou un auteur",
        "    - searchbox \"Rechercher un titre ou un auteur\"",
        "    - button \"Rechercher\"",
        "  - status: Aucun livre",
        "  - button \"Remplir avec des exemples\""
      ],
      "text": [
        "Étagère ${shelf}",
        "Ajouter un livre Livres prêtés Étiquettes",
        "Rechercher un titre ou un auteur",
        "Rechercher",
        "Aucun livre",
        "Remplir avec des exemples"
      ],
      "network": [
        "GET /api/shelves/${shelf}/books → 200",
        "GET /shelves/${shelf} → 200",
        "GET /static/shelf/list.js → 200",
        "GET /static/shelf/shelf.css → 200",
        "GET /static/style.css → 200"
      ]
    });
  await runner.step(2, () => page.getByRole("link", { name: runner.value("Ajouter un livre"), exact: true }).click(),
    {
      "url": "http://127.0.0.1:4460/shelves/${shelf}/new",
      "aria": [
        "- main:",
        "  - heading \"Nouveau livre\" [level=1]",
        "  - text: Titre",
        "  - textbox \"Titre\"",
        "  - text: Auteur",
        "  - textbox \"Auteur\"",
        "  - text: ISBN",
        "  - textbox \"ISBN\"",
        "  - alert",
        "  - button \"Enregistrer\"",
        "  - paragraph:",
        "    - link \"Retour à l'étagère\":",
        "      - /url: /shelves/${shelf}"
      ],
      "text": [
        "Nouveau livre",
        "Titre",
        "Auteur",
        "ISBN",
        "Enregistrer",
        "Retour à l'étagère"
      ],
      "network": [
        "GET /shelves/${shelf}/new → 200",
        "GET /static/books/form.js → 200",
        "GET /static/shelf/shelf.css → 200",
        "GET /static/style.css → 200"
      ]
    });
  await runner.step(3, () => page.getByRole("button", { name: runner.value("Enregistrer"), exact: true }).click(),
    {
      "url": "http://127.0.0.1:4460/shelves/${shelf}/new",
      "aria": [
        "- main:",
        "  - heading \"Nouveau livre\" [level=1]",
        "  - text: Titre",
        "  - textbox \"Titre\"",
        "  - text: Auteur",
        "  - textbox \"Auteur\"",
        "  - text: ISBN",
        "  - textbox \"ISBN\"",
        "  - alert:",
        "    - listitem: Le titre est obligatoire.",
        "    - listitem: L'auteur est obligatoire.",
        "  - button \"Enregistrer\"",
        "  - paragraph:",
        "    - link \"Retour à l'étagère\":",
        "      - /url: /shelves/${shelf}"
      ],
      "text": [
        "Nouveau livre",
        "Titre",
        "Auteur",
        "ISBN",
        "Le titre est obligatoire.",
        "L'auteur est obligatoire.",
        "Enregistrer",
        "Retour à l'étagère"
      ],
      "network": [
        "POST /api/shelves/${shelf}/books → 422"
      ]
    });
  await runner.step(4, () => page.getByLabel(runner.value("Titre"), { exact: true }).fill(runner.value("Le Petit Prince")),
    {
      "url": "http://127.0.0.1:4460/shelves/${shelf}/new",
      "aria": [
        "- main:",
        "  - heading \"Nouveau livre\" [level=1]",
        "  - text: Titre",
        "  - textbox \"Titre\": Le Petit Prince",
        "  - text: Auteur",
        "  - textbox \"Auteur\"",
        "  - text: ISBN",
        "  - textbox \"ISBN\"",
        "  - alert:",
        "    - listitem: Le titre est obligatoire.",
        "    - listitem: L'auteur est obligatoire.",
        "  - button \"Enregistrer\"",
        "  - paragraph:",
        "    - link \"Retour à l'étagère\":",
        "      - /url: /shelves/${shelf}"
      ],
      "text": [
        "Nouveau livre",
        "Titre",
        "Auteur",
        "ISBN",
        "Le titre est obligatoire.",
        "L'auteur est obligatoire.",
        "Enregistrer",
        "Retour à l'étagère"
      ],
      "network": []
    });
  await runner.step(5, () => page.getByLabel(runner.value("Auteur"), { exact: true }).fill(runner.value("Antoine de Saint-Exupéry")),
    {
      "url": "http://127.0.0.1:4460/shelves/${shelf}/new",
      "aria": [
        "- main:",
        "  - heading \"Nouveau livre\" [level=1]",
        "  - text: Titre",
        "  - textbox \"Titre\": Le Petit Prince",
        "  - text: Auteur",
        "  - textbox \"Auteur\": Antoine de Saint-Exupéry",
        "  - text: ISBN",
        "  - textbox \"ISBN\"",
        "  - alert:",
        "    - listitem: Le titre est obligatoire.",
        "    - listitem: L'auteur est obligatoire.",
        "  - button \"Enregistrer\"",
        "  - paragraph:",
        "    - link \"Retour à l'étagère\":",
        "      - /url: /shelves/${shelf}"
      ],
      "text": [
        "Nouveau livre",
        "Titre",
        "Auteur",
        "ISBN",
        "Le titre est obligatoire.",
        "L'auteur est obligatoire.",
        "Enregistrer",
        "Retour à l'étagère"
      ],
      "network": []
    });
  await runner.step(6, () => page.getByRole("button", { name: runner.value("Enregistrer"), exact: true }).click(),
    {
      "url": "http://127.0.0.1:4460/books/⟨identifiant-livre⟩",
      "aria": [
        "- main:",
        "  - article:",
        "    - heading \"Le Petit Prince\" [level=1]",
        "    - term: Titre",
        "    - definition: Le Petit Prince",
        "    - term: Auteur",
        "    - definition: Antoine de Saint-Exupéry",
        "    - term: ISBN",
        "    - definition: —",
        "  - paragraph:",
        "    - link \"Retour à l'étagère\":",
        "      - /url: /shelves/${shelf}",
        "  - region \"Prêt\":",
        "    - heading \"Prêt\" [level=2]",
        "    - paragraph: Disponible",
        "    - text: Nom de l'emprunteur",
        "    - textbox \"Nom de l'emprunteur\"",
        "    - alert",
        "    - button \"Marquer prêté\"",
        "  - paragraph: Consulté le ⟨date-heure⟩",
        "  - navigation:",
        "    - link \"Modifier\":",
        "      - /url: /books/⟨identifiant-livre⟩/edit",
        "  - button \"Supprimer\"",
        "  - region \"Notes de lecture\":",
        "    - heading \"Notes de lecture\" [level=2]",
        "    - text: Nouvelle note",
        "    - textbox \"Nouvelle note\"",
        "    - alert",
        "    - button \"Ajouter la note\"",
        "    - list \"Notes du livre\"",
        "    - paragraph: Aucune note.",
        "  - region \"Étiquettes\":",
        "    - heading \"Étiquettes\" [level=2]",
        "    - list \"Étiquettes du livre\"",
        "    - paragraph: Aucune étiquette.",
        "    - text: Nouvelle étiquette",
        "    - textbox \"Nouvelle étiquette\"",
        "    - alert",
        "    - button \"Ajouter l'étiquette\""
      ],
      "text": [
        "Le Petit Prince",
        "Titre",
        "Le Petit Prince",
        "Auteur",
        "Antoine de Saint-Exupéry",
        "ISBN",
        "—",
        "Retour à l'étagère",
        "Prêt",
        "Disponible",
        "Nom de l'emprunteur",
        "Marquer prêté",
        "Consulté le ⟨date-heure⟩",
        "Modifier",
        "Supprimer",
        "Notes de lecture",
        "Nouvelle note",
        "Ajouter la note",
        "Aucune note.",
        "Étiquettes",
        "Aucune étiquette.",
        "Nouvelle étiquette",
        "Ajouter l'étiquette"
      ],
      "network": [
        "GET /api/books/⟨identifiant-livre⟩ → 200",
        "GET /api/books/⟨identifiant-livre⟩/loan → 200",
        "GET /api/books/⟨identifiant-livre⟩/notes → 200",
        "GET /api/books/⟨identifiant-livre⟩/tags → 200",
        "GET /books/⟨identifiant-livre⟩ → 200",
        "GET /static/book-edit/delete.js → 200",
        "GET /static/books/detail.js → 200",
        "GET /static/loans/loan-status.js → 200",
        "GET /static/notes/notes.js → 200",
        "GET /static/shelf/shelf.css → 200",
        "GET /static/style.css → 200",
        "GET /static/tags/tags.js → 200",
        "POST /api/shelves/${shelf}/books → 201"
      ]
    });
  await runner.step(7, () => page.getByRole("link", { name: runner.value("Retour à l'étagère"), exact: true }).click(),
    {
      "url": "http://127.0.0.1:4460/shelves/${shelf}",
      "aria": [
        "- main:",
        "  - heading \"Étagère ${shelf}\" [level=1]",
        "  - navigation:",
        "    - link \"Ajouter un livre\":",
        "      - /url: /shelves/${shelf}/new",
        "    - link \"Livres prêtés\":",
        "      - /url: /shelves/${shelf}/loans",
        "    - link \"Étiquettes\":",
        "      - /url: /shelves/${shelf}/tags",
        "  - search:",
        "    - text: Rechercher un titre ou un auteur",
        "    - searchbox \"Rechercher un titre ou un auteur\"",
        "    - button \"Rechercher\"",
        "  - status: 1 livre(s)",
        "  - table:",
        "    - rowgroup:",
        "      - row \"Titre ▲ Écrit par\":",
        "        - columnheader \"Titre ▲\":",
        "          - button \"Titre\"",
        "          - text: ▲",
        "        - columnheader \"Écrit par\":",
        "          - button \"Écrit par\"",
        "    - rowgroup:",
        "      - row \"Le Petit Prince Antoine de Saint-Exupéry\":",
        "        - cell \"Le Petit Prince\":",
        "          - link \"Le Petit Prince\":",
        "            - /url: /books/⟨identifiant-livre⟩",
        "        - cell \"Antoine de Saint-Exupéry\""
      ],
      "text": [
        "Étagère ${shelf}",
        "Ajouter un livre Livres prêtés Étiquettes",
        "Rechercher un titre ou un auteur",
        "Rechercher",
        "1 livre(s)",
        "Titre▲\tÉcrit par",
        "Le Petit Prince\tAntoine de Saint-Exupéry"
      ],
      "network": [
        "GET /api/shelves/${shelf}/books → 200",
        "GET /shelves/${shelf} → 200",
        "GET /static/shelf/list.js → 200",
        "GET /static/shelf/shelf.css → 200",
        "GET /static/style.css → 200"
      ]
    });
});
