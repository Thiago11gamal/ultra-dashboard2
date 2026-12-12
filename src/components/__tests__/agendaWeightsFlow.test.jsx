// @vitest-environment jsdom
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import Agenda from '../../pages/Agenda';
import { MonteCarloConfig } from '../charts/MonteCarloConfig';
import { useAppStore } from '../../store/useAppStore';
import { getDateKey } from '../../utils/dateHelper';
import { generateOptimalWeeklySchedule, rebalanceRemainingWeekSchedule } from '../../engine/adaptive/allocationOptimizer';

vi.mock('../../engine/adaptive/allocationOptimizer', () => ({
  generateOptimalWeeklySchedule: vi.fn(() => ({ events: [] })),
  rebalanceRemainingWeekSchedule: vi.fn(() => ({ addedCount: 0 })),
}));

const initial = useAppStore.getState();
const start = vi.fn();
const current = () => useAppStore.getState().appState.contests.exam;
const setup = extra => {
  const categories = ['first', 'second'].map(id => ({
    id, name: 'Direito', weight: 15,
    tasks: [{ id: 'other', title: 'Atos' }, { id: 'target', title: 'Atos' }]
  }));
  const exam = {
    categories, settings: { minScore: -120, maxScore: 120 },
    user: { targetScore: 75, targetScoreUnit: '%' },
    mcEqualWeights: false, mcWeights: { first: 0, second: '0,25' }, ...extra
  };
  useAppStore.setState({
    appState: { activeId: 'exam', contests: { exam }, mcEqualWeights: true },
    startPomodoroSession: start,
    setData: updater => useAppStore.setState(s => ({
      appState: { ...s.appState, contests: { exam: updater(s.appState.contests.exam) } }
    }))
  });
  render(<MemoryRouter><Agenda /></MemoryRouter>);
};
afterEach(() => {
  cleanup();
  useAppStore.setState(initial, true);
  vi.clearAllMocks();
});

describe('Integração da Agenda com os demais menus', () => {
  it('permite editar um peso fracionário em português sem zerar a matéria ao apagar o campo', () => {
    const updateWeight = vi.fn();
    render(<MonteCarloConfig show onClose={vi.fn()} targetScore={75} setTargetScore={vi.fn()}
      equalWeightsMode={false} setEqualWeightsMode={vi.fn()} getEqualWeights={vi.fn()}
      setWeights={vi.fn()} weights={{ a: 1 }} updateWeight={updateWeight}
      categories={[{ id: 'a', name: 'Direito' }]} />);
    const input = screen.getByLabelText('Peso de Direito');
    fireEvent.change(input, { target: { value: '' } });
    fireEvent.blur(input);
    expect(input.value).toBe('1');
    expect(updateWeight).not.toHaveBeenCalled();
    fireEvent.change(input, { target: { value: '0,25' } });
    fireEvent.blur(input);
    expect(updateWeight).toHaveBeenCalledWith('a', 0.25);
  });
  it('recebe a escala, a meta e os pesos do mesmo concurso na prévia e no rebalanceamento', () => {
    setup({ simuladoRows: [{ date: '2099-06-01', total: 10, correct: 5, categoryId: 'second' }] });
    fireEvent.click(screen.getByText('Rebalancear Semana'));
    fireEvent.click(screen.getByText('Grade Semanal Ótima'));
    for (const args of [generateOptimalWeeklySchedule.mock.lastCall, rebalanceRemainingWeekSchedule.mock.lastCall.slice(1)]) {
      expect(args[0].map(c => c.weight)).toEqual([0, 0.25]);
      expect(args[3]).toEqual([]);
      expect(args[4]).toMatchObject({ minScore: -120, maxScore: 120, targetScore: 60 });
    }
  });

  it('sincroniza o Planner em mapa apenas uma vez e inicia a tarefa pelo ID mesmo com títulos iguais', () => {
    const date = getDateKey(new Date());
    const day = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'][new Date(date).getUTCDay()];
    const task = { text: 'Direito: Atos', category: 'Direito', topicName: 'Atos', sourceTaskId: 'target' };
    setup({
      coachPlanner: { [day]: { card1: { ...task, categoryId: 'first' }, card2: { ...task, categoryId: 'second' } } },
      studySessions: [{ date, categoryId: 'first', subject: 'Direito', minutes: 25 }]
    });
    fireEvent.click(screen.getByText('Sincronizar Coach IA'));
    fireEvent.click(screen.getByText('Sincronizar Coach IA'));
    expect(current().agenda.map(ev => [ev.coachPlannerTaskId, ev.categoryId])).toEqual([
      ['card1', 'first'], ['card2', 'second']
    ]);
    fireEvent.click(screen.getByTitle('Marcar bloco como concluído'));
    expect(current().coachPlanner[day].card2.completed).toBe(true);
    expect(current().coachPlanner[day].card1.completed).toBeUndefined();
    fireEvent.click(screen.getAllByTitle('Iniciar este bloco no Cronômetro Pomodoro')[1]);
    expect(start).toHaveBeenCalledWith(expect.objectContaining({
      categoryId: 'second', taskId: 'target', agendaEventId: current().agenda[1].id
    }));
  });
});
