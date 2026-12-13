// @vitest-environment jsdom
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { buildStudyInsights, resolveRowCategory } from '../../../../utils/studyInsights';
import { recordPredictionEvent, backfillObservedFromSimulados } from '../../../../utils/calibration';
import { ForecastComparison } from '../ForecastComparison';
import { StudyInsightsPanel } from '../StudyInsightsPanel';
import Stats from '../../../../pages/Stats';
import { useAppStore } from '../../../../store/useAppStore';

vi.mock('../../../MonteCarloGauge', () => ({ default: () => null }));

const initialStore = useAppStore.getState();

afterEach(() => {
  cleanup();
  useAppStore.setState(initialStore, true);
});

describe('ForecastComparison, studyInsights e integração em Estatísticas', () => {
  const categories = [
    { id: 'c1', name: 'Português', weight: 2, minScore: 0, maxScore: 100, minCutoff: 85, tasks: [] },
    { id: 'c2', name: 'Direito', weight: 1, minScore: 0, maxScore: 50, tasks: [] },
    { id: 'c3', name: 'Direito', weight: 1, minScore: 0, maxScore: 50, tasks: [] },
    { id: 'c0', name: 'Ignorada', weight: 0, minScore: 0, maxScore: 100, tasks: [] },
  ];

  it('resolve categorias sem ambiguidade e audita recuperação, dificuldade, lacunas e registros descartados', () => {
    expect(resolveRowCategory(categories, { categoryId: 'c2', subject: 'Direito' })?.id).toBe('c2');
    expect(resolveRowCategory(categories, { subject: 'Direito' })).toBeNull();
    expect(resolveRowCategory(categories, { subject: 'Portugues' })?.id).toBe('c1');

    const rows = [
      // Português: Sintaxe recupera (60% -> 85%), Crase tem recaída (90% -> 50%)
      { id: 'r1', categoryId: 'c1', date: '2026-05-01', topic: 'Sintaxe', total: 20, correct: 12, difficulty: 1 },
      { id: 'r2', categoryId: 'c1', date: '2026-05-05', topic: 'Sintaxe', total: 20, correct: 17, difficulty: 2 },
      { id: 'r3', categoryId: 'c1', date: '2026-05-01', topic: 'Crase', total: 10, correct: 9, difficulty: 1 },
      { id: 'r4', categoryId: 'c1', date: '2026-05-05', topic: 'Crase', total: 10, correct: 5, difficulty: 2 },
      // Direito (escala 0..50): primeiro registro apenas com nota (unknownCounts)
      { id: 'r5', categoryId: 'c2', date: '2026-05-05', topic: 'Atos', score: 30 },
      // Homônima sem categoryId -> unmatched, mas contabilizada
      { id: 'r6', subject: 'Direito', date: '2026-05-04', topic: 'Controle', total: 10, correct: 8 },
      // Registros descartados pela auditoria
      { id: 'r1', categoryId: 'c1', date: '2026-05-01', topic: 'Sintaxe', total: 20, correct: 12 }, // duplicado
      { id: 'fut', categoryId: 'c1', date: '2026-05-10', topic: 'Futuro', total: 10, correct: 8 }, // futuro
      { id: 'bad', categoryId: 'c1', date: '2026-05-02', topic: 'Inválido', total: 10, correct: 15 }, // correct > total
      { id: 'err-nb', categoryId: 'c1', date: '2026-05-02', source: 'manual-error-notebook', total: 5, correct: 0 },
    ];

    const insights = buildStudyInsights({
      rows,
      categories,
      today: '2026-05-06',
      minScore: 0,
      maxScore: 100,
      target: 80,
      weights: { c1: 2, c2: 1, c3: 1, c0: 0 },
      equalMode: false,
    });

    expect(insights.checks).toEqual({
      scored: 6,
      duplicates: 1,
      future: 1,
      invalid: 1,
      unmatched: 1,
      unknownCounts: 1,
    });

    const byTopic = new Map(insights.recovery.map(item => [item.topic, item.status]));
    expect(byTopic.get('Sintaxe')).toBe('Recuperado');
    expect(byTopic.get('Crase')).toBe('Recaída');
    expect(byTopic.get('Atos')).toBe('Primeiro registro');

    expect(insights.difficulty.map(d => [d.level, Math.round(d.pct)])).toEqual([
      [1, 70],
      [2, 73],
    ]);

    // Português tem minCutoff 85 e último dia (17+5)/(20+10)=73.33% -> gap ~11.67 pts (peso 2)
    // Direito c2 tem score 30/50 = 60% frente à meta 80% -> gap 10 pts na escala 0..50 (peso 1)
    expect(insights.gaps.map(g => g.key)).toEqual(['c1', 'c2']);
    expect(insights.gaps[0].gap).toBeCloseTo(11.67, 1);
    expect(insights.gaps[1].gap).toBeCloseTo(10, 1);
  });

  it('compara previsões do Monte Carlo por matéria e horizonte no ForecastComparison', () => {
    const empty = render(<ForecastComparison events={[]} />);
    expect(screen.getByText(/Abra a projeção futura do Monte Carlo/)).toBeTruthy();
    empty.unmount();

    const ts = Date.parse('2026-04-01T15:00:00-04:00');
    const rawEvents = [
      recordPredictionEvent({
        timestamp: ts,
        category: 'global',
        probability: 0.75,
        targetScore: 70,
        horizonDays: 30,
        minScore: 0,
        maxScore: 100,
        forecastMean: 78,
        forecastLow: 68,
        forecastHigh: 88,
        subjects: [{ id: 'c1', weight: 1 }],
      }),
      recordPredictionEvent({
        timestamp: ts,
        category: 'Português',
        categoryId: 'c1',
        probability: 0.8,
        targetScore: 70,
        horizonDays: 15,
        minScore: 0,
        maxScore: 100,
        forecastMean: 82,
        forecastLow: 75,
        forecastHigh: 90,
      }),
    ];

    const settled = backfillObservedFromSimulados(
      rawEvents,
      [
        { id: 's1', categoryId: 'c1', subject: 'Português', date: '2026-05-01', total: 20, correct: 15, scorePct: 75 },
        { id: 's2', categoryId: 'c1', subject: 'Português', date: '2026-04-16', total: 20, correct: 16, scorePct: 80 },
      ],
      [{ id: 'c1', name: 'Português', weight: 1 }]
    );

    render(<ForecastComparison events={settled} />);
    expect(screen.getByText('Datas comparadas')).toBeTruthy();
    expect(screen.getByText('3 pp')).toBeTruthy();
    expect(screen.getByText('+3 pp')).toBeTruthy();
    expect(screen.getByText('1 de 1')).toBeTruthy();

    fireEvent.change(screen.getByLabelText('Matéria da previsão'), { target: { value: 'id:c1' } });
    expect(screen.getByLabelText('Prazo da previsão').value).toBe('15');
    expect(screen.getByText('2 pp')).toBeTruthy();
  });

  it('renderiza ForecastComparison e StudyInsightsPanel integrados na página de Estatísticas', () => {
    const ts = Date.parse('2026-04-01T15:00:00-04:00');
    const [settledEvent] = backfillObservedFromSimulados(
      [
        recordPredictionEvent({
          timestamp: ts,
          category: 'global',
          probability: 0.7,
          targetScore: 80,
          horizonDays: 30,
          minScore: 0,
          maxScore: 100,
          forecastMean: 80,
          forecastLow: 70,
          forecastHigh: 90,
          subjects: [{ id: 'c1', weight: 1 }],
        }),
      ],
      [{ id: 's1', categoryId: 'c1', subject: 'Português', date: '2026-05-01', total: 20, correct: 15, scorePct: 75 }],
      [{ id: 'c1', name: 'Português', weight: 1 }]
    );

    useAppStore.setState(state => ({
      appState: {
        ...state.appState,
        activeId: 'stats-int',
        mcEqualWeights: true,
        contests: {
          ...(state.appState?.contests || {}),
          'stats-int': {
            id: 'stats-int',
            minScore: 0,
            maxScore: 100,
            user: { targetScore: 80 },
            categories: [{ id: 'c1', name: 'Português', weight: 1, tasks: [], simuladoStats: { history: [] } }],
            simuladoRows: [
              { id: 's0', categoryId: 'c1', subject: 'Português', topic: 'Concordância', date: '2026-04-20', total: 20, correct: 18, difficulty: 2, validated: true },
              { id: 's1', categoryId: 'c1', subject: 'Português', topic: 'Concordância', date: '2026-05-01', total: 20, correct: 14, difficulty: 2, validated: true },
            ],
            calibrationEvents: [settledEvent],
            studyLogs: [],
            studySessions: [],
            flashcardDecks: [],
          },
        },
      },
    }));

    render(
      <MemoryRouter>
        <Stats />
      </MemoryRouter>
    );

    expect(screen.getByText('Precisão das Previsões (Previsão × Resultado)')).toBeTruthy();
    expect(screen.getByText('Diagnóstico por Tópico, Dificuldade e Lacunas')).toBeTruthy();
    expect(screen.getByText('Concordância')).toBeTruthy();
    expect(screen.getByText('Recaída')).toBeTruthy();

    const emptyPanel = render(<StudyInsightsPanel rows={[]} categories={categories} today="2026-05-06" />);
    expect(emptyPanel.container.innerHTML).toBe('');
  });
});
