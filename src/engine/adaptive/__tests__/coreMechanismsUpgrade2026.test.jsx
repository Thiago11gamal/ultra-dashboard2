import React from 'react';
import { describe, it, expect, afterEach } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { evaluateContestMaturity } from '../adaptiveMaturityEngine';
import { resolveCanonicalNextMission } from '../../../utils/canonicalNextMission';
import {
  buildConsistencyBoxPlotData,
  buildExamPacingData,
  buildKalmanChartData,
} from '../../../utils/advancedChartHelpers';
import { AdaptivePulseStrip } from '../../../components/dashboard/AdaptivePulseStrip';
import Flashcards from '../../../pages/Flashcards';
import { useAppStore } from '../../../store/useAppStore';

describe('Core Mechanisms Upgrade 2026 — Maturity, Canonical Mission, Pulse & Multi-Deck FSRS', () => {
  afterEach(() => {
    cleanup();
  });

  it('1. evaluateContestMaturity deduplica history vs simuladoRows por matéria, lê timeSpentSec e ignora Caderno de Erros', () => {
    const contest = {
      categories: [
        {
          id: 'cat_port',
          name: 'Língua Portuguesa',
          simuladoStats: {
            history: [
              { date: '2026-09-10', total: 20, correct: 16, score: 80 },
              { date: '2026-09-11', total: 30, correct: 0, score: 0, source: 'manual-error-notebook' },
            ],
          },
        },
      ],
      simuladoRows: [
        // Mesmo simulado do dia 2026-09-10 registrado em simuladoRows apenas pelo nome da disciplina sem acento
        {
          id: 'r1',
          date: '2026-09-10',
          subject: 'Lingua Portuguesa',
          total: 20,
          correct: 16,
          score: 80,
          questionTelemetry: [
            { questionIndex: 0, confidence: 'certeza', timeSpentSec: 75 },
            { questionIndex: 1, confidence: 'duvida', errorType: 'lacuna', timeSpentSec: 110 },
          ],
        },
        {
          id: 'r_err',
          date: '2026-09-12',
          categoryId: 'cat_port',
          total: 50,
          correct: 0,
          score: 0,
          source: 'manual-error-notebook',
        },
      ],
    };

    const res = evaluateContestMaturity(contest, { studyDay: '2026-09-20' });
    // Deve contar apenas 1 simulado único (sem dobrar history + simuladoRows nem contar manual-error-notebook)
    expect(res.metrics.simuladoCount).toBe(1);
    expect(res.metrics.categoriesWithSims).toBe(1);
    expect(res.metrics.timedQuestionCount).toBe(2);
    expect(res.evaluatedAt).toBe('2026-09-20');
  });

  it('2. resolveCanonicalNextMission respeita pré-requisitos do Grafo de Conhecimento, horário da Agenda e duração adaptativa ACWR', () => {
    const categories = [
      {
        id: 'c_mat',
        name: 'Matemática',
        weight: 10,
        prerequisites: {
          Derivadas: ['Limites'],
          Integrais: ['Derivadas'],
        },
        tasks: [
          { id: 't_int', title: 'Integrais', priority: 'high', completed: false },
          { id: 't_der', title: 'Derivadas', priority: 'high', completed: false },
          { id: 't_lim', title: 'Limites', priority: 'high', completed: false },
        ],
      },
    ];

    // Embora Integrais e Derivadas apareçam antes na lista, ambas estão bloqueadas por Limites!
    const mission = resolveCanonicalNextMission({
      categories,
      now: new Date('2026-09-20T15:30:00'),
    });

    expect(mission).toBeTruthy();
    expect(mission.task.id).toBe('t_lim');
    expect(mission.task.graphUnlocksCount).toBeGreaterThanOrEqual(1);
    expect(mission.recommendedMinutes).toBe(25); // zona inactive sem logs recentes -> 25 min

    // Agenda time-aware: às 15:30, o bloco das 16:00 deve vencer o bloco antigo perdido das 08:00
    const timedMission = resolveCanonicalNextMission({
      categories,
      now: new Date('2026-09-20T15:30:00'),
      agenda: [
        { id: 'ev_morning', date: '2026-09-20', time: '08:00', durationMinutes: 60, categoryId: 'c_mat', title: 'Integrais', taskId: 't_int' },
        { id: 'ev_afternoon', date: '2026-09-20', time: '16:00', durationMinutes: 60, categoryId: 'c_mat', title: 'Limites', taskId: 't_lim' },
      ],
    });

    expect(timedMission.sourceType).toBe('agenda_today');
    expect(timedMission.task.id).toBe('t_lim');
    expect(timedMission.sourceBadge).toBe('Agenda 16:00');
  });

  it('3. advancedChartHelpers ignora manual-error-notebook, aceita pesos pt-BR ("1,5") e ancora timeWindow em studyDay', () => {
    const cats = [
      {
        id: 'c1',
        name: 'Constitucional',
        weight: '1,5',
        simuladoStats: {
          history: [
            { date: '2026-09-10', total: 20, correct: 16, score: 80, timeSpent: 1200 },
            { date: '2026-09-12', total: 20, correct: 17, score: 85, timeSpent: 1100 },
            { date: '2026-09-15', total: 40, correct: 0, score: 0, source: 'manual-error-notebook' },
          ],
        },
      },
      {
        id: 'c_p0',
        name: 'Opcional P0',
        weight: 0,
        simuladoStats: {
          history: [
            { date: '2026-09-10', total: 20, correct: 2, score: 10, timeSpent: 3600 },
          ],
        },
      },
    ];

    const box = buildConsistencyBoxPlotData(cats, { studyDay: '2026-09-20', timeWindow: '30' });
    expect(box.rows).toHaveLength(1);
    expect(box.rows[0].min).toBe(80); // 0% do manual-error-notebook não vazou!

    const pacing = buildExamPacingData(cats, {
      examDurationMinutes: 200,
      examTotalQuestions: 100,
      mcWeights: { c1: '2,5', c_p0: 0 },
      studyDay: '2026-09-20',
      timeWindow: '30',
    });
    expect(pacing.subjects).toHaveLength(1);
    expect(pacing.subjects[0].name).toBe('Constitucional');

    const kalman = buildKalmanChartData(cats[0], [], { studyDay: '2026-09-20', timeWindow: '30' });
    expect(kalman.summary.ability).toBeGreaterThan(75);
  });

  it('4. AdaptivePulseStrip ignora manual-error-notebook/pesos pt-BR e Flashcards inicia Fila Inteligente FSRS Multi-Deck em autoStartReview', () => {
    const pulseCats = [
      {
        id: 'c_high',
        name: 'Direito Tributário',
        weight: '3,5',
        simuladoStats: {
          history: [
            { date: '2026-09-10', total: 50, correct: 35, score: 70 },
            { date: '2026-09-12', total: 2, correct: 0, score: 0, source: 'manual-error-notebook' },
          ],
        },
      },
      {
        id: 'c_low',
        name: 'Informática',
        weight: '1,0',
        simuladoStats: {
          history: [{ date: '2026-09-10', total: 20, correct: 18, score: 90 }],
        },
      },
    ];

    render(
      <MemoryRouter>
        <AdaptivePulseStrip
          categories={pulseCats}
          studyLogs={[{ date: '2026-09-19', minutes: 60 }]}
          flashcardDecks={[
            { id: 'd1', name: 'Tributário', cards: [{ id: 'k1', front: 'F1', back: 'B1', due: '2020-01-01' }] },
            { id: 'd2', name: 'Penal', cards: [{ id: 'k2', front: 'F2', back: 'B2', due: '2020-01-01' }] },
          ]}
          dayTick="2026-09-20"
        />
      </MemoryRouter>
    );

    expect(screen.getByText(/2 flashcards FSRS hoje/i)).toBeTruthy();
    expect(screen.getByText(/Alavanca #1: Direito Tributário/i)).toBeTruthy();

    cleanup();

    // Flashcards: autoStartReview com 2 decks vencidos abre automaticamente a Fila Inteligente FSRS (2 decks)
    useAppStore.setState({
      appState: {
        activeId: 'c_fsrs_multi',
        contests: {
          c_fsrs_multi: {
            categories: pulseCats,
            flashcardDecks: [
              {
                id: 'd_trib',
                name: 'Deck Tributário',
                subject: 'Direito Tributário',
                categoryId: 'c_high',
                cards: [{ id: 'card_1', front: 'Pergunta Tributário', back: 'Resposta 1', due: '2020-01-01' }],
              },
              {
                id: 'd_inf',
                name: 'Deck Informática',
                subject: 'Informática',
                categoryId: 'c_low',
                cards: [{ id: 'card_2', front: 'Pergunta Crítica Info', back: 'Resposta 2', due: '2020-01-01', priority: 'critical' }],
              },
            ],
          },
        },
      },
    });

    render(
      <MemoryRouter initialEntries={[{ pathname: '/flashcards', state: { autoStartReview: true } }]}>
        <Flashcards />
      </MemoryRouter>
    );

    expect(screen.getByText(/Fila Inteligente FSRS \(2 decks\)/i)).toBeTruthy();
    // O cartão com priority: 'critical' (Deck Informática) deve vir primeiro na fila unificada e exibir o badge do deck no modal!
    expect(screen.getByText('Pergunta Crítica Info')).toBeTruthy();
    expect(screen.getAllByText('Deck Informática').length).toBeGreaterThanOrEqual(2);
  });
});
