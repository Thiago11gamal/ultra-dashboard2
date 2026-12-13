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

const clamp = (v, min, max) => Math.min(max, Math.max(min, v));

// Closed-loop empirical bias + conformal interval calibration from settled forecasts.
// Uses Bayesian shrinkage so small samples nudge gently without destabilizing projections.
export function computeForecastBiasCalibration(events = [], scope = 'global', horizonDays = 30) {
  const neutral = { sampleSize: 0, biasPct: null, biasCorrectionPct: 0, intervalScale: 1, coverage: null };
  if (!Array.isArray(events) || !events.length || !(horizonDays > 0)) return neutral;

  const exact = evaluateForecasts(events, scope, horizonDays);
  let rows = exact.rows;

  // Fallback to horizon-scaled timed forecasts when exact horizon has < 2 settled dates.
  if (rows.length < 2) {
    const byDayHorizon = new Map();
    for (const e of events) {
      if (!e?.forecastDay || forecastScope(e) !== scope || !(e.horizonDays > 0) ||
          !known(e.forecastMean) || !known(e.observedScore) || e.observed == null ||
          !known(e.minScore) || !known(e.maxScore) || e.maxScore <= e.minScore) continue;
      const k = `${e.forecastDay}|${e.horizonDays}`;
      const prev = byDayHorizon.get(k);
      if (!prev || prev.timestamp < e.timestamp) byDayHorizon.set(k, e);
    }
    if (byDayHorizon.size >= 2) {
      rows = [...byDayHorizon.values()].map(e => {
        const scale = v => 100 * (v - e.minScore) / (e.maxScore - e.minScore);
        const predicted = scale(e.forecastMean);
        const actual = scale(e.observedScore);
        const horizonScale = clamp(Math.sqrt(horizonDays / e.horizonDays), 0.5, 2.0);
        const error = clamp((predicted - actual) * horizonScale, -35, 35);
        const interval = known(e.forecastLow) && known(e.forecastHigh) && e.forecastLow <= e.forecastHigh
          ? [scale(e.forecastLow), scale(e.forecastHigh)]
          : null;
        return { day: e.forecastDay, predicted, actual, interval, error };
      });
    }
  }

  const n = rows.length;
  if (n < 2) {
    return {
      ...neutral,
      sampleSize: n,
      biasPct: n === 1 ? Number(rows[0].error.toFixed(2)) : null,
    };
  }

  const rawBiasPct = rows.reduce((sum, r) => sum + r.error, 0) / n;
  const shrink = n / (n + 6);
  const biasCorrectionPct = Number(clamp(-shrink * rawBiasPct, -12, 12).toFixed(3));

  const ratios = [];
  let coveredCount = 0;
  for (const r of rows) {
    if (!r.interval) continue;
    if (r.interval[0] <= r.actual && r.actual <= r.interval[1]) coveredCount++;
    const halfWidth = Math.max(0.5, (r.interval[1] - r.interval[0]) / 2);
    const centeredResidual = Math.abs((r.predicted + biasCorrectionPct) - r.actual);
    ratios.push(centeredResidual / halfWidth);
  }

  let intervalScale = 1;
  if (ratios.length >= 2) {
    ratios.sort((a, b) => a - b);
    const q90 = ratios[Math.min(ratios.length - 1, Math.floor(0.9 * ratios.length))];
    if (q90 > 1) {
      const confWeight = ratios.length / (ratios.length + 4);
      intervalScale = Number(clamp(1 + confWeight * (Math.min(1.65, q90) - 1), 1, 1.45).toFixed(3));
    }
  }

  return {
    sampleSize: n,
    biasPct: Number(rawBiasPct.toFixed(2)),
    biasCorrectionPct,
    intervalScale,
    coverage: ratios.length ? Number((coveredCount / ratios.length).toFixed(3)) : null,
  };
}
