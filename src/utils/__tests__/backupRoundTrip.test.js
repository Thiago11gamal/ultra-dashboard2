import { describe, expect, it, vi } from 'vitest';
import { exportData, INITIAL_DATA } from '../../data/initialData.js';
import { parseImportedData } from '../backupManager.js';

describe('restauração de painéis com nome padrão', () => {
  it.each([
    ['flashcardDecks', [{ id: 'baralho', cards: [] }]],
    ['studyNotes', { resumo: { id: 'resumo', title: 'Revisão' } }],
    ['agenda', [{ id: 'bloco', title: 'Revisar' }]],
    ['studyLogs', { registro: { id: 'registro', minutes: 10 } }],
    ['historicalCutoffs', [0]],
    ['coachPlanner', { mon: [{ id: 'atividade' }], tue: [] }],
  ])('preserva %s local ao importar backups completos e parciais', (key, entries) => {
    const local = { ...INITIAL_DATA, [key]: entries };
    const state = { activeId: 'default', contests: { default: local } };
    const imported = { categories: [], contestName: 'Importado' };
    const backups = [imported, { activeId: 'novo', contests: { novo: imported } }];

    for (const backup of backups) {
      const { data } = parseImportedData(JSON.stringify(backup), state);
      expect(data.contests.default).toEqual(local);
      expect(data.contests[data.activeId].contestName).toBe('Importado');
    }
  });

  it('reutiliza o painel inicial vazio em uma importação parcial', () => {
    const state = { activeId: 'default', contests: { default: INITIAL_DATA } };
    const { data } = parseImportedData(JSON.stringify({ categories: [] }), state);
    expect(Object.keys(data.contests)).toEqual(['default']);
    expect(data.activeId).toBe('default');
  });
});

it('exporta os registros compartilhados de cada painel e ignora referências circulares', async () => {
  const deck = { id: 'baralho', cards: [{ front: 'Pergunta', back: 'Resposta' }] };
  const first = { flashcardDecks: [deck] };
  first.self = first;
  const state = { activeId: 'a', contests: { a: first, b: { flashcardDecks: [deck] } } };
  const capture = vi.fn(() => 'blob:backup');
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
  vi.stubGlobal('URL', { createObjectURL: capture, revokeObjectURL: vi.fn() });
  vi.useFakeTimers();
  try {
    expect(exportData(state)).toBe(true);
    const text = await capture.mock.calls[0][0].text();
    const { data } = parseImportedData(text, {});
    expect(data.contests.a.flashcardDecks).toEqual([deck]);
    expect(data.contests.b.flashcardDecks).toEqual([deck]);
    expect(data.contests.a).not.toHaveProperty('self');
  } finally {
    vi.runOnlyPendingTimers();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  }
});
