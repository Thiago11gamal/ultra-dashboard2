const known = v => typeof v === 'number' && Number.isFinite(v);

export function trimForecastHistory(events, limit = 200) {
  if (events.length <= limit) return events;
  // Keep room for global forecasts when many subjects are opened every day.
  const reserved = new Set(events.filter(e => e?.category === 'global' && e.categoryId == null)
    .slice(-Math.floor(limit / 2)));
  for (let i = events.length - 1; i >= 0 && reserved.size < limit; i--) reserved.add(events[i]);
  return events.filter(e => reserved.has(e)).slice(-limit);
}

export function calibrationCohort(events, horizonDays) {
  const global = events.filter(e => e && e.category === 'global' && e.categoryId == null &&
    (e.observed === 0 || e.observed === 1));
  const timed = global.filter(e => e.horizonDays > 0);
  if (!timed.length) return global;
  return timed.filter(e => e.horizonDays === horizonDays);
}

export function forecastScope(event) {
  if (event.categoryId != null) return 'id:' + event.categoryId;
  return event.category === 'global' ? 'global' : 'name:' + event.category;
}

// Report errors in percentage points to compare different exam scales.
export function evaluateForecasts(events, scope, horizonDays) {
  const days = new Map();
  for (const e of events) {
    if (!e?.forecastDay || forecastScope(e) !== scope || e.horizonDays !== horizonDays ||
        !known(e.forecastMean) || !known(e.minScore) || !known(e.maxScore) || e.maxScore <= e.minScore) continue;
    const previous = days.get(e.forecastDay);
    if (!previous || previous.timestamp < e.timestamp) days.set(e.forecastDay, e);
  }
  const rows = [];
  let covered = 0, intervals = 0, total = 0, absolute = 0;
  for (const [day, e] of [...days].sort(([a], [b]) => a.localeCompare(b))) {
    if (!known(e.observedScore) || e.observed == null) continue;
    const scale = v => 100 * (v - e.minScore) / (e.maxScore - e.minScore);
    const predicted = scale(e.forecastMean);
    const actual = scale(e.observedScore);
    const error = predicted - actual;
    total += error;
    absolute += Math.abs(error);
    const interval = known(e.forecastLow) && known(e.forecastHigh) && e.forecastLow <= e.forecastHigh
      ? [scale(e.forecastLow), scale(e.forecastHigh)] : null;
    if (interval) {
      intervals++;
      if (interval[0] <= actual && actual <= interval[1]) covered++;
    }
    rows.push({ day, predicted, actual, interval, error });
  }
  return { rows, unmatched: days.size - rows.length, covered, intervals,
    bias: rows.length ? total / rows.length : null,
    mae: rows.length ? absolute / rows.length : null };
}
