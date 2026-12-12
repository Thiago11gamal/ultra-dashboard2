import { sanitizeWeightUnit } from './weightedSubjectScore.js';

export function allocateQuestionShares(weights, totalQuestions) {
  if (!Array.isArray(weights)) return [];
  const shares = Array(weights.length).fill(0);
  const total = Math.round(Number(totalQuestions));
  if (!Number.isSafeInteger(total) || total <= 0) return shares;

  // Se faltam questões, prioriza as maiores ponderações e desempata pela ordem do edital.
  const eligible = weights
    .map((value, index) => ({ index, weight: sanitizeWeightUnit(value, 10) }))
    .filter(item => item.weight > 0)
    .sort((a, b) => b.weight - a.weight)
    .slice(0, total);
  if (!eligible.length) return shares;

  // Reserva o mínimo apenas onde necessário, sem distorcer proporções já inteiras.
  let remaining = total;
  let weightSum = eligible.reduce((sum, item) => sum + item.weight, 0);
  while (eligible.length > 1 && eligible.at(-1).weight * remaining < weightSum) {
    const smallest = eligible.pop();
    shares[smallest.index] = 1;
    remaining -= 1;
    weightSum -= smallest.weight;
  }

  const quotas = eligible.map(({ index, weight }) => {
    const exact = (weight / weightSum) * remaining;
    shares[index] = Math.floor(exact);
    return { index, remainder: exact - shares[index] };
  });
  const extra = total - shares.reduce((sum, value) => sum + value, 0);
  quotas.sort((a, b) => b.remainder - a.remainder || a.index - b.index);
  for (const { index } of quotas.slice(0, extra)) shares[index] += 1;
  return shares;
}
