import { describe, it, expect } from 'vitest';
import { simulateNormalDistribution, runMonteCarloAnalysis } from '../monteCarlo';
import { monteCarloSimulation } from '../projection';

describe('simulateNormalDistribution', () => {
  it('prob ∈ [0,100] e CI ⊂ domínio (varredura)', () => {
    for (const [mean, sd, target] of [[80, 8, 85], [30, 15, 90], [95, 5, 20], [50, 0.0001, 50]]) {
      const r = simulateNormalDistribution({ mean, sd, targetScore: target, simulations: 2000, minScore: 0, maxScore: 100 });
      expect(r.probability).toBeGreaterThanOrEqual(0);
      expect(r.probability).toBeLessThanOrEqual(100);
      expect(r.ci95Low).toBeGreaterThanOrEqual(0);
      expect(r.ci95High).toBeLessThanOrEqual(100);
      expect(Number.isFinite(r.projectedMean)).toBe(true);
    }
  });

  it('LOTE-02 · sujeitos com escalas diferentes não vazam do domínio', () => {
    const r = simulateNormalDistribution({
      mean: 70, sd: 10, targetScore: 75, simulations: 1500, minScore: 0, maxScore: 100,
      subjects: [
        { name: 'A', mean: 40, sd: 5, minCutoff: 30, minScore: 0, maxScore: 50, weight: 1 },
        { name: 'B', mean: 80, sd: 5, minCutoff: 60, minScore: 0, maxScore: 100, weight: 2 }
      ]
    });
    expect(r.projectedMean).toBeGreaterThanOrEqual(0);
    expect(r.projectedMean).toBeLessThanOrEqual(100);
    expect(Number.isFinite(r.probability)).toBe(true);
  });
});

describe('monteCarloSimulation — invariância de escala', () => {
  it('LOTE-02 · 0-100 vs 0-200 produzem probabilidades próximas', () => {
    const dates = i => new Date(2026, 4, 1 + i * 4).toISOString().slice(0, 10);
    const h100 = Array.from({ length: 12 }, (_, i) => ({ score: 70 + (i % 3), total: 20, date: dates(i) }));
    const h200 = h100.map(h => ({ ...h, score: h.score * 2, total: 40 }));
    const r100 = monteCarloSimulation(h100, 80, 60, 3000, { minScore: 0, maxScore: 100 });
    const r200 = monteCarloSimulation(h200, 160, 60, 3000, { minScore: 0, maxScore: 200 });
    expect(Math.abs(r100.probability - r200.probability)).toBeLessThan(15);
  });
});

describe('runMonteCarloAnalysis', () => {
  it('estima tendência por dia apenas com datas reais e aceita createdAt', () => {
    const params = { values: [50, 60, 70], meta: 65, seed: 149, simulations: 600, projectionDays: 14 };
    const dates = ['2025-01-01', '2025-02-01', '2025-03-01'];
    const undated = runMonteCarloAnalysis(params);
    const dated = runMonteCarloAnalysis({ ...params, dates });
    const legacy = runMonteCarloAnalysis({
      ...params, values: params.values.map((score, i) => ({ score, createdAt: dates[i] })),
    });
    expect(undated.drift).toBe(0);
    expect(dated.drift).toBeGreaterThan(0);
    expect(legacy.drift).toBeCloseTo(dated.drift, 9);
  });

  it('o corte único depende da amplitude da escala em ambos os motores', () => {
    function probabilities(offset) {
      const config = {
        minScore: offset, maxScore: offset + 600, targetScore: offset + 350,
        historicalCutoffs: [offset + 350], simulations: 5000, seed: 18,
      };
      return [
        simulateNormalDistribution({ ...config, mean: offset + 380, sd: 25, historyLength: 20 }).probability,
        runMonteCarloAnalysis({
          ...config, values: [offset + 380], projectionDays: 0,
          forcedBaseline: offset + 380, forcedVolatility: 25,
        }).probability,
      ];
    }
    const original = probabilities(0);
    const shifted = probabilities(400);
    expect(shifted[0]).toBeCloseTo(original[0], 8);
    expect(shifted[1]).toBeCloseTo(original[1], 8);
  });
  it('LOTE-02 · projectionDays=0 é aceito (simular hoje)', () => {
    const values = Array.from({ length: 8 }, (_, i) => ({ score: 70 + i, date: new Date(2026, 5, 1 + i).toISOString().slice(0, 10) }));
    const r = runMonteCarloAnalysis({
      values, dates: values.map(v => v.date), meta: 75,
      simulations: 800, projectionDays: 0, minScore: 0, maxScore: 100
    });
    expect(Number.isFinite(r.probability)).toBe(true);
    expect(r.probability).toBeGreaterThanOrEqual(0);
    expect(r.probability).toBeLessThanOrEqual(100);
  });
});
