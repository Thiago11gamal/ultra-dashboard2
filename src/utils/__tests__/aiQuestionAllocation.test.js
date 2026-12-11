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
});
