// Généré par le banc. Ne pas modifier à la main.

import { test } from '@playwright/test';
import { browserOptions, browserProjection } from '../_browser.ts';

test.use(browserOptions);

test("notes-compte@navigateur", async ({ page, browser }) => {
  test.setTimeout(60000);
  const runner = await browserProjection(page, browser, {"variables":{"carnet":{"kind":"unique","prefix":"carnet"}},"rules":[]});
  await runner.login(async (page) => {
    await page.goto("http://127.0.0.1:4461" + runner.secret("/connexion"));
    await page.getByLabel(runner.secret("Identifiant"), { exact: true }).fill(runner.secret("alice"));
    await page.getByLabel(runner.secret("Mot de passe"), { exact: true }).fill(runner.secret("{{alice_password}}"));
    await page.getByRole("button", { name: runner.secret("Se connecter"), exact: true }).click();
  });
  await runner.step(1, () => page.goto("http://127.0.0.1:4461" + runner.value("/compte")),
    {
      "url": "http://127.0.0.1:4461/compte",
      "aria": [
        "- main:",
        "  - heading \"Compte\" [level=1]",
        "  - term: Identifiant",
        "  - definition: alice",
        "  - term: Rôle",
        "  - definition: administrateur"
      ],
      "text": [
        "Compte",
        "Identifiant",
        "alice",
        "Rôle",
        "administrateur"
      ],
      "network": [
        "GET /compte → 200",
        "GET /static/notes.css → 200"
      ]
    });
  await runner.step(2, () => page.goto("http://127.0.0.1:4461" + runner.value("/carnets/${carnet}")),
    {
      "url": "http://127.0.0.1:4461/carnets/${carnet}",
      "aria": [
        "- heading \"Carnet ${carnet}\" [level=1]",
        "- text: Note",
        "- textbox \"Note\"",
        "- button \"Ajouter\"",
        "- list \"Notes\""
      ],
      "text": [
        "Carnet ${carnet}",
        "Note  Ajouter"
      ],
      "network": [
        "GET /carnets/${carnet} → 200",
        "GET /static/notes.css → 200"
      ]
    });
  await runner.step(3, () => page.getByLabel(runner.value("Note"), { exact: true }).fill(runner.value("Écrite connecté")),
    {
      "url": "http://127.0.0.1:4461/carnets/${carnet}",
      "aria": [
        "- heading \"Carnet ${carnet}\" [level=1]",
        "- text: Note",
        "- textbox \"Note\": Écrite connecté",
        "- button \"Ajouter\"",
        "- list \"Notes\""
      ],
      "text": [
        "Carnet ${carnet}",
        "Note  Ajouter"
      ],
      "network": []
    });
  await runner.step(4, () => page.getByRole("button", { name: runner.value("Ajouter"), exact: true }).click(),
    {
      "url": "http://127.0.0.1:4461/carnets/${carnet}",
      "aria": [
        "- heading \"Carnet ${carnet}\" [level=1]",
        "- text: Note",
        "- textbox \"Note\"",
        "- button \"Ajouter\"",
        "- list \"Notes\":",
        "  - listitem: Écrite connecté"
      ],
      "text": [
        "Carnet ${carnet}",
        "Note  Ajouter",
        "Écrite connecté"
      ],
      "network": [
        "GET /carnets/${carnet} → 200",
        "GET /static/notes.css → 200",
        "POST /carnets/${carnet} → 303"
      ]
    });
});
