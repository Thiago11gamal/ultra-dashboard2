import { describe, it, expect } from 'vitest';
import { createStore } from 'zustand/vanilla';
import { immer } from 'zustand/middleware/immer';
import { saveAISession } from '../saveAISession';

const group = (subject) => ({
  form: { materia: subject, assunto: 'Geral' }, correct: 1, total: 2, seconds: 20,
});
const storeForTest = () => createStore(immer(() => ({
  appState: { activeId: 'other', contests: { original: {}, other: {} }, version: 0 },
})));

describe('conclusão de simulado de IA', () => {
  it('grava todas as matérias e um único resumo no concurso de origem', () => {
    const store = storeForTest();
    const summary = { id: 'mix', batchId: 'batch', correct: 2, total: 4 };
    saveAISession(store, 'original', 'batch', [group('A'), group('B')], summary);
    const { contests, version } = store.getState().appState;
    expect(contests.original.simuladoRows.map(row => row.batchId)).toEqual(['batch', 'batch']);
    expect(contests.original.simulados).toEqual([summary]);
    expect(contests.other).toEqual({});
    expect(version).toBe(1);
  });

  it('permite repetir a gravação após falha sem deixar questões parciais', () => {
    const store = storeForTest();
    const previous = store.getState();
    expect(() => saveAISession(store, 'original', 'batch', [group('A'), { ...group('B'), form: null }], {})).toThrow();
    expect(store.getState()).toBe(previous);
    expect(() => saveAISession(store, 'removido', 'batch', [group('A')])).toThrow();
    saveAISession(store, 'original', 'batch', [group('A')]);
    expect(store.getState().appState.contests.original.simuladoRows).toHaveLength(1);
  });
});
