import { test, expect } from '@playwright/test';

test('Coach, Estatísticas e Flashcards compartilham o concurso importado', async ({ page }) => {
  test.setTimeout(120_000);
  const id = 'concurso-auditoria';
  await page.addInitScript(contestId => {
    localStorage.setItem('coach_active_flags_v1:' + contestId, JSON.stringify({
      useCoachControlCenter: true, useControlCenterFlagsPanel: true, useControlCenterHealthPanel: true,
      useControlCenterCausalPanel: true, useControlCenterBacktestPanel: true, useControlCenterAutoTunerPanel: true,
      useControlCenterLLMPanel: true,
    }));
  }, id);
  await page.goto('/');
  await page.getByLabel('E-mail', { exact: true }).fill('test@example.com');
  await page.getByLabel('Senha', { exact: true }).fill('123456');
  await page.getByRole('button', { name: 'ENTRAR', exact: true }).click();
  await page.getByRole('dialog', { name: 'Bem-vindo' }).getByRole('button', { name: 'Entrar no Método Arraia' }).click();
  await page.getByRole('alertdialog').getByRole('button', { name: 'Pular' }).click();

  const date = '2025-04-12';
  const contest = {
    name: 'Auditoria dos menus',
    categories: [{ id: 'pt', name: 'Português', tasks: [{ id: 't1', text: 'Crase' }] }],
    simulados: [{ id: 'prova', date, total: 10, correct: 7 }],
    studySessions: [{ id: 'sessao', date, duration: 45, categoryId: 'pt', subject: 'Português' }],
    flashcardDecks: [{ id: 'deck', name: 'Revisão de Português', categoryId: 'pt', cards: [
      { id: 'cartao', front: 'Quando ocorre crase?', back: 'Na fusão de duas vogais.', due: date },
    ] }],
  };
  const contests = { [id]: contest, segundo: {
    name: 'Segundo concurso', categories: contest.categories, simulados: [{ id: 'prova', date, total: 10, correct: 2 }],
  } };
  await page.locator('input[accept=".json"]').setInputFiles({
    name: 'concurso.json', mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify({ activeId: id, contests, hasSeenTour: true })),
  });
  await expect(page.getByText(/Backup restaurado com sucesso/)).toBeVisible();
  const menu = page.getByRole('navigation', { name: 'Menu principal de navegação' });
  await menu.getByRole('link', { name: 'Estatísticas', exact: true }).click();
  await expect(page.getByText('Última nota de 70 pontos')).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Evolução do Foco' })).toBeVisible();
  await menu.getByRole('link', { name: 'Coach IA', exact: true }).click();
  const mode = page.getByRole('group', { name: 'Modo de visualização' });
  for (const label of ['Pendências', 'Planner']) {
    const button = mode.getByRole('button', { name: label });
    await button.click();
    await expect(button).toHaveAttribute('aria-pressed', 'true');
  }
  await page.getByRole('tab', { name: /Raio-X Técnico/ }).click();
  await expect(page.locator('#coach-panel-analytics')).toBeVisible();
  await page.getByRole('tab', { name: /Central de Controle/ }).click();
  await expect(page.getByRole('heading', { name: 'Central de Controle do Coach' })).toBeVisible();
  const sections = page.getByRole('navigation', { name: 'Seções da Central de Controle do Coach' });
  for (const label of ['Saúde e Estabilidade', 'Impacto Causal', 'Painel Científico', 'Testes Históricos',
    'Otimizador Automático', 'Explicação por IA', 'Recursos do Motor']) {
    const button = sections.getByRole('button', { name: new RegExp(label) });
    await button.click();
    await expect(button).toHaveAttribute('aria-current', 'page');
  }
  await page.getByRole('tab', { name: /Plano de Estudos/ }).click();
  await page.getByRole('button', { name: 'Revisar agora', exact: true }).click();
  await expect(page).toHaveURL(/\/flashcards$/);
  const review = page.getByLabel('Estudar flashcards');
  await expect(review.getByText('Quando ocorre crase?', { exact: true })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(review).toBeHidden();
  await menu.getByRole('link', { name: 'Estatísticas', exact: true }).click();
  await expect(page.getByText('Última nota de 70 pontos')).toBeVisible();
  await menu.getByRole('button', { name: /Painel Ativo/ }).click();
  await page.getByRole('button', { name: 'Segundo concurso', exact: true }).click();
  await expect(page.getByText('Última nota de 20 pontos')).toBeVisible();
  await expect(page.getByText('Última nota de 70 pontos')).toHaveCount(0);
  await menu.getByRole('link', { name: 'Coach IA', exact: true }).click();
  await expect(page.getByRole('tab', { name: /Plano de Estudos/ })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Revisar agora', exact: true })).toHaveCount(0);
});
