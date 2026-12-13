// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { sanitizeWeightUnit } from '../../../utils/weightedSubjectScore';
import { estimateEmpiricalHalfLife } from '../empiricalRetention';
import { observedStudyReturn } from '../studyReturn';
import { generateOptimalWeeklySchedule } from '../allocationOptimizer';
import { computeForecastBiasCalibration } from '../../../utils/forecastHistory';
import { recordPredictionEvent, backfillObservedFromSimulados } from '../../../utils/calibration';
import { runTornadoSensitivity } from '../../monteCarlo';
import { useMonteCarloStats } from '../../../hooks/useMonteCarloStats';
import { useAppStore } from '../../../store/useAppStore';

const toMs = d => Date.parse(d + 'T12:00:00Z');

describe('Auditoria e melhorias matemáticas dos motores e pesos', () => {
  it('1. sanitizeWeightUnit preserva decimais pt-BR com separador de milhar sem zerar para P0', () => {
    expect(sanitizeWeightUnit('0,25', 0)).toBe(0.25);
    expect(sanitizeWeightUnit('12,5', 0)).toBe(12.5);
    expect(sanitizeWeightUnit('1.250,5', 0)).toBe(999);
    expect(sanitizeWeightUnit('1.000', 0)).toBe(999);
    expect(sanitizeWeightUnit('250,75', 0)).toBe(250.75);
    expect(sanitizeWeightUnit('   ', 10)).toBe(10);
    expect(sanitizeWeightUnit(0, 10)).toBe(0);
  });

  it('2. estimateEmpiricalHalfLife contabiliza revisões de flashcards, ignora saltos de dificuldade e pondera volume', () => {
    const baseCategory = {
      id: 'cat-penal',
      name: 'Direito Penal',
      simuladoStats: {
        history: [
          { date: '2026-04-01', score: 85, total: 40, correct: 34, difficulty: 2 },
          { date: '2026-04-11', score: 84, total: 40, correct: 33.6, difficulty: 2 },
          { date: '2026-04-21', score: 85, total: 40, correct: 34, difficulty: 2 },
        ],
      },
    };

    const withoutFlashcards = estimateEmpiricalHalfLife(baseCategory, {
      now: '2026-04-25T12:00:00Z',
    });
    expect(withoutFlashcards.samplePairs).toBe(2);
    expect(withoutFlashcards.profile).toBe('high_retention');

    // Quando a estabilidade entre as provas veio de revisões SRS (flashcards), não deve inflar meia-vida natural
    const withFlashcardDeck = estimateEmpiricalHalfLife(baseCategory, {
      now: '2026-04-25T12:00:00Z',
      flashcardDecks: [
        {
          categoryId: 'cat-penal',
          name: 'Penal SRS',
          cards: [
            { id: 'fc1', reviews: 3, lastReviewed: '2026-04-06T14:00:00Z' },
            { id: 'fc2', reviews: 4, lastReviewed: '2026-04-16T14:00:00Z' },
          ],
        },
      ],
    });
    expect(withFlashcardDeck.samplePairs).toBe(0);
    expect(withFlashcardDeck.profile).toBe('prior');
    expect(withFlashcardDeck.effectiveHalfLife).toBeLessThan(withoutFlashcards.effectiveHalfLife);

    // Queda causada por mudança brusca de dificuldade (nível 1 -> nível 3) não deve ser confundida com esquecimento
    const mixedDifficultyCat = {
      id: 'cat-trib',
      name: 'Tributário',
      simuladoStats: {
        history: [
          { date: '2026-04-01', score: 90, total: 30, difficulty: 1 },
          { date: '2026-04-05', score: 50, total: 30, difficulty: 3 },
          { date: '2026-04-10', score: 89, total: 30, difficulty: 1 },
          { date: '2026-04-20', score: 88, total: 30, difficulty: 1 },
        ],
      },
    };
    const diffProtected = estimateEmpiricalHalfLife(mixedDifficultyCat, { now: '2026-04-25T12:00:00Z' });
    expect(diffProtected.samplePairs).toBe(1);
    expect(diffProtected.empiricalHalfLife).toBe(55);
    expect(diffProtected.effectiveHalfLife).toBeGreaterThan(diffProtected.priorHalfLife + 5);
  });

  it('3. observedStudyReturn elimina viés de censura positiva em séries oscilantes sem ganho líquido', () => {
    const oscillating = [
      { score: 60, ms: toMs('2026-04-01'), h: { date: '2026-04-01', total: 40 } },
      { score: 64, ms: toMs('2026-04-05'), h: { date: '2026-04-05', total: 40 } },
      { score: 52, ms: toMs('2026-04-09'), h: { date: '2026-04-09', total: 40 } },
      { score: 56, ms: toMs('2026-04-13'), h: { date: '2026-04-13', total: 40 } },
    ];
    const studyLogs = [
      { date: '2026-04-03', minutes: 120 },
      { date: '2026-04-07', minutes: 120 },
      { date: '2026-04-11', minutes: 120 },
    ];
    const oscReturn = observedStudyReturn(oscillating, studyLogs, 0, 100);
    expect(oscReturn.pointsPerHour).toBeLessThan(0);
    expect(oscReturn.median).toBe(0);
    expect(oscReturn.evidence).toBe(0);

    const growing = [
      { score: 50, ms: toMs('2026-04-01'), h: { date: '2026-04-01', total: 40 } },
      { score: 56, ms: toMs('2026-04-05'), h: { date: '2026-04-05', total: 40 } },
      { score: 61, ms: toMs('2026-04-09'), h: { date: '2026-04-09', total: 40 } },
      { score: 66, ms: toMs('2026-04-13'), h: { date: '2026-04-13', total: 40 } },
    ];
    const growReturn = observedStudyReturn(growing, studyLogs, 0, 100);
    expect(growReturn.pointsPerHour).toBeGreaterThan(2);
    expect(growReturn.median).toBeGreaterThan(0.03);
    expect(growReturn.evidence).toBeGreaterThan(0.15);
  });

  it('4. computeForecastBiasCalibration corrige superestimação sistemática e expande faixa subcoberta no Monte Carlo', async () => {
    const baseTs = Date.parse('2026-03-01T15:00:00-04:00');
    const rawForecasts = [0, 10, 20, 30].map((offset, idx) =>
      recordPredictionEvent({
        timestamp: baseTs + offset * 86_400_000,
        category: 'global',
        probability: 0.85,
        targetScore: 75,
        horizonDays: 30,
        minScore: 0,
        maxScore: 100,
        forecastMean: 84,
        forecastLow: 81,
        forecastHigh: 87,
        subjects: [{ id: 'c1', weight: 1 }],
        id: `fc-${idx}`,
      })
    );
    // Observações reais consistentemente 10 pp abaixo da previsão (74 vs 84) e fora da faixa estreita [81, 87]
    const simRows = ['2026-03-31', '2026-04-10', '2026-04-20', '2026-04-30'].map((date, idx) => ({
      id: `obs-${idx}`,
      categoryId: 'c1',
      subject: 'Português',
      date,
      total: 30,
      correct: 22.2,
      scorePct: 74,
    }));
    const settled = backfillObservedFromSimulados(rawForecasts, simRows, [{ id: 'c1', name: 'Português', weight: 1 }]);
    const cal = computeForecastBiasCalibration(settled, 'global', 30);

    expect(cal.sampleSize).toBe(4);
    expect(cal.biasPct).toBe(10);
    expect(cal.biasCorrectionPct).toBeLessThan(-3);
    expect(cal.intervalScale).toBeGreaterThan(1.1);
    expect(cal.coverage).toBe(0);

    const prevState = useAppStore.getState();
    try {
      const cats = [
        {
          id: 'c1',
          name: 'Português',
          weight: 1,
          minScore: 0,
          maxScore: 100,
          simuladoStats: {
            history: [
              { date: '2026-03-31', score: 70, total: 30 },
              { date: '2026-04-10', score: 75, total: 30 },
              { date: '2026-04-20', score: 80, total: 30 },
              { date: '2026-04-30', score: 84, total: 30 },
            ],
          },
        },
      ];

      useAppStore.setState(s => ({
        appState: {
          ...s.appState,
          activeId: 'bias-calib-test',
          mcEqualWeights: true,
          contests: {
            ...(s.appState?.contests || {}),
            'bias-calib-test': {
              id: 'bias-calib-test',
              minScore: 0,
              maxScore: 100,
              categories: cats,
              simuladoRows: simRows,
              calibrationEvents: settled,
              monteCarloHistory: [],
            },
          },
        },
      }));

      const { result } = renderHook(() =>
        useMonteCarloStats({
          categories: cats,
          goalDate: '2026-12-31',
          targetScore: 80,
          timeIndex: -1,
          timelineDates: ['2026-03-31', '2026-04-10', '2026-04-20', '2026-04-30'],
          minScore: 0,
          maxScore: 100,
          effectiveSimulateToday: false,
          simuladoRows: simRows,
        })
      );

      await act(async () => {
        await new Promise(r => setTimeout(r, 400));
      });

      expect(result.current.forecastCalibration.sampleSize).toBe(4);
      expect(result.current.projectedMean).toBeLessThan(result.current.rawProjectedMean);
    } finally {
      useAppStore.setState(prevState, true);
    }
  });

  it('5. generateOptimalWeeklySchedule acopla missões do Coach IA e tópicos do edital aos blocos otimizados e runTornadoSensitivity suporta modo rápido O(1)', () => {
    const categories = [
      {
        id: 'cat-const',
        name: 'Direito Constitucional',
        weight: 20,
        tasks: [
          { id: 't-rem', title: 'Remédios Constitucionais', priority: 'low', completed: false },
          { id: 't-ctrl', title: 'Controle de Constitucionalidade', priority: 'high', completed: false },
        ],
        simuladoStats: { history: [{ date: '2026-05-01', score: 58, total: 20 }] },
      },
    ];

    const schedule = generateOptimalWeeklySchedule(
      categories,
      [],
      [],
      [],
      {
        now: new Date('2026-05-06T08:00:00-04:00'),
        dailyHours: [0, 0, 0, 2, 0, 0, 0],
        coachPlanner: {
          wed: [
            {
              id: 'cp-1',
              categoryId: 'cat-const',
              category: 'Direito Constitucional',
              topicName: 'Direito Constitucional: Direitos Fundamentais',
              sourceTaskId: 't-fund',
              action: 'Resolver 25 questões comentadas',
              completed: false,
            },
          ],
        },
      }
    );

    expect(schedule.events).toHaveLength(2);
    expect(schedule.events[0]).toMatchObject({
      title: 'Direito Constitucional — Direitos Fundamentais',
      taskId: 't-fund',
      coachPlannerTaskId: 'cp-1',
    });
    expect(schedule.events[0].notes).toContain('Resolver 25 questões comentadas');
    // Segundo bloco preenche com o tópico pendente de maior prioridade do edital
    expect(schedule.events[1]).toMatchObject({
      title: 'Direito Constitucional — Controle de Constitucionalidade',
      taskId: 't-ctrl',
    });

    const subjects = [
      { id: 'a', name: 'A', weight: 2, mean: 60, sd: 8, minScore: 0, maxScore: 100 },
      { id: 'b', name: 'B', weight: 1, mean: 75, sd: 6, minScore: 0, maxScore: 100 },
    ];
    const baseline = runTornadoSensitivity({ subjects, targetScore: 70, simulations: 800 });
    const fullOverride = runTornadoSensitivity({
      subjects,
      targetScore: 70,
      simulations: 800,
      overrides: { a: 12 },
    });
    const fastOverride = runTornadoSensitivity({
      subjects,
      targetScore: 70,
      simulations: 800,
      overrides: { a: 12 },
      skipSensitivityItems: true,
      baselineItems: baseline.items,
    });
    expect(fastOverride.baseProbability).toBe(fullOverride.baseProbability);
    expect(fastOverride.baseMean).toBe(fullOverride.baseMean);
    expect(fastOverride.items).toBe(baseline.items);
  });
});
