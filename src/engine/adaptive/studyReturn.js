import { getDateKey } from '../../utils/dateHelper.js';

// Descriptive rate, not a causal effect. Use complete calendar days between
// exams, since legacy records have no time of day or ordering within a day.
export function observedStudyReturn(history, records, minScore, range) {
  if (history.length < 2 || !records.length) return null;
  const exams = history.filter(item => Number.isFinite(item.ms)).slice(-13);
  const sessions = records.map(record => ({ day: getDateKey(record.date), hours: record.minutes / 60 }));
  let hours = 0, change = 0, precision = 0;
  const rates = [];
  for (let i = 1; i < exams.length; i++) {
    const before = exams[i - 1], after = exams[i];
    const start = getDateKey(before.h.date || before.h.createdAt);
    const end = getDateKey(after.h.date || after.h.createdAt);
    if (!start || !end || start >= end || after.ms - before.ms > 42 * 86400000) continue;
    const d1 = Number(before.h.difficulty), d2 = Number(after.h.difficulty);
    if (d1 > 0 && d2 > 0 && d1 !== d2) continue;
    const elapsed = sessions.reduce((sum, log) => sum + (log.day > start && log.day < end ? log.hours : 0), 0);
    if (elapsed < 0.5) continue;
    const delta = (after.score - before.score) * 100 / range;
    const ceiling = Math.max(1, 100 - (before.score - minScore) * 100 / range);
    // Invert the same diminishing-return curve used for projections.
    rates.push(-Math.log(1 - Math.min(0.99, Math.max(0, delta / ceiling))) / elapsed);
    hours += elapsed;
    change += delta;
    const trials = h => h.syntheticVolume ? 0 : Math.max(0, Number(h.total ?? h.questoes) || 0);
    precision += Math.min(1, Math.min(trials(before.h), trials(after.h)) / 30);
  }
  if (!rates.length) return null;
  const intervals = rates.length;
  rates.sort((a, b) => a - b);
  const median = (rates[Math.floor(intervals / 2)] + rates[Math.floor((intervals - 1) / 2)]) / 2;
  // A lone improvement, a very short history or unknown sample sizes should
  // never replace the baseline. Even with ample evidence retain half the prior.
  const evidence = intervals >= 3 ? Math.min(0.5, precision / (precision + 6)) * Math.min(1, hours / 6) : 0;
  return { hours, intervals, pointsPerHour: change / hours, evidence, median };
}
