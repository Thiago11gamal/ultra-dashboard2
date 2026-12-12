import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, it, expect, vi } from 'vitest';
import { MemoryRouter } from 'react-router-dom';
import { getDateKey } from '../../utils/dateHelper';
import { useAppStore } from '../../store/useAppStore';
import SimuladoAnalysis from '../SimuladoAnalysis';
import Simulados from '../../pages/Simulados';

vi.mock('../../hooks/useToast', () => ({ useToast: () => vi.fn() }));
vi.mock('../../context/useAuth', () => ({ useAuth: () => ({ currentUser: null }) }));
const initialState = useAppStore.getState();
afterEach(() => {
  cleanup();
  useAppStore.setState(initialState, true);
});

it('editar um lote preserva o anterior no mesmo assunto, o histórico e a nota do relatório', async () => {
  const date = getDateKey(new Date());
  const row = { date, subject: 'Direito', topic: 'Atos', topicId: 't', source: 'manual', total: 10 };
  const contest = {
    minScore: 0, maxScore: 100, mcWeights: { a: 1, b: 3 }, mcEqualWeights: false,
    categories: ['a', 'b'].map(id => ({ id, name: row.subject, tasks: [{ id: 't', title: row.topic }] })),
    simuladoRows: [
      { ...row, categoryId: 'a', id: 'primeiro', batchId: '1', correct: 4 },
      { ...row, categoryId: 'a', id: 'segundo', batchId: '2', correct: 6 },
      { ...row, categoryId: 'b', id: 'outro', batchId: '2', correct: 9 },
    ],
    simulados: [{ date, type: 'auto-analyzer', xpAwarded: true }],
  };
  useAppStore.setState({ appState: { ...initialState.appState, activeId: 'prova', contests: { prova: contest } } });
  render(<MemoryRouter><Simulados /></MemoryRouter>);
  fireEvent.click(screen.getByRole('button', { name: /^Simulado Manual$/i }));
  const [hits] = screen.getAllByRole('spinbutton');
  expect(hits.value).toBe('6');
  fireEvent.change(hits, { target: { value: '8' } });
  fireEvent.click(screen.getByRole('button', { name: /SALVAR SIMULADO MANUAL/i }));
  await waitFor(() => expect(useAppStore.getState().appState.contests.prova.simulados[0].scorePoints).toBeDefined());
  const saved = useAppStore.getState().appState.contests.prova;
  expect(saved.simuladoRows).toHaveLength(3);
  expect(saved.categories[0].simuladoStats.history[0]).toMatchObject({ total: 20, correct: 12, score: 60 });
  expect(saved.simulados[0]).toMatchObject({ total: 30, correct: 21, scorePoints: 82.5 });
  expect(await screen.findByText(/Resultado Incrível! 83%/)).toBeTruthy();
});

it('valida disciplinas homônimas pelo ID e aplica o domínio e os pesos da prova no relatório', async () => {
  const categories = [
    { id: 'a', name: 'Direito', tasks: [{ title: 'Atos' }] },
    { id: 'b', name: 'Direito', tasks: [{ title: 'Prazos' }] },
  ];
  const rows = [
    { categoryId: 'a', subject: 'Direito', topic: 'Atos', correct: 2, total: 10 },
    { categoryId: 'b', subject: 'Direito', topic: 'Prazos', correct: 9, total: 10 },
  ];
  const scoring = { minScore: -120, maxScore: 120, mcWeights: { a: 0.25, b: 0.75 }, mcEqualWeights: false };
  const onSave = vi.fn();
  const view = (mode, config) => (
    <React.StrictMode>
      <SimuladoAnalysis categories={categories} rows={rows} scoring={config} penaltyPerWrong={1}
        viewMode={mode} onAnalysisComplete={onSave} />
    </React.StrictMode>
  );
  const { rerender } = render(view('form', scoring));
  fireEvent.click(screen.getByRole('button', { name: /SALVAR SIMULADO MANUAL/i }));
  await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
  const { analysis } = onSave.mock.calls[0][0];
  expect(analysis.generalInsight).toContain('73%');
  expect(analysis.disciplines.map(d => d.percentage)).toEqual([20, 90]);
  rerender(view('report', { ...scoring, mcWeights: { a: 0, b: 1 } }));
  expect(await screen.findByText(/Resultado Incrível! 90%/)).toBeTruthy();
});

it('exibe a nota informada sem transformar acertos desconhecidos em zero', async () => {
  render(<SimuladoAnalysis viewMode="report" rows={[{ subject: 'Direito', topic: 'Atos', scorePoints: 73, total: 10 }]} />);
  expect(await screen.findByText(/Bom trabalho! 73%/)).toBeTruthy();
  expect(screen.getByText('—/10 acertos')).toBeTruthy();
});

it('recalculates the displayed topic, discipline and overall scores after only a penalty changes', async () => {
  const penalized = { id: 'p', subject: 'Direito', topic: 'Atos', correct: 6, total: 10, blanks: 2, penaltyPerWrong: 1 };
  const unpenalized = { id: 'u', subject: 'Direito', topic: 'Prazos', correct: 4, total: 10, blanks: 0, penaltyPerWrong: 0 };
  const report = rows => <SimuladoAnalysis viewMode="report" rows={rows} penaltyPerWrong={1} />;
  const { rerender } = render(report([penalized, unpenalized]));

  // Two wrong answers cost two points on Atos. Prazos has no deductions.
  expect(await screen.findByText(/Sinal de Alerta\. 40%\./)).toBeTruthy();
  expect(screen.getByText('Crítico (40%). Foque na base.')).toBeTruthy();
  expect(screen.getByText('Atos')).toBeTruthy();
  expect(screen.getByText('Prazos')).toBeTruthy();
  expect(screen.getAllByText('40%')).toHaveLength(3);

  rerender(report([{ ...penalized, penaltyPerWrong: 0 }, unpenalized]));
  expect(await screen.findByText(/Sinal de Alerta\. 50%\./)).toBeTruthy();
  expect(screen.getByText('Atenção (50%). Pode evoluir.')).toBeTruthy();
  expect(screen.getByText('60%')).toBeTruthy();
  expect(screen.getByText('40%')).toBeTruthy();
});
