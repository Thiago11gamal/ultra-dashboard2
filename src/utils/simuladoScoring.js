import { kahanSum } from '../engine/math/kahan.js';
import { computeEffectiveScoreRatio, isManualCountPercentage } from './measurement.js';
import { getSafeScore, toFiniteNumber } from './scoreHelper.js';

export function getSimuladoRowTotal(row) {
  const n = Number(row?.total ?? row?.questoes ?? row?.totalQuestoes ?? row?.questions);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
}

export function isAISimuladoRow(row) {
  if (!row || row.source === 'manual-error-notebook' || row.source === 'manual') return false;
  if (row.source === 'ai-generated' || row.type === 'ai-simulado') return true;
  if (row.type === 'auto-analyzer' || String(row.id ?? '').startsWith('manual')) return false;
  return Boolean(row.batchId || row.isAuto === true);
}

export function getSimuladoRowCorrect(row) {
  const total = getSimuladoRowTotal(row);
  const raw = Number(row?.correct ?? row?.acertos ?? row?.correctCount);
  const safe = Number.isFinite(raw) && raw > 0 ? Math.round(raw) : 0;
  return total > 0 ? Math.min(safe, total) : safe;
}

// Preserve the sum of points deducted: combined rate × total wrong answers
// must equal the deductions of the individual marking schemes.
export function combinedPenaltyPerWrong(rows, fallback = 0) {
  let wrongCount = 0;
  let deduction = 0;
  let highestRate = 0;
  for (const row of rows) {
    const total = getSimuladoRowTotal(row);
    const wrong = Math.max(0, total - getSimuladoRowCorrect(row) - Math.max(0, Number(row?.blanks) || 0));
    const rate = Math.max(0, Number(row?.penaltyPerWrong ?? fallback) || 0);
    deduction += wrong * rate;
    wrongCount += wrong;
    highestRate = Math.max(highestRate, rate);
  }
  return wrongCount ? deduction / wrongCount : highestRate;
}

// Pool question counts before clipping net points. Reported grades (e.g. TRI)
// retain their original scale and use question volume when it is known.
export function summarizeExamRows(rows, maxScore, minScore, defaultPenalty = 0) {
  const counted = [];
  const reportedPoints = [];
  const unweightedScores = [];
  let total = 0, correct = 0, blanks = 0, countedTotal = 0, countedCorrect = 0, countedBlanks = 0;
  let reportedVolume = 0, allCorrectKnown = true;
  const range = maxScore - minScore;
  for (const row of rows) {
    const volume = getSimuladoRowTotal(row);
    const hasCorrect = Number.isFinite(toFiniteNumber(row.correct ?? row.acertos ?? row.correctCount, NaN));
    const hasCounts = volume > 0 && hasCorrect;
    const hits = hasCounts ? getSimuladoRowCorrect(row) : 0;
    const blank = Math.min(volume - hits, Math.max(0, toFiniteNumber(row.blanks)));
    const penalty = Math.max(0, toFiniteNumber(row.penaltyPerWrong, defaultPenalty));
    const reported = getSafeScore(row, maxScore, minScore);
    const explicitGrade = !isManualCountPercentage(row) &&
      (Number.isFinite(toFiniteNumber(row.scorePoints, NaN)) || Number.isFinite(toFiniteNumber(row.scorePct, NaN)));
    const countedGrade = hasCounts && explicitGrade
      ? minScore + range * computeEffectiveScoreRatio(hits, volume, { blanks: blank, penaltyPerWrong: penalty, minScore, maxScore }).ratio
      : reported;
    if (hasCounts && (!explicitGrade || Math.abs(countedGrade - reported) < 1e-8)) {
      counted.push({ total: volume, correct: hits, blanks: blank, penaltyPerWrong: penalty });
      countedTotal += volume;
      countedCorrect += hits;
      countedBlanks += blank;
    } else if (Number.isFinite(reported)) {
      if (volume) {
        reportedPoints.push(reported * volume);
        reportedVolume += volume;
      } else {
        unweightedScores.push(reported);
      }
    } else {
      continue;
    }
    total += volume;
    correct += hits;
    blanks += Math.max(0, blank);
    if (volume && !hasCorrect) allCorrectKnown = false;
  }
  const penalty = combinedPenaltyPerWrong(counted);
  const effective = computeEffectiveScoreRatio(countedCorrect, countedTotal, {
    blanks: countedBlanks, penaltyPerWrong: penalty, minScore, maxScore,
  });
  if (countedTotal) reportedPoints.push(countedTotal * (minScore + range * effective.ratio));
  if (total) unweightedScores.push(kahanSum(reportedPoints) / total);
  if (!unweightedScores.length) return null;
  return {
    score: kahanSum(unweightedScores) / unweightedScores.length,
    ...(total ? { total } : {}),
    ...(total && allCorrectKnown ? { correct } : {}),
    ...(blanks ? { blanks } : {}),
    ...(effective.penaltyApplied && !reportedVolume ? { penaltyPerWrong: penalty, netPoints: effective.netPoints } : {}),
  };
}
