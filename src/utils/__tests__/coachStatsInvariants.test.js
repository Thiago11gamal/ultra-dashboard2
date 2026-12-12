import { describe, expect, it } from 'vitest';
import { getCombinedHistory } from '../coach/coachHistory';
import { getExamHistoryForDay } from '../simuladoReconciler';
import { computeCalibrationDiagnostics } from '../calibration';

function makeRandomInteger(seed) {
  return upperBound => {
    seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
    return Math.floor(seed * upperBound / 2 ** 32);
  };
}

describe('Invariantes do Coach e de Estatísticas', () => {
  it('confere 900 provas com penalidades por questão em três escalas', () => {
    const random = makeRandomInteger(77117);
    const date = '2025-04-12';
    const categories = [{ id: 'pt', name: 'Português' }];
    for (const [min, max] of [[0, 100], [-120, 120], [400, 1000]]) {
      for (let exam = 0; exam < 300; exam++) {
        const rows = Array.from({ length: 2 + random(5) }, (_, index) => {
          const total = 1 + random(40);
          const correct = random(total + 1);
          const blanks = random(total - correct + 1);
          return { total, correct, blanks, penaltyPerWrong: [0.25, 0.5, 1][random(3)],
            categoryId: 'pt', topic: 'Tópico ' + index, batchId: 'prova', date };
        });
        const total = rows.reduce((sum, row) => sum + row.total, 0);
        const net = rows.reduce((sum, row) =>
          sum + row.correct - (row.total - row.correct - row.blanks) * row.penaltyPerWrong, 0);
        const expected = min < 0 ? Math.max(min, max * net / total) : min + (max - min) * Math.max(0, net / total);
        for (const order of [rows, [...rows].reverse()]) {
          expect(getCombinedHistory(order, [], max, min)[0].score).toBeCloseTo(expected, 8);
        }
        const stats = getExamHistoryForDay(categories, rows, max, min, 0, date).categories[0].simuladoStats;
        expect(Math.abs(stats.lastAttempt - expected)).toBeLessThanOrEqual(0.0050001);
      }
    }
  });

  it('confere amostra, erro médio e erro máximo em 270 cenários de calibração', () => {
    const random = makeRandomInteger(77117);
    for (let n = 1; n <= 90; n++) {
      const pairs = Array.from({ length: n }, () => ({ probability: random(101) / 100, observed: random(2) }));
      for (const binStrategy of ['uniform', 'quantile', 'auto']) {
        const { ece, mce, reliability } = computeCalibrationDiagnostics(pairs, { bins: 7, binStrategy });
        expect(reliability.reduce((sum, bin) => sum + bin.count, 0)).toBe(n);
        const errors = reliability.map(bin => Math.abs(bin.meanPred - bin.observedRate));
        expect(ece).toBeCloseTo(errors.reduce((sum, gap, i) => sum + gap * reliability[i].count / n, 0), 10);
        expect(mce).toBeCloseTo(Math.max(...errors), 10);
      }
    }
  });
});
