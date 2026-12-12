import { describe, expect, it } from 'vitest';
import { computeDailySummaryMetrics, refreshDailySummaries } from '../../store/slices/simuladoLifecycle';
import { createSimuladoSlice } from '../../store/slices/createSimuladoSlice';
import { repairContestHistory, sanitizeContest } from '../../store/schemas';
import { deduplicateSimulados, mergeQuestionResult, migrateContestData } from '../measurement';
import { reconcileContestCategoriesHistory, summarizeExamRows } from '../simuladoReconciler';

const date = '2026-05-15';
const first = { id: 'a', name: 'Direito', weight: 10 };
const second = { id: 'b', name: 'Direito', weight: 1 };
const manual = { date, subject: first.name, source: 'manual', categoryId: first.id, total: 10 };

describe('Pontuação entre cadastro, importação e exclusão', () => {
  it('mantém a quantidade de acertos mesmo com nota líquida ou TRI e respeita a invalidação do registro', () => {
    const entry = { ...manual, correct: 6, penaltyPerWrong: 1, scorePoints: 20 };
    const simuladoRows = [entry, { ...entry, correct: 4, scorePoints: 75, valid: false }];
    const migrated = migrateContestData({ simuladoRows, minScore: 0, maxScore: 100 });
    expect(migrated.simuladoRows[0]).toMatchObject({ correct: 6, scorePoints: 20 });
    expect(migrated.simuladoRows[1]).toMatchObject({ correct: 4, scorePoints: 75, valid: false });
  });

  it('mantém provas diferentes que têm a mesma matéria, data e nota', () => {
    const a = { ...manual, batchId: '1', correct: 7 };
    const b = { ...a, batchId: '2' };
    expect(deduplicateSimulados([a, b, a], { maxScore: 100 })).toHaveLength(2);
  });

  it('não inventa acertos em resumo manual importado com nota e quantidade de questões', () => {
    const row = { ...manual, scorePoints: 73 };
    const event = { ...row, type: 'auto-analyzer' };
    const migrated = migrateContestData({ simulados: [event], simuladoRows: [row], minScore: 0, maxScore: 100 });
    for (const entry of [...migrated.simulados, ...migrated.simuladoRows, ...deduplicateSimulados([event])]) {
      expect(entry.correct).toBeUndefined();
    }
    const [summary] = refreshDailySummaries([{ ...event, correct: 0 }], migrated.simuladoRows, new Set([date]), migrated, date);
    expect(summary).toMatchObject({ total: 10, scorePoints: 73 });
    expect(summary.correct).toBeUndefined();
    const [category] = reconcileContestCategoriesHistory([first], migrated.simuladoRows, 100, 0);
    expect(category.simuladoStats.history[0].topics[0]).toMatchObject({ total: 10, percentage: 73 });
    expect(category.simuladoStats.history[0].topics[0].correct).toBeUndefined();
    const [again] = reconcileContestCategoriesHistory([category], [], 100, 0);
    expect(again.simuladoStats.history[0].correct).toBeUndefined();
    expect(again.simuladoStats.lastAttempt).toBe(73);
  });

  it('mantém o ID numérico zero isolado de uma disciplina homônima', () => {
    const [a, b] = reconcileContestCategoriesHistory(
      [{ ...first, id: 0 }, second],
      [{ ...manual, categoryId: 0, correct: 2 }, { ...manual, categoryId: second.id, correct: 9 }]
    );
    expect(a.simuladoStats.lastAttempt).toBe(20);
    expect(b.simuladoStats.lastAttempt).toBe(90);
  });

  it('hidrata nota manual de 73 com penalidade sem descontar erros ou estimar acertos', () => {
    const row = { ...manual, scorePoints: 73, penaltyPerWrong: 1, topic: 'Atos' };
    const contest = { categories: [first], simuladoRows: [row], penaltyPerWrong: 1 };
    const repaired = repairContestHistory(contest);
    const once = sanitizeContest(contest, 'prova');
    const twice = sanitizeContest(once, 'prova');
    for (const result of [repaired, once, twice]) {
      const [entry] = result.categories[0].simuladoStats.history;
      expect(entry).toMatchObject({ score: 73, total: 10, topics: [{ percentage: 73 }] });
      expect(entry.correct).toBeUndefined();
      expect(entry.topics[0].correct).toBeUndefined();
      expect(entry.netPoints).toBeUndefined();
      expect(result.categories[0].simuladoStats.lastAttempt).toBe(73);
    }
    const [direct] = repairContestHistory([row]);
    expect(direct.correct).toBeUndefined();
    expect(direct.score).toBe(73);
  });

  it('hidrata os acertos reais de linhas em percentual e cobra a penalidade original de cada linha', () => {
    const a = { ...manual, correct: 6, blanks: 2, score: 40, scorePct: 40, isPercentage: true, scoreUnit: 'pct' };
    const b = { ...manual, correct: 4, penaltyPerWrong: 0 };
    const result = repairContestHistory({ categories: [first], simuladoRows: [a, b], penaltyPerWrong: 1 });
    expect(result.categories[0].simuladoStats.history[0]).toMatchObject({
      total: 20, correct: 10, blanks: 2, score: 40, penaltyPerWrong: 0.25, netPoints: 8,
      topics: [{ total: 20, correct: 10, percentage: 40 }],
    });
    const [percent] = repairContestHistory([{ ...a, penaltyPerWrong: 1 }]);
    expect(percent).toMatchObject({ total: 10, correct: 6, score: 40 });
    const existing = sanitizeContest({
      categories: [{ ...first, simuladoStats: { history: [a, { ...b, date: '2026-05-16' }] } }],
      penaltyPerWrong: 1,
    });
    expect(existing.categories[0].simuladoStats.history.map(h => h.score)).toEqual([40, 40]);
  });

  it('hidrata notas em domínio negativo assimétrico e preserva a escala após releitura', () => {
    const [negative] = repairContestHistory([{ ...manual, correct: 4, penaltyPerWrong: 1 }], 100, -25);
    expect(negative.score).toBe(-20);
    const original = { ...manual, scorePoints: 73, sourceMinScore: 0, sourceMaxScore: 100 };
    const firstRead = repairContestHistory([original], 40, 0);
    expect(firstRead[0].score).toBe(29.2);
    expect(repairContestHistory(firstRead, 40, 0)[0].score).toBe(29.2);
  });

  it('hidrata tópicos aninhados sem trocar os nomes, penalidades nem duplicar o tempo do registro', () => {
    const row = { ...manual, total: 0, timeSpent: 300, timedQuestoes: 20, topics: [
      { name: 'Atos', total: 10, correct: 6, blanks: 2 },
      { name: 'Prazos', total: 10, correct: 4, penaltyPerWrong: 0 },
    ] };
    const result = sanitizeContest({ categories: [first], simuladoRows: [row], penaltyPerWrong: 1 });
    expect(result.categories[0].simuladoStats.history[0]).toMatchObject({
      total: 20, correct: 10, score: 40, netPoints: 8, timeSpent: 300, timedQuestoes: 20,
      topics: [{ name: 'Atos', percentage: 40 }, { name: 'Prazos', percentage: 40 }],
    });
  });

  it('atualiza os metadados de uma nota ao retirar a penalidade e os brancos', () => {
    const saved = { ...manual, correct: 6, blanks: 2, penaltyPerWrong: 1, netPoints: 4 };
    const edited = mergeQuestionResult(saved, { total: 10, correct: 10, penaltyPerWrong: 0 }, 100, 0);
    expect(edited.scorePoints).toBe(100);
    expect(edited.blanks ?? 0).toBe(0);
    expect(edited.penaltyPerWrong).toBe(0);
    expect(edited.netPoints).toBeUndefined();
  });

  it('aplica os pesos fracionários antes de converter a nota à escala Cebraspe', () => {
    const contest = { categories: [first, second], mcEqualWeights: false, mcWeights: { a: 0.25, b: 0.75 },
      minScore: -120, maxScore: 120, penaltyPerWrong: 1 };
    const rows = [{ ...manual, correct: 2 }, { ...manual, categoryId: 'b', correct: 9 }];
    // (-72 × 0,25) + (96 × 0,75) = 54 pontos.
    expect(computeDailySummaryMetrics(rows, contest, -120, 120)).toMatchObject({ score: 54, scorePct: 72.5 });
    const [daily] = refreshDailySummaries([{ type: 'auto-analyzer', date }], rows, new Set([date]), contest, date);
    expect(daily).toMatchObject({ scorePoints: 54, scorePct: 72.5 });
  });

  it('usa peso um para matéria sem peso de prova configurado e exclui peso zero', () => {
    const contest = { categories: [first, second, { id: 'c', name: 'Português' }],
      mcEqualWeights: false, mcWeights: { b: 3, c: 0 } };
    const rows = [{ ...manual, correct: 2 }, { ...manual, categoryId: 'b', correct: 10 },
      { ...manual, categoryId: 'c', correct: 0 }];
    expect(computeDailySummaryMetrics(rows, contest, 0, 100).score).toBe(80);
    expect(computeDailySummaryMetrics(rows, { ...contest, mcEqualWeights: true }, 0, 100).score).toBe(40);
  });

  it('reconcilia percentuais de linhas manuais legadas com escala negativa', () => {
    const row = { ...manual, correct: 3, blanks: 1, penaltyPerWrong: 1, scorePct: 0, scoreUnit: 'pct', isPercentage: true };
    expect(summarizeExamRows([row], 120, -120)).toMatchObject({ score: -36, correct: 3 });
    const [category] = reconcileContestCategoriesHistory([first], [row], 120, -120);
    expect(category.simuladoStats.lastAttempt).toBe(-36);
  });

  it('preserva nota informada de outra linha e histórico de disciplina homônima após exclusão', () => {
    const contest = {
      categories: [
        { ...first, simuladoStats: { history: [{ date, score: 40, total: 10, correct: 4 }] } },
        { ...second, simuladoStats: { history: [{ date, score: 90 }] } },
      ],
      simuladoRows: [{ ...manual, id: 'excluir', correct: 4 }, { ...manual, id: 'manter', total: 0, scorePoints: 72 }],
      simulados: [],
    };
    const state = { appState: { activeId: 'prova', contests: { prova: contest } } };
    createSimuladoSlice(fn => fn(state)).deleteSimulado('excluir');
    expect(contest.categories[0].simuladoStats.history).toMatchObject([{ date, score: 72 }]);
    expect(contest.categories[1].simuladoStats.history).toEqual([{ date, score: 90 }]);
  });
});
