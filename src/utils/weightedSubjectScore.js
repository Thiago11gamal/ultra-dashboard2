export const sanitizeWeightUnit = (value) => {
    if (typeof value === 'boolean') return value ? 1 : 0;
    if (typeof value === 'string') {
        const trimmed = value.trim();
        if (trimmed === '') return 0;
    }
    let numeric = Number(value);

    if (!Number.isFinite(numeric)) {
        numeric = parseInt(String(value), 10);
    }

    if (Number.isNaN(numeric)) return 0;

    return Math.max(0, Math.min(999, Math.round(numeric)));
};

/** Combine within-subject proportions using exam weights, independently of the number of questions per subject. */
export function weightedSubjectScore(subjects, minScore, maxScore) {
  let sum = 0;
  let weightSum = 0;
  for (const { ratio, weight } of subjects) {
    if (!Number.isFinite(ratio) || !Number.isFinite(weight) || weight <= 0) continue;
    sum += Math.max(0, Math.min(1, ratio)) * weight;
    weightSum += weight;
  }
  return weightSum > 0 ? minScore + (sum / weightSum) * (maxScore - minScore) : null;
}
