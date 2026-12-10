import { describe, expect, it } from 'vitest';
import { applyAIResultsToDraft } from '../aiSaveHelper.js';
import { mergeContestCategoriesPure } from '../cloudSyncMerge.js';
import {
  combinedPenaltyPerWrong, computeCategorySimCounts, computeCategorySimuladoStats, reconcileContestCategoriesHistory
} from '../simuladoReconciler.js';

const cat = { id: 'port', name: 'Português', simuladoStats: { history: [] } };
const common = { date: '2026-12-01', categoryId: cat.id, topic: 'Sintaxe', total: 10 };
const rows = [
  { ...common, id: 'r1', batchId: 'manhã', correct: 6, blanks: 2, penaltyPerWrong: 1 },
  { ...common, id: 'r2', batchId: 'tarde', correct: 4, penaltyPerWrong: 0 }
];
const read = (data, categories = [cat]) =>
  reconcileContestCategoriesHistory(categories, data, 100, 0, { penaltyPerWrong: 1 });

describe('daily evidence across exam attempts', () => {
  it.each([true, false])('preserves and deduplicates createdAt-only exams on merge (prefer cloud: %s)', (preferCloud) => {
    const attempt = { createdAt: '2026-11-18', total: 10, correct: 7 };
    const local = { ...cat, simuladoStats: { history: [attempt, { ...attempt, createdAt: '2026-11-19' }] } };
    const cloud = { ...cat, simuladoStats: { history: [{ ...attempt, date: attempt.createdAt }] } };
    const [merged] = mergeContestCategoriesPure([local], [cloud], preferCloud);
    const [again] = mergeContestCategoriesPure([merged], [cloud], preferCloud);
    expect(again.simuladoStats.history).toEqual(merged.simuladoStats.history);
    expect(merged.simuladoStats.history.map(h => h.date)).toEqual(['2026-11-18', '2026-11-19']);
    expect(merged.simuladoStats.lastAttempt).toBe(70);
  });

  it('keeps the last actual attempt and its average after an invalid or error-notebook entry', () => {
    const history = [
      { date: '2026-11-01', total: 10, correct: 7 },
      { date: '2026-11-02', source: 'manual-error-notebook', total: 1, correct: 0 },
      { date: '2026-11-03', valid: false, total: 10, correct: 10 }
    ];
    expect(computeCategorySimuladoStats(cat, history)).toMatchObject({
      lastAttempt: 70, averagePerExam: 70, averagePerQuestion: 70, history
    });
    expect(read([], [{ ...cat, simuladoStats: { history } }])[0].simuladoStats.history).toHaveLength(1);
  });
  it('charges each wrong answer under its original marking scheme and ignores blanks', () => {
    // 2 errors cost one point each; the other 6 errors have no deduction.
    expect(combinedPenaltyPerWrong(rows, 1)).toBe(2 / 8);
    const result = read(rows);
    expect(result[0].simuladoStats.history[0]).toMatchObject({
      total: 20, correct: 10, blanks: 2, score: 40, netPoints: 8,
      topics: [{ total: 20, correct: 10, percentage: 40 }]
    });
    expect(read(rows, result)[0].simuladoStats.history[0].score).toBe(40);
    expect(read([rows[1]])[0].simuladoStats.lastAttempt).toBe(40);
  });

  it('counts both recorded batches once even with repeated source summaries', () => {
    const result = read(rows);
    expect(computeCategorySimCounts(result, rows, rows)[0].count).toBe(2);
    expect(computeCategorySimCounts(result, [], [])[0].count).toBe(2);
  });

  it('adds matching topics for two independent historical exams if raw rows are unavailable', () => {
    const history = rows.map(row => ({ ...row, topics: [{ ...row, name: row.topic }] }));
    const result = read([], [{ ...cat, simuladoStats: { history } }]);
    expect(result[0].simuladoStats.history[0]).toMatchObject({
      total: 20, correct: 10, blanks: 2, score: 40, netPoints: 8,
      topics: [{ total: 20, correct: 10, percentage: 40 }]
    });
  });

  it('keeps the AI-save row and topic consistent with the reconciled daily score', () => {
    const draft = { maxScore: 100, penaltyPerWrong: 1, categories: [
      { id: cat.id, name: cat.name }, { id: 'other', name: cat.name }
    ] };
    for (const row of rows) {
      applyAIResultsToDraft(draft, {
        categoryId: cat.id, materia: cat.name, assunto: row.topic, blanks: row.blanks ?? 0,
        penaltyPerWrong: row.penaltyPerWrong,
      }, row.correct, row.total, 60, false, row.batchId);
    }
    expect(draft.simuladoRows.map(row => row.scorePoints)).toEqual([40, 40]);
    const day = draft.categories[0].simuladoStats.history[0];
    expect(day).toMatchObject({ score: 40, topics: [{ total: 20, percentage: 40 }] });
    expect(read(draft.simuladoRows, draft.categories)[0].simuladoStats.lastAttempt).toBe(40);
    expect(draft.categories[1].simuladoStats).toBeUndefined();
  });
});
