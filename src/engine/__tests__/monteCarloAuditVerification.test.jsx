// @vitest-environment jsdom
import React from 'react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, renderHook, act, cleanup } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { useMonteCarloStats } from '../../hooks/useMonteCarloStats.js';
import { useEvolutionMC } from '../../hooks/useEvolutionMC.js';
import { AdaptivePulseStrip } from '../../components/dashboard/AdaptivePulseStrip.jsx';
import { useAppStore } from '../../store/useAppStore.js';
import { getDateKey } from '../../utils/dateHelper.js';

describe('Monte Carlo Full Audit & Bug-Fix Verification (2026)', () => {
  const originalStoreState = useAppStore.getState();

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-08-01T12:00:00Z'));
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    useAppStore.setState(originalStoreState, true);
  });

  it('1. useMonteCarloStats: re-runs simulation and busts worker cache immediately when examGroupCutoffs changes', async () => {
    const categories = [
      {
        id: 'bas1',
        name: 'Português',
        examGroup: 'basicos',
        weight: 1,
        maxScore: 100,
        minScore: 0,
        simuladoStats: {
          history: [
            { date: '2026-07-20', score: 94, total: 20, correct: 18.8 },
            { date: '2026-07-25', score: 95, total: 20, correct: 19 },
            { date: '2026-07-30', score: 96, total: 20, correct: 19.2 }
          ]
        }
      },
      {
        id: 'esp1',
        name: 'Contabilidade',
        examGroup: 'especificos',
        weight: 1,
        maxScore: 100,
        minScore: 0,
        simuladoStats: {
          history: [
            { date: '2026-07-20', score: 63, total: 20, correct: 12.6 },
            { date: '2026-07-25', score: 65, total: 20, correct: 13 },
            { date: '2026-07-30', score: 64, total: 20, correct: 12.8 }
          ]
        }
      }
    ];

    useAppStore.setState((s) => ({
      appState: {
        ...s.appState,
        activeId: 'audit-egc',
        mcEqualWeights: true,
        contests: {
          ...s.appState.contests,
          'audit-egc': {
            contestName: 'Audit EGC',
            maxScore: 100,
            minScore: 0,
            categories,
            simuladoRows: [],
            examGroupCutoffs: null,
            calibrationEvents: [],
            monteCarloHistory: []
          }
        }
      }
    }));

    const { result } = renderHook(() =>
      useMonteCarloStats({
        categories,
        goalDate: '2026-08-31',
        targetScore: 70,
        timeIndex: -1,
        timelineDates: [],
        minScore: 0,
        maxScore: 100,
        effectiveSimulateToday: false,
        simuladoRows: []
      })
    );

    await act(async () => {
      await vi.advanceTimersByTimeAsync(700);
    });

    expect(result.current.simulationData?.status).toBe('ready');
    const probBeforeCutoff = result.current.rawProbability;
    // Mean is ~80% vs target 70%, so initial probability without group cutoff should be high
    expect(probBeforeCutoff).toBeGreaterThan(75);

    // Now set a strict 80% block cutoff on 'especificos' (where user scores ~64%)
    act(() => {
      useAppStore.setState((s) => ({
        appState: {
          ...s.appState,
          contests: {
            ...s.appState.contests,
            'audit-egc': {
              ...s.appState.contests['audit-egc'],
              examGroupCutoffs: { especificos: 80 }
            }
          }
        }
      }));
    });

    await act(async () => {
      await vi.advanceTimersByTimeAsync(700);
    });

    const probAfterCutoff = result.current.rawProbability;
    expect(probAfterCutoff).toBeLessThan(20);
    expect(probAfterCutoff).toBeLessThan(probBeforeCutoff - 50);
  });

  it('2. useMonteCarloStats: synchronizes simulationData.data.kdeData peak with bias-calibrated projectedMean and CI', async () => {
    const categories = [
      {
        id: 'cat1',
        name: 'Direito Administrativo',
        maxScore: 100,
        minScore: 0,
        simuladoStats: {
          history: [
            { date: '2026-07-10', score: 74, total: 20, correct: 14.8 },
            { date: '2026-07-20', score: 75, total: 20, correct: 15 },
            { date: '2026-07-30', score: 76, total: 20, correct: 15.2 }
          ]
        }
      }
    ];

    // Settled optimistic calibration events (predicted ~85, observed ~70 => strong negative biasCorrectionPct)
    const settledEvents = [
      {
        id: 'ev1',
        timestamp: new Date('2026-07-05T10:00:00Z').getTime(),
        forecastDay: '2026-07-15',
        category: 'global',
        categoryId: null,
        horizonDays: 30,
        probability: 0.85,
        targetScore: 75,
        minScore: 0,
        maxScore: 100,
        forecastMean: 86,
        forecastLow: 82,
        forecastHigh: 90,
        observedScore: 68,
        observed: 0
      },
      {
        id: 'ev2',
        timestamp: new Date('2026-07-10T10:00:00Z').getTime(),
        forecastDay: '2026-07-25',
        category: 'global',
        categoryId: null,
        horizonDays: 30,
        probability: 0.85,
        targetScore: 75,
        minScore: 0,
        maxScore: 100,
        forecastMean: 85,
        forecastLow: 81,
        forecastHigh: 89,
        observedScore: 69,
        observed: 0
      },
      {
        id: 'ev3',
        timestamp: new Date('2026-07-15T10:00:00Z').getTime(),
        forecastDay: '2026-07-29',
        category: 'global',
        categoryId: null,
        horizonDays: 30,
        probability: 0.82,
        targetScore: 75,
        minScore: 0,
        maxScore: 100,
        forecastMean: 84,
        forecastLow: 80,
        forecastHigh: 88,
        observedScore: 70,
        observed: 0
      }
    ];

    useAppStore.setState((s) => ({
      appState: {
        ...s.appState,
        activeId: 'audit-kde',
        mcEqualWeights: true,
        contests: {
          ...s.appState.contests,
          'audit-kde': {
            contestName: 'Audit KDE',
            maxScore: 100,
            minScore: 0,
            categories,
            simuladoRows: [],
            calibrationEvents: settledEvents,
            monteCarloHistory: []
          }
        }
      }
    }));

    const { result } = renderHook(() =>
      useMonteCarloStats({
        categories,
        goalDate: '2026-08-31',
        targetScore: 75,
        timeIndex: -1,
        timelineDates: [],
        minScore: 0,
        maxScore: 100,
        effectiveSimulateToday: false,
        simuladoRows: []
      })
    );

    await act(async () => {
      await vi.advanceTimersByTimeAsync(700);
    });

    const shift = result.current.projectedMean - result.current.rawProjectedMean;
    expect(shift).toBeLessThan(-3);

    const kde = result.current.simulationData?.data?.kdeData;
    expect(Array.isArray(kde)).toBe(true);
    expect(kde.length).toBeGreaterThan(10);

    const peakPoint = kde.reduce((best, pt) => (pt.y > best.y ? pt : best), kde[0]);
    expect(peakPoint.y).toBeCloseTo(1, 3);
    expect(Math.abs(peakPoint.x - result.current.projectedMean)).toBeLessThan(
      Math.abs(peakPoint.x - result.current.rawProjectedMean)
    );
    expect(Math.abs(peakPoint.x - result.current.projectedMean)).toBeLessThan(3);
  });

  it('3. useEvolutionMC: ignores manual-error-notebook, phantom 0s attempts, and future-dated entries', async () => {
    const todayKey = getDateKey(new Date());
    const cleanCat = {
      id: 'cat-clean',
      name: 'Direito Tributário',
      minScore: 0,
      maxScore: 100,
      simuladoStats: {
        history: [
          { date: '2026-07-20', score: 85, total: 20, correct: 17 },
          { date: todayKey, score: 86, total: 20, correct: 17 }
        ]
      }
    };

    const noisyCat = {
      ...cleanCat,
      id: 'cat-noisy',
      simuladoStats: {
        history: [
          ...cleanCat.simuladoStats.history,
          { date: todayKey, score: 0, total: 50, correct: 0, source: 'manual-error-notebook' },
          { date: todayKey, score: 0, total: 0, correct: 0, timeSpent: 0 },
          { date: '2099-01-01', score: 0, total: 20, correct: 0 }
        ]
      }
    };

    const { result: cleanHook } = renderHook(() =>
      useEvolutionMC({
        focusCategory: cleanCat,
        categoryLevels: { 'cat-clean': 85.5 },
        projectDays: 30,
        targetScore: 75,
        minScore: 0,
        maxScore: 100
      })
    );

    const { result: noisyHook } = renderHook(() =>
      useEvolutionMC({
        focusCategory: noisyCat,
        categoryLevels: { 'cat-noisy': 85.5 },
        projectDays: 30,
        targetScore: 75,
        minScore: 0,
        maxScore: 100
      })
    );

    await act(async () => {
      await vi.advanceTimersByTimeAsync(900);
    });

    expect(cleanHook.current.activeMcResult).not.toBeNull();
    expect(noisyHook.current.activeMcResult).not.toBeNull();
    expect(noisyHook.current.activeMcResult.projectedMean).toBeCloseTo(
      cleanHook.current.activeMcResult.projectedMean,
      2
    );
    expect(noisyHook.current.activeMcResult.probability).toBeCloseTo(
      cleanHook.current.activeMcResult.probability,
      1
    );
    expect(noisyHook.current.activeMcResult.projectedMean).toBeGreaterThan(80);
  });

  it('4. AdaptivePulseStrip: shows negative downside protection cleanly and ignores phantom 0s/0% attempts', () => {
    const cleanCategories = [
      {
        id: 'cat-crit',
        name: 'Contabilidade Pública',
        weight: 2,
        minCutoff: 88,
        simuladoStats: {
          history: [
            { date: '2026-07-20', score: 95, total: 20, correct: 19 },
            { date: '2026-07-23', score: 96, total: 20, correct: 19 },
            { date: '2026-07-25', score: 95, total: 20, correct: 19 }
          ]
        }
      },
      {
        id: 'cat-ok',
        name: 'Português',
        weight: 1,
        simuladoStats: {
          history: [
            { date: '2026-07-20', score: 94, total: 20, correct: 19 },
            { date: '2026-07-25', score: 95, total: 20, correct: 19 }
          ]
        }
      }
    ];

    const noisyCategories = [
      {
        ...cleanCategories[0],
        simuladoStats: {
          history: [
            ...cleanCategories[0].simuladoStats.history,
            { date: '2026-07-26', score: 0, total: 0, correct: 0, timeSpent: 0 }
          ]
        }
      },
      cleanCategories[1]
    ];

    const { container: cleanContainer } = render(
      <MemoryRouter>
        <AdaptivePulseStrip
          categories={cleanCategories}
          studyLogs={[]}
          flashcardDecks={[]}
          targetScore={75}
          minScore={0}
          maxScore={100}
        />
      </MemoryRouter>
    );
    const cleanText = cleanContainer.textContent;
    cleanup();

    const { container } = render(
      <MemoryRouter>
        <AdaptivePulseStrip
          categories={noisyCategories}
          studyLogs={[]}
          flashcardDecks={[]}
          targetScore={75}
          minScore={0}
          maxScore={100}
        />
      </MemoryRouter>
    );

    expect(container.textContent).toContain('Alavanca #1: Contabilidade Pública');
    expect(container.textContent).toMatch(/proteger -\d+(\.\d+)?pp/);
    expect(container.textContent).not.toContain('--');
    expect(container.textContent).toBe(cleanText);
  });
});
