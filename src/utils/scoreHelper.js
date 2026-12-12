/**
 * Utilitários de sanitização de scores e linhas de simulado.
 * Centraliza invariantes matemáticos para evitar dados impossíveis.
 */
import { pointsToPct } from './measurement.js';

export const SYNTHETIC_PERCENT_ONLY_TRIALS = 20;

/**
 * Retorna o total sintético para registros que têm apenas percentual.
 *
 * NOTA: O parâmetro `maxScore` é intencionalmente ignorado (prefixado com `_`).
 * O total sintético é sempre o número de tentativas sintéticas, não depende
 * da escala da prova. Isso é design intencional para manter consistência
 * entre diferentes escalas de prova.
 *
 * @param {number} _maxScore - Ignorado. Mantido para compatibilidade de API.
 * @param {Object} options - Opções. `syntheticTrials` override o número de tentativas.
 * @returns {number} Número de tentativas sintéticas.
 */
export function getSyntheticTotal(_maxScore = 100, options = {}) {
  const trials = Number(options?.syntheticTrials);
  return Number.isFinite(trials) && trials > 0 && trials <= 10000 ? trials : SYNTHETIC_PERCENT_ONLY_TRIALS;
}

export function isPercentOnlyRecord(row) {
  return (
    row &&
    Number.isFinite(Number(row.score)) &&
    (!Number.isFinite(Number(row.total)) || Number(row.total) <= 0)
  );
}

export function clamp(value, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return min;
  return Math.max(min, Math.min(max, n));
}

/**
 * Detects corrupted 0s timer entries (timeSpent <= 0, score === 0, and zero recorded questions)
 * while preserving legitimate manual 0-score simulados that include question counts or topics.
 */
export function isPhantomZeroTimeAttempt(entry, safeScore) {
  const tTs = typeof entry?.timeSpent === 'number' ? entry.timeSpent : null;
  if (tTs === null || tTs > 0 || safeScore !== 0) return false;
  const rawTotal = Number(entry?.total ?? entry?.questoes ?? entry?.totalQuestoes ?? entry?.questions) || 0;
  if (rawTotal > 0) return false;
  if (entry?.topics != null) {
    const topicsList = Array.isArray(entry.topics) ? entry.topics : Object.values(entry.topics || {});
    if (topicsList.some(t => (Number(t?.total ?? t?.questoes ?? t?.totalQuestoes ?? t?.questions) || 0) > 0)) {
      return false;
    }
  }
  return true;
}

export function toFiniteNumber(value, fallback = 0) {
  if (value === null || value === undefined || typeof value === 'boolean' || String(value).trim() === '') return fallback;
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

export function toPoints(score, maxScore = 100, minScore = 0, mode = 'raw') {
  const hasValidMax = maxScore !== null && maxScore !== undefined && typeof maxScore !== 'boolean' && String(maxScore).trim() !== '' && Number.isFinite(Number(maxScore));
  const safeMin = (minScore !== null && minScore !== undefined && typeof minScore !== 'boolean' && String(minScore).trim() !== '' && Number.isFinite(Number(minScore))) ? Number(minScore) : 0;
  const rawMax = hasValidMax ? Number(maxScore) : 100;
  const finalMin = Math.min(safeMin, rawMax);
  const finalMax = Math.max(safeMin, rawMax);
  if (score === null || score === undefined || typeof score === 'boolean' || String(score).trim() === '') return finalMin;
  const rawScore = Number(score);
  if (!Number.isFinite(rawScore)) return finalMin;

  if (mode === 'pct') {
    return clamp((rawScore / 100) * (finalMax - finalMin) + finalMin, finalMin, finalMax);
  }

  return clamp(rawScore, finalMin, finalMax);
}

export function toPct(score, maxScore = 100, minScore = 0) {
  const points = toPoints(score, maxScore, minScore, 'raw');
  return pointsToPct(points, maxScore, minScore);
}


export function formatValue(value, digits = 1) {
  const n = Number(value);
  if (!Number.isFinite(n)) return '0';
  const safeDigits = Number.isFinite(Number(digits)) ? Math.max(0, Math.min(4, Number(digits))) : 1;
  return n.toLocaleString('pt-BR', {
    minimumFractionDigits: 0,
    maximumFractionDigits: safeDigits
  });
}

export function safeDisplayNumber(value, fallback = '—') {
  if (value === null || value === undefined || value === '' || typeof value === 'boolean') {
    return fallback;
  }
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

export function formatPercent(value, digits = 1) {
  const n = Number(value);
  if (!Number.isFinite(n)) return '0%';
  return `${formatValue(n, digits)}%`;
}

export function normalizeScoreDomain(minScore, maxScore) {
  const isNil = (v) => v === null || v === undefined || v === '';
  const safeMin = !isNil(minScore) && Number.isFinite(Number(minScore)) ? Number(minScore) : 0;
  let safeMax = !isNil(maxScore) && Number.isFinite(Number(maxScore)) ? Number(maxScore) : 100;

  if (safeMax <= safeMin) {
    safeMax = safeMin + 1;
  }

  const range = Math.max(1e-9, safeMax - safeMin);

  const clamp = (value, fallback = safeMin) => {
    const n = Number(value);
    if (!Number.isFinite(n)) return fallback;
    return Math.max(safeMin, Math.min(safeMax, n));
  };

  return { safeMin, safeMax, range, clamp };
}

export function normalizeProbability(value, fallback = 0) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(0, Math.min(100, n));
}

// Um limite implícito só pertence à escala global se todas as disciplinas concordarem.
export function resolveExamScoreDomain(categories, rawMax, rawMin) {
  const list = Object.values(categories || {}).filter(Boolean);
  const read = value => typeof value === 'number' || (typeof value === 'string' && value.trim())
    ? Number(value) : NaN;
  const bound = (explicit, key, fallback, valid) => {
    const value = read(explicit);
    if (valid(value)) return value;
    const first = read(list[0]?.[key]);
    return valid(first) && list.every(cat => read(cat[key]) === first) ? first : fallback;
  };
  const minScore = bound(rawMin, 'minScore', 0, Number.isFinite);
  const max = bound(rawMax, 'maxScore', 100, n => Number.isFinite(n) && n > 0);
  return { minScore, maxScore: max > minScore ? max : minScore + 100 };
}

// A local subject scale (0–100) may be entirely below the exam scale (200–1000).
export function categoryMinimum(localMin, globalMin, maxScore) {
  const own = toFiniteNumber(localMin, null);
  if (own !== null && own < maxScore) return own;
  const inherited = toFiniteNumber(globalMin, null);
  return inherited !== null && inherited < maxScore ? inherited : 0;
}

export function resolveCategoryScoreDomain(category, contestMaxScore = 100, contestMinScore = 0) {
  const localMax = toFiniteNumber(category?.maxScore);
  const globalMax = toFiniteNumber(contestMaxScore);
  const maxScore = localMax > 0 ? localMax : globalMax > 0 ? globalMax : 100;
  const minScore = categoryMinimum(category?.minScore, contestMinScore, maxScore);
  return { maxScore, minScore, range: Math.max(1e-9, maxScore - minScore) };
}

export function resolveUserTargetScorePoints(userProfile, minScore = 0, maxScore = 100, defaultRatio = 0.8, historicalCutoffs = []) {
  const { safeMin, range, clamp: clampScore } = normalizeScoreDomain(minScore, maxScore);
  const isScore = value => (typeof value === 'number' || (typeof value === 'string' && value.trim() !== '')) && Number.isFinite(Number(value));

  if (isScore(userProfile?.targetScore)) {
    let ts = Number(userProfile.targetScore);
    const isExplicitPct = userProfile?.targetScoreIsPercentage === true || userProfile?.targetScoreUnit === '%';
    const legacyPct = !userProfile.targetScoreUnit && ts < safeMin;
    if ((legacyPct || isExplicitPct) && ts >= 0 && ts <= 100 && range > 0) {
      ts = safeMin + (ts / 100) * range;
    }
    return clampScore(ts);
  }

  if (isScore(userProfile?.targetProbability)) {
    const pct = normalizeProbability(userProfile.targetProbability);
    return clampScore(safeMin + (pct / 100) * range);
  }

  const cutoffs = Object.values(historicalCutoffs || {}).filter(isScore).map(Number)
    .filter(score => score >= safeMin && score <= safeMin + range);
  if (cutoffs.length) return cutoffs.reduce((sum, score) => sum + score, 0) / cutoffs.length;
  return clampScore(safeMin + range * defaultRatio);
}

export {
  clampFinite,
  safeDomain,
  sanitizeMaxScore,
  pointsToPct,
  pctToPoints,
  ratioToPoints,
  toProb01,
  toProbPct,
  safeDivide,
  safeTime,
  normalizeSubjectKey,
  sortChronologically,
  latestByDate,
  resolveTargetPoints,
  normalizeScoreValue,
  extractTopicsTotals,
  getSafeScore,
  clampCorrectToTotal,
  resolveEffectiveCorrect,
  sanitizeSimuladoRow,
  computeEffectiveScoreRatio,
  mergeQuestionResult,
  deduplicateSimulados,
  buildSimuladoDateSubjectKeys,
  migrateContestData
} from "./measurement.js";


