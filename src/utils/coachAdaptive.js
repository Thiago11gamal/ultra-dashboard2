/**
 * coachAdaptive.js
 *
 * Motor adaptativo Monte Carlo do Coach.
 */
import { monteCarloSimulation } from '../engine/monteCarlo.js';
import { resolveDifficultyTier } from '../engine/adaptive/irtEngine.js';
import { adaptiveMcCache as mcCache } from './coachCaches.js';
export { clearMcCache } from './coachCaches.js';
import { getSafeScore } from './scoreHelper.js';
import {
  computeBrierScore, computeLogLoss, summarizeCalibration, shrinkProbabilityLogistic, parseBinaryOutcome,
  computeCalibrationDiagnostics, fitIsotonicCalibration, predictIsotonicProbability,
  calibrateWithBBQ, conformalizedCalibrationInterval, computeStackingWeights
} from './calibration.js';
import { getDateKey, safeDateParse, normalizeDate } from './dateHelper.js';
import { kahanSum } from '../engine/math/kahan.js';
import { detectDataAnomalies } from '../engine/diagnostics.js';
import { pruneHistoryForMemory } from '../engine/stats.js';
import { safeArray, safeClone, toFiniteNumber, toFiniteStrict, hashString } from './coachSafe.js';

const finiteScore = value => typeof value === 'number' || typeof value === 'string' ? toFiniteStrict(value) : null;

const clampProbForLoss = (p) => {
  const n = Number(p);
  if (!Number.isFinite(n)) return 0.5;
  return Math.min(1 - 1e-6, Math.max(1e-6, n));
};
export function deriveAdaptiveRiskThresholds(scores = [], volatility = null, cfg = {}, maxScore = 100, backtestPairs = [], minScore = 0) {
  const fallbackDanger = Number(cfg.MC_PROB_DANGER) || 30;
  const fallbackSafe = Number(cfg.MC_PROB_SAFE) || 90;
  // FIX: safeArray protege contra não-arrays (objetos do store)
  const rawScores = safeArray(scores).map(finiteScore).filter(Number.isFinite);
  const cleanPairs = safeArray(backtestPairs).map(pair => ({
    probability: finiteScore(pair?.probability), observed: parseBinaryOutcome(pair?.observed),
  })).filter(pair => pair.probability !== null && pair.probability >= 0 && pair.probability <= 1 && pair.observed !== null);

  if (cleanPairs.length >= 6) {
    const sorted = [...cleanPairs].sort((a, b) => Number(a.probability) - Number(b.probability));
    const globalSuccessRate = cleanPairs.filter(p => Number(p.observed) >= 0.5).length / cleanPairs.length;
    // ✅ FIX: Prior adaptativo mais robusto com força proporcional ao tamanho amostral
    const K = Math.max(2, Math.min(6, cleanPairs.length * 0.15));
    const alphaPrior = Math.max(0.1, Math.min(0.9, globalSuccessRate)) * K;
    let dangerCandidates = [];
    let safeCandidates = [];

    for (let cutoffInt = 10; cutoffInt <= 90; cutoffInt += 5) {
      const cutoff = cutoffInt / 100;
      const below = sorted.filter(p => Number(p.probability) <= cutoff);
      const above = sorted.filter(p => Number(p.probability) > cutoff);

      if (below.length >= 2) {
        const successBelow = below.filter(p => Number(p.observed) >= 0.5).length;
        const posteriorMeanBelow = (successBelow + alphaPrior) / (below.length + K);
        if (posteriorMeanBelow < 0.35) dangerCandidates.push(cutoff * 100);
      }
      if (above.length >= 2) {
        const successAbove = above.filter(p => Number(p.observed) >= 0.5).length;
        const posteriorMeanAbove = (successAbove + alphaPrior) / (above.length + K);
        if (posteriorMeanAbove > 0.85) safeCandidates.push(cutoff * 100);
      }
    }

    let danger = dangerCandidates.length > 0
      ? Math.max(15, Math.min(50, dangerCandidates[dangerCandidates.length - 1]))
      : fallbackDanger;
    let safe = safeCandidates.length > 0
      ? Math.max(65, Math.min(97, safeCandidates[0]))
      : fallbackSafe;

    if (safe - danger < 25) {
      safe = Math.min(97, danger + 25);
      if (safe - danger < 25) danger = Math.max(15, safe - 25);
    }
    const shrinkFactor = Math.min(1, cleanPairs.length / 20);
    danger = danger * shrinkFactor + fallbackDanger * (1 - shrinkFactor);
    safe = safe * shrinkFactor + fallbackSafe * (1 - shrinkFactor);

    return { danger: Math.round(danger * 10) / 10, safe: Math.round(safe * 10) / 10 };
  }

  if (rawScores.length < 4) return { danger: fallbackDanger, safe: fallbackSafe };

  const safeMin = (minScore !== null && minScore !== undefined && typeof minScore !== 'boolean' && String(minScore).trim() !== '' && Number.isFinite(Number(minScore))) ? Number(minScore) : 0;
  const rawMaxNum = Number(maxScore);
  const safeMax = (maxScore !== null && maxScore !== undefined && typeof maxScore !== 'boolean' && String(maxScore).trim() !== '' && Number.isFinite(rawMaxNum) && rawMaxNum > safeMin)
    ? rawMaxNum
    : Math.max(100, safeMin + 100);
  const safeRange = Math.max(1e-9, safeMax - safeMin);

  // FIX: manter thresholds estritamente no domínio de PROBABILIDADE [0..100]%.
  // Antes, percentis da NOTA (median, q25, q75) eram usados como limites de probabilidade,
  // invertendo a severidade (alunos de 90 pts tinham danger=70%, alunos de 30 pts tinham danger=15%).
  let danger = Math.max(15, Math.min(45, fallbackDanger));
  let safe = Math.max(75, Math.min(97, fallbackSafe));

  // Estima volatilidade empírica caso não seja fornecida
  const providedVol = finiteScore(volatility);
  let effectiveVol = providedVol === null ? null : Math.max(0, providedVol);
  if (effectiveVol === null && rawScores.length >= 2) {
    const mean = kahanSum(rawScores) / rawScores.length;
    const variance = kahanSum(rawScores.map(s => (s - mean) ** 2)) / (rawScores.length - 1);
    effectiveVol = Math.sqrt(Math.max(0, variance));
  }

  if (effectiveVol !== null) {
    const highVol = (Number(cfg.MC_VOLATILITY_HIGH) || 8) * (safeRange / 100);
    if (effectiveVol > highVol * 0.9) {
      danger = Math.min(45, danger + 4);
      safe = Math.min(97, safe + 2);
    } else if (effectiveVol < highVol * 0.45) {
      danger = Math.max(15, danger - 3);
      safe = Math.max(75, safe - 2);
    }
  }

  if (safe - danger < 25) {
    safe = Math.min(97, danger + 25);
    if (safe - danger < 25) danger = Math.max(15, safe - 25);
  }
  return { danger: Math.round(danger * 10) / 10, safe: Math.round(safe * 10) / 10 };
}

// FIX M3: suavização C¹ também na dimensão de volatilidade
export function computeContinuousMcBoost(probability, dangerThreshold, safeThreshold, volatility, maxScore, cfg = {}, minScore = 0) {
  if (
    probability === null ||
    probability === undefined ||
    probability === '' ||
    typeof probability === 'boolean' ||
    !Number.isFinite(Number(probability))
  ) {
    return { boost: 0, riskLabel: 'unknown' };
  }
  const safeMaxScore = Number.isFinite(Number(maxScore)) && Number(maxScore) > 0 ? Number(maxScore) : 100;
  const safeMinScore = Number.isFinite(Number(minScore)) ? Number(minScore) : 0;
  const safeRange = Math.max(1e-9, safeMaxScore - safeMinScore);
  const p = Math.max(0, Math.min(100, Number(probability)));
  const d = Math.max(1, Math.min(99, Number(dangerThreshold) || cfg.MC_PROB_DANGER || 30));
  const s = Math.max(d + 1, Math.min(99, Number(safeThreshold) || cfg.MC_PROB_SAFE || 90));
  const baseDangerBoost = toFiniteNumber(cfg.MC_BOOST_DANGER_BASE, 10);
  const maxDangerBoost = baseDangerBoost + toFiniteNumber(cfg.MC_BOOST_DANGER_RANGE, 12);
  const minBoost = Math.min(0, toFiniteNumber(cfg.MC_BOOST_SAFE_PENALTY, -10));
  const smoothstep = (x) => x * x * (3 - 2 * x);

  let boost = 0;

  if (p <= d) {
    const ratio = d > 0 ? Math.max(0, Math.min(1, p / d)) : 0;
    boost = maxDangerBoost - (smoothstep(ratio) * (maxDangerBoost - baseDangerBoost));
  } else if (p < s) {
    const ratio = Math.max(0, Math.min(1, (p - d) / (s - d)));
    boost = baseDangerBoost - (smoothstep(ratio) * (baseDangerBoost - minBoost));
  } else {
    boost = minBoost;
  }

  const lowVolLimit = (Number(cfg.MC_VOLATILITY_HIGH || 8) * 0.7) * (safeRange / 100);

  if (Number.isFinite(volatility)) {
    const a = lowVolLimit * 0.8;
    const b = lowVolLimit * 1.2;
    const tVol = smoothstep(Math.max(0, Math.min(1, (volatility - a) / Math.max(1e-9, b - a))));
    // FIX-I03: ajuste de volatilidade unificado (sem assimetria por sinal).
    // Antes, boost positivo e negativo tinham tratamentos diferentes,
    // criando descontinuidade na fronteira p=d quando o boost cruza zero.
    // Redução simétrica: alta volatilidade atenua o boost em até 50%
    const volAttenuation = 1 - 0.5 * tVol;
    boost *= volAttenuation;
  }

  let riskLabel = 'ok';
  if (p <= d) riskLabel = 'critical';
  else if (p < s) riskLabel = 'moderate';
  else riskLabel = 'safe';

  return { boost: Number(boost.toFixed(4)), riskLabel };
}

// Cada ponto guarda apenas o que era conhecido na data do respectivo simulado.
// Ajustamos a prioridade, preservando a nota original e os pesos do edital.
export function deriveBacktestWeights(rawScores = [], maxScore = 100, minScore = 0, asOf = new Date()) {
  const min = finiteScore(minScore) ?? 0;
  const max = finiteScore(maxScore);
  const range = max > min ? max - min : 100;
  const lastDay = getDateKey(asOf);
  const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));
  const series = [];
  for (const item of safeArray(rawScores)) {
    if (item?.valid === false || item?.validated === false || item?.includesLaterScores || item?.source === 'manual-error-notebook') continue;
    const score = finiteScore(typeof item === 'object' ? item?.score : item);
    if (score === null) continue;
    const rawDate = item?.date ?? item?.createdAt;
    const day = rawDate ? getDateKey(rawDate) : null;
    if (rawDate && (!day || day > lastDay)) continue;
    const total = finiteScore(item?.total ?? item?.questoes ?? item?.totalQuestoes ?? item?.questions);
    const measuredVolume = total > 0 && !item?.syntheticVolume && !item?.isSynthetic && item?.type !== 'percent-only';
    // Uma prova curta tem menos influência. A saturação evita que um único lote domine o histórico.
    const weight = measuredVolume ? total / (total + 12) : 0.5;
    const difficulty = item?.difficulty ?? item?.dificuldade;
    const tier = difficulty == null || difficulty === '' ? null : resolveDifficultyTier(difficulty).b;
    series.push({ day, score: clamp((score - min) / range, 0, 1), weight, tier });
  }
  series.sort((a, b) => (a.day || '').localeCompare(b.day || ''));
  let sumW = 0, sumW2 = 0, hits = 0, mean = 0, mass = 0;
  let level = 0, drift = 0, deviation = 0, errors = 0, baselineErrors = 0;
  let difficultyMass = 0, tierMean = 0, scoreMean = 0, covariance = 0, variance = 0;
  let result = { scoreWeight: 1, recencyWeight: 1, instabilityWeight: 1, effectiveN: 0, uplift: 0, rankQuality: 0 };
  const timeline = [];
  const decay = Math.exp(-0.015);
  series.forEach(({ day, score, weight, tier }, i) => {
    // Regressão regularizada na própria disciplina, usando apenas provas anteriores.
    const slope = clamp(covariance / (variance + 2), -0.15, 0);
    const offset = tier === null ? 0 : clamp(slope * (tier - tierMean), -0.15, 0.15);
    if (!i) level = score;
    const forecast = clamp(level + offset, 0, 1);
    const residual = score - forecast;
    if (i) {
      errors += weight * Math.abs(residual);
      baselineErrors += weight * Math.abs(score - mean);
      // Influência limitada do erro extremo, sem salto quando a variação troca de sinal.
      const limit = clamp(2.5 * deviation, 0.1, 0.3);
      const clipped = clamp(residual, -limit, limit);
      const alpha = 0.35 * weight;
      level = clamp(level + alpha * clipped, 0, 1);
      drift += alpha * (clipped - drift);
      deviation += alpha * (Math.abs(clipped) - deviation);
    }
    if (tier !== null) {
      difficultyMass += weight;
      const dx = tier - tierMean;
      tierMean += weight / difficultyMass * dx;
      scoreMean += weight / difficultyMass * (score - scoreMean);
      variance += weight * dx * (tier - tierMean);
      covariance += weight * dx * (score - scoreMean);
    }
    mass += weight;
    mean += weight / mass * (score - mean);
    sumW = decay * sumW + weight;
    sumW2 = decay ** 2 * sumW2 + weight ** 2;
    const effectiveN = sumW ** 2 / sumW2;
    // Reduz adaptação quando as previsões erram mais do que a média histórica anterior.
    const validation = Math.min(1, (baselineErrors + 0.1) / (errors + 0.1));
    const evidence = Math.max(0, effectiveN - 1) * mass / (i + 1);
    const confidence = evidence / (evidence + 3) * validation;
    if (score >= 0.7) hits++;
    result = {
      scoreWeight: clamp(1 - confidence * drift, 0.85, 1.2),
      recencyWeight: 1 + 0.15 * confidence,
      instabilityWeight: clamp(1 + confidence * (deviation - drift), 0.8, 1.25),
      rankQuality: hits / (i + 1),
      uplift: drift * range,
      effectiveN: Number(effectiveN.toFixed(2)),
      validation,
      difficultyAdjustment: offset * range,
    };
    if (i >= series.length - 10) timeline.push({ day, attempt: i + 1, ...result });
  });
  return { ...result, timeline };
}

export function simuladosToHistory(simulados, maxScore = 100, minScore = 0) {
  if (!simulados || !Array.isArray(simulados)) return [];

  const sorted = simulados
    .map((s, idx) => {
      const normDate = normalizeDate(s?.date ?? s?.createdAt ?? s?.timestamp);
      const parsed = normDate && !Number.isNaN(normDate.getTime())
        ? normDate.getTime()
        : Date.parse(s?.date || s?.createdAt);
      return {
        ...s,
        score: getSafeScore(s, maxScore, minScore),
        rawTimestamp: Number.isFinite(parsed) ? parsed : 0,
        date: Number.isFinite(parsed) ? getDateKey(new Date(parsed)) : null,
        _idx: idx
      };
    })
    .sort((a, b) => {
      if (a.rawTimestamp !== b.rawTimestamp) return a.rawTimestamp - b.rawTimestamp;
      return a._idx - b._idx;
    });

  // FIX: garantir fatigueFlag definido (false) no primeiro item.
  // O loop começa em i=1, então sorted[0].fatigueFlag ficava undefined
  // para consumidores que esperam booleano.
  if (sorted.length > 0) sorted[0].fatigueFlag = false;
  let burstCount = 1;
  for (let i = 1; i < sorted.length; i++) {
    const current = sorted[i];
    const prev = sorted[i - 1];

    const currentTs = Number(current.rawTimestamp);
    const prevTs = Number(prev.rawTimestamp);
    const isRapidSuccession =
      Number.isFinite(currentTs) &&
      Number.isFinite(prevTs) &&
      currentTs > 0 &&
      prevTs > 0 &&
      (currentTs - prevTs) < 7200000;

    if (isRapidSuccession) {
      burstCount++;
    } else {
      burstCount = 1;
    }

    // ✅ FIX: Só calcular fatigueFlag se ambos os scores forem finitos
    const currentScoreValid = Number.isFinite(current.score);
    const prevScoreValid = Number.isFinite(prev.score);

    if (currentScoreValid && prevScoreValid) {
      current.fatigueFlag = burstCount >= 3 && current.score < prev.score;
    } else {
      current.fatigueFlag = false;
    }
  }

  return sorted.filter(item => typeof item.date === 'string' && /^\d{4}-\d{2}-\d{2}/.test(item.date.trim()));
}

const MC_CACHE_MAX = 50;
const MC_CACHE_TTL_MS = 10 * 60 * 1000; // 10 min

export function deriveCoachAdaptiveParams(history = [], maxScore = 100, cfg = {}, minScore = 0) {
  const safeMax = Number.isFinite(Number(maxScore)) && Number(maxScore) > 0 ? Number(maxScore) : 100;
  const safeMin = Number.isFinite(Number(minScore)) ? Math.min(Number(minScore), safeMax) : 0;
  const safeRange = Math.max(1e-9, safeMax - safeMin);
  const validHistory = safeArray(history).filter(h => finiteScore(h?.score) !== null);
  const scores = validHistory.map(h => finiteScore(h.score));
  const n = scores.length;
  if (n === 0) {
    return { decayK: 0.07, minWeight: 0.03, scoreClampDelta: safeRange * 0.3, mcSimulations: cfg.MC_SIMULATIONS || 800 };
  }

  const mean = kahanSum(scores) / n;
  const devs = scores.map(s => (s - mean) ** 2);
  const variance = n > 1 ? kahanSum(devs) / (n - 1) : 0;
  const sd = Math.sqrt(Math.max(0, variance));
  const denom = Math.max(safeRange * 0.35, Math.abs(mean - safeMin));
  const cv = Math.min(2, sd / denom);

  let medianGapDays = 7;
  if (validHistory.length >= 2) {
    const sortedDates = validHistory
      .map(h => safeDateParse(h.date ?? h.createdAt)?.getTime() || 0)
      .filter(t => t > 0)
      .sort((a, b) => a - b);

    if (sortedDates.length >= 2) {
      const gaps = [];
      for (let i = 1; i < sortedDates.length; i++) {
        gaps.push(Math.max(0.5, (sortedDates[i] - sortedDates[i - 1]) / 86400000));
      }
      gaps.sort((a, b) => a - b);
      medianGapDays = gaps.length % 2 === 0
        ? (gaps[gaps.length / 2 - 1] + gaps[gaps.length / 2]) / 2
        : gaps[Math.floor(gaps.length / 2)];
    }
  }

  const coverageFactor = Math.max(0.8, Math.min(1.3, Math.sqrt(10 / Math.max(2, n))));
  const gapFactor = Math.max(0.7, Math.min(1.4, 0.8 + 0.6 * (1 - Math.exp(-medianGapDays / 14))));
  const decayK = Math.max(0.03, Math.min(0.12, 0.07 * coverageFactor * gapFactor));
  const minWeight = Math.max(0.01, Math.min(0.08, 0.015 + (cv * 0.02)));
  const scoreClampDelta = Math.max(safeRange * 0.12, Math.min(safeRange * 0.45, (0.2 + cv * 0.15) * safeRange));
  const mcSimulations = Math.round(Math.max(400, Math.min(2500, (cfg.MC_SIMULATIONS || 800) * (0.8 + cv * 0.7) * coverageFactor)));

  return { decayK, minWeight, scoreClampDelta, mcSimulations, medianGapDays };
}

function getCpuAwareSimulationCap(defaultCap = 2500, cfg = {}) {
  try {
    const manualCap = Number(cfg?.MC_SIMULATION_CAP);
    if (Number.isFinite(manualCap) && manualCap >= 300) return Math.min(defaultCap, Math.round(manualCap));
    if (cfg?.MC_FORCE_MAX_SIMULATIONS === true) return defaultCap;

    const threads = Number(globalThis?.navigator?.hardwareConcurrency);
    if (!Number.isFinite(threads) || threads <= 0) return defaultCap;
    if (threads <= 2) return Math.min(defaultCap, 900);
    if (threads <= 4) return Math.min(defaultCap, 1400);
    if (threads <= 6) return Math.min(defaultCap, 1900);
    return defaultCap;
  } catch {
    return defaultCap;
  }
}

function buildCoachExplainability(r) {
  const quality = r.avgBrier == null ? 'sem dados'
    : r.avgBrier < 0.18 ? 'boa' : r.avgBrier < 0.25 ? 'moderada' : 'degradada';

  return {
    calibrationQuality: quality,
    confidenceAdjusted: r.shrinkTotal > 0.01,
    confidenceAdjustmentPct: Number((r.shrinkTotal * 100).toFixed(1)),
    note: `Projeção bruta ${Number(r.probabilityRaw).toFixed(0)}% → final ${Number(r.probability).toFixed(0)}% ` +
      `(shrink ${(Number(r.shrinkTotal) * 100).toFixed(0)}%; Brier ${r.avgBrier != null ? Number(r.avgBrier).toFixed(3) : 'n/d'}; ECE ${Number(r.ece || 0).toFixed(3)}).`
  };
}

export function runCoachMonteCarlo(relevantSimulados, targetScore, cfg, categoryId, maxScore = 100, adaptive = null, days = 90, agilityPenalty = 0, minScore = 0) {
  const safeCfg = cfg || {};
  const safeMaxScore = Number.isFinite(Number(maxScore)) && Number(maxScore) > 0 ? Number(maxScore) : 100;
  const safeMinScore = Number.isFinite(Number(minScore)) ? Math.min(Number(minScore), safeMaxScore) : 0;
  const range = Math.max(1e-9, safeMaxScore - safeMinScore);
  const minTarget = safeMinScore + 0.01 * range;
  const defaultTarget = safeMinScore + 0.8 * range;
  const safeTargetScore = Number.isFinite(Number(targetScore))
    ? Math.max(minTarget, Math.min(safeMaxScore, Number(targetScore)))
    : defaultTarget;

  if (!Array.isArray(relevantSimulados)) return null;

  let history = simuladosToHistory(relevantSimulados, safeMaxScore, safeMinScore).filter(h => Number.isFinite(h.score));
  if (history.length < (safeCfg.MC_MIN_DATA_POINTS || 5)) return null;
  if (history.length > 2000) history = pruneHistoryForMemory(history, 1200, 365 * 4);

  const neutralPct = Math.max(0, Math.min(100, toFiniteNumber(safeCfg.MC_CALIBRATION_NEUTRAL_PCT, 50)));
  // FIX CRÍTICO DE DOMÍNIO: shrinkProbabilityToNeutral opera em probabilidade [0, 100]%,
  // jamais em pontos brutos de prova (ex: ENEM 600 pts ou Cebraspe 0 pts).
  const shrinkAnchorPct = neutralPct;
  const sumCorrect = history.reduce((acc, h) => acc + Number(h.score || 0), 0);

  const sequenceChecksum = hashString(
    history.map((h, idx) => `${idx}:${String(h?.date || '')}|${String(h?.subject || '')}|${Number(h?.score || 0).toFixed(2)}|${h.total ?? h.questoes ?? h.totalQuestoes ?? h.questions}|${h.difficulty ?? h.dificuldade}|${Boolean(h.syntheticVolume || h.isSynthetic || h.type === 'percent-only')}`).join(';')
  );

  const firstDate = history[0]?.date || '';
  const lastDate = history[history.length - 1]?.date || '';

  const calibHash = `${safeCfg.MC_CALIBRATION_BRIER_BASELINE ?? ''}-${safeCfg.MC_CALIBRATION_MAX_PENALTY ?? ''}-${safeCfg.MC_CALIBRATION_NEUTRAL_PCT ?? ''}-${safeCfg.MC_CALIBRATION_MAX_APPLIED_PENALTY ?? ''}-${safeCfg.MC_ENABLE_ADAPTIVE_CALIBRATION !== false}`;
  const adaptiveHash = adaptive
    ? [adaptive.mcSimulations || 0, adaptive.decayK || 0,
    Number(adaptive.calibrationBaseline || 0).toFixed(4),
    Number(adaptive.calibrationMaxPenalty || 0).toFixed(4)].join('-')
    : 'no-adapt';

  const cfgHash = hashString(
      `${safeCfg.MC_SIMULATIONS ?? ''}|${safeCfg.MC_PROB_DANGER ?? ''}|${safeCfg.MC_PROB_SAFE ?? ''}|${safeCfg.MC_VOLATILITY_HIGH ?? ''}|${safeCfg.MC_SIMULATION_CAP ?? ''}|${safeCfg.MC_FORCE_MAX_SIMULATIONS ?? ''}|${safeCfg.MC_MIN_DATA_POINTS ?? ''}|${safeCfg.MC_BACKTEST_MIN_TRAIN ?? ''}|${safeCfg.MC_LOW_SAMPLE_THRESHOLD ?? ''}|${safeCfg.MC_BACKTEST_HORIZON ?? ''}|${safeCfg.MC_BACKTEST_HORIZON_MAX ?? ''}|${safeCfg.MC_ECE_BINS_MIN ?? ''}|${safeCfg.MC_ECE_BINS_MID ?? ''}|${safeCfg.MC_ECE_BINS_MAX ?? ''}|${calibHash}`
  );

  const contestId = safeCfg?.contestId || safeCfg?.userId || 'default';

  // PATCH-17: Usar hashString para evitar ambiguidade com separadores
  const hash = hashString(
    `${contestId}|${categoryId}|${safeMaxScore}|${safeMinScore}|${history.length}|${Number(sumCorrect).toFixed(2)}` +
    `|${safeTargetScore}|ntgt${safeCfg.nominalTargetScore ?? ''}|${sequenceChecksum}|${firstDate}|${lastDate}|${days}|${calibHash}|${adaptiveHash}` +
    `|${cfgHash}|ag${agilityPenalty}|tgt${Number(safeTargetScore).toFixed(1)}`
  );

  // LRU: mover para o fim (mais recente)
  const cachedEntry = mcCache.get(hash);
  if (cachedEntry) {
    // ✅ FIX: Verificar TTL do cache
    if (Date.now() - cachedEntry.timestamp > MC_CACHE_TTL_MS) {
      mcCache.delete(hash);
    } else {
      // LRU: mover para o fim e retornar cópia isolada contra mutação externa
      mcCache.delete(hash);
      mcCache.set(hash, cachedEntry);
      return safeClone(cachedEntry.value);
    }
  }

  try {
    // FIX: usar safeMaxScore e safeMinScore (validados) em vez de maxScore bruto
    const anomalies = detectDataAnomalies(history, safeMaxScore, safeMinScore);
    const dataIssues = anomalies.filter(a => a.severity === 'error' || a.severity === 'warning').length;
    const dataQuality = Math.max(0.3, 1 - (dataIssues * 0.15));
    const lowSampleThreshold = Math.max(Number(safeCfg.MC_LOW_SAMPLE_THRESHOLD) || 10, (safeCfg.MC_MIN_DATA_POINTS || 5) + 2);
    const maxAppliedPenalty = toFiniteNumber(safeCfg.MC_CALIBRATION_MAX_APPLIED_PENALTY, 0.5);
    const btWeights = deriveBacktestWeights(history, safeMaxScore, safeMinScore, history.at(-1)?.date || new Date());
    const nEff = Math.max(1, Number(btWeights.effectiveN) || history.length);

    const requestedSims = adaptive?.mcSimulations || safeCfg.MC_SIMULATIONS || 800;
    const simulationCap = getCpuAwareSimulationCap(2500, safeCfg);
    const qualityBoost = dataQuality < 0.7 ? 1.3 : 1.0;

    // FIX: Validar requestedSims antes de calcular safeSimulations
    const safeRequestedSims = Number.isFinite(requestedSims) ? requestedSims : 800;
    const safeSimulations = Math.max(300, Math.min(simulationCap, Math.round(safeRequestedSims * qualityBoost)));

    const result = monteCarloSimulation(history, safeTargetScore, days, safeSimulations,
      { maxScore: safeMaxScore, minScore: safeMinScore, agilityPenalty, globalBaselinePct: neutralPct });

    if (!result || !Number.isFinite(result.probability)) return null;

    const enableAdaptiveCalibration = safeCfg.MC_ENABLE_ADAPTIVE_CALIBRATION !== false;
    let calibrationPenalty = 0;
    let avgBrier = null;
    let ece = null;
    let reliability = [];
    let predObsPairs = [];
    let rawPreds = [];
    let observedSeq = [];

    if (enableAdaptiveCalibration && history.length >= 8) {
      const dynamicHorizon = Math.max(
        safeCfg.MC_BACKTEST_HORIZON || 3,
        Math.min(Number(safeCfg.MC_BACKTEST_HORIZON_MAX) || 12, Math.floor(history.length / 3))
      );
      const isLowPerformance = typeof navigator !== 'undefined' && (navigator.hardwareConcurrency <= 4 || /Mobi|Android/i.test(navigator.userAgent));
      const minBacktestTrain = Math.max(
        5,
        Number(safeCfg.MC_BACKTEST_MIN_TRAIN) || Number(safeCfg.MC_MIN_DATA_POINTS) || 5
      );
      const defaultHorizon = Math.max(1, Math.min(dynamicHorizon, history.length - minBacktestTrain));
      const horizon = isLowPerformance ? Math.min(3, defaultHorizon) : defaultHorizon;
      const brierScores = [];

      const nominalTarget = Number.isFinite(Number(safeCfg.nominalTargetScore))
        ? Math.max(minTarget, Math.min(safeMaxScore, Number(safeCfg.nominalTargetScore)))
        : safeTargetScore;
      const isZdpActive = nominalTarget > safeTargetScore + 1e-6;

      // Walk-forward estritamente cronológico: do holdout mais antigo (horizon) ao mais recente (1)
      for (let i = horizon; i >= 1; i -= 1) {
        const train = history.slice(0, history.length - i);
        const observedRecord = history[history.length - i];
        let stepTarget = safeTargetScore;
        if (isZdpActive && train.length >= 2) {
          const trainMean = train.reduce((acc, h) => acc + Number(h.score || 0), 0) / train.length;
          if (nominalTarget - trainMean > 0.15 * range) {
            let sumDiffSq = 0;
            for (let j = 1; j < train.length; j += 1) {
              const d = Number(train[j].score || 0) - Number(train[j - 1].score || 0);
              sumDiffSq += d * d;
            }
            // Estimador de von Neumann consistente com calculateMSSD: E[(X_t - X_{t-1})^2] = 2*sigma^2
            const trainRmssd = Math.sqrt(sumDiffSq / Math.max(1, 2 * (train.length - 1)));
            const causalZdp = trainMean + Math.max(trainRmssd, range * 0.05) + (range * 0.02);
            stepTarget = Math.max(trainMean, Math.min(causalZdp, nominalTarget));
          } else {
            stepTarget = nominalTarget;
          }
        }
        const observed = Number(observedRecord.score) >= stepTarget ? 1 : 0;

        try {
          let gapDays = 7;
          const trainLastDate = train.length > 0 ? train[train.length - 1].date : null;
          if (trainLastDate && observedRecord.date) {
            const trainDateMs = safeDateParse(trainLastDate)?.getTime() || NaN;
            const obsDateMs = safeDateParse(observedRecord.date)?.getTime() || NaN;
            if (!Number.isNaN(trainDateMs) && !Number.isNaN(obsDateMs) && obsDateMs >= trainDateMs) {
              gapDays = Math.max(1, (obsDateMs - trainDateMs) / 86400000);
            }
          }

          const btSimulations = Math.min(200, Math.max(100, Math.floor(safeSimulations * 0.2)));
          const bt = monteCarloSimulation(train, stepTarget, gapDays,
            btSimulations,
            {
              maxScore: safeMaxScore,
              minScore: safeMinScore,
              agilityPenalty,
              globalBaselinePct: neutralPct,
              ...(trainLastDate ? { referenceDate: trainLastDate } : {})
            });

          if (!bt || !Number.isFinite(bt.probability)) continue;

          const rawBtP = Math.max(0, Math.min(1, bt.probability / 100));
          // Suavização de Jeffreys em simulações curtas de walk-forward evita probabilidades degeneradas 0/1
          const p = btSimulations <= 300
            ? ((rawBtP * btSimulations) + 0.5) / (btSimulations + 1)
            : rawBtP;
          brierScores.push(computeBrierScore(p, observed));
          predObsPairs.push({ probability: p, observed });
          rawPreds.push(p);
          observedSeq.push(observed);
        } catch { /* ignore */ }
      }

      if (brierScores.length > 0) {
        const summary = summarizeCalibration(brierScores, {
          baseline: adaptive?.calibrationBaseline ?? safeCfg.MC_CALIBRATION_BRIER_BASELINE ?? 0.18,
          maxPenalty: adaptive?.calibrationMaxPenalty ?? safeCfg.MC_CALIBRATION_MAX_PENALTY ?? 0.25
        });

        // ✅ FIX (BUG-CAL-3): tratar avgBrier null como "sem dados" em vez de 0
        // (0 sinaliza falsamente "calibração perfeita", o que elimina penalidades)
        // PATCH-16: Validar imediatamente após receber do summarizeCalibration
        calibrationPenalty = Number.isFinite(summary.calibrationPenalty) ? summary.calibrationPenalty : 0;
        avgBrier = summary.avgBrier === null ? null : (Number.isFinite(summary.avgBrier) ? summary.avgBrier : null);

        // ✅ FIX: Se avgBrier é null, não aplicar penalidade baseada nele
        if (avgBrier === null) {
          calibrationPenalty = 0;
        }

        const adaptiveBins = predObsPairs.length >= 10
          ? (Number(safeCfg.MC_ECE_BINS_MAX) || 6)
          : predObsPairs.length >= 6 ? (Number(safeCfg.MC_ECE_BINS_MID) || 4) : (Number(safeCfg.MC_ECE_BINS_MIN) || 3);

        const diagnostics = computeCalibrationDiagnostics(predObsPairs, { bins: adaptiveBins });
        ece = diagnostics.ece;
        reliability = diagnostics.reliability;

        // ✅ FIX (BUG-CAL-6 & Brier decomposition): tratamento robusto de ECE null vs 0
        const brierDecomp = diagnostics?.brierDecomposition;
        const reliabilityTerm = brierDecomp?.reliability ?? 0;
        const uncertainty = brierDecomp?.uncertainty ?? 0.25;

        // Penalidade baseada na razão reliability/uncertainty (normalizada)
        const calibrationRatio = uncertainty > 1e-6
          ? Math.min(1, reliabilityTerm / uncertainty)
          : 0;

        const hasDiagnostics = Number.isFinite(ece);
        const safeEce = hasDiagnostics ? ece : 0;
        const eceScaled = hasDiagnostics ? Math.max(0, Math.min(1, safeEce / 0.25)) : 0;
        const _mceScaled = Math.max(0, Math.min(1, Number(diagnostics.mce || 0) / 0.4));
        const penaltyCap = adaptive?.calibrationMaxPenalty ?? safeCfg.MC_CALIBRATION_MAX_PENALTY ?? 0.25;
        const meanLL = rawPreds.length > 0
          ? rawPreds.reduce((acc, p, idx) => acc + computeLogLoss(clampProbForLoss(p), observedSeq[idx]), 0) / rawPreds.length
          : 0;
        const llScaled = Math.max(0, Math.min(1, meanLL / 0.693));

        // FIX: decomposição de Brier em vez de mistura ad-hoc
        const rawCalibrationPenalty = Number.isFinite(calibrationPenalty) ? calibrationPenalty : 0;
        if (hasDiagnostics && brierDecomp) {
          calibrationPenalty = Math.min(penaltyCap,
            (rawCalibrationPenalty * 0.5) +
            (calibrationRatio * penaltyCap * 0.3) +
            (eceScaled * penaltyCap * 0.15) +
            (llScaled * penaltyCap * 0.05));
        } else {
          calibrationPenalty = Math.min(penaltyCap, rawCalibrationPenalty);
        }
      }
    }

    let isotonicModel = [];
    let stackingWeights = [0.34, 0.33, 0.33];
    let conformalPairs = predObsPairs;

    if (predObsPairs.length >= 4) {
      isotonicModel = fitIsotonicCalibration(predObsPairs);
      // Avaliação Out-of-Fold (Leave-One-Out) para evitar sobreajuste in-sample no stacking e no intervalo conformal
      const looIsotonicSeries = [];
      const looBbqSeries = [];
      for (let j = 0; j < predObsPairs.length; j += 1) {
        const foldPairs = predObsPairs.filter((_, idx) => idx !== j);
        const foldIso = fitIsotonicCalibration(foldPairs);
        looIsotonicSeries.push(predictIsotonicProbability(rawPreds[j], foldIso));
        if (foldPairs.length >= 4) {
          looBbqSeries.push(calibrateWithBBQ(rawPreds[j], foldPairs));
        } else {
          const foldSucc = kahanSum(foldPairs.map(x => x.observed));
          looBbqSeries.push((foldSucc + 0.5) / (foldPairs.length + 1));
        }
      }

      // As séries LOO já são out-of-sample; evitar dupla penalização via complexityParams
      stackingWeights = computeStackingWeights(
        [rawPreds, looIsotonicSeries, looBbqSeries],
        observedSeq,
        [0, 0, 0]
      );

      conformalPairs = predObsPairs.map((pair, j) => ({
        probability: Math.max(0, Math.min(1,
          (stackingWeights[0] || 0) * rawPreds[j] +
          (stackingWeights[1] || 0) * looIsotonicSeries[j] +
          (stackingWeights[2] || 0) * looBbqSeries[j]
        )),
        observed: pair.observed
      }));
    }

    const rawProb = Math.max(0, Math.min(100, Number(result.probability) || 0));
    const rawProb01 = rawProb / 100;
    const isoProb01 = predObsPairs.length >= 4 ? predictIsotonicProbability(rawProb01, isotonicModel) : rawProb01;
    const bbqProb01 = predObsPairs.length >= 4 ? calibrateWithBBQ(rawProb01, predObsPairs) : rawProb01;
    const stackedProb01 = Math.max(0, Math.min(1,
      (stackingWeights[0] || 0) * rawProb01 +
      (stackingWeights[1] || 0) * isoProb01 +
      (stackingWeights[2] || 0) * bbqProb01));

    const lowSampleShrink = enableAdaptiveCalibration && nEff < lowSampleThreshold
      ? Math.min(0.35, (lowSampleThreshold - nEff) / lowSampleThreshold)
      : 0;
    const anomalyShrink = enableAdaptiveCalibration ? Math.min(0.2, dataIssues * 0.05) : 0;
    const totalShrink = enableAdaptiveCalibration
      ? Math.min(0.65, calibrationPenalty + lowSampleShrink + anomalyShrink)
      : 0;
    const appliedShrinkK = enableAdaptiveCalibration ? Math.min(maxAppliedPenalty, totalShrink) : 0;

    const probability = enableAdaptiveCalibration
      ? shrinkProbabilityLogistic(stackedProb01 * 100, totalShrink, shrinkAnchorPct, maxAppliedPenalty)
      : (stackedProb01 * 100);

    let ciLow = Number.isFinite(Number(result.ci95Low)) ? Number(result.ci95Low) : safeMinScore;
    let ciHigh = Number.isFinite(Number(result.ci95High)) ? Number(result.ci95High) : safeMaxScore;
    ciLow = Math.max(safeMinScore, Math.min(safeMaxScore, ciLow));
    ciHigh = Math.max(safeMinScore, Math.min(safeMaxScore, ciHigh));
    if (ciLow > ciHigh) [ciLow, ciHigh] = [ciHigh, ciLow];

    const ciMid = (ciLow + ciHigh) / 2;
    const ciExpand = 1 + Math.max(0, appliedShrinkK * 1.2);
    const widenedCiLow = Math.max(safeMinScore, ciMid - ((ciMid - ciLow) * ciExpand));
    // FIX: usar safeMaxScore (validado) em vez de maxScore bruto
    const widenedCiHigh = Math.min(safeMaxScore, ciMid + ((ciHigh - ciMid) * ciExpand));

    const conformal = conformalizedCalibrationInterval(probability / 100, conformalPairs, 0.1);
    const rawVolatility = Number(result.volatility) || 0;

    const finalResult = {
      diagnostics: result?.diagnostics || null,
      probability,
      probabilityRaw: stackedProb01 * 100,
      shrinkTotal: Number(appliedShrinkK.toFixed(4)),
      lowSampleShrink: Number(lowSampleShrink.toFixed(4)),
      anomalyShrink: Number(anomalyShrink.toFixed(4)),
      targetScore: safeTargetScore,
      volatility: rawVolatility,
      volatilityAdjusted: rawVolatility * (1 + (enableAdaptiveCalibration ? calibrationPenalty * 0.8 : 0)),
      mean: result.mean,
      ci95Low: widenedCiLow,
      ci95High: widenedCiHigh,
      calibrationPenalty,
      avgBrier,
      ece,
      reliability,
      sampleSize: history.length,
      lowSampleAdjustment: Number(appliedShrinkK.toFixed(4)),
      conformalLow: Number((conformal.low * 100).toFixed(2)),
      conformalHigh: Number((conformal.high * 100).toFixed(2)),
      conformalQ: Number(conformal.qHat.toFixed(4)),
      stackingWeights,
      predObsPairs,
      dataQuality: {
        historySize: history.length,
        predObsPairs: predObsPairs.length,
        calibrationEnabled: enableAdaptiveCalibration,
        anomalyCount: dataIssues,
        qualityScore: Number(dataQuality.toFixed(3)),
        anomalies: anomalies.filter(a => a.severity !== 'ok').slice(0, 3)
      }
    };

    finalResult.thresholds = deriveAdaptiveRiskThresholds(
      history.map(h => h.score), rawVolatility, safeCfg, safeMaxScore, predObsPairs, safeMinScore);
    finalResult.effectiveMCTarget = safeTargetScore;
    finalResult.adaptiveBaseline = Number.isFinite(Number(adaptive?.calibrationBaseline))
      ? Number(adaptive.calibrationBaseline) : null;
    finalResult.explainability = buildCoachExplainability(finalResult);

    // Eviction LRU
    if (mcCache.size >= MC_CACHE_MAX) {
      const firstKey = mcCache.keys().next().value;
      if (firstKey !== undefined) mcCache.delete(firstKey);
    }
    if (mcCache.has(hash)) mcCache.delete(hash);
    mcCache.set(hash, { value: safeClone(finalResult), timestamp: Date.now() });

    return finalResult;
  } catch (e) {
    if (typeof console !== 'undefined') {
      console.warn('[CoachMC] Simulação falhou:', e.message, { n: history.length });
    }
    return null;
  }
}
