/**
 * ProgressStateEngine
 * 
 * Detects qualified stagnation states and differentiates from
 * evolution, regression, and instability.
 */

import { toDateMs } from './dateHelper.js';

const DEFAULT_CONFIG = {
    window_size: 10,
    stagnation_threshold: 5.0, // Alinhado com estabilidade de 5% da escala (rigoroso)
    low_level_limit: 60,
    high_level_limit: 75,
    mastery_limit: 80, // Sincronizado com targetScore padrão
    trend_tolerance: 0.5 // Alinhado com 0.5 pp/30d (unificado)
};

const safeConfigNum = (val, fallback) => {
  if (val === null || val === undefined || typeof val === 'boolean' || String(val).trim() === '') return fallback;
  const n = Number(val);
  return Number.isFinite(n) ? n : fallback;
};

export function analyzeProgressState(scores, config = {}) {
  const safeCfg = config && typeof config === 'object' ? config : {};
  const window_size = Math.max(3, Math.floor(safeConfigNum(safeCfg.window_size, DEFAULT_CONFIG.window_size)));
  const raw_stagnation = safeConfigNum(safeCfg.stagnation_threshold, DEFAULT_CONFIG.stagnation_threshold);
  const low_level_limit = safeConfigNum(safeCfg.low_level_limit, DEFAULT_CONFIG.low_level_limit);
  const high_level_limit = safeConfigNum(safeCfg.high_level_limit, DEFAULT_CONFIG.high_level_limit);
  const mastery_limit = safeConfigNum(safeCfg.mastery_limit, DEFAULT_CONFIG.mastery_limit);
  const raw_trend = safeConfigNum(safeCfg.trend_tolerance, DEFAULT_CONFIG.trend_tolerance);
  const maxScore = safeConfigNum(safeCfg.maxScore, 100);
  const minScore = safeConfigNum(safeCfg.minScore, 0);

  const safeMax = Number.isFinite(Number(maxScore)) ? Number(maxScore) : 100;
  const safeMin = Number.isFinite(Number(minScore)) ? Number(minScore) : 0;
  const scoreRange = Math.max(1e-9, safeMax - safeMin);
  const scaleFactor = scoreRange / 100;
  const windowFactor = Math.sqrt(10 / Math.max(3, window_size));
  const stagnation_threshold = raw_stagnation * scaleFactor * windowFactor;
  const trend_tolerance = raw_trend * scaleFactor * windowFactor;

  // ✅ FIX: Invariância de escala para minScore > 0 ou negativo
  let scaled_low     = safeMin + (low_level_limit / 100) * scoreRange;
  let scaled_high    = safeMin + (high_level_limit / 100) * scoreRange;
  let scaled_mastery = safeMin + (mastery_limit / 100) * scoreRange;
  if (!Number.isFinite(scaled_low))     scaled_low     = safeMin + 0.60 * scoreRange;
  if (!Number.isFinite(scaled_high))    scaled_high    = Math.max(scaled_low, safeMin + 0.75 * scoreRange);
  if (!Number.isFinite(scaled_mastery)) scaled_mastery = Math.max(scaled_high, safeMin + 0.80 * scoreRange);
  if (scaled_high    < scaled_low)    scaled_high    = scaled_low;
  if (scaled_mastery < scaled_high)   scaled_mastery = scaled_high;

  const safeWindowSize = Math.max(3, window_size);
  const safeScores = Array.isArray(scores) ? scores : Object.values(scores || {});
  if (!safeScores || safeScores.length < safeWindowSize) {
    return {
      state: 'insufficient_data',
      label: 'Dados Insuficientes',
      mean_score: 0, delta: 0, variance: 0, trend_slope: 0, severity: 'none'
    };
  }

  const parsedDatesMs = safeScores
    .map(d => (d && typeof d === 'object' ? toDateMs(d.date) : NaN))
    .filter(Number.isFinite);
  const anchorTime = parsedDatesMs.length > 0 ? parsedDatesMs.reduce((earliest, ms) => Math.min(earliest, ms)) : Date.now();
  const sortedScores = safeScores
    .filter(d => d != null)
    .map((d, index) => {
      let time = (d && typeof d === 'object') ? toDateMs(d.date) : NaN;
      if (!Number.isFinite(time)) time = anchorTime - ((safeScores.length - index) * 86400000);
      return { original: d, safeTime: time };
    })
    .filter(item => Number.isFinite(item.safeTime))
    .sort((a, b) => a.safeTime - b.safeTime);

  const extractFinite = (item) => {
    const raw = (item && typeof item === 'object') ? item.score : item;
    if (raw === null || raw === undefined || typeof raw === 'boolean' || String(raw).trim() === '') return NaN;
    const n = Number(raw);
    return Number.isFinite(n) ? n : NaN;
  };
  const validSortedScores = sortedScores.filter(d => Number.isFinite(extractFinite(d.original)));
  const recentData = validSortedScores.slice(-safeWindowSize);
  const finiteRecentScores = recentData.map(d => extractFinite(d.original));
  if (finiteRecentScores.length < safeWindowSize) {
    return {
      state: 'insufficient_data',
      label: 'Dados Insuficientes',
      mean_score: 0, delta: 0, variance: 0, trend_slope: 0, severity: 'none'
    };
  }

  const validScores = finiteRecentScores.filter(s => Number.isFinite(s));
  const nTotal = validScores.length;
  const mean = nTotal > 0 ? validScores.reduce((a, b) => a + b, 0) / nTotal : 0;
  let variationTotal = 0;
  for (let i = 1; i < validScores.length; i++) {
    variationTotal += Math.abs(validScores[i] - validScores[i - 1]);
  }
  const delta = variationTotal / Math.max(1, validScores.length - 1);
  const variance = validScores.reduce((acc, score) =>
    acc + Math.pow(score - mean, 2), 0) / Math.max(1, validScores.length - 1);

  const recentDates = recentData.map(d => d.safeTime);
  const n = finiteRecentScores.length;
  const startTime = recentDates[0] || Date.now();
  const rawSpanDays = n > 1 ? Math.max(0, (recentDates[n - 1] - startTime) / 86400000) : 0;
  // M9 FIX: quando todos os pontos da janela caem no mesmo dia (span < 0.25 dia), usar
  // espaçamento sequencial unitário (1 passo/simulado) para não esmagar o slope por ~1000x.
  const useSequentialSpacing = rawSpanDays < 0.25;
  const xDays = [];
  recentDates.forEach((d, i) => {
    if (useSequentialSpacing) {
      xDays.push(i);
    } else {
      let days = (d - startTime) / 86400000;
      if (i > 0 && days <= xDays[i - 1]) {
        days = xDays[i - 1] + 0.001;
      }
      xDays.push(days);
    }
  });
  const xMean = xDays.reduce((a, b) => a + b, 0) / n;
  let numerator = 0;
  let denominator = 0;
  for (let i = 0; i < n; i++) {
    numerator += (xDays[i] - xMean) * (finiteRecentScores[i] - mean);
    denominator += Math.pow(xDays[i] - xMean, 2);
  }
  const safeDenominator = denominator < 0.25 ? 0.25 : denominator;
  const rawSlope = safeDenominator > 0 ? numerator / safeDenominator : 0;
  const maxSlopeLimit = 0.05 * scoreRange;
  const clampedRawSlope = Math.max(-maxSlopeLimit / 30, Math.min(maxSlopeLimit / 30, rawSlope));
  const normalizedSlope = clampedRawSlope * 30;

  const stagnated = delta <= stagnation_threshold && Math.abs(normalizedSlope) <= trend_tolerance;

  let state = '';
  let label = '';
  let severity = 'none';

  if (stagnated) {
    if (mean >= scaled_mastery) {
      state = 'mastery'; label = 'Domínio (Consistente no Topo)'; severity = 'none';
    } else if (mean < scaled_low) {
      state = 'stagnation_negative'; label = 'Estagnação em nível baixo'; severity = 'high';
    } else if (mean < scaled_high) {
      state = 'stagnation_neutral'; label = 'Estagnação em nível médio'; severity = 'medium';
    } else {
      state = 'stagnation_positive'; label = 'Estagnação em nível alto'; severity = 'low';
    }
  } else {
    const effectiveMean = Math.max(1e-6, mean - safeMin);
    const cv = effectiveMean > 1e-6 ? Math.sqrt(variance) / Math.max(effectiveMean, 30 * scaleFactor) : 0;
    const cvThreshold = 0.15 * Math.sqrt(10 / Math.max(3, safeWindowSize));
    const isVeryUnstable = cv > cvThreshold;
    if (normalizedSlope < -trend_tolerance) {
      state = 'regression';
      label = isVeryUnstable ? 'Queda Acentuada (Instável)' : 'Em regressão';
      severity = 'high';
    } else if (normalizedSlope > trend_tolerance && !isVeryUnstable) {
      state = 'progression'; label = 'Em evolução'; severity = 'none';
    } else {
      state = 'unstable'; label = 'Instável / Flutuação'; severity = 'medium';
    }
  }

  // BUG-T13 FIX: Clamp do trend_slope para evitar valores absurdos
  // quando há pouquíssimos pontos ou datas muito próximas.
  // Limitar a ±5% da amplitude (scoreRange) por 30 dias.
  const clampedSlope = normalizedSlope;

  return {
    state, label,
    mean_score: Number(mean.toFixed(2)),
    delta: Number(delta.toFixed(2)),
    variance: Number(variance.toFixed(2)),
    trend_slope: Number(clampedSlope.toFixed(4)),
    severity
  };
}

export function getUIHints(state) {
    const hints = {
        insufficient_data: { color: 'slate', icon: 'minus' },
        mastery: { color: 'violet', icon: 'award' },
        stagnation_negative: { color: 'red', icon: 'alert-triangle' },
        stagnation_neutral: { color: 'yellow', icon: 'pause-circle' },
        stagnation_positive: { color: 'green', icon: 'shield-check' },
        progression: { color: 'blue', icon: 'trending-up' },
        regression: { color: 'red', icon: 'trending-down' },
        unstable: { color: 'orange', icon: 'activity' }
    };

    return hints[state] || hints.insufficient_data;
}

export default { analyzeProgressState, getUIHints };

