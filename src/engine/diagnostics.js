/**
 * DIAGNOSTICS ENGINE v1.0 — Motor de Diagnóstico Avançado
 * Análises estatísticas avançadas para diagnóstico de performance.
 */

import { getSafeScore, extractTopicsTotals } from '../utils/scoreHelper.js';
import { kahanMean, kahanSum } from './math/kahan.js';
import { pruneHistoryForMemory, getSortedHistory } from './stats.js';
import { safeDateParse, getDateKey } from '../utils/dateHelper.js';
// ✅ LOTE-03: importar do módulo probabilístico unificado
import { fsrsRetrievability } from './probabilistic/fsrs.js';
// ✅ LOTE-01 FIX (C5): MSSD real para o risco de esquecimento
import { calculateMSSD } from './projection.js';

function _getEntryDate(entry) {
  const raw = entry?.date || entry?.createdAt;
  if (!raw) return null;
  const parsed = safeDateParse(raw);
  return parsed && !Number.isNaN(parsed.getTime()) ? parsed : null;
}

function _normalizeDiagnosticHistory(historyRaw, maxScore = 100, minScore = 0) {
  const history = Array.isArray(historyRaw) ? historyRaw : Object.values(historyRaw || {});
  if (!Array.isArray(history)) return [];
  return history
    .map((entry) => {
      const parsedDate = _getEntryDate(entry);
      if (!parsedDate) return null;
      const score = getSafeScore(entry, maxScore, minScore);
      if (!Number.isFinite(score)) return null;
      return { ...entry, date: parsedDate.toISOString(), score };
    })
    .filter(Boolean);
}

function _median(arr) {
  if (!arr || arr.length === 0) return 0;
  const s = [...arr].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 === 0 ? (s[m - 1] + s[m]) / 2 : s[m];
}

function _mean(arr) {
  if (!arr || arr.length === 0) return 0;
  return kahanMean(arr);
}

function _variance(arr, mu = null) {
  const clean = Array.isArray(arr)
    ? arr.filter(v => Number.isFinite(v))
    : [];

  if (clean.length < 2) return 0;

  const m = Number.isFinite(mu) ? mu : _mean(clean);
  if (!Number.isFinite(m)) return 0;

  const devs = clean.map(v => (v - m) ** 2);
  const sum = kahanSum(devs);
  const variance = sum / (clean.length - 1);

  return Number.isFinite(variance) ? variance : 0;
}

function _std(arr, mu = null) {
  const variance = _variance(arr, mu);
  if (!Number.isFinite(variance)) return 0;
  return Math.sqrt(Math.max(0, variance));
}

export function detectDataAnomalies(historyRaw = [], maxScore = 100, minScore = 0) {
  const history = Array.isArray(historyRaw) ? historyRaw : Object.values(historyRaw || {});
  const issues = [];
  if (!Array.isArray(history) || history.length === 0) {
    issues.push({ type: 'data', severity: 'info', msg: 'Sem histórico para análise.' });
    return issues;
  }

  const parsed = history.map((h, idx) => {
    const score = getSafeScore(h, maxScore, minScore);
    const dateRaw = h?.date || h?.createdAt;
    const d = _getEntryDate(h);
    const t = d && !isNaN(d.getTime()) ? d.getTime() : null;
    return { ...h, idx, score, date: dateRaw, t, finite: Number.isFinite(score) };
  });

  const finites = parsed.filter(p => p.finite);
  const nFinite = finites.length;

  const invalidRate = history.length > 0 ? (history.length - nFinite) / history.length : 0;
  if (invalidRate > 0.2) {
    issues.push({ type: 'data', severity: 'warning', msg: `${Math.round(invalidRate * 100)}% dos registros têm score inválido/NaN.`, count: history.length - nFinite });
  }

  const uniqueScores = new Set(finites.map(p => p.score));
  if (nFinite >= 3 && uniqueScores.size === 1) {
    issues.push({ type: 'data', severity: 'warning', msg: 'Todos os scores são idênticos — variância zero. Adicione variedade ou verifique input.', count: nFinite });
  }

  const dateMap = new Map();
  finites.forEach(p => {
    const rawDate = p.date || p.createdAt;
    if (!rawDate) return;

    const dayKey = getDateKey(rawDate);
    if (!dayKey) return;

    const groupKey = [
      dayKey,
      p.categoryId || p.subject || 'geral',
    ].join('|');

    // FIX-CONFLICT-01: incluir o id no grupo impedia o detector de disparar
    // exatamente no cenário alvo (mesmo dia + mesma matéria, ids distintos).
    // O id vai no payload do aviso, não na chave de agrupamento.
    if (!dateMap.has(groupKey)) dateMap.set(groupKey, []);
    dateMap.get(groupKey).push({ score: p.score, id: p.id || p.simuladoId || 'sem-id' });
  });

  for (const [key, items] of dateMap) {
    // FIX-CONFLICT-02: ignorar scores não-finitos, senão undefined conta
    // como valor distinto e gera falso positivo.
    const finite = items.filter(s => Number.isFinite(s.score));
    const uniq = new Set(finite.map(s => s.score));
    if (uniq.size > 1) {
      issues.push({
        type: 'data',
        severity: 'warning',
        msg: `Conflito no mesmo dia/matéria (${key}): ${[...uniq].join(', ')} — ids: ${finite.map(s => s.id).join(', ')}.`,
      });
    }
  }

  const times = finites.map(p => p.t).filter(t => t != null);
  if (times.length >= 2) {
    let unsortedGaps = 0;
    for (let i = 1; i < times.length; i++) {
      if (times[i] < times[i - 1]) unsortedGaps++;
    }
    if (unsortedGaps > 0) {
      issues.push({ type: 'data', severity: 'info', msg: `${unsortedGaps} registros fora de ordem cronológica.`, count: unsortedGaps });
    }
  }

  const future = finites.filter(p => p.t && p.t > Date.now() + 86400000 * 2).length;
  if (future > 0) issues.push({ type: 'data', severity: 'warning', msg: `${future} registros com data futura.`, count: future });

  if (nFinite >= 6) {
    const vals = finites.map(p => p.score);
    const med = _median(vals);
    const devs = vals.map(v => Math.abs(v - med));
    const mad = _median(devs) || 1e-9;
    const threshold = 3.5;
    let outliers = 0;
    for (const v of vals) {
      const mz = 0.6745 * Math.abs(v - med) / mad;
      if (mz > threshold) outliers++;
    }
    if (outliers >= 2) {
      issues.push({ type: 'data', severity: 'info', msg: `${outliers} possíveis outliers detectados.`, count: outliers });
    }
  }

  if (issues.length === 0) issues.push({ type: 'data', severity: 'ok', msg: 'Dados parecem limpos.' });

  return issues;
}

function _interSessionGaps(historyRaw) {
  const history = Array.isArray(historyRaw) ? historyRaw : Object.values(historyRaw || {});
  if (!Array.isArray(history) || history.length < 2) return [];
  const times = history
    .map((h) => { const d = _getEntryDate(h); return d ? d.getTime() : null; })
    .filter((t) => t !== null && Number.isFinite(t))
    .sort((a, b) => a - b);

  const gaps = [];
  for (let i = 1; i < times.length; i++) {
    const diffDays = (times[i] - times[i - 1]) / 86400000;
    if (diffDays > 0) gaps.push(diffDays);
  }
  return gaps;
}

function expectedAnisLloydRS(tau) {
  const n = Math.max(2, Math.floor(tau));
  let sum = 0;
  for (let r = 1; r < n; r++) {
    sum += Math.sqrt((n - r) / r);
  }
  // Para n <= 300, usa razão exata via série de Stirling/Wallis; para n > 300, assintótico exato
  let gammaRatio;
  if (n <= 300) {
    // Γ((n-1)/2) / (√π · Γ(n/2)) recursivo exato
    let prod = 1;
    if (n % 2 === 0) {
      // n par: m = n/2, Γ(m - 1/2) / (√π Γ(m)) = (2m-2)! / (4^(m-1) (m-1)!^2)
      const m = n / 2;
      for (let k = 1; k < m; k++) {
        prod *= (2 * k - 1) / (2 * k);
      }
      gammaRatio = prod;
    } else {
      // n ímpar: m = (n-1)/2, Γ(m) / (√π Γ(m + 1/2)) = 4^m (m!)^2 / (π (2m)!) / m
      const m = (n - 1) / 2;
      for (let k = 1; k <= m; k++) {
        prod *= (2 * k) / (2 * k - 1);
      }
      gammaRatio = (2 / Math.PI) * (prod / (2 * m));
    }
  } else {
    gammaRatio = 1 / Math.sqrt(Math.PI * (n / 2));
  }
  return gammaRatio * sum;
}

export function computeHurstExponent(scores) {
  const fallback = { H: 0.5, confidence: 'low', interpretation: 'Dados insuficientes', rSquared: 0 };
  if (!Array.isArray(scores)) return fallback;

  const clean = scores.map(Number).filter(Number.isFinite);
  if (clean.length < 10) return fallback;

  const minLag = 2;
  const maxLag = Math.floor(clean.length / 2);
  if (maxLag < minLag) return fallback;

  const logRS = [];
  const logExpectedRS = [];
  const logN = [];

  for (let tau = minLag; tau <= maxLag; tau = Math.ceil(tau * 1.4)) {
    const nBlocks = Math.floor(clean.length / tau);
    if (nBlocks < 2) break;

    let rsSum = 0;
    let validBlocks = 0;

    for (let b = 0; b < nBlocks; b++) {
      const block = clean.slice(b * tau, (b + 1) * tau);
      if (block.length < 2) continue;

      const mu = _mean(block);
      let accum = 0;
      // Inclui Y_0 = 0 na amplitude acumulada R(τ) = max_{0<=k<=τ} Y_k - min_{0<=k<=τ} Y_k
      let maxAccum = 0;
      let minAccum = 0;
      for (const v of block) {
        accum += v - mu;
        if (accum > maxAccum) maxAccum = accum;
        if (accum < minAccum) minAccum = accum;
      }

      const range = maxAccum - minAccum;
      // Desvio padrão populacional por definição de Hurst (1951) e Anis-Lloyd (1976)
      const popSigma = Math.sqrt(kahanSum(block.map(x => (x - mu) ** 2)) / block.length);

      if (popSigma > 1e-9) {
        rsSum += range / popSigma;
        validBlocks++;
      }
    }

    if (validBlocks > 0) {
      logRS.push(Math.log(Math.max(1e-9, rsSum / validBlocks)));
      logExpectedRS.push(Math.log(Math.max(1e-9, expectedAnisLloydRS(tau))));
      logN.push(Math.log(tau));
    }
  }

  if (logRS.length < 3) return fallback;

  const cleanPairs = logN.map((x, i) => ({
    x,
    y: logRS[i],
    yAdj: logRS[i] - logExpectedRS[i],
  })).filter(p => Number.isFinite(p.x) && Number.isFinite(p.y) && Number.isFinite(p.yAdj));

  if (cleanPairs.length < 3) return fallback;

  const muX = _mean(cleanPairs.map(p => p.x));
  const muY = _mean(cleanPairs.map(p => p.y));
  const muYAdj = _mean(cleanPairs.map(p => p.yAdj));

  const SxyRaw = kahanSum(cleanPairs.map(p => (p.x - muX) * (p.y - muY)));
  const SxyAdj = kahanSum(cleanPairs.map(p => (p.x - muX) * (p.yAdj - muYAdj)));
  const Sxx = kahanSum(cleanPairs.map(p => (p.x - muX) ** 2));

  const rawSlope = Sxx > 1e-10 ? SxyRaw / Sxx : 0.5;
  // Estimador de Anis-Lloyd corrigido para viés de amostra finita: H = 0.5 + slope(ln(R/S) - ln E[R/S])
  const H = Sxx > 1e-10 ? 0.5 + (SxyAdj / Sxx) : 0.5;
  const clampedH = Math.max(0.1, Math.min(0.9, H));

  let interpretation = 'Passeio Aleatório (Random Walk)';
  if (clampedH > 0.65) interpretation = 'Série Persistente (Tendência Robusta)';
  else if (clampedH < 0.4) interpretation = 'Reversão à Média (Alta Instabilidade / Efeito Ioiô)';

  const SSR = kahanSum(cleanPairs.map((p) => (p.y - (muY + rawSlope * (p.x - muX))) ** 2));
  const SST = kahanSum(cleanPairs.map((p) => (p.y - muY) ** 2));
  const rSquared = SST > 0 ? Math.max(0, 1 - (SSR / SST)) : 0;

  return {
    H: Number(clampedH.toFixed(3)),
    rSquared: Number(rSquared.toFixed(3)),
    confidence: rSquared > 0.7 && logRS.length >= 5 ? 'high' : rSquared > 0.4 ? 'medium' : 'low',
    interpretation
  };
}

export function generateMathDiagnostic(history, maxScore = 100, minScore = 0) {
  const validHistory = getSortedHistory(
    (Array.isArray(history) ? history : Object.values(history || {}))
      .filter((h) => h && h.valid !== false && h.validated !== false)
  );
  const scores = validHistory.map(h => getSafeScore(h, maxScore, minScore));
  const hurst = computeHurstExponent(scores);

  const optimalLambda = hurst.H < 0.45 ? 0.12 : hurst.H > 0.65 ? 0.04 : 0.08;

  return {
    profile: hurst.interpretation,
    momentumHurst: hurst.H,
    recommendedLambda: optimalLambda,
    isDataNoisy: hurst.H < 0.5 && hurst.confidence !== 'low',
    hurstData: hurst
  };
}

export function computeKLDivergenceNormal(mu1, sd1, mu2, sd2) {
  const s1 = Math.max(1e-15, Number(sd1) || 1e-15);
  const s2 = Math.max(1e-15, Number(sd2) || 1e-15);
  const m1 = Number(mu1) || 0;
  const m2 = Number(mu2) || 0;

  const kl = Math.log(s2 / s1) + (s1 * s1 + (m1 - m2) ** 2) / (2 * s2 * s2) - 0.5;
  const safekl = Math.max(0, kl);

  let interpretation;
  if (safekl < 0.1) interpretation = 'Performance muito próxima do alvo.';
  else if (safekl < 0.5) interpretation = 'Distância moderada da distribuição alvo.';
  else if (safekl < 2.0) interpretation = 'Lacuna significativa em relação ao alvo.';
  else interpretation = 'Distribuição muito afastada do alvo — foco intenso necessário.';

  return { kl: Number(safekl.toFixed(4)), interpretation };
}

// ✅ LOTE-03: wrapper para compatibilidade com código existente.
// Delega para fsrsRetrievability, que é a mesma fórmula (1+t/9S)^-1,
// mas sem o clamp inferior de 0.1 que a versão antiga aplicava.
export function computeEbbinghausRetention(daysSince, stabilityDays) {
  return fsrsRetrievability(daysSince, stabilityDays);
}

export function estimateMemoryStability(history, maxScore = 100, baselineScore = null, minScore = 0) {
  const safeMax = Number.isFinite(Number(maxScore)) && Number(maxScore) > 0 ? Number(maxScore) : 100;
  const safeMin = Number.isFinite(Number(minScore)) ? Number(minScore) : 0;
  const domain = Math.max(1e-9, safeMax - safeMin);
  const normalized = _normalizeDiagnosticHistory(history, safeMax, safeMin);
  if (normalized.length === 0) return 3;

  const sorted = getSortedHistory(normalized);
  let stability = 3.0;

  const safeBaseline = baselineScore !== null ? baselineScore : _mean(sorted.map(h => getSafeScore(h, safeMax, safeMin)));
  const dynamicSuccessThreshold = Math.min(0.7, Math.max(0.5, (safeBaseline - safeMin) / domain));

  for (let i = 0; i < sorted.length; i++) {
    const h = sorted[i];
    const pct = Math.min(1, Math.max(0, (getSafeScore(h, safeMax, safeMin) - safeMin) / domain));

    let currentRetention = 1.0;
    if (i > 0) {
      const gap = (_getEntryDate(h).getTime() - _getEntryDate(sorted[i - 1]).getTime()) / 86400000;
      // ✅ LOTE-03: usar fsrsRetrievability em vez de computeEbbinghausRetention
      currentRetention = fsrsRetrievability(gap, stability);

      if (gap > 0.1) {
        if (pct >= dynamicSuccessThreshold) {
          const elasticGrowth = 1 + 2 * Math.pow(1 - currentRetention, 2);
          stability *= elasticGrowth;
        } else {
          const dynamicDecay = Math.max(0.3, 1.0 - (0.6 * currentRetention));
          stability *= dynamicDecay;
          stability = Math.max(1, stability);
        }
      }
    }
    stability = Math.min(180, Math.max(1, stability));
  }
  return Number(stability.toFixed(1));
}

export function computeOptimalReviewInterval(stability, targetRetention = 0.7, mssdVolatility = null, effectiveN = null, maxScore = 100, currentMean = null, agilityPenalty = 0, minScore = 0) {
  const S = Math.max(0.5, Number(stability) || 7);
  const R = Math.max(0.05, Math.min(0.99, Number(targetRetention) || 0.7));
  let baseInterval = Math.max(1, 9 * S * ((1 / R) - 1));

  if (mssdVolatility != null && effectiveN != null && !Number.isNaN(Number(mssdVolatility))) {
    const rmssd = Number(mssdVolatility);
    const domain = Math.max(1e-6, maxScore - minScore);
    const normalizedMssd = rmssd / domain;

    const fragilityPenalty = Math.max(0.4, 1 - (normalizedMssd * 3));

    let crystallizationBonus = 1.0;
    if (effectiveN >= 3 && normalizedMssd < 0.08) {
      const confidence = Math.min(1, effectiveN / 15);
      const stabilityBonus = Math.max(0, 0.08 - normalizedMssd) * 12;
      const performanceFactor = currentMean !== null ? Math.max(0, ((currentMean - minScore) / domain) - 0.5) * 2.5 : 1;
      // FIX-C02: teto de 1.5× (antes podia chegar a 2.2×, triplicando o intervalo)
      crystallizationBonus = Math.min(1.5, 1 + (confidence * stabilityBonus * performanceFactor));
    }
    // FIX-C02: teto absoluto de 2× a estabilidade base (evita intervalos > 6 meses)
    baseInterval = Math.min(baseInterval * fragilityPenalty * crystallizationBonus, S * 9 * 2);
  }

  const safeAgilityPenalty = Math.max(0, Math.min(0.4, Number(agilityPenalty) || 0));
  baseInterval = baseInterval * (1 - safeAgilityPenalty);

  return Math.max(1, Math.round(baseInterval));
}

export function computeForgettingRisk(history, maxScore = 100, baselineScore = null, mssdVolatility = null, effectiveN = null, daysSinceOverride = null, agilityPenalty = 0, minScore = 0, calibratedStabilityDays = null) {
  const noData = { risk: 'low', retentionPct: 100, stabilityDays: 3, optimalIntervalDays: 3, daysSinceLast: 0 };
  const normalized = _normalizeDiagnosticHistory(history, maxScore, minScore);
  if (normalized.length === 0) return noData;

  const sorted = [...getSortedHistory(normalized)].filter(h => h != null && typeof h === 'object').reverse();

  const daysSinceLast = daysSinceOverride !== null ? daysSinceOverride : Math.max(0, (Date.now() - _getEntryDate(sorted[0]).getTime()) / 86400000);
  const baseStability = estimateMemoryStability([...sorted].reverse(), maxScore, baselineScore, minScore);
  const hasCalibrated = calibratedStabilityDays !== null && calibratedStabilityDays !== undefined && Number.isFinite(Number(calibratedStabilityDays)) && Number(calibratedStabilityDays) > 0;
  const stability = hasCalibrated
    ? Number((baseStability * 0.4 + Number(calibratedStabilityDays) * 0.6).toFixed(2))
    : baseStability;
  // ✅ LOTE-03: usar fsrsRetrievability em vez de computeEbbinghausRetention
  const retention = fsrsRetrievability(daysSinceLast, stability);
  const retentionPct = Number((retention * 100).toFixed(1));

  const currentMean = _mean(sorted.map(h => getSafeScore(h, maxScore, minScore)));
  // ✅ LOTE-01 FIX (C5): computeOptimalReviewInterval usa a MESMA base FSRS
  // (9 * S * (1/R - 1)) mas consome mssdVolatility/effectiveN/agilityPenalty,
  // que antes eram recebidos e ignorados silenciosamente.
  const optimalIntervalDays = computeOptimalReviewInterval(
    stability,
    0.7,
    mssdVolatility,
    effectiveN,
    maxScore,
    currentMean,
    agilityPenalty,
    minScore
  );

  let risk;
  if (retentionPct < 30) risk = 'critical';
  else if (retentionPct < 55) risk = 'high';
  else if (retentionPct < 75 && daysSinceLast >= optimalIntervalDays * 0.8) risk = 'medium';
  else risk = 'low';

  return { risk, retentionPct, stabilityDays: stability, optimalIntervalDays, daysSinceLast: Number(daysSinceLast.toFixed(1)) };
}

export function computeLearningVelocity(history, maxScore = 100, minScore = 0) {
  const domain = Math.max(1, maxScore - minScore);
  const fallback = { velocity: 0, velocityPerWeek: 0, velocityLabel: 'Dados insuficientes', plateau: minScore + domain * 0.7, timeToPlateauDays: null };
  if (!Array.isArray(history) || history.length < 3) return fallback;

  const validHistory = history.filter(h => h && h.valid !== false && h.validated !== false && _getEntryDate(h) !== null);
  const sorted = getSortedHistory(validHistory);
  if (sorted.length < 3) return fallback;

  const t0 = _getEntryDate(sorted[0]).getTime();
  const data = sorted.map((h, idx) => ({
    t: Math.max(0.001 * idx, (_getEntryDate(h).getTime() - t0) / 86400000),
    y: Math.max(minScore, Math.min(maxScore, getSafeScore(h, maxScore, minScore))),
  })).filter(d => Number.isFinite(d.y));
  if (data.length < 3) return fallback;

  // Tendência linear com sinal (OLS centralizado) para detectar regressão real sem mascarar quedas
  const meanAllT = _mean(data.map((d) => d.t));
  const meanAllY = _mean(data.map((d) => d.y));
  const sTTAll = kahanSum(data.map((d) => (d.t - meanAllT) ** 2));
  const sTYAll = kahanSum(data.map((d) => (d.t - meanAllT) * (d.y - meanAllY)));
  const signedLinearSlope = sTTAll > 1e-12 ? sTYAll / sTTAll : 0;

  const lastThree = data.slice(-3).map((d) => d.y);
  const plateauEst = Math.min(maxScore, Math.max(minScore + domain * 0.5, Math.max(...lastThree) + domain * 0.05));

  if (signedLinearSlope < -domain * 0.0007) {
    const vDay = signedLinearSlope;
    return {
      velocity: Number(vDay.toFixed(4)),
      velocityPerWeek: Number((vDay * 7).toFixed(2)),
      velocityLabel: 'Regressão (Queda de desempenho)',
      plateau: Number(plateauEst.toFixed(1)),
      timeToPlateauDays: null,
    };
  }

  // Com exatamente 3 simulados, usar inclinação linear centralizada (evita congelar em 0/Platô)
  if (data.length === 3) {
    const vDay = signedLinearSlope;
    const currentScore = data[data.length - 1].y;
    const roomToGrow = Math.max(domain * 0.01, plateauEst - currentScore);
    const relativeVelocity = (vDay * 30) / roomToGrow;
    let velocityLabel = 'Platô atingido / Estagnado';
    if (vDay < -domain * 0.0001) velocityLabel = 'Regressão leve';
    else if (relativeVelocity > 0.15) velocityLabel = 'Acelerado (Alta Tração Logística)';
    else if (relativeVelocity > 0.05) velocityLabel = 'Constante (Fechando lacunas ativamente)';
    else if (relativeVelocity > 0.01) velocityLabel = 'Lento (Requer revisão de método)';
    return {
      velocity: Number(vDay.toFixed(4)),
      velocityPerWeek: Number((vDay * 7).toFixed(2)),
      velocityLabel,
      plateau: Number(plateauEst.toFixed(1)),
      timeToPlateauDays: null,
    };
  }

  // Filtro invariante de escala para escalas com minScore != 0 (ex: ENEM 200-1000 ou CEBRASPE -100..100)
  const linearPts = data.filter((d) => d.y < minScore + (plateauEst - minScore) * 0.98 && d.y >= minScore);
  if (linearPts.length < 3) {
    return {
      velocity: Number(signedLinearSlope.toFixed(4)),
      velocityPerWeek: Number((signedLinearSlope * 7).toFixed(2)),
      velocityLabel: signedLinearSlope > domain * 0.0005 ? 'Constante (Fechando lacunas ativamente)' : 'Platô atingido / Estagnado',
      plateau: Number(plateauEst.toFixed(1)),
      timeToPlateauDays: null,
    };
  }

  const effectiveRange = Math.max(1e-6, plateauEst - minScore);
  const ys = linearPts.map((d) => Math.log(Math.max(1e-6, 1 - (d.y - minScore) / effectiveRange)));
  const ts = linearPts.map((d) => d.t);

  const meanT = _mean(ts);
  const meanY = _mean(ys);
  const SttCentered = kahanSum(ts.map((t) => (t - meanT) ** 2));
  const StyCentered = kahanSum(ts.map((t, i) => (t - meanT) * (ys[i] - meanY)));

  // Se a série está estagnada ou em leve queda (kCentered <= 0), NÃO forçar curva pela origem
  // (que fabricava velocidade positiva em séries constantes como [70, 70, 70, 70]).
  if (SttCentered <= 1e-12) {
    return {
      velocity: 0,
      velocityPerWeek: 0,
      velocityLabel: 'Platô atingido / Estagnado',
      plateau: Number(plateauEst.toFixed(1)),
      timeToPlateauDays: null,
    };
  }

  const kCentered = -StyCentered / SttCentered;
  if (!Number.isFinite(kCentered) || kCentered <= 1e-4) {
    const vDay = signedLinearSlope;
    return {
      velocity: Number(vDay.toFixed(4)),
      velocityPerWeek: Number((vDay * 7).toFixed(2)),
      velocityLabel: vDay < -domain * 0.0001 ? 'Regressão leve' : 'Platô atingido / Estagnado',
      plateau: Number(plateauEst.toFixed(1)),
      timeToPlateauDays: null,
    };
  }

  const k = kCentered;
  const interceptA = Math.min(0, meanY + k * meanT);

  const tNow = data[data.length - 1].t;
  // Derivada analítica exata com offset inicial y0: d/dt [P - (P - y0)*exp(-k*t)] = effectiveRange * k * exp(a - k*t)
  const remFraction = Math.min(1, Math.max(1e-6, Math.exp(interceptA - k * tNow)));
  const velocity = effectiveRange * k * remFraction;

  const timeToPlateauDays = tNow < 1 ? null : Math.max(0, Math.round((interceptA - Math.log(0.1)) / k) - tNow);

  let velocityLabel;
  const vPerMonth = velocity * 30;

  const currentScore = data[data.length - 1].y;
  const roomToGrow = Math.max(domain * 0.01, plateauEst - currentScore);
  const relativeVelocity = vPerMonth / roomToGrow;

  if (relativeVelocity > 0.15) velocityLabel = `Acelerado (Alta Tração Logística)`;
  else if (relativeVelocity > 0.05) velocityLabel = `Constante (Fechando lacunas ativamente)`;
  else if (relativeVelocity > 0.01) velocityLabel = `Lento (Requer revisão de método)`;
  else velocityLabel = 'Platô atingido / Estagnado';

  return {
    velocity: Number(velocity.toFixed(4)),
    velocityPerWeek: Number((velocity * 7).toFixed(2)),
    velocityLabel,
    plateau: Number(plateauEst.toFixed(1)),
    timeToPlateauDays: timeToPlateauDays !== null ? Math.min(999, timeToPlateauDays) : null,
  };
}

export function computeConsistencyIndex(history, maxScore = 100, minScore = 0) {
  const fallback = { index: 0.5, label: 'Dados insuficientes' };
  if (!Array.isArray(history) || history.length < 4) return fallback;

  const sorted = getSortedHistory(history);

  if (sorted.length < 4) return fallback;

  const scores = sorted.map((h) => Math.max(minScore, Math.min(maxScore, getSafeScore(h, maxScore, minScore)))).filter(Number.isFinite);
  if (scores.length < 4) return fallback;
  const mu = _mean(scores);

  const med = _median(scores);
  const mad = _median(scores.map((s) => Math.abs(s - med)));
  const robustSD = 1.4826 * mad;

  const domain = Math.max(1, maxScore - minScore);
  const referenceScale = Math.max(domain * 0.1, mu - minScore);
  const cv = robustSD / referenceScale;

  const index = Math.max(0, 1 - Math.tanh(cv * 1.5));

  let label;
  if (index >= 0.8) label = 'Muito consistente';
  else if (index >= 0.6) label = 'Consistente';
  else if (index >= 0.4) label = 'Moderadamente instável';
  else if (index >= 0.2) label = 'Instável';
  else label = 'Muito errático';

  return { index: Number(index.toFixed(3)), label };
}

export function computeStudyEfficiency(studySessions, simulados, maxScore = 100, categoryId = null, normalizeSubject = null, minScore = 0) {
  const _noData = { efficiency: 0, questionsPerHour: 0, accuracyRate: 0, totalMinutes: 0, totalQuestions: 0, label: 'Sem dados' };
  const hasCatId = categoryId !== null && categoryId !== undefined && String(categoryId).trim() !== '';

  const sessions = (studySessions || []).filter(
    (s) => s && s.type !== 'flashcard' && (!hasCatId || (s?.categoryId != null && String(s.categoryId) === String(categoryId)))
  );
  const totalMinutes = sessions.reduce((acc, s) => acc + (Number(s?.duration ?? s?.minutes ?? s?.minutos) || 0), 0);

  const _normalize = typeof normalizeSubject === 'function'
    ? normalizeSubject
    : (value) => String(value || '').toLowerCase().trim();

  const validSims = (simulados || []).filter(
    (s) => s && s.valid !== false && s.validated !== false && s.source !== 'manual-error-notebook'
  );
  const relevantSims = hasCatId
    ? validSims.filter((s) => s?.categoryId != null && String(s.categoryId) === String(categoryId))
    : validSims;

  const totalQuestions = relevantSims.reduce(
    (acc, s) => acc + Math.max(0, Number(s?.total ?? s?.questoes ?? s?.totalQuestoes ?? s?.questions) || 0),
    0
  );
  const totalCorrect = relevantSims.reduce((acc, s) => {
    const total = Math.max(0, Number(s?.total ?? s?.questoes ?? s?.totalQuestoes ?? s?.questions) || 0);
    if (total === 0) return acc;
    const safeVal = getSafeScore(s, maxScore, minScore);
    const hasPenaltyOrAuthoritative =
      (Number(s?.penaltyPerWrong) > 0) ||
      s?.scorePoints != null ||
      s?.scorePct != null;
    const rawCorrect = s?.correct ?? s?.acertos ?? s?.correctCount;
    if (
      !hasPenaltyOrAuthoritative &&
      !s?.isPercentage &&
      rawCorrect !== undefined &&
      rawCorrect !== null &&
      String(rawCorrect).trim() !== '' &&
      typeof rawCorrect !== 'boolean'
    ) {
      const correctNum = Number(rawCorrect);
      if (Number.isFinite(correctNum)) return acc + Math.min(total, Math.max(0, correctNum));
    }
    if (!Number.isFinite(safeVal)) return acc;
    const score = Math.min(1, Math.max(0, (safeVal - minScore) / Math.max(1e-6, maxScore - minScore)));
    return acc + score * total;
  }, 0);

  const totalHours = totalMinutes / 60;
  const questionsPerHour = totalHours > 0 ? totalQuestions / totalHours : 0;
  const accuracyRate = totalQuestions > 0 ? totalCorrect / totalQuestions : 0;

  const efficiency = questionsPerHour * accuracyRate;

  const historicalPace = 15;
  const efficiencyRatio = questionsPerHour / Math.max(1, historicalPace);

  let label;
  if (totalQuestions === 0) label = 'Sem questões registradas';
  else if (totalMinutes === 0) label = 'Sem tempo registrado';
  else if (questionsPerHour === 0) label = 'Sem questões registradas';
  else if (efficiencyRatio >= 1.3 && accuracyRate >= 0.7) label = 'Alta Performance (Acima da referência de 15 q/h)';
  else if (efficiencyRatio >= 0.8 && accuracyRate >= 0.6) label = 'Ritmo Sólido';
  else if (questionsPerHour < (historicalPace * 0.5) && accuracyRate >= 0.85) label = 'Ritmo Deliberado (Alta Precisão)';
  else if (questionsPerHour < (historicalPace * 0.5)) label = 'Fricção Detectada (Muito tempo, pouco processamento)';
  else label = 'Acurácia precisa melhorar';

  return {
    efficiency: Number(efficiency.toFixed(2)),
    questionsPerHour: Number(questionsPerHour.toFixed(1)),
    accuracyRate: Number(accuracyRate.toFixed(3)),
    totalMinutes: Number(totalMinutes.toFixed(0)),
    totalQuestions,
    label,
  };
}

export function computeAdaptiveLambda(history) {
  const DEFAULT_LAMBDA = 0.08;
  if (!Array.isArray(history) || history.length < 3) return DEFAULT_LAMBDA;

  const gaps = _interSessionGaps(history);
  if (gaps.length === 0) return DEFAULT_LAMBDA;

  const medianGap = _median(gaps);
  const safeMedian = Math.max(0.5, Math.min(90, medianGap));
  const lambda = 0.03 + 0.08 * Math.exp(-safeMedian / 10);

  return Number(Math.max(0.03, Math.min(0.12, lambda)).toFixed(4));
}

export function computeAdaptiveDecayFactor(history) {
  const DEFAULT_DECAY = 0.985;
  if (!Array.isArray(history) || history.length < 3) return DEFAULT_DECAY;

  const gaps = _interSessionGaps(history);
  if (gaps.length === 0) return DEFAULT_DECAY;

  const medianGap = _median(gaps);
  const safeMedian = Math.max(1, Math.min(90, medianGap));

  const halfLife = Math.max(7, safeMedian * 2);
  const decayFactor = Math.pow(0.5, 1 / halfLife);

  return Number(Math.max(0.906, Math.min(0.995, decayFactor)).toFixed(5));
}

export function computeAR1Coefficient(residuals) {
  if (!Array.isArray(residuals) || residuals.length < 5) return { rho: 0, significant: false };

  const clean = residuals.map(Number).filter(Number.isFinite);
  if (clean.length < 5) return { rho: 0, significant: false };

  const mu = _mean(clean);
  const centered = clean.map((r) => r - mu);

  const n = centered.length;
  const lag1 = centered.slice(1);
  const lag0 = centered.slice(0, n - 1);

  const numerator = lag0.reduce((s, v, i) => s + v * lag1[i], 0);
  const denom0 = lag0.reduce((s, v) => s + v * v, 0);
  const rho = denom0 > 1e-10 ? numerator / denom0 : 0;
  const clampedRho = Math.max(-1, Math.min(1, rho));

  const bartlettThreshold = 1.96 / Math.sqrt(Math.max(1, n));

  return {
    rho: Number(clampedRho.toFixed(3)),
    significant: Math.abs(clampedRho) > bartlettThreshold
  };
}

export function computeCategoryCorrelation(categoryHistories, maxScore = 100, minScore = 0) {
  if (!categoryHistories || typeof categoryHistories !== 'object') return [];

  const ids = Object.keys(categoryHistories);
  if (ids.length < 2) return [];

  const monthly = {};
  for (const id of ids) {
    const hist = categoryHistories[id] || [];
    const byMonth = {};
    for (const h of hist) {
      const rawDate = h?.date || h?.createdAt;
      if (!rawDate) continue;
      const fullKey = getDateKey(rawDate);
      if (!fullKey) continue;
      const key = fullKey.slice(0, 7);

      const s = (getSafeScore(h, maxScore, minScore) - minScore) / Math.max(1e-6, maxScore - minScore);

      if (Number.isFinite(s)) {
        if (!byMonth[key]) byMonth[key] = [];
        byMonth[key].push(s);
      }
    }
    monthly[id] = Object.fromEntries(Object.entries(byMonth).map(([k, v]) => [k, _mean(v)]));
  }

  const result = [];
  for (let i = 0; i < ids.length; i++) {
    for (let j = i + 1; j < ids.length; j++) {
      const a = monthly[ids[i]];
      const b = monthly[ids[j]];

      const keys = Object.keys(a).filter((k) => k in b);
      if (keys.length < 4) continue;

      const xs = keys.map((k) => a[k]);
      const ys = keys.map((k) => b[k]);

      const muX = _mean(xs);
      const muY = _mean(ys);
      const Sxy = kahanSum(xs.map((x, k) => (x - muX) * (ys[k] - muY)));
      const Sxx = kahanSum(xs.map((x) => (x - muX) ** 2));
      const Syy = kahanSum(ys.map((y) => (y - muY) ** 2));
      const epsilon = 1e-15;
      const denom = Math.sqrt((Math.max(0, Sxx) + epsilon) * (Math.max(0, Syy) + epsilon));
      const r = Sxy / denom;
      const clampedR = Math.max(-1, Math.min(1, r));

      let strength;
      const absR = Math.abs(clampedR);
      if (absR >= 0.7) strength = 'forte';
      else if (absR >= 0.4) strength = 'moderada';
      else if (absR >= 0.2) strength = 'fraca';
      else strength = 'negligível';

      result.push({ catA: ids[i], catB: ids[j], correlation: Number(clampedR.toFixed(3)), strength, commonMonths: keys.length });
    }
  }

  return result.sort((a, b) => Math.abs(b.correlation) - Math.abs(a.correlation));
}

export function computeCategoryDiagnostics({
  history = [],
  studySessions = [],
  simulados = [],
  maxScore = 100,
  minScore = 0,
  categoryId = null,
  targetScore = null,
  bayesianStats = null,
  normalizeSubject = null,
} = {}) {

  const histArray = Array.isArray(history) ? history : Object.values(history || {});
  const safeHistory = histArray.length > 2500 ? pruneHistoryForMemory(histArray, 1500) : histArray;

  const _scores = safeHistory
    .map((h) => getSafeScore(h, maxScore, minScore))
    .filter(Number.isFinite);

  const diagnostic = generateMathDiagnostic(safeHistory, maxScore, minScore);
  const hurst = diagnostic.hurstData;
  // ✅ LOTE-01 FIX (C5): diagnostic.mssd não existia (generateMathDiagnostic
  // não retorna esse campo) → mssdVolatility era sempre undefined.
  // Calculamos o MSSD real em unidades de desvio padrão
  const mssdSD = calculateMSSD(safeHistory, maxScore, minScore);
  const forgetting = computeForgettingRisk(safeHistory, maxScore, null, mssdSD, safeHistory.length, null, 0, minScore);
  const consistency = computeConsistencyIndex(safeHistory, maxScore, minScore);
  const velocity = computeLearningVelocity(safeHistory, maxScore, minScore);

  let klToTarget = null;
  const hasValidTarget = targetScore !== null && targetScore !== undefined && typeof targetScore !== 'boolean' && String(targetScore).trim() !== '' && Number.isFinite(Number(targetScore));
  if (bayesianStats && hasValidTarget) {
    const domain = Math.max(1e-6, maxScore - minScore);
    const targetMu = Number(targetScore);
    const targetSd = domain * 0.05;
    klToTarget = computeKLDivergenceNormal(
      bayesianStats.mean ?? 0,
      bayesianStats.sd ?? domain * 0.1,
      targetMu,
      targetSd,
    );
  }

  const efficiency = computeStudyEfficiency(
    studySessions.filter((s) =>
      categoryId == null || categoryId === '' ||
      (s?.categoryId != null && String(s.categoryId) === String(categoryId))
    ),
    simulados,
    maxScore,
    categoryId,
    normalizeSubject,
    minScore
  );

  const dataAnomalies = detectDataAnomalies(safeHistory, maxScore, minScore);
  const dataErrorCount = dataAnomalies.filter(a => a.severity === 'error' || a.severity === 'warning').length;

  const flags = [];
  if (forgetting.risk === 'critical') flags.push({ type: 'danger', msg: `Retenção crítica: ~${forgetting.retentionPct}% — revise imediatamente (${forgetting.daysSinceLast.toFixed(0)} dias sem estudar).` });
  if (forgetting.risk === 'high') flags.push({ type: 'warning', msg: `Risco de esquecimento alto: retenção ~${forgetting.retentionPct}%. Revisão urgente.` });
  if (consistency.index < 0.35) flags.push({ type: 'warning', msg: `Performance muito errática (índice ${consistency.index.toFixed(2)}). Consolide a base antes de avançar.` });
  if (hurst.H > 0.65 && hurst.confidence !== 'low') flags.push({ type: 'info', msg: `Tendência persistente detectada (H=${hurst.H}). Mantenha o momentum atual.` });
  if (hurst.H < 0.35 && hurst.confidence !== 'low') flags.push({ type: 'info', msg: `Reversão à média detectada (H=${hurst.H}). Após uma boa nota, prepare-se para oscilação.` });
  if (velocity.velocityLabel?.includes('Estagnado')) flags.push({ type: 'warning', msg: 'Platô de aprendizagem detectado. Mude a estratégia de estudo.' });
  if (efficiency.questionsPerHour < 5 && efficiency.totalMinutes > 60) flags.push({ type: 'warning', msg: `Volume baixo de questões (${efficiency.questionsPerHour.toFixed(1)}/h). Priorize exercícios práticos.` });

  dataAnomalies.forEach(a => {
    if (a.severity === 'error') flags.push({ type: 'danger', msg: a.msg });
    else if (a.severity === 'warning') flags.push({ type: 'warning', msg: a.msg });
    else if (a.severity === 'info' && dataErrorCount > 0) flags.push({ type: 'info', msg: a.msg });
  });

  return {
    hurst,
    diagnostic,
    forgetting,
    consistency,
    velocity,
    klToTarget,
    efficiency,
    flags,
    dataAnomalies,
    dataQualityScore: Math.max(0, 1 - Math.min(1, dataErrorCount / 4)),
    adaptiveLambda: diagnostic.recommendedLambda,
    adaptiveDecayFactor: computeAdaptiveDecayFactor(safeHistory),
  };
}

/**
 * Matriz semanal de correlação (Matéria × Matéria) para detectar efeito gangorra
 * (crowding-out) ou disciplinas que evoluem/oscilam juntas já a partir de 3 semanas.
 */
export function computeWeeklyCategoryCorrelation(categories = [], maxScore = 100, minScore = 0, options = {}) {
  const safeCats = (Array.isArray(categories) ? categories : Object.values(categories || {})).filter(Boolean);
  if (safeCats.length < 2) return { categories: [], matrix: [], pairs: [] };
  const isStrictNumDiag = (v) =>
    v !== null && v !== undefined && typeof v !== 'boolean' && String(v).trim() !== '' && Number.isFinite(Number(v));
  const safeMin = isStrictNumDiag(minScore) ? Number(minScore) : 0;
  const safeMax = isStrictNumDiag(maxScore) && Number(maxScore) > safeMin ? Number(maxScore) : Math.max(safeMin + 1, 100);

  const weekKey = (rawDate) => {
    const dk = getDateKey(rawDate);
    if (!dk || !/^\d{4}-\d{2}-\d{2}$/.test(dk)) return null;
    const [y, m, d] = dk.split('-').map(Number);
    const dt = new Date(Date.UTC(y, m - 1, d));
    const day = dt.getUTCDay();
    dt.setUTCDate(dt.getUTCDate() - day + (day === 0 ? -6 : 1));
    return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}-${String(dt.getUTCDate()).padStart(2, '0')}`;
  };

  const todayKey = getDateKey(new Date());
  const cutoffKey = (() => {
    const tw = options?.timeWindow;
    if (!tw || tw === 'all') return null;
    const days = Number.parseInt(String(tw), 10);
    if (!Number.isFinite(days) || days <= 0 || !todayKey) return null;
    const [y, m, d] = todayKey.split('-').map(Number);
    const dt = new Date(Date.UTC(y, m - 1, d - days));
    return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}-${String(dt.getUTCDate()).padStart(2, '0')}`;
  })();

  const weeklySeries = new Map();
  const activeCats = [];

  safeCats.forEach((cat) => {
    const cMin = isStrictNumDiag(cat.minScore) ? Number(cat.minScore) : safeMin;
    const cMax = isStrictNumDiag(cat.maxScore) && Number(cat.maxScore) > cMin ? Number(cat.maxScore) : safeMax;
    const cRange = Math.max(1e-6, cMax - cMin);
    const hist = Array.isArray(cat?.simuladoStats?.history)
      ? cat.simuladoStats.history
      : Object.values(cat?.simuladoStats?.history || {});
    const dated = hist
      .filter((h) => h && h.valid !== false && h.validated !== false)
      .map((h) => ({ h, dk: getDateKey(h.date || h.createdAt) }))
      .filter((e) => Boolean(e.dk));
    const hasNonFuture = todayKey ? dated.some((e) => e.dk <= todayKey) : false;
    const byWeek = {};
    dated.forEach(({ h, dk }) => {
      if (hasNonFuture && todayKey && dk > todayKey) return;
      if (cutoffKey && dk < cutoffKey) return;
      const wk = weekKey(dk);
      if (!wk) return;
      let sc = getSafeScore(h, cMax, cMin);
      let qWeight = Number(h.total ?? h.questoes ?? h.totalQuestoes ?? h.questions) || 0;
      if ((!Number.isFinite(sc) || qWeight <= 0) && h.topics != null) {
        const tf = extractTopicsTotals(h, cMax, cMin);
        if (tf.total > 0) {
          if (qWeight <= 0) qWeight = tf.total;
          if (!Number.isFinite(sc)) sc = tf.score;
        } else if (!Number.isFinite(sc) && tf.hasTopicsScore) {
          sc = tf.score;
        }
      }
      if (!Number.isFinite(sc)) return;
      const norm = (sc - cMin) / cRange;
      qWeight = Math.max(1, qWeight || 20);
      if (!byWeek[wk]) byWeek[wk] = { sum: 0, weight: 0 };
      byWeek[wk].sum += norm * qWeight;
      byWeek[wk].weight += qWeight;
    });
    const avgByWeek = Object.fromEntries(
      Object.entries(byWeek).map(([k, b]) => [k, b.weight > 0 ? b.sum / b.weight : 0])
    );
    if (Object.keys(avgByWeek).length >= 2) {
      const rawId = cat.id !== null && cat.id !== undefined && String(cat.id).trim() !== '' ? cat.id : cat.name;
      const id = String(rawId);
      weeklySeries.set(id, avgByWeek);
      activeCats.push({ id, name: cat.name || id, color: cat.color || '#6366f1' });
    }
  });

  if (activeCats.length < 2) return { categories: activeCats, matrix: [], pairs: [] };

  const pairs = [];
  const matrix = activeCats.map((catA, i) =>
    activeCats.map((catB, j) => {
      if (i === j) return { r: 1, n: Object.keys(weeklySeries.get(catA.id) || {}).length, self: true };
      const mapA = weeklySeries.get(catA.id) || {};
      const mapB = weeklySeries.get(catB.id) || {};
      const common = Object.keys(mapA).filter((wk) => wk in mapB);
      if (common.length < 3) return { r: null, n: common.length, self: false };
      const xs = common.map((wk) => mapA[wk]);
      const ys = common.map((wk) => mapB[wk]);
      const muX = _mean(xs);
      const muY = _mean(ys);
      const sxy = kahanSum(xs.map((x, idx) => (x - muX) * (ys[idx] - muY)));
      const sxx = kahanSum(xs.map((x) => (x - muX) ** 2));
      const syy = kahanSum(ys.map((y) => (y - muY) ** 2));
      const denom = Math.sqrt(Math.max(0, sxx) * Math.max(0, syy));
      if (denom <= 1e-12) return { r: 0, n: common.length, self: false };
      const r = Number(Math.max(-1, Math.min(1, sxy / denom)).toFixed(2));
      if (j > i) {
        pairs.push({
          catA: catA.name,
          catB: catB.name,
          r,
          n: common.length,
          type: r <= -0.45 ? 'crowding_out' : (r >= 0.55 ? 'synergy' : 'neutral'),
        });
      }
      return { r, n: common.length, self: false };
    })
  );

  pairs.sort((a, b) => Math.abs(b.r) - Math.abs(a.r));
  return { categories: activeCats, matrix, pairs };
}

/**
 * Constrói dados para o Mapa de Regimes (Expoente de Hurst H × Velocidade de Evolução).
 */
export function buildRegimeMapData(categories = [], studySessions = [], simulados = [], maxScore = 100, minScore = 0, targetScore = 80, options = {}) {
  const safeCats = (Array.isArray(categories) ? categories : Object.values(categories || {})).filter(Boolean);
  const isStrictNumDiag = (v) =>
    v !== null && v !== undefined && typeof v !== 'boolean' && String(v).trim() !== '' && Number.isFinite(Number(v));
  const safeGlobalMin = isStrictNumDiag(minScore) ? Number(minScore) : 0;
  const safeGlobalMax = isStrictNumDiag(maxScore) && Number(maxScore) > safeGlobalMin ? Number(maxScore) : Math.max(safeGlobalMin + 1, 100);
  const gRange = Math.max(1e-6, safeGlobalMax - safeGlobalMin);
  const todayKey = getDateKey(new Date());
  const cutoffKey = (() => {
    const tw = options?.timeWindow;
    if (!tw || tw === 'all') return null;
    const days = Number.parseInt(String(tw), 10);
    if (!Number.isFinite(days) || days <= 0 || !todayKey) return null;
    const [y, m, d] = todayKey.split('-').map(Number);
    const dt = new Date(Date.UTC(y, m - 1, d - days));
    return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}-${String(dt.getUTCDate()).padStart(2, '0')}`;
  })();

  return safeCats
    .map((cat) => {
      const cMin = isStrictNumDiag(cat.minScore) ? Number(cat.minScore) : safeGlobalMin;
      const cMax = isStrictNumDiag(cat.maxScore) && Number(cat.maxScore) > cMin ? Number(cat.maxScore) : safeGlobalMax;
      const rawHist = Array.isArray(cat?.simuladoStats?.history)
        ? cat.simuladoStats.history
        : Object.values(cat?.simuladoStats?.history || {});
      const validRaw = rawHist.filter((h) => h && h.valid !== false && h.validated !== false);
      const hasNonFuture = todayKey ? validRaw.some((h) => {
        const dk = getDateKey(h.date || h.createdAt);
        return dk && dk <= todayKey;
      }) : false;
      const hist = validRaw.filter((h) => {
        const dk = getDateKey(h.date || h.createdAt);
        if (!dk) return !cutoffKey;
        if (hasNonFuture && todayKey && dk > todayKey) return false;
        if (cutoffKey && dk < cutoffKey) return false;
        return true;
      });
      if (hist.length < 3) return null;

      const cRange = Math.max(1e-6, cMax - cMin);
      const rawCatCutoff = isStrictNumDiag(cat.minCutoff) ? Number(cat.minCutoff) : NaN;
      const catTargetScore = Number.isFinite(rawCatCutoff) && rawCatCutoff > cMin
        ? Math.min(cMax, rawCatCutoff)
        : (isStrictNumDiag(targetScore)
          ? (cMax === safeGlobalMax && cMin === safeGlobalMin
            ? Number(targetScore)
            : cMin + Math.max(0, Math.min(1, (Number(targetScore) - safeGlobalMin) / gRange)) * cRange)
          : cMin + cRange * 0.8);

      const diag = computeCategoryDiagnostics({
        history: hist,
        studySessions,
        simulados,
        maxScore: cMax,
        minScore: cMin,
        categoryId: cat.id,
        targetScore: catTargetScore,
      });

      const hurstH = Number.isFinite(Number(diag?.hurst?.H)) ? Number(Number(diag.hurst.H).toFixed(2)) : 0.5;
      const rawVelocity = Number.isFinite(Number(diag?.velocity?.velocityPerWeek))
        ? Number(diag.velocity.velocityPerWeek)
        : (Number.isFinite(Number(diag?.velocity?.velocity)) ? Number(diag.velocity.velocity) * 7 : 0);
      // Normaliza velocidade semanal para % do domínio (invariante a escalas) e projeta para escala global no eixo Y
      const velocityPctPerWeek = (rawVelocity / cRange) * 100;
      const velocity = Number(((rawVelocity / cRange) * gRange).toFixed(2));
      const consistency = Number.isFinite(Number(diag?.consistency?.index)) ? diag.consistency.index : 0.5;

      let regime = 'estavel';
      let regimeLabel = 'Evolução Estável';
      if (velocityPctPerWeek < -0.5) {
        regime = 'regressing';
        regimeLabel = 'Regressão Ativa';
      } else if (hurstH >= 0.58 && velocityPctPerWeek > 0.4) {
        regime = 'momentum';
        regimeLabel = 'Tendência Consolidada';
      } else if (hurstH <= 0.42) {
        regime = 'mean_reverting';
        regimeLabel = 'Gangorra / Reversão';
      } else if (Math.abs(velocityPctPerWeek) <= 0.4) {
        regime = 'plateau';
        regimeLabel = 'Platô';
      }

      return {
        id: (cat.id !== null && cat.id !== undefined && String(cat.id).trim() !== '') ? cat.id : cat.name,
        name: cat.name,
        color: cat.color || '#6366f1',
        hurstH,
        velocity,
        consistency,
        klToTarget: diag?.klToTarget ?? null,
        sampleSize: hist.length,
        regime,
        regimeLabel,
      };
    })
    .filter(Boolean);
}
