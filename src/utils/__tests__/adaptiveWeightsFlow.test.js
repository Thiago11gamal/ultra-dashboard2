import { describe, expect, it } from 'vitest';
import { computeAdaptiveCoachWeight, computeAdaptiveSignal } from '../adaptiveMath';
import { deriveAdaptiveRiskThresholds, deriveBacktestWeights, deriveCoachAdaptiveParams } from '../coachAdaptive';
import { resolveCoachEffectiveWeight } from '../coach/coachEvolutionSignals';
import { getCombinedHistory } from '../coach/coachHistory';
import { resolveCanonicalNextMission } from '../canonicalNextMission';
import { reconcileContestCalibration } from '../simuladoCalibration';
import { buildSubjectsOpts } from '../../hooks/mcStatsHelpers';
import { sanitizeContest } from '../../store/schemas';
import { generateAnalyticsStats } from '../../engine/analyticsStats';
import {
  aggregateDailySubjectScores, applyPlanningWeights, buildExamWeights, resolveExamWeight, updateExamWeight
} from '../weightedSubjectScore';

const date = '2025-03-03';
const category = (id, weight) => ({
  id, name: 'Direito', weight, tasks: [{ id: 't' + id, title: 'Atos', priority: 'high' }]
});

describe('Pesos do concurso e sinais adaptativos', () => {
  it('preserva frações, zeros e pesos ausentes na leitura e edição de homônimas', () => {
    const categories = [category(0, 10), category('b', 9), { id: 'c', name: 'Português', weight: 2 }];
    const weights = updateExamWeight(categories, { b: 0 }, '0', '0,25');
    expect(weights).toEqual({ 0: 0.25, b: 0 });
    expect(buildExamWeights(categories, weights, false)).toMatchObject({ 0: 0.25, b: 0, c: 1 });
    expect(applyPlanningWeights(categories, weights, false).map(c => c.weight)).toEqual([0.25, 0, 1]);
    expect(applyPlanningWeights(categories, weights, true)).toBe(categories);
    expect(resolveExamWeight(categories[1], weights, true)).toBe(1);
    expect(resolveCoachEffectiveWeight(categories[0], categories, {
      mcWeights: weights, mcEqualWeights: false
    }).rawWeight).toBe(0.25);
    const imported = sanitizeContest({ categories: [
      { id: 'a', name: 'Direito', weight: '0,25' },
      { id: 'b', name: 'Informática', weight: ' ' },
      { id: 'c', name: 'Português', weight: 0 }
    ] });
    expect(imported.categories.map(c => c.weight)).toEqual([0.25, 10, 0]);
  });

  it('agrupa as questões por matéria antes de aplicar o peso no dia', () => {
    const records = [
      { date: 2, subject: 'a', score: 100, volume: 90, weight: 0.25 },
      { date: 2, subject: 'a', score: 0, volume: 10, weight: 0.25 },
      { date: 2, subject: 'b', score: 50, volume: 10, weight: 0.75 },
      { date: 1, subject: 'b', score: 0, volume: 1, weight: 0.75 },
      { date: 3, subject: 'excluded', score: 100, volume: 50, weight: 0 }
    ];
    expect(aggregateDailySubjectScores(records)).toEqual([
      { date: 1, score: 0, weight: 0.75 }, { date: 2, score: 60, weight: 32.5 }
    ]);
    const categoryStats = [category(0, 0.25), category('b', 0), category('c', 0.75)];
    const subjects = buildSubjectsOpts({ categoryStats }, {}, { isFuture: true, minScoreVal: 0, maxScoreVal: 100 });
    expect(subjects.map(s => [s.id, s.weight])).toEqual([[0, 0.25], ['c', 0.75]]);
  });

  it('respeita a escala local menor que o piso do concurso após restaurar um backup', () => {
    const contest = sanitizeContest({
      settings: { minScore: 200, maxScore: 1000 },
      categories: [{
        id: 0, name: 'Direito', maxScore: 100, tasks: [{ id: 0, title: 'Atos' }],
        simuladoStats: { history: { one: { date, scorePoints: 20, scoreUnit: 'points' } } }
      }]
    });
    expect(contest.categories[0]).toMatchObject({ id: '0', minScore: 0, maxScore: 100 });
    expect(contest.categories[0].tasks[0].id).toBe('0');
    const stats = generateAnalyticsStats({
      categories: contest.categories, debouncedWeights: { 0: 0.25 }, timelineDates: [date],
      timeIndex: 0, minScore: 200, maxScore: 1000
    });
    expect(stats.globalHistory[0].score).toBeCloseTo(360, 5);
  });

  it('usa o mesmo sinal para séries equivalentes em escalas diferentes', () => {
    const scores = [45, 50, 60, 55, 80, 65, 90, 70, 80];
    const expected = computeAdaptiveCoachWeight(scores);
    const params = values => values.map((score, index) => ({ score, date: '2025-03-0' + (index + 1) }));
    const reference = deriveCoachAdaptiveParams(params(scores));
    for (const [min, max] of [[-120, 120], [400, 1000]]) {
      const transformed = scores.map(n => min + n * (max - min) / 100);
      const actual = computeAdaptiveCoachWeight(transformed, max, min);
      expect(actual.confidenceWeight).toBeCloseTo(expected.confidenceWeight, 8);
      expect(actual.effectiveN).toBeCloseTo(expected.effectiveN, 8);
      const adaptive = deriveCoachAdaptiveParams(params(transformed), max, {}, min);
      expect(adaptive.minWeight).toBeCloseTo(reference.minWeight, 8);
      expect(adaptive.scoreClampDelta / (max - min)).toBeCloseTo(reference.scoreClampDelta / 100, 8);
    }
  });

  it('distingue zero observado, dado ausente e volatilidade estimada', () => {
    const scores = [40, 50, 60, 70];
    const incomplete = [null, '', false, ' ', ...scores];
    expect(deriveAdaptiveRiskThresholds(incomplete)).toEqual({ danger: 34, safe: 92 });
    expect(deriveAdaptiveRiskThresholds(scores, 0)).toEqual({ danger: 27, safe: 88 });
    expect(deriveBacktestWeights(incomplete)).toEqual(deriveBacktestWeights(scores));
    expect(deriveBacktestWeights([null, false, '', 0]).effectiveN).toBe(1);
    expect(computeAdaptiveSignal({ one: { value: 0 }, two: { score: 70 }, invalid: { valid: false, score: 4 },
      missing: { score: null, date: '2001-01-01' } })).toEqual(computeAdaptiveSignal([0, 70]));
  });

  it('mantém apenas um resumo manual por dia sem absorver o simulado independente da IA', () => {
    const row = { date, categoryId: 'a', total: 10, correct: 6 };
    const history = getCombinedHistory([
      { ...row, id: 'manual1', source: 'manual', batchId: 'm1' },
      { ...row, id: 'manual2', source: 'manual', batchId: 'm2' },
      { ...row, id: 'ai', source: 'ai-generated', batchId: 'ai1' }
    ], [{ date, id: 'report', type: 'auto-analyzer', total: 20, correct: 12, batchId: 'm1' }]);
    expect(history.map(s => s.batchId).sort()).toEqual(['ai1', 'm1']);
  });

  it('calibra com a escala do concurso, sem usar uma prova futura ou matéria com peso zero', () => {
    const contest = {
      categories: [category(0, 10), category('b', 1)], settings: { minScore: -120, maxScore: 120 },
      mcWeights: { 0: '0,25', b: 0 }, mcEqualWeights: false,
      calibrationEvents: [{ category: 'global', timestamp: 1000, targetScore: 50 }],
      simuladoRows: [{ date: '2099-01-01', categoryId: '0', scorePct: 100 }, { date, categoryId: 'b', scorePct: 10 }]
    };
    reconcileContestCalibration(contest);
    expect(contest.calibrationEvents[0].observed).toBeUndefined();
    contest.simuladoRows.push({ date, categoryId: '0', scorePct: 75 });
    reconcileContestCalibration(contest);
    expect(contest.calibrationEvents[0]).toMatchObject({ observedScore: 60, observed: 1 });
  });

  it('não reativa P0 na próxima missão automática e permite retomar escolhas manuais', () => {
    const options = { categories: [category('a', 12), category('b', 10)], mcEqualWeights: false,
      now: new Date(date + 'T16:00:00Z'), mcWeights: { a: 0, b: 0 } };
    const block = { id: 'ag', date, categoryId: 'a', title: 'Atos', taskId: 'ta' };
    expect(resolveCanonicalNextMission(options)).toBeNull();
    expect(resolveCanonicalNextMission({ ...options, agenda: [{ ...block, autoGenerated: true }] })).toBeNull();
    expect(resolveCanonicalNextMission({ ...options, agenda: [block] })?.task.categoryId).toBe('a');
    expect(resolveCanonicalNextMission({ ...options, mcWeights: { a: 0, b: 0.25 } })?.task.categoryId).toBe('b');
  });

  it('calibra pelo resultado do lote inteiro e desconta erros antes de limitar a nota', () => {
    const contest = {
      categories: [category(0, 1)], maxScore: 100, minScore: 0, penaltyPerWrong: 1,
      calibrationEvents: [0, 'global'].map(category => ({ category, timestamp: 1000, targetScore: 25 })),
      simuladoRows: [0, 10].map(correct => ({ date, categoryId: 0, batchId: 'exam', correct, total: 10 }))
    };
    reconcileContestCalibration(contest);
    expect(contest.calibrationEvents.map(e => [e.observedScore, e.observed])).toEqual([[0, 0], [0, 0]]);
    contest.penaltyPerWrong = 0;
    contest.simuladoRows.push({ date, categoryId: 0, batchId: 'later', correct: 10, total: 10 });
    reconcileContestCalibration(contest);
    expect(contest.calibrationEvents[0]).toMatchObject({ observedScore: 50, observed: 1 });
  });
});
