export function sanitizeWeightUnit(value, fallback = 0) {
  let raw = value;
  if (typeof raw === 'string') {
    const text = raw.trim();
    raw = text.includes(',')
      ? text.replace(/\./g, '').replace(',', '.')
      : (/^[1-9]\d{0,2}(\.\d{3})+$/.test(text) ? text.replace(/\./g, '') : text);
  }
  if (raw === '' || (typeof raw !== 'number' && typeof raw !== 'string')) return fallback;
  const numeric = Number(raw);
  return Number.isFinite(numeric) ? Math.max(0, Math.min(999, numeric)) : fallback;
}

export function resolveExamWeight(category, weights, equalMode = false) {
  if (equalMode || !category) return 1;
  const byId = category.id != null ? weights?.[category.id] : undefined;
  return sanitizeWeightUnit(byId ?? weights?.[category.name], 1);
}

export function buildExamWeights(categories, weights, equalMode) {
  const result = Object.create(null);
  for (const category of categories) {
    if (category?.name) result[category.name] = resolveExamWeight(category, weights, equalMode);
  }
  // IDs take precedence even when a subject's name equals another subject's ID.
  for (const category of categories) {
    if (category?.id != null) result[category.id] = resolveExamWeight(category, weights, equalMode);
  }
  return result;
}

export function updateExamWeight(categories, weights, key, value) {
  const matchesId = c => c?.id != null && String(c.id) === String(key);
  const category = categories.find(matchesId) ?? categories.find(c => c?.name === key);
  const sanitized = sanitizeWeightUnit(value);
  const next = { ...weights, [key]: sanitized };
  if (category?.id != null) next[category.id] = sanitized;
  // A legacy name alias must never change the weight of a different subject.
  if (category?.name && !categories.some(c => c && c !== category &&
    (c.name === category.name || (c.id != null && String(c.id) === category.name)))) {
    next[category.name] = sanitized;
  }
  return next;
}

// Within each subject, pool by question count. Apply its exam weight once per day.
export function aggregateDailySubjectScores(history) {
  const days = new Map();
  for (const { date, subject, score, volume, weight } of history) {
    if (![date, score, volume, weight].every(Number.isFinite) || weight <= 0 || volume <= 0) continue;
    if (!days.has(date)) days.set(date, new Map());
    const subjects = days.get(date);
    const current = subjects.get(subject) ?? { points: 0, volume: 0, weight };
    current.points += score * volume;
    current.volume += volume;
    subjects.set(subject, current);
  }
  return Array.from(days, ([date, subjects]) => {
    let sum = 0, totalWeight = 0, evidence = 0;
    for (const { points, volume, weight } of subjects.values()) {
      sum += (points / volume) * weight;
      totalWeight += weight;
      evidence += volume * weight;
    }
    return { date, score: sum / totalWeight, weight: evidence };
  }).sort((a, b) => a.date - b.date);
}

// The automatic study plan uses syllabus importance unless the user chose manual weights.
export function applyPlanningWeights(categories, weights, equalMode) {
  if (equalMode !== false || !weights) return categories;
  return categories.map(category => ({ ...category, weight: resolveExamWeight(category, weights) }));
}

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
