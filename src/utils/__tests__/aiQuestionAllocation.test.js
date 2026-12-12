import { describe, expect, it } from 'vitest';
import { allocateQuestionShares } from '../aiQuestionAllocation.js';

describe('allocateQuestionShares', () => {
  it('preserves minimum one question and sums exactly to the requested total', () => {
    const shares = allocateQuestionShares([100, 1, 1, 1, 1, 1, 1, 1], 20);
    expect(shares).toHaveLength(8);
    expect(shares.every((share) => share >= 1)).toBe(true);
    expect(shares.reduce((sum, share) => sum + share, 0)).toBe(20);
  });

  it('returns an exact allocation for equal weights', () => {
    expect(allocateQuestionShares([10, 10, 10], 10)).toEqual([4, 3, 3]);
  });

  it('preserva proporções fracionárias, sem atribuir questões a peso zero', () => {
    expect(allocateQuestionShares([0, '0,25', 0.75, '0'], 20)).toEqual([0, 5, 15, 0]);
    expect(allocateQuestionShares([undefined, 5, -1, null], 10)).toEqual([4, 2, 0, 4]);
    expect(allocateQuestionShares([0, '0'], 20)).toEqual([0, 0]);
  });

  it('prioriza as maiores ponderações quando não cabe uma questão por matéria', () => {
    expect(allocateQuestionShares([0.1, 3, 0, 5, 3], 2)).toEqual([0, 1, 0, 1, 0]);
    expect(allocateQuestionShares([1, 2], 0)).toEqual([0, 0]);
  });

  it('fecha a quantidade disponível para provas pequenas, grandes e pesos desiguais', () => {
    const weights = [0, 999, 0.01, 0.02, 2.5, 1, 0, 50];
    for (let total = 1; total <= 50; total++) {
      const shares = allocateQuestionShares(weights, total);
      expect(shares.reduce((sum, value) => sum + value, 0)).toBe(total);
      expect(shares.filter(Boolean)).toHaveLength(Math.min(total, 6));
      expect(shares[0]).toBe(0);
      expect(shares[6]).toBe(0);
    }
  });
});
