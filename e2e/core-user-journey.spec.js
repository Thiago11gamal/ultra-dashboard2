import { test, expect } from '@playwright/test';

test.describe('Core User Journey', () => {
  test('Dashboard loads correctly and navigation works', async ({ page }) => {
    await page.goto('/');
    await page.getByLabel('E-mail', { exact: true }).fill('test@example.com');
    await page.getByLabel('Senha', { exact: true }).fill('123456');
    await page.getByRole('button', { name: 'ENTRAR', exact: true }).click();
    await page.getByRole('dialog', { name: 'Bem-vindo' })
      .getByRole('button', { name: 'Entrar no Método Arraia' }).click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'Pular' }).click();

    const menu = page.getByRole('navigation', { name: 'Menu principal de navegação' });
    await expect(menu.getByRole('button', { name: 'Configurações' })).toBeVisible();
    await menu.getByRole('link', { name: 'Flashcards', exact: true }).click();
    await expect(page).toHaveURL(/\/flashcards$/);
    await expect(page.getByRole('heading', { name: 'Flashcards', level: 1 })).toBeVisible();
  });
});
