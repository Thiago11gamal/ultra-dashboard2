export function allocateQuestionShares(weights, totalQuestions) {
  const safeWeights = Array.isArray(weights) ? weights : [];
  if (safeWeights.length === 0) return [];

  const count = safeWeights.length;
  const safeTotal = Math.max(count, Math.round(Number(totalQuestions) || count));
  const remainingQuestions = safeTotal - count;
  const normalizedWeights = safeWeights.map((weight) => Math.max(1, Number(weight) || 10));
  const totalWeight = normalizedWeights.reduce((sum, weight) => sum + weight, 0) || 1;

  const allocations = normalizedWeights.map((weight) => {
    const exact = (weight / totalWeight) * remainingQuestions;
    return {
      share: 1,
      floor: Math.floor(exact),
      remainder: exact - Math.floor(exact),
    };
  });

  let remaining = remainingQuestions - allocations.reduce((sum, item) => sum + item.floor, 0);
  [...allocations]
    .sort((a, b) => b.remainder - a.remainder)
    .slice(0, remaining)
    .forEach((item) => {
      item.floor += 1;
    });

  return allocations.map((item) => item.share + item.floor);
}
