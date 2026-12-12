import { describe, expect, it } from 'vitest';
import { calculateUrgency, calculateUrgencyScore, extractMetrics, generateDailyGoals, getSuggestedFocus } from '../coachLogic';

const options = {
  now: '2026-11-20T12:00:00Z',
  minScore: 0,
  maxScore: 100,
  targetScore: 80,
  mcEqualWeights: false,
  mcWeights: { a: 0, 0: 1 },
};

function subject(id, name, score) {
  const history = [1, 3, 5, 8, 12, 15].map(day => ({
    date: '2026-11-' + String(day).padStart(2, '0'), score, correct: score, total: 100,
  }));
  return { id, name, weight: 2, tasks: [{ id: 't' + id, title: name }], simuladoStats: { history } };
}

const low = subject('a', 'Direito', 20);
const high = subject(0, 'Português', 100);

describe('Pesos efetivos do Coach', () => {
  it('reserva o foco e as metas para disciplinas ativas, mantendo os diagnósticos individuais', () => {
    const excluded = { ...low, minCutoff: 90 };
    const cats = [excluded, high];
    expect(getSuggestedFocus(cats, [], [], options)?.id).toBe(0);
    const goals = generateDailyGoals(cats, [], [], options);
    expect(goals.length).toBeGreaterThan(0);
    expect(goals.every(goal => goal.categoryId === 0)).toBe(true);
    expect(calculateUrgency(excluded, [], [], options).details.monteCarlo.finalTarget).toBe(90);
    expect(getSuggestedFocus([excluded], [], [], options)).toBeNull();
    expect(generateDailyGoals([excluded], [], [], options)).toEqual([]);
    expect(getSuggestedFocus(cats, [], [], { ...options, mcEqualWeights: true })?.id).toBe('a');
  });

  it('mantém a prioridade e a cota de tempo ao reescalar pesos fracionários', () => {
    const scores = [{ a: 0.25, 0: 0.75 }, { a: 1e-7, 0: 3e-7 }].map(mcWeights => {
      const params = { ...options, mcWeights, allCategories: [low, high] };
      const metrics = extractMetrics(low, [], [], params);
      expect(metrics.boundedWeight).toBeCloseTo(2.5);
      return calculateUrgencyScore(metrics, params);
    });
    expect(scores[1].idealShare).toBeCloseTo(0.25);
    expect(scores[1].weightedRaw).toBeCloseTo(scores[0].weightedRaw, 8);
  });

  it('separa os registros de homônimas, inclusive com id zero', () => {
    const current = { id: 0, name: low.name };
    const rows = [
      { date: '2026-11-01', categoryId: 'a', subject: low.name, score: 20 },
      { date: '2026-11-03', categoryId: 0, subject: low.name, score: 90 },
    ];
    const metrics = extractMetrics(current, rows, rows.map(r => ({ ...r, minutes: 60 })), options);
    expect(metrics.averageScore).toBeCloseTo(90);
    expect(metrics.categoryStudyLogs).toMatchObject([{ categoryId: 0 }]);
  });

  it('calcula a cota observada sobre o mesmo conjunto da cota ideal', () => {
    const logs = [
      { date: '2026-11-18', categoryId: 0, minutes: 60 },
      { date: '2026-11-18', categoryId: 'a', minutes: 540 },
    ];
    const params = { ...options, allCategories: [low, high], studyLogs: logs };
    const metrics = extractMetrics(high, [], logs, params);
    const info = calculateUrgencyScore(metrics, params);
    expect(info.idealShare).toBe(1);
    expect(info.observedShare).toBe(1);
    expect(info.balanceBridgeBoost).toBe(0);
  });

  it('respeita a escala da matéria e só trata zero como corte quando supera o piso', () => {
    const params = { ...options, minScore: 200, maxScore: 1000, targetScore: 840, mcEqualWeights: true };
    const local = { ...low, maxScore: 100, minCutoff: 0 };
    const details = getSuggestedFocus([local], [], [], params)?.urgency.details;
    expect(details.averageScore).toBeCloseTo(20);
    expect(details.monteCarlo.finalTarget).toBe(80);
    expect(generateDailyGoals([local], [], [], params).some(t => t.alertKind === 'targetRisk')).toBe(true);
    const negative = { ...local, minScore: -100 };
    expect(calculateUrgency(negative, [], [], params).details.monteCarlo.finalTarget).toBe(0);
  });

  it('usa a mesma meta histórica no foco e nas metas diárias sem alvo explícito', () => {
    const params = { ...options, mcEqualWeights: true, targetScore: undefined, historicalCutoffs: [60, 65, 70] };
    const focus = getSuggestedFocus([low], [], [], params);
    const alert = generateDailyGoals([low], [], [], params).find(t => t.alertKind === 'targetRisk');
    expect(focus.urgency.details.monteCarlo.finalTarget).toBe(65);
    expect(alert.analysis.monteCarlo.finalTarget).toBe(65);
  });
});
