import React from 'react';
import { cleanup, render, renderHook, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { getCombinedHistory, getCognitiveState } from '../coach/coachHistory';
import { reconcileStudyRecords } from '../studyRecords';
import { computeACWR } from '../../engine/adaptive/workloadACWR';
import { useExamHistory } from '../../hooks/useExamHistory';
import { computeBrierScore, computeLogLoss, computeCalibrationDiagnostics, computeStackingWeights, recordPredictionEvent } from '../calibration';
import { evaluateCoachSnapshot } from '../../engine/evaluation/coachEvaluator';
import { resolveUserTargetScorePoints } from '../scoreHelper';
import { resolveCanonicalNextMission } from '../canonicalNextMission';
import { useAppStore } from '../../store/useAppStore';
import Stats from '../../pages/Stats';

const day = '2025-04-12';
const now = new Date('2025-04-12T17:00:00Z');
const base = { categoryId: 'pt', subject: 'Português', date: day, batchId: 'prova-1' };
const original = useAppStore.getState().appState;
afterEach(() => {
  cleanup();
  useAppStore.setState({ appState: original });
});

describe('Resultados compartilhados entre Coach, Estatísticas e Pomodoro', () => {
  it('considera cada prova uma vez e respeita a regra de correção de cada questão', () => {
    const rows = [
      { ...base, total: 10, correct: 6, blanks: 2 },
      { ...base, total: 10, correct: 4, penaltyPerWrong: 0 },
      { ...base, batchId: 'prova-2', total: 10, correct: 9, blanks: 1 },
    ];
    const expected = { total: 20, correct: 10, blanks: 2, score: 40, netPoints: 8 };
    for (const order of [rows, [...rows].reverse()]) {
      const all = getCombinedHistory(order, [], 100, 0, 1);
      expect(all).toHaveLength(2);
      expect(all.find(s => s.batchId === 'prova-1')).toMatchObject(expected);
      const summary = { ...base, ...expected, id: 'global', scoreUnit: 'points' };
      const withSummary = getCombinedHistory(order, [summary], 100, 0, 1);
      expect(withSummary).toHaveLength(2);
      expect(withSummary.find(s => s.batchId === 'prova-2').score).toBe(90);
    }
  });

  it('usa 7 dias de calendário para o foco e a carga, com uma contagem por sessão', () => {
    const logs = [
      { id: 'passada', date: '2025-04-05T18:00:00Z', minutes: 120 },
      { id: 'inicio', date: '2025-04-06', minutes: 30 },
      { id: 'hoje', date: day, minutes: 15 },
      { id: 'futura', date: '2025-04-13', minutes: 240 },
    ];
    const sessions = [{ id: 's1', logReferenceId: 'hoje', duration: 15, date: day },
      { id: 's2', duration: 45, date: day }];
    const records = reconcileStudyRecords(logs, sessions, day);
    const workload = computeACWR(records, { now });
    expect(workload).toMatchObject({ acuteHours: 1.5, hoursToday: 1 });
    expect(getCognitiveState([...records, logs.at(-1)], { now })).toMatchObject({
      hours7d: 1.5, minutesToday: 60, streakDays: 2,
    });
  });

  it('preserva a nota informada e pondera pelo volume mesmo quando faltam acertos', () => {
    const category = { id: 'pt', name: 'Português' };
    const explicit = { ...base, total: 10, scorePoints: 850, sourceMinScore: 400, sourceMaxScore: 1000 };
    const counts = { ...base, total: 30, correct: 15 };
    for (const first of [explicit, { ...explicit, correct: 3 }]) {
      const rows = [first, counts];
      // 10 questões com nota 75 na escala 0–100, mais 30 com nota 50.
      const [exam] = getCombinedHistory(rows, [], 100, 0);
      expect(exam).toMatchObject({ total: 40, score: 56.25 });
      expect(exam.correct).toBe(first.correct == null ? undefined : 18);
      const { result } = renderHook(() => useExamHistory([category], rows, 100, 0, 0, day));
      expect(result.current.categories[0].simuladoStats.lastAttempt).toBe(56.25);
    }
  });

  it('reconcilia históricos legados e exclui dados posteriores ao dia de análise', () => {
    const cat = { id: 'pt', name: 'Português', minScore: 400, maxScore: 1000, simuladoStats: {
      lastAttempt: 1000, history: [{ date: '2025-04-13', scorePoints: 1000 }]
    } };
    const rows = { real: { ...base, total: 10, correct: 5 }, futura: { ...base, date: '2025-04-13', total: 10, correct: 10 } };
    const { result } = renderHook(() => useExamHistory({ pt: cat }, rows, null, null, 0, day));
    expect(result.current).toMatchObject({ minScore: 400, maxScore: 1000, simuladoRows: [rows.real] });
    expect(result.current.categories[0].simuladoStats.lastAttempt).toBe(700);
    expect(resolveUserTargetScorePoints({ targetScore: 50, targetScoreUnit: '%' }, 400, 1000)).toBe(700);
    expect(resolveUserTargetScorePoints({ targetScore: 50, targetScoreUnit: 'points' }, 400, 1000)).toBe(400);
    expect(resolveUserTargetScorePoints({}, 400, 1000, 0.8, [600, 800])).toBe(700);
  });

  it('usa o identificador da disciplina no planejamento quando duas têm o mesmo nome', () => {
    const categories = ['a', 'b'].map(id => ({ id, name: 'Direito', tasks: [{ id: 't-' + id, title: 'Recursos' }] }));
    const mission = resolveCanonicalNextMission({ now, categories, coachPlanner: { sat: [{
      categoryId: 'b', subject: 'Direito', taskId: 't-b', topicName: 'Recursos'
    }] } });
    expect(mission.task).toMatchObject({ categoryId: 'b', id: 't-b' });
  });

  it('contabiliza provas distintas com notas iguais e herda a penalidade no resumo global', () => {
    const summary = { date: day, total: 10, correct: 6, blanks: 1 };
    const simulados = ['A', 'B'].map(batchId => ({ ...summary, batchId }));
    useAppStore.setState({ appState: { ...original, activeId: 'provas', contests: { provas: { simulados, penaltyPerWrong: 1 } } } });
    render(<Stats />);
    expect(screen.getByText('2 simulados registrados')).toBeTruthy();
    expect(screen.getByText('Última nota de 30 pontos')).toBeTruthy();
  });

  it('mostra a nota de prova global sem inventar a distribuição por matéria', () => {
    useAppStore.setState({ appState: { ...original, activeId: 'global', contests: { global: {
      simulados: { a: { id: 'prova', date: day, scorePoints: 0 } }
    } } } });
    render(<Stats />);
    expect(screen.getByText('1 simulado registrado')).toBeTruthy();
    expect(screen.getByText('Última nota de 0 pontos')).toBeTruthy();
    expect(screen.queryByText('Aguardando dados')).toBeNull();
  });
});

describe('Calibração do Raio-X e da Central de Controle', () => {
  it.each(['quantile', 'uniform'])('conserva todas as observações nos bins com a estratégia %s', binStrategy => {
    const pairs = [{ probability: 0, observed: 1 }, { probability: 0.5, observed: 0 }, { probability: 1, observed: 0 }];
    for (const bins of [3, 3.7, Infinity, 'inválido']) {
      const { ece, reliability } = computeCalibrationDiagnostics(pairs, { bins, binStrategy });
      expect(reliability.reduce((n, b) => n + b.count, 0)).toBe(3);
      const weightedError = reliability.reduce((sum, b) => sum + b.count * Math.abs(b.meanPred - b.observedRate), 0) / 3;
      expect(ece).toBeCloseTo(weightedError, 12);
    }
  });
  it('distingue o desfecho desconhecido de uma reprovação observada', () => {
    expect(computeBrierScore(null, false)).toBeNull();
    expect(computeLogLoss(0.8, 'pendente')).toBeNull();
    expect(computeLogLoss(0.8, true)).toBeCloseTo(-Math.log(0.8));
    expect(recordPredictionEvent({ observed: false }).probability).toBeNull();
    expect(computeStackingWeights([[0.6, 0.2], [0.3, 0.9]], [true, null], [0, 0]))
      .toEqual(computeStackingWeights([[0.6], [0.3]], [true], [0, 0]));
    expect(evaluateCoachSnapshot({ probability: 80 }, { success: 'pendente' }).probabilityEvaluation).toBeNull();
    expect(evaluateCoachSnapshot({ probability: 80 }, { success: false }).probabilityEvaluation.brier).toBeCloseTo(0.64);
    expect(evaluateCoachSnapshot({ probability: 80 }, { success: true }).probabilityEvaluation.brier).toBeCloseTo(0.04);
  });
});
