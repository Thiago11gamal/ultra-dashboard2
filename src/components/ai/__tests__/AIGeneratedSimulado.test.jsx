import React from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { useAppStore } from '../../../store/useAppStore';
import { generateAIQuestions } from '../../../services/aiQuestionService';
import AIGeneratedSimulado from '../AIGeneratedSimulado';

vi.mock('../../../services/aiQuestionService', () => ({ generateAIQuestions: vi.fn() }));

const initialState = useAppStore.getState();
const contestId = initialState.appState.activeId;
const draftKey = `ai_simulado_draft:${contestId}`;

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.clearAllMocks();
  useAppStore.setState(initialState, true);
  localStorage.removeItem(draftKey);
});

function setupExam(settings) {
  const { appState } = initialState;
  const contest = { ...appState.contests[contestId], ...settings };
  useAppStore.setState({
    appState: { ...appState, contests: { ...appState.contests, [contestId]: contest } },
  });
  const view = render(<AIGeneratedSimulado />);
  fireEvent.click(screen.getByRole('button', { name: /modo prova completa/i }));
  return view;
}

function makeQuestions(count) {
  return Array.from({ length: count }, (_, i) => ({
    id: `q${i + 1}`,
    enunciado: `Questão ${i + 1}`,
    alternativas: [{ letra: 'A', texto: 'Primeira' }, { letra: 'B', texto: 'Segunda' }],
    alternativa_correta: 'A',
  }));
}

it('usa pesos manuais por id e por nome e preenche as cotas restantes sem incluir P0', async () => {
  const questions = makeQuestions(10);
  questions[9].materia = 'História';
  questions[8].materia = 'Química';
  generateAIQuestions.mockResolvedValueOnce(questions);
  const { unmount } = setupExam({
    categories: [
      { id: 'h', name: 'História', weight: 20 },
      { id: 'm', name: 'Matemática', weight: 10 },
      { id: 'q', name: 'Química', weight: 50 },
      { id: 'p', name: 'Português', weight: 15 },
    ],
    mcEqualWeights: false,
    mcWeights: { h: '0,2', Matemática: 0.8, q: 0, Português: '0' },
  });
  await screen.findByText('Questão 1');
  const [payload] = generateAIQuestions.mock.calls[0];
  expect(payload.quantidade).toBe(10);
  expect(payload.assunto).toMatch(/Matemática .*Questões: 8/);
  expect(payload.assunto).toMatch(/História .*Questões: 2/);
  expect(payload.assunto).not.toMatch(/Química|Português/);
  unmount();
  const draft = JSON.parse(localStorage.getItem(draftKey));
  expect(draft.questions.map(q => q.realCategoryId)).toEqual([...Array(7).fill('m'), 'h', 'h']);
  expect(draft.questions.at(-1).id).toBe('q10');
});

it('preserva os pesos do edital e aplica o padrão 10 apenas quando o peso está ausente', async () => {
  generateAIQuestions.mockResolvedValueOnce(makeQuestions(10));
  const { unmount } = setupExam({
    categories: [
      { id: 'h', name: 'História', weight: 0 },
      { id: 'm', name: 'Matemática', weight: 15 },
      { id: 'q', name: 'Química' },
    ],
    mcEqualWeights: true,
    mcWeights: { h: 1, m: 1, q: 1 },
  });
  await screen.findByText('Questão 1');
  unmount();
  const draft = JSON.parse(localStorage.getItem(draftKey));
  expect(draft.form.targets.map(t => [t.catId, t.share])).toEqual([['m', 6], ['q', 4]]);
  expect(draft.questions.map(q => q.realCategoryId)).toEqual([...Array(6).fill('m'), ...Array(4).fill('q')]);
});

it('avisa quando todas as matérias têm peso zero sem chamar a IA', () => {
  const toast = vi.fn();
  window.addEventListener('show-toast', toast, { once: true });
  setupExam({
    categories: [{ id: 'h', name: 'História', weight: 10 }],
    mcEqualWeights: false,
    mcWeights: { h: 0 },
  });
  expect(generateAIQuestions).not.toHaveBeenCalled();
  expect(toast.mock.calls[0][0].detail).toMatchObject({
    type: 'warning',
    message: expect.stringMatching(/peso zero/i),
  });
});

it('conta apenas os segundos restantes ao finalizar uma prova após a suspensão da aba', async () => {
  vi.useFakeTimers();
  const questions = makeQuestions(2);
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
  expect(screen.getByText('Questão 2')).toBeTruthy();

  vi.setSystemTime(Date.now() + 60 * 60 * 1000);
  await act(async () => { vi.advanceTimersByTime(1000); });

  expect(screen.getByText('3m 00s')).toBeTruthy();
  const contest = useAppStore.getState().appState.contests[contestId];
  expect(contest.simulados.at(-1).timeSpent).toBe(180);
  const row = contest.simuladoRows.at(-1);
  expect(row.timeSpent).toBe(180);
  expect(row.questionTelemetry.map(q => q.timeSec)).toEqual([120, 60]);
});
