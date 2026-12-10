import { describe, it, expect } from 'vitest';
import { calculateRobustVolatility, calculateSlope, monteCarloSimulation, projectScore } from '../projection';

describe('calculateSlope (LOTE-02)', () => {
  it('clamp proporcional à amplitude real (não ao teto)', () => {
    expect(calculateSlope(10, 1000, { minScore: 400 })).toBeCloseTo(2.4);
    expect(calculateSlope(-10, 1000, { minScore: 400 })).toBeCloseTo(-2.4);
  });

  it('não clampa slopes dentro do limite', () => {
    expect(calculateSlope(1, 1000, { minScore: 400 })).toBeCloseTo(1);
  });

  it('escala 0-100 mantém o comportamento anterior', () => {
    expect(calculateSlope(10, 100, { minScore: 0 })).toBeCloseTo(0.4);
  });
});

describe('calibração da projeção de notas', () => {
  const fixed = { minScore: 0, maxScore: 1000, forcedVolatility: 30, seed: 81, driftUncertaintyCap: 0 };
  const history = [{ score: 400, date: '2024-01-01' }, { score: 406, date: '2024-01-31' }];

  it('sem intervalo de tempo observável, o valor projetado permanece na base', () => {
    const undated = [50, 65, 75];
    const sameDay = undated.map(score => ({ score, date: '2025-04-01' }));
    for (const samples of [undated, sameDay]) {
      const today = projectScore(samples, 0, 0, 100, { referenceDate: '2025-04-01' });
      const future = projectScore(samples, 60, 0, 100, { referenceDate: '2025-04-01' });
      expect(future.projected).toBeCloseTo(today.projected, 9);
    }
  });

  it('a probabilidade de atingir uma meta interior é invariante ao aproximar a base do teto', () => {
    const near = monteCarloSimulation(history, 990, 90, 4000, { ...fixed, forcedBaseline: 980 });
    const far = monteCarloSimulation(history, 510, 90, 4000, { ...fixed, forcedBaseline: 500 });
    expect(near.drift).toBeGreaterThan(0);
    expect(near.probability).toBe(far.probability);
    expect(near.ci95High).toBe(1000);
  });

  it.each([0, 7, 90])('preserva o desvio observado com tendência conhecida em T=%i', days => {
    const flat = Array.from({ length: 20 }, (_, i) => ({ score: 500, date: new Date(2024, 0, i + 1) }));
    for (const samples of [flat.slice(0, 2), flat]) {
      const result = monteCarloSimulation(samples, 500, days, 4500, { ...fixed, forcedBaseline: 500 });
      expect(result.sd / fixed.forcedVolatility).toBeGreaterThan(0.94);
      expect(result.sd / fixed.forcedVolatility).toBeLessThan(1.06);
    }
  });

  it('usa a meia-vida de 60 dias e o tamanho efetivo de Kish para a confiança', () => {
    const fortnight = Array.from({ length: 40 }, (_, i) => ({
      score: 50, date: new Date(Date.UTC(2020, 0, 1 + 14 * i, 12)),
    }));
    const weights = fortnight.map((_, i) => 2 ** (-(39 - i) * 14 / 60));
    const nEff = weights.reduce((sum, w) => sum + w, 0) ** 2 / weights.reduce((sum, w) => sum + w * w, 0);
    const result = monteCarloSimulation(fortnight, 52, 0, 64, { seed: 31 });
    expect(result.diagnostics.effectiveN).toBeCloseTo(nEff, 5);
    expect(result.confidence).toBe('medium');
    expect(calculateRobustVolatility(fortnight)).toBeCloseTo(4 * Math.sqrt(1 - nEff / 15), 5);
    expect(calculateRobustVolatility(fortnight, 100, 0, { lambda: 0 })).toBeLessThan(0.01);
  });
});
