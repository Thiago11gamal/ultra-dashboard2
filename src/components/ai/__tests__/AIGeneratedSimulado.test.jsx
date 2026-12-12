import React from 'react';
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { useAppStore } from '../../../store/useAppStore';
import AIGeneratedSimulado from '../AIGeneratedSimulado';

const initialState = useAppStore.getState();
const contestId = initialState.appState.activeId;
const draftKey = `ai_simulado_draft:${contestId}`;

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  useAppStore.setState(initialState, true);
  localStorage.removeItem(draftKey);
});

it('conta apenas os segundos restantes ao finalizar uma prova após a suspensão da aba', async () => {
  vi.useFakeTimers();
  const questions = ['q1', 'q2'].map(id => ({
    id,
    enunciado: `Questão ${id}`,
    alternativas: [{ letra: 'A', texto: 'Primeira' }, { letra: 'B', texto: 'Segunda' }],
    alternativa_correta: 'A',
  }));
  localStorage.setItem(draftKey, JSON.stringify({
    form: { materia: 'Direito', assunto: 'Recursos' },
    questions,
    answers: { q1: 'A' },
    currentIndex: 1,
    totalAllowedTime: 180,
    timeLeft: 5,
    timePerQuestion: { q1: 120, q2: 55 },
    savedAt: Date.now(),
  }));

  render(<AIGeneratedSimulado />);
  await act(async () => { vi.advanceTimersByTime(0); });
  expect(screen.getByText('Questão q2')).toBeTruthy();

  vi.setSystemTime(Date.now() + 60 * 60 * 1000);
  await act(async () => { vi.advanceTimersByTime(1000); });

  expect(screen.getByText('3m 00s')).toBeTruthy();
  const contest = useAppStore.getState().appState.contests[contestId];
  expect(contest.simulados.at(-1).timeSpent).toBe(180);
  const row = contest.simuladoRows.at(-1);
  expect(row.timeSpent).toBe(180);
  expect(row.questionTelemetry.map(q => q.timeSec)).toEqual([120, 60]);
});
