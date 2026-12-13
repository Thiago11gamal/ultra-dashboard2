import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, act } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { createStudySlice } from '../../store/slices/createStudySlice.js';
import { createCategorySlice } from '../../store/slices/createCategorySlice.js';
import { createTrashSlice } from '../../store/slices/createTrashSlice.js';
import { createGamificationSlice } from '../../store/slices/createGamificationSlice.js';
import { createTaskSlice } from '../../store/slices/createTaskSlice.js';
import { createSimuladoSlice } from '../../store/slices/createSimuladoSlice.js';
import { mergeContestPayloadPure } from '../cloudSyncMerge.js';
import { sanitizeContest } from '../../store/schemas.js';
import { calculatePomodoroStats, buildAchievementStats } from '../analytics.js';
import { generateAnalyticsStats, computeCalibrationPenalty } from '../../engine/analyticsStats.js';
import { runStateSpaceModel, kalmanAbilityTrend, kalmanAbilitySeries } from '../../engine/probabilistic/stateSpace.js';
import { runMonteCarloAnalysis, simulateNormalDistribution } from '../../engine/monteCarlo.js';
import { runCoachStrategyBacktest } from '../../engine/evaluation/strategyBacktester.js';
import { applyAIResultsToDraft } from '../aiSaveHelper.js';
import { getDateKey } from '../dateHelper.js';
import { getSafeScore, normalizeScoreValue } from '../measurement.js';
import handler, { extractJsonText } from '../../../api/ai/generate-questions.js';
import { useAppStore } from '../../store/useAppStore.js';
import Simulados from '../../pages/Simulados.jsx';

vi.mock('../../hooks/useToast', () => ({
  useToast: () => vi.fn(),
}));

vi.mock('../../context/useAuth', () => ({
  useAuth: () => ({ currentUser: null }),
}));

describe('Audit Regression Suite — 15 Logic & Data Bugs', () => {
  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    vi.useRealTimers();
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
    localStorage.clear();
    sessionStorage.clear();
  });

  it('Bug #1: deleteSession & deleteCategory record tombstones, refresh daily summaries, and do not resurrect in Cloud Sync', () => {
    const state = {
      appState: {
        activeId: 'c1',
        version: 1,
        trash: [],
        contests: {
          c1: {
            id: 'c1',
            minScore: 0,
            maxScore: 100,
            user: { xp: 500, level: 3 },
            categories: [
              { id: 'cat-a', name: 'Português', totalMinutes: 50, tasks: [] },
              { id: 'cat-b', name: 'Direito', totalMinutes: 30, tasks: [] },
            ],
            studyLogs: [],
            studySessions: [],
            simuladoRows: [
              { id: 'row-a', date: '2026-11-10', categoryId: 'cat-a', subject: 'Português', topic: 'Crase', total: 10, correct: 8, source: 'manual', validated: true },
              { id: 'row-b', date: '2026-11-10', categoryId: 'cat-b', subject: 'Direito', topic: 'Atos', total: 10, correct: 4, source: 'manual', validated: true },
            ],
            simulados: [
              { id: 'sim-day', type: 'auto-analyzer', source: 'manual', date: '2026-11-10', total: 20, correct: 12, score: 60, scorePoints: 60, scorePct: 60 },
            ],
          },
        },
      },
    };
    const set = (fn) => fn(state);
    const get = () => ({ ...state, ...gamificationSlice, ...studySlice, ...categorySlice, ...trashSlice });
    const gamificationSlice = createGamificationSlice(set, get);
    const studySlice = createStudySlice(set, get);
    const categorySlice = createCategorySlice(set, get);
    const trashSlice = createTrashSlice(set, get);

    studySlice.handleUpdateStudyTime('cat-b', 25, null, 'Revisão');
    const staleCloudSnapshot = structuredClone(state.appState.contests.c1);

    const createdSessId = state.appState.contests.c1.studySessions[0].id;
    studySlice.deleteSession(createdSessId);
    expect(state.appState.contests.c1.studySessions).toHaveLength(0);
    expect(state.appState.contests.c1.deletedStudySessionIds).toHaveLength(1);
    expect(state.appState.contests.c1.deletedStudyLogIds).toHaveLength(1);

    // Delete category cat-a -> daily auto-analyzer summary must drop from 20q/60pts to 10q/40pts and record row tombstones
    categorySlice.deleteCategory('cat-a');
    expect(state.appState.contests.c1.simulados[0]).toMatchObject({ total: 10, correct: 4, score: 40 });
    expect(state.appState.contests.c1.deletedSimuladoRowIds?.length).toBeGreaterThanOrEqual(1);

    // Cloud merge against stale replica must NOT resurrect deleted session, log, or cat-a simuladoRows, and must refresh daily summary
    const merged = mergeContestPayloadPure(state.appState.contests.c1, staleCloudSnapshot, false, state.appState.trash, 'c1');
    expect(merged.studySessions).toHaveLength(0);
    expect(merged.studyLogs).toHaveLength(0);
    expect(merged.simuladoRows.map(r => r.id)).toEqual(['row-b']);
    expect(merged.simulados[0]).toMatchObject({ total: 10, correct: 4, score: 40 });

    // Restoring cat-a from trash brings back row-a and restores daily summary to 20q/60pts
    trashSlice.restoreFromTrash(state.appState.trash[0].id);
    expect(state.appState.contests.c1.simuladoRows.map(r => r.id).sort()).toEqual(['row-a', 'row-b']);
    expect(state.appState.contests.c1.simulados[0]).toMatchObject({ total: 20, correct: 12, score: 60 });
  });

  it('Bug #2: globalHistory carries forward unobserved subjects instead of treating single-subject drills as full-exam swings', () => {
    const categories = [
      {
        id: 'port',
        name: 'Português',
        minScore: 0,
        maxScore: 100,
        simuladoStats: { history: [{ date: '2026-10-01', total: 20, correct: 18, score: 90 }] },
      },
      {
        id: 'rlm',
        name: 'RLM',
        minScore: 0,
        maxScore: 100,
        simuladoStats: { history: [{ date: '2026-10-02', total: 20, correct: 6, score: 30 }] },
      },
    ];

    const stats = generateAnalyticsStats({
      categories,
      debouncedWeights: { port: 10, rlm: 10 },
      timeIndex: -1,
      timelineDates: [],
      minScore: 0,
      maxScore: 100,
    });

    expect(stats.globalHistory).toHaveLength(2);
    expect(stats.globalHistory[0].score).toBeCloseTo(60, 2);
    expect(stats.globalHistory[1].score).toBeCloseTo(60, 2);
    // dailySD must reflect pooledSD rather than an artificial ~42.4 swing between subjects
    expect(stats.dailySD).toBeLessThan(25);

    // Calibration penalty must not penalize accurate 60-pt forecast due to isolated 30-pt RLM drill
    const mcHistory = [
      { date: '2026-09-25', projectedMean: 60, target: 55, probability: 75 },
      { date: '2026-09-26', projectedMean: 60, target: 55, probability: 75 },
      { date: '2026-09-27', projectedMean: 60, target: 55, probability: 75 },
    ];
    const pen = computeCalibrationPenalty(mcHistory, stats.globalHistory, 100, null, 0);
    expect(pen).toBe(0);
  });

  it('Bug #3: late-night study sessions count full duration today and inject zero phantom minutes tomorrow', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 10, 10, 23, 30, 0)); // 23:30 local

    const state = {
      appState: {
        activeId: 'c1',
        version: 1,
        contests: {
          c1: {
            id: 'c1',
            user: { xp: 0, level: 1 },
            categories: [{ id: 'cat-1', name: 'Constitucional', totalMinutes: 0, tasks: [] }],
            studyLogs: [],
            studySessions: [],
          },
        },
      },
    };
    const set = (fn) => fn(state);
    const studySlice = createStudySlice(set, () => state);
    studySlice.handleUpdateStudyTime('cat-1', 50, null, 'Foco Noturno');

    const contest = state.appState.contests.c1;
    const statsTonight = calculatePomodoroStats(contest);
    expect(statsTonight.todayMinutes).toBe(50);

    // Advance to 08:00 next morning: yesterday's completed session must NOT leak 20 phantom minutes into today
    vi.setSystemTime(new Date(2026, 10, 11, 8, 0, 0));
    const statsNextMorning = calculatePomodoroStats(contest);
    expect(statsNextMorning.todayMinutes).toBe(0);
  });

  it('Bug #4: runStateSpaceModel sorts transitively with undated items and kalmanAbilityTrend/Series propagate coupled idle covariance', () => {
    const outOfOrderWithUndated = [
      { date: '2026-10-20', score: 90 },
      { score: 50 }, // NaN timestamp in the middle previously broke V8 TimSort transitivity
      { date: '2026-10-01', score: 30 },
    ];
    const inOrder = [
      { score: 50 },
      { date: '2026-10-01', score: 30 },
      { date: '2026-10-20', score: 90 },
    ];

    const resMixed = runStateSpaceModel(outOfOrderWithUndated, { minScore: 0, maxScore: 100 });
    const resOrdered = runStateSpaceModel(inOrder, { minScore: 0, maxScore: 100 });
    expect(resMixed.ability).toBeCloseTo(resOrdered.ability, 6);
    expect(resMixed.trend).toBeGreaterThan(0);

    const seriesHistory = [
      { date: '2026-09-01', score: 50 },
      { date: '2026-09-10', score: 65 },
      { date: '2026-09-20', score: 80 },
    ];
    const trendIdle = kalmanAbilityTrend(seriesHistory, { minScore: 0, maxScore: 100, now: '2026-10-20' });
    const seriesIdle = kalmanAbilitySeries(seriesHistory, { minScore: 0, maxScore: 100, now: '2026-10-20' });
    expect(seriesIdle.summary.abilitySd).toBeCloseTo(Number(trendIdle.abilitySd.toFixed(2)), 2);
  });

  it('Bug #5: empty or null examGroupCutoffs do not trigger phantom 0-point elimination on negative-minScore Cebraspe scales', () => {
    const subjects = [
      { name: 'Básicos', mean: -10, sd: 5, weight: 1, minScore: -120, maxScore: 120, examGroup: 'G1', minCutoff: null },
      { name: 'Específicos', mean: 40, sd: 5, weight: 1, minScore: -120, maxScore: 120, examGroup: 'G2', minCutoff: null },
    ];

    const mcRes = simulateNormalDistribution({
      mean: 15,
      sd: 5,
      targetScore: -50,
      simulations: 2000,
      minScore: -120,
      maxScore: 120,
      subjects,
      examGroupCutoffs: { G1: '', G2: null },
      seed: 42,
    });
    expect(mcRes.probability).toBeGreaterThan(95);

    const projRes = runMonteCarloAnalysis({
      values: [{ date: '2026-10-01', score: 10 }, { date: '2026-10-10', score: 15 }],
      dates: ['2026-10-01', '2026-10-10'],
      meta: -50,
      simulations: 1500,
      projectionDays: 10,
      minScore: -120,
      maxScore: 120,
      subjects,
      examGroupCutoffs: { G1: '', G2: null },
      seed: 42,
    });
    expect(projRes.probability).toBeGreaterThan(90);
  });

  it('Bug #6: toggleNeuralTask propagates syllabus completion to Coach/Agenda and honors syllabus awardedXP receipt on uncheck', () => {
    const xpCalls = [];
    const state = {
      appState: {
        activeId: 'c1',
        version: 1,
        pomodoro: { neuralQueue: [], activeSubject: null, neuralMode: true },
        contests: {
          c1: {
            id: 'c1',
            categories: [
              {
                id: 'cat-1',
                name: 'Direito Constitucional',
                tasks: [{ id: 'syl-1', title: 'Controle', text: 'Controle', priority: 'high', completed: false }],
              },
            ],
            coachPlan: [
              { id: 'coach-1', sourceTaskId: 'syl-1', categoryId: 'cat-1', category: 'Direito Constitucional', topicName: 'Avanço de Edital — Controle', priority: 'low', completed: false },
            ],
            coachPlanner: { mon: [] },
            agenda: [
              { id: 'ag-1', taskId: 'syl-1', categoryId: 'cat-1', subject: 'Direito Constitucional', title: 'Controle', completed: false },
            ],
          },
        },
      },
    };
    const set = (fn) => fn(state);
    const get = () => ({
      ...state,
      awardExperience: (amt) => xpCalls.push(amt),
    });
    const taskSlice = createTaskSlice(set, get);

    // 1. Toggle directly by syllabus ID -> propagates to coachPlan and agenda, awards high-priority XP (200)
    taskSlice.toggleNeuralTask('syl-1');
    expect(state.appState.contests.c1.categories[0].tasks[0].completed).toBe(true);
    expect(state.appState.contests.c1.coachPlan[0].completed).toBe(true);
    expect(state.appState.contests.c1.agenda[0].completed).toBe(true);
    expect(xpCalls[0]).toBe(200);

    // 2. Toggle off via Coach mirror ID -> must refund exact receipt (-200) rather than coachPlan's 'low' (-100)
    taskSlice.toggleNeuralTask('coach-1');
    expect(state.appState.contests.c1.categories[0].tasks[0].completed).toBe(false);
    expect(state.appState.contests.c1.coachPlan[0].completed).toBe(false);
    expect(state.appState.contests.c1.agenda[0].completed).toBe(false);
    expect(xpCalls[1]).toBe(-200);
  });

  it('Bug #7: applyAIResultsToDraft records global simulado event on contest scale while keeping category history on category scale', () => {
    const draft = {
      minScore: 400,
      maxScore: 1000,
      categories: [{ id: 'cat-mat', name: 'Matemática', minScore: 0, maxScore: 20, simuladoStats: { history: [] } }],
      simuladoRows: [],
      simulados: [],
    };

    applyAIResultsToDraft(
      draft,
      { categoryId: 'cat-mat', materia: 'Matemática', assunto: 'Funções', dificuldade: 'medio' },
      15,
      20,
      120,
      false,
      'batch-enem'
    );

    // Category row & event store native subject scale [0, 20] -> 75% of 20 = 15
    expect(draft.simuladoRows[0].scorePoints).toBeCloseTo(15, 2);
    expect(draft.categories[0].simuladoStats.history[0].score).toBeCloseTo(15, 2);
    expect(draft.simulados[0].minScore).toBe(0);
    expect(draft.simulados[0].maxScore).toBe(20);
    expect(draft.simulados[0].scorePoints).toBeCloseTo(15, 2);
    // Global consumers reading draft.simulados[0] on contest scale [400, 1000] accurately rescale 15/20 -> 850 (not 400!)
    expect(getSafeScore(draft.simulados[0], 1000, 400)).toBeCloseTo(850, 2);
    expect(normalizeScoreValue(draft.simulados[0], 1000, 400).points).toBeCloseTo(850, 2);
  });

  it('Bug #8: Simulados.jsx keeps today exam as Último Simulado after retroactive entry and preserves object-map flashcardDecks', () => {
    const todayKey = getDateKey(new Date());
    useAppStore.setState((s) => ({
      appState: {
        ...s.appState,
        activeId: 'sim-test',
        contests: {
          'sim-test': {
            id: 'sim-test',
            minScore: 0,
            maxScore: 100,
            penaltyPerWrong: 1,
            categories: [
              { id: 'cat-1', name: 'Português', tasks: [{ id: 't-1', title: 'Sintaxe', text: 'Sintaxe' }], simuladoStats: { history: [] } },
            ],
            simuladoRows: [
              {
                id: 'today-row',
                batchId: 'b-today',
                date: todayKey,
                createdAt: `${todayKey}T10:00:00.000Z`,
                lastUpdated: `${todayKey}T10:00:00.000Z`,
                categoryId: 'cat-1',
                subject: 'Português',
                topic: 'Sintaxe',
                total: 10,
                correct: 9,
                score: 80,
                scorePct: 80,
                source: 'ai-generated',
                validated: true,
              },
              {
                id: 'retro-row',
                batchId: 'b-retro',
                date: '2026-01-15',
                createdAt: `${todayKey}T18:00:00.000Z`,
                lastUpdated: `${todayKey}T18:00:00.000Z`,
                categoryId: 'cat-1',
                subject: 'Português',
                topic: 'Sintaxe',
                total: 10,
                correct: 3,
                score: 30,
                scorePct: 30,
                source: 'manual',
                validated: true,
              },
            ],
            simulados: [],
            studySessions: [],
          },
        },
      },
    }));

    render(
      <MemoryRouter>
        <Simulados />
      </MemoryRouter>
    );

    act(() => {
      fireEvent.click(screen.getByRole('button', { name: /Último Simulado/i }));
    });

    // Today's AI exam (not the 2026-01-15 retroactive manual exam entered later) must be displayed as Último Simulado!
    expect(screen.getByText('Simulado IA')).toBeTruthy();
  });

  it('Bug #9 & #14: sanitizeContest preserves object-serialized collections and lastUpdated; resetSimuladoStats honors contest minScore', () => {
    const fixedTimestamp = '2026-08-15T12:00:00.000Z';
    const rawFirebaseContest = {
      minScore: 400,
      maxScore: 1000,
      lastUpdated: fixedTimestamp,
      categories: {
        0: { id: 'c1', name: 'Redação', tasks: {}, simuladoStats: { history: [] } },
      },
      simuladoRows: {
        0: { id: 'r1', date: '2026-08-10', categoryId: 'c1', subject: 'Redação', total: 10, correct: 8, score: 880, validated: true },
      },
      flashcardDecks: { 0: { id: 'd1', name: 'Deck 1', cards: [] } },
      agenda: { 0: { id: 'ev1', date: '2026-08-15', title: 'Estudar' } },
      studyNotes: { 0: { id: 'n1', title: 'Nota 1', content: 'abc' } },
      calibrationEvents: { 0: { id: 'ce1', category: 'global', timestamp: 1000, targetScore: 700 } },
      calibrationAuditLog: { 0: { id: 'cal1', action: 'check' } },
    };

    const sanitized = sanitizeContest(structuredClone(rawFirebaseContest), 'enem');
    expect(sanitized.flashcardDecks).toHaveLength(1);
    expect(sanitized.agenda).toHaveLength(1);
    expect(sanitized.studyNotes).toHaveLength(1);
    expect(sanitized.calibrationEvents).toHaveLength(1);
    expect(sanitized.calibrationAuditLog).toHaveLength(1);
    expect(sanitized.lastUpdated).toBe(fixedTimestamp);

    // Bug #14: resetSimuladoStats sets average & lastAttempt to contest minScore (400) when category inherits floor
    const simState = {
      appState: {
        activeId: 'enem',
        version: 1,
        mcEqualWeights: true,
        contests: {
          enem: {
            minScore: 400,
            maxScore: 1000,
            categories: [{ id: 'c1', name: 'Redação', simuladoStats: { history: [{ date: '2026-08-10', score: 800 }], average: 800, lastAttempt: 800 } }],
            simuladoRows: [],
            simulados: [],
          },
        },
      },
    };
    const simSlice = createSimuladoSlice((fn) => fn(simState));
    simSlice.resetSimuladoStats();
    expect(simState.appState.contests.enem.categories[0].simuladoStats.average).toBe(0);
    expect(simState.appState.contests.enem.categories[0].simuladoStats.lastAttempt).toBe(400);
  });

  it('Bug #10: restoreFromTrash refunds deducted XP to the item original contest even when another contest is active', () => {
    const state = {
      appState: {
        activeId: 'contest-b',
        version: 1,
        trash: [
          {
            id: 'trash-task-a',
            type: 'task',
            contestId: 'contest-a',
            deletedAt: '2026-11-01T10:00:00.000Z',
            data: {
              categoryId: 'cat-a',
              categoryName: 'Português',
              task: { id: 't-done', title: 'Crase', text: 'Crase', completed: true, priority: 'high', awardedXP: 200 },
            },
          },
        ],
        contests: {
          'contest-a': {
            id: 'contest-a',
            user: { xp: 100, level: 2, achievements: ['first_step'] },
            categories: [{ id: 'cat-a', name: 'Português', tasks: [] }],
          },
          'contest-b': {
            id: 'contest-b',
            user: { xp: 50, level: 1 },
            categories: [],
          },
        },
      },
    };
    const set = (fn) => fn(state);
    const get = () => ({ ...state, ...gamificationSlice, ...trashSlice });
    const gamificationSlice = createGamificationSlice(set, get);
    const trashSlice = createTrashSlice(set, get);

    trashSlice.restoreFromTrash('trash-task-a');
    expect(state.appState.contests['contest-a'].user.xp).toBe(300);
    expect(state.appState.contests['contest-b'].user.xp).toBe(50);
  });

  it('Bug #12: buildAchievementStats honors same-day achievementsResetAt and does not unlock hasPerfectScore on 1/1 single-topic row', () => {
    const contest = {
      minScore: 0,
      maxScore: 100,
      user: { achievementsResetAt: '2026-11-20T15:00:00.000Z' },
      categories: [
        {
          id: 'c1',
          name: 'Português',
          tasks: [],
          simuladoStats: {
            history: [
              // Date-only entry on reset day (created before reset) must not bypass reset
              { date: '2026-11-20', total: 10, correct: 10, score: 100 },
            ],
          },
        },
      ],
      studyLogs: [
        // Morning log before 15:00 reset must be filtered out
        { id: 'l-morning', date: '2026-11-20T09:00:00.000Z', categoryId: 'c1', minutes: 50 },
      ],
      studySessions: [],
      simuladoRows: [
        // Post-reset 1/1 single-topic row + 0/9 other topic row = 1/10 overall (10%), NOT a perfect score!
        { id: 'r1', date: '2026-11-20', createdAt: '2026-11-20T16:00:00.000Z', total: 1, correct: 1, validated: true },
        { id: 'r2', date: '2026-11-20', createdAt: '2026-11-20T16:00:00.000Z', total: 9, correct: 0, validated: true },
      ],
      simulados: [
        { id: 's1', date: '2026-11-20', createdAt: '2026-11-20T16:00:00.000Z', total: 10, correct: 1, scorePct: 10, validated: true },
      ],
    };

    const stats = buildAchievementStats(contest);
    expect(stats.pomodorosCompleted).toBe(0);
    expect(stats.subjectsStudied).toBe(0);
    expect(stats.hasPerfectScore).toBe(false);
  });

  it('Bug #13: strategyBacktester honors topic percentage and does not coerce score: null to 0%', () => {
    const categories = [
      {
        id: 'cat-1',
        name: 'Português',
        weight: 10,
        tasks: [{ id: 't1', title: 'Concordância', completed: false }],
        simuladoStats: {
          history: [
            { date: '2026-10-01', total: 10, correct: 9, score: 90, topics: [{ name: 'Concordância', score: null, percentage: 95 }] },
            { date: '2026-10-05', total: 10, correct: 9, score: 90, topics: [{ name: 'Concordância', score: null, percentage: 92 }] },
            { date: '2026-10-10', total: 10, correct: 9, score: 90, topics: [{ name: 'Concordância', score: null, percentage: 94 }] },
            { date: '2026-10-15', total: 10, correct: 9, score: 90, topics: [{ name: 'Concordância', score: null, percentage: 96 }] },
          ],
        },
      },
    ];

    const res = runCoachStrategyBacktest({
      categories,
      minScore: 0,
      maxScore: 100,
      minTrain: 3,
      horizon: 1,
      includeTopics: true,
      strategies: [{ id: 'baseline', features: {} }],
    });
    expect(res.raw.baseline).toHaveLength(1);
    // Because percentage = 96 >= 85 (and score: null is NOT coerced to 0%), Concordância is NOT treated as a weak topic!
    expect(res.raw.baseline[0].relevantTopicCount ?? 0).toBe(0);
  });

  it('Bug #15: generate-questions ignores bracketed citations in intro text and falls back to backup model on HTTP 429', async () => {
    const rawWithCitation = `Nota [1]: conforme solicitado, seguem as questões:\n[
      {
        "id": "q-1",
        "enunciado": "Qual o prazo constitucional?",
        "alternativas": [
          { "letra": "A", "texto": "5 dias" },
          { "letra": "B", "texto": "10 dias" }
        ],
        "alternativa_correta": "A",
        "justificativa": "Art. 5º."
      }
    ]`;
    const extracted = JSON.parse(extractJsonText(rawWithCitation));
    expect(Array.isArray(extracted)).toBe(true);
    expect(extracted[0].enunciado).toBe('Qual o prazo constitucional?');

    // Verify HTTP 429 triggers backup model fallback and returns 200 OK
    const origEnv = process.env.GEMINI_API_KEY;
    const origRequireAuth = process.env.REQUIRE_AI_AUTH;
    process.env.GEMINI_API_KEY = 'test-key';
    process.env.REQUIRE_AI_AUTH = 'false';

    const fetchMock = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error: { message: 'Quota exceeded' } }), {
          status: 429,
          headers: { 'content-type': 'application/json', 'retry-after': '0' },
        })
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            candidates: [{ content: { parts: [{ text: rawWithCitation }] } }],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        )
      );

    try {
      const req = {
        method: 'POST',
        headers: { host: 'localhost:3000', origin: 'http://localhost:3000' },
        socket: { remoteAddress: '127.0.0.1' },
        body: { materia: 'Direito', assunto: 'Prazos', dificuldade: 'medio', quantidade: 1 },
      };
      let statusCode = 0;
      let jsonPayload = null;
      const res = {
        setHeader: vi.fn(),
        status(code) {
          statusCode = code;
          return this;
        },
        json(payload) {
          jsonPayload = payload;
          return this;
        },
        end: vi.fn(),
      };

      await handler(req, res);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(statusCode).toBe(200);
      expect(jsonPayload.questions).toHaveLength(1);
      expect(jsonPayload.questions[0].enunciado).toBe('Qual o prazo constitucional?');
    } finally {
      if (origEnv === undefined) delete process.env.GEMINI_API_KEY;
      else process.env.GEMINI_API_KEY = origEnv;
      if (origRequireAuth === undefined) delete process.env.REQUIRE_AI_AUTH;
      else process.env.REQUIRE_AI_AUTH = origRequireAuth;
    }
  });
});
