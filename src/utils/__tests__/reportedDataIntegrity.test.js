import { describe, expect, it, vi } from 'vitest';
import { mergeAppStatePure } from '../cloudSyncMerge.js';
import { countPomodorosToday, countPomodorosTotal } from '../analytics.js';
import { quarantineRaw } from '../storageSafe.js';
import { normalizeTaskStatus } from '../coachText.js';
import { extractObservabilitySeries } from '../coachObservability.js';
import { evaluateContestMaturity } from '../../engine/adaptive/adaptiveMaturityEngine.js';
import { repairContestHistory } from '../../store/schemas.js';
import { reconcileContestCategoriesHistory } from '../simuladoReconciler.js';
import { computeCategoryDiagnostics } from '../../engine/diagnostics.js';
import { shrinkCoreStateForFirestore } from '../../hooks/useCloudSync.js';

describe('reported data-integrity regressions', () => {
  it('does not hydrate malformed cloud state on a first access', () => {
    expect(mergeAppStatePure(null, {})).toBeNull();
  });

  it('counts independent study logs and sessions without double-counting linked pairs', () => {
    const now = new Date().toISOString();
    const logs = [{ id: 'log-1', date: now, minutes: 30 }];
    const sessions = [
      { id: 'session-1', startTime: now, duration: 25, logReferenceId: 'log-1' },
      { id: 'session-2', startTime: now, duration: 25 },
    ];
    expect(countPomodorosTotal(logs, sessions, 25)).toBe(2);
    expect(countPomodorosToday(logs, 25, 0, sessions)).toBe(2);
  });

  it('keeps two quarantine entries when Date.now collides', () => {
    localStorage.clear();
    vi.spyOn(Date, 'now').mockReturnValue(123456789);
    quarantineRaw('dados', 'primeiro');
    quarantineRaw('dados', 'segundo');
    const keys = Object.keys(localStorage).filter((key) => key.startsWith('quarantine:dados:'));
    expect(keys).toHaveLength(2);
    expect(keys).toContain('quarantine:dados:123456789');
    expect(keys).toContain('quarantine:dados:123456789-1');
    vi.restoreAllMocks();
  });

  it('normalizes imported completed boolean/string values', () => {
    expect(normalizeTaskStatus({ completed: 1 })).toBe('completed');
    expect(normalizeTaskStatus({ completed: 'true' })).toBe('completed');
  });

  it('deduplicates observability IDs using the latest update', () => {
    const rows = [
      { id: 0, date: '2026-01-01', score: 80, lastUpdated: '2026-01-02' },
      { id: 0, date: '2026-01-01', score: 90, lastUpdated: '2026-01-03' },
      { id: 'b', date: '2026-01-02', score: 70 },
      { id: 'c', date: '2026-01-03', score: 75 },
      { id: 'd', date: '2026-01-04', score: 80 },
    ];
    const result = extractObservabilitySeries(rows, {
      volatilityWindow: 3,
      demeanBySubject: false,
    });
    expect(result.scores).toContain(90);
    expect(result.scores.filter((score) => score === 90)).toHaveLength(1);
    expect(result.scores.filter((score) => score === 80)).toHaveLength(1);
  });

  it('counts independent study sessions and deduplicates overlapping simulator sources', () => {
    const categories = [
      { id: 'c1', simuladoStats: { history: Array.from({ length: 6 }, (_, i) => ({
        id: `h-${i}`, date: `2026-01-${String(i + 1).padStart(2, '0')}`, score: 60,
      })) } },
      { id: 'c2', simuladoStats: { history: [
        { id: 'h-6', date: '2026-01-07', score: 60 },
      ] } },
    ];
    const simuladoRows = [
      ...Array.from({ length: 2 }, (_, i) => ({
        id: `h-${i}`, date: `2026-01-${String(i + 1).padStart(2, '0')}`, score: 60,
      })),
      ...Array.from({ length: 4 }, (_, i) => ({
        id: `r-${i}`, date: `2026-02-${String(i + 1).padStart(2, '0')}`, score: 60,
      })),
    ];
    const studySessions = Array.from({ length: 10 }, (_, i) => ({
      id: `s-${i}`,
      startTime: `2026-01-${String(i + 1).padStart(2, '0')}T12:00:00Z`,
      duration: 30,
    }));

    const result = evaluateContestMaturity({
      categories,
      simuladoRows,
      studySessions,
    });
    expect(result.stage).toBeGreaterThanOrEqual(3);
  });

  it('clamps blanks to the remaining questions in schema and reconciliation paths', () => {
    const normalized = repairContestHistory([
      { id: 'r1', date: '2026-01-01', correct: 8, total: 10, blanks: 5, score: 30 },
    ], 100, 0);
    expect(normalized[0].blanks).toBe(2);

    const reconciled = reconcileContestCategoriesHistory(
      [{ id: 'c1', name: 'Direito', simuladoStats: { history: [] } }],
      [{ id: 'r1', categoryId: 'c1', subject: 'Direito', date: '2026-01-01', correct: 8, total: 10, blanks: 5, score: 30 }],
      100,
      0
    );
    expect(reconciled[0].simuladoStats.history[0].blanks).toBe(2);
  });

  it('keeps numeric category id 0 in category diagnostics', () => {
    const result = computeCategoryDiagnostics({
      categoryId: 0,
      studySessions: [
        { categoryId: 0, duration: 60 },
        { categoryId: 1, duration: 120 },
      ],
      simulados: [
        { categoryId: 0, total: 10, correct: 8 },
        { categoryId: 1, total: 10, correct: 5 },
      ],
    });
    expect(result.efficiency.totalMinutes).toBe(60);
    expect(result.efficiency.totalQuestions).toBe(10);
  });

  it('shrinks oversized root backup documents without dropping sync metadata', () => {
    const coreState = {
      activeId: 'c1',
      contestIds: ['c1'],
      version: 4,
      lastUpdated: '2026-12-11T00:00:00Z',
      _syncVersion: 4,
      _syncTimestamp: 123,
      _lastBackup: '2026-12-11T00:00:00Z',
      trash: [{ id: 'trash-1', data: { payload: 'x'.repeat(1_200_000) } }],
      dashboardFilter: 'all',
    };
    const safeState = shrinkCoreStateForFirestore(coreState);
    expect(safeState.trash).toEqual([]);
    expect(safeState.activeId).toBe('c1');
    expect(safeState.contestIds).toEqual(['c1']);
    expect(new TextEncoder().encode(JSON.stringify(safeState)).byteLength).toBeLessThan(1_000_000);
    expect(coreState.trash).toHaveLength(1);
  });
});
