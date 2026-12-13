import { getDateKey } from '../../utils/dateHelper.js';

function weightedSignedMedian(items) {
  const sorted = [...items].sort((a, b) => a.rate - b.rate);
  const totalW = sorted.reduce((acc, item) => acc + item.weight, 0);
  if (totalW <= 0) return 0;
  let cumulative = 0;
  for (let i = 0; i < sorted.length; i++) {
    cumulative += sorted[i].weight;
    if (cumulative > totalW / 2 + 1e-9) return sorted[i].rate;
    if (Math.abs(cumulative - totalW / 2) <= 1e-9 && i + 1 < sorted.length) {
      return (sorted[i].rate + sorted[i + 1].rate) / 2;
    }
  }
  return sorted.at(-1).rate;
}

// Descriptive rate, not a causal effect. Use complete calendar days between
// exams, since legacy records have no time of day or ordering within a day.
export function observedStudyReturn(history, records, minScore, range) {
  if (history.length < 2 || !records.length) return null;
  const exams = history.filter(item => Number.isFinite(item.ms)).slice(-13);
  const sessions = records.map(record => ({ day: getDateKey(record.date), hours: record.minutes / 60 }));
  let hours = 0, change = 0, precision = 0, weightedCeiling = 0;
  const rates = [];
  for (let i = 1; i < exams.length; i++) {
    const before = exams[i - 1], after = exams[i];
    const start = getDateKey(before.h.date || before.h.createdAt);
    const end = getDateKey(after.h.date || after.h.createdAt);
    if (!start || !end || start >= end || after.ms - before.ms > 42 * 86400000) continue;
    const d1 = Number(before.h.difficulty ?? before.h.dificuldade);
    const d2 = Number(after.h.difficulty ?? after.h.dificuldade);
    if (d1 > 0 && d2 > 0 && Math.abs(d1 - d2) >= 0.4) continue;
    const elapsed = sessions.reduce((sum, log) => sum + (log.day > start && log.day < end ? log.hours : 0), 0);
    if (elapsed < 0.5) continue;
    const delta = (after.score - before.score) * 100 / range;
    const ceiling = Math.max(1, 100 - (before.score - minScore) * 100 / range);
    // Preserve negative intervals before aggregation so binomial oscillation around a plateau
    // cannot censor drops to 0 and fabricate a positive median learning rate.
    const rate = delta >= 0
      ? -Math.log(1 - Math.min(0.99, delta / ceiling)) / elapsed
      : (delta / ceiling) / elapsed;
    const trials = h => h.syntheticVolume ? 0 : Math.max(0, Number(h.total ?? h.questoes ?? h.totalQuestoes ?? h.questions) || 0);
    const pairPrecision = Math.min(1, Math.min(trials(before.h), trials(after.h)) / 30);
    rates.push({ rate, weight: 0.25 + 0.75 * pairPrecision });
    hours += elapsed;
    change += delta;
    weightedCeiling += ceiling * elapsed;
    precision += pairPrecision;
  }
  if (!rates.length) return null;
  const intervals = rates.length;
  const rawMedian = weightedSignedMedian(rates);
  const meanCeiling = hours > 0 ? weightedCeiling / hours : 50;
  const netRate = change > 0
    ? -Math.log(1 - Math.min(0.99, change / Math.max(1, meanCeiling))) / hours
    : 0;
  const hasPositiveGain = change > 0 && rawMedian > 0;
  const median = hasPositiveGain ? Math.min(rawMedian, netRate * 1.35) : 0;
  // A lone improvement, a net-negative trajectory, a very short history or unknown sample sizes
  // should never replace the baseline. Even with ample evidence retain half the prior.
  const evidence = (intervals >= 3 && hasPositiveGain)
    ? Math.min(0.5, precision / (precision + 6)) * Math.min(1, hours / 6)
    : 0;
  return { hours, intervals, pointsPerHour: change / hours, evidence, median };
}
