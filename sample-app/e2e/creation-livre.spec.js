const { test, expect } = require('@playwright/test');

test('créer un livre par le formulaire et le retrouver dans son étagère', async ({ page }) => {
  const shelf = `etagere-${Math.random().toString(16).slice(2, 10)}`;

  await page.goto(`/shelves/${shelf}`);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText(`Étagère ${shelf}`);
  await expect(page.getByRole('status')).toHaveText('Aucun livre');

  await page.getByRole('link', { name: 'Ajouter un livre' }).click();
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Nouveau livre');

  await page.getByRole('button', { name: 'Enregistrer' }).click();
  await expect(page.getByRole('alert').getByRole('listitem')).toHaveText(['Le titre est obligatoire.', "L'auteur est obligatoire."]);

  await page.getByLabel('Titre', { exact: true }).fill('Le Petit Prince');
  await page.getByLabel('Auteur', { exact: true }).fill('Antoine de Saint-Exupéry');
  await expect(page.getByLabel('ISBN', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Enregistrer' }).click();

  await expect(page).toHaveURL(/\/books\/\d+$/);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Le Petit Prince');
  await expect(page.locator('dt')).toHaveText(['Titre', 'Auteur', 'ISBN']);
  await expect(page.locator('dd')).toHaveText(['Le Petit Prince', 'Antoine de Saint-Exupéry', '—']);
  await expect(page.locator('#consulted')).toHaveText(/^Consulté le \d{2}\/\d{2}\/\d{4} \d{2}:\d{2}:\d{2}$/);

  await page.getByRole('link', { name: "Retour à l'étagère" }).click();
  await expect(page.getByRole('status')).toHaveText('1 livre(s)');
  await expect(page.getByRole('columnheader')).toHaveText(['Titre', 'Écrit par']);
  await expect(page.getByRole('row').nth(1)).toHaveText('Le Petit PrinceAntoine de Saint-Exupéry');
});
