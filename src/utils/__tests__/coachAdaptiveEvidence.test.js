import { describe, expect, it } from 'vitest';
import { deriveBacktestWeights } from '../coachAdaptive';
import { extractMetrics, calculateUrgency } from '../coachLogic';
import { scoreCandidatesWithCausal } from '../../engine/causal/policyEngine';
import { assessCausalEvidence } from '../../engine/causal/evidence';

const now = new Date('2026-11-20T12:00:00Z');
const sample = (score, i) => ({ date: `2026-10-${String(i + 1).padStart(2, '0')}`, total: 30, score });

describe('Adaptação cronológica da prioridade', () => {
  it('suaviza uma variação de dois pontos e não dá a uma prova isolada o peso de uma série', () => {
    const history = [65, 66, 67, 68, 69];
    const up = deriveBacktestWeights([...history, 70]);
    const down = deriveBacktestWeights([...history, 68]);
    expect(Math.abs(up.instabilityWeight - down.instabilityWeight)).toBeLessThan(0.01);
    const one = deriveBacktestWeights([...history, { score: 0, total: 1 }]);
    const many = deriveBacktestWeights([...history, { score: 0, total: 80 }]);
    expect(one.instabilityWeight).toBeLessThan(many.instabilityWeight);
    expect(deriveBacktestWeights([...history, { score: 0, total: 80, syntheticVolume: true }]))
      .toEqual(deriveBacktestWeights([...history, 0]));
  });

  it('usa apenas resultados disponíveis em cada previsão e ignora dados inválidos', () => {
    const history = [66, 65, 72, 75, 71, 74].map(sample);
    const base = deriveBacktestWeights(history, 100, 0, now);
    const later = deriveBacktestWeights([...history, sample(10, 6)], 100, 0, now);
    expect(later.timeline.slice(0, 6)).toEqual(base.timeline);
    const extra = [
      { ...sample(1, 6), valid: false }, { ...sample(0, 7), includesLaterScores: true },
      { ...sample(2, 8), source: 'manual-error-notebook' }, { score: 0, date: '2026-12-01' },
    ];
    const category = { id: 'a', name: 'Direito', simuladoStats: { history: [...history, ...extra] } };
    const metrics = extractMetrics(category, [], [], { now });
    expect(metrics.simuladoCount).toBe(6);
    expect(metrics.backtestWeights).toEqual(base);
    expect(deriveBacktestWeights([...history, ...extra].reverse(), 100, 0, now)).toEqual(base);
  });

  it('aprende diferenças de dificuldade sem alterar a nota, respeita escalas e invalida o cache', () => {
    const history = [80, 55, 80, 55, 80, 55, 80, 55].map((score, i) => ({
      ...sample(score, i), difficulty: i % 2 ? 1.3 : 0.7
    }));
    const base = deriveBacktestWeights(history);
    expect(base.difficultyAdjustment).toBeLessThan(0);
    const category = { id: 'a', name: 'Português', simuladoStats: { history } };
    const first = calculateUrgency(category, [], [], { now });
    const scaled = deriveBacktestWeights(history.map(h => ({ ...h, score: 200 + h.score * 8 })), 1000, 200);
    expect(scaled.instabilityWeight).toBeCloseTo(base.instabilityWeight, 8);
    history.at(-1).difficulty = 0.7;
    const second = calculateUrgency(category, [], [], { now });
    expect(first.details.backtest.timeline.at(-1).difficultyAdjustment).toBeLessThan(0);
    expect(second.details.backtest.timeline.at(-1).difficultyAdjustment).toBeGreaterThan(0);
    expect(history.at(-1).score).toBe(55);
  });

  it('reduz a influência de amostras pequenas e intervalos largos e neutraliza intervalos contendo zero', () => {
    const score = (sampleSize, low, high) => scoreCandidatesWithCausal(
      [{ type: 'theory', decisionUtility: 71 }],
      { actions: { theory: { sampleSize, uplift: 4, ci: { low, high } } } }
    )[0];
    expect(score(80, -1, 9)).toMatchObject({ effectiveCausalWeight: 0, finalPolicyScore: 71 });
    expect(score(80, 0, 8).effectiveCausalWeight).toBe(0);
    expect(score(80, 1, 7).effectiveCausalWeight).toBeLessThan(score(80, 3, 5).effectiveCausalWeight);
    expect(score(8, 3, 5).effectiveCausalWeight).toBeLessThan(score(80, 3, 5).effectiveCausalWeight);
    expect(assessCausalEvidence({ sampleSize: 100, uplift: 3 }).conclusive).toBe(false);
  });
});
