/**
 * explanationAgent.js
 *
 * Lote 6 — Mini-LLM explicativo para o Coach.
 *
 * Este módulo:
 * - recebe métricas já calculadas;
 * - tenta gerar explicação via LLM;
 * - valida a saída;
 * - faz fallback determinístico se necessário.
 *
 * Ele nunca altera urgência, probabilidade ou prioridade.
 */

import { validateCoachExplanation } from './llmSchema.js';
import {
  COACH_EXPLANATION_SYSTEM_PROMPT,
  buildCoachExplanationPrompt,
} from './llmPrompts.js';
import { generateStructuredLLM, getLLMProvider } from './llmClient.js';
import { getCoachFeature } from '../utils/coachFeatures.js';
import { getFlag } from '../utils/coachFeatureStore.js';
import { hashString64 } from '../utils/coachSafe.js';

import { explanationCache } from '../utils/coachCaches.js';
const CACHE_MAX_SIZE = 60;
const CACHE_TTL_MS = 6 * 60 * 60 * 1000;

try {
  if (typeof globalThis !== 'undefined') {
    globalThis.__COACH_LLM_CACHE__ = explanationCache;
  }
} catch {
  // ignore
}

function getFeature(options, key, fallback = false) {
  try {
    if (options?.features && typeof options.features[key] === 'boolean') {
      return options.features[key];
    }
    if (options && typeof options[key] === 'boolean') {
      return options[key];
    }
    const storeVal = getFlag(key, undefined, options?.contestId || options?.config?.contestId);
    if (typeof storeVal === 'boolean') {
      return storeVal;
    }
    if (
      typeof globalThis !== 'undefined' &&
      globalThis.__COACH_FEATURES__ &&
      typeof globalThis.__COACH_FEATURES__[key] === 'boolean'
    ) {
      return globalThis.__COACH_FEATURES__[key];
    }
    return getCoachFeature(options, key, fallback);
  } catch {
    return fallback;
  }
}

function hashString(str) {
  return hashString64(String(str || ''));
}

function clamp(value, min, max, fallback = min) {
  if (value === null || value === undefined || value === '' || typeof value === 'boolean') return fallback;
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function toFinite(value, fallback = null) {
  if (value === null || value === undefined || value === '' || typeof value === 'boolean') return fallback;
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

export function clearLLMExplanationCache() {
  explanationCache.clear();
}

/**
 * Normaliza o resultado do Coach para um payload explicável.
 */
export function normalizeCoachExplanationInput(coachResult = {}, context = {}) {
  const details = coachResult?.details || {};
  const mc = details?.monteCarlo || null;

  return {
    categoryName:
      context.categoryName ??
      coachResult?.categoryName ??
      coachResult?.focus?.name ??
      coachResult?.focus?.category ??
      details?.categoryName ??
      null,

    normalizedScore: toFinite(
      coachResult?.normalizedScore ?? coachResult?.urgencyScore ?? coachResult?.score,
      0
    ),

    averageScore: toFinite(details.averageScore, null),

    targetScore: toFinite(
      context.targetScore ?? mc?.effectiveMCTarget,
      null
    ),

    maxScore: toFinite(context.maxScore, 100),
    minScore: toFinite(context.minScore, 0),

    probability: toFinite(
      mc?.probability ?? details?.probability ?? coachResult?.mcProbability,
      null
    ),

    probabilityRaw: toFinite(mc?.probabilityRaw, null),

    riskLabel: mc?.riskLabel ?? details?.mcRiskLabel ?? null,

    volatility: toFinite(
      details.mssdVolatility ?? mc?.volatility,
      null
    ),

    trend: toFinite(details.trend, null),

    daysSinceLastStudy: details.recencyUnknown
      ? null
      : toFinite(details.daysSinceLastStudy, null),

    recencyUnknown: Boolean(details.recencyUnknown),

    srsLabel: details.srsLabel ?? null,

    isBurnoutRisk: Boolean(details.isBurnoutRisk),

    sampleSize: toFinite(mc?.sampleSize ?? details?.sampleSize, null),

    calibrationPenalty: toFinite(mc?.calibrationPenalty, 0),

    pacingRatio: toFinite(context.pacingRatio ?? details?.pacing?.pacingRatio, null),

    dominantErrorType:
      typeof (context.dominantErrorType ?? details?.metacognition?.dominantErrorType) === 'string'
        ? (context.dominantErrorType ?? details?.metacognition?.dominantErrorType)
        : null,

    overconfidenceRate: toFinite(
      context.overconfidenceRate ?? details?.metacognition?.overconfidenceRate,
      null
    ),

    groupCutoffRisk:
      typeof (context.groupCutoffRisk ?? details?.groupCutoff?.groupCutoffRisk) === 'string'
        ? (context.groupCutoffRisk ?? details?.groupCutoff?.groupCutoffRisk)
        : null,

    originalRecommendation: coachResult?.recommendation || '',
  };
}

/**
 * Explicação determinística de fallback.
 */
export function deterministicCoachExplanation(data = {}) {
  const maxScore = clamp(data.maxScore, 1, 1_000_000, 100);
  const minScore = clamp(data.minScore, -1_000_000, maxScore - 1e-6, 0);
  const domain = Math.max(1, maxScore - minScore);

  const probability = toFinite(data.probability, null);
  const volatility = toFinite(data.volatility, null);
  const trend = toFinite(data.trend, null);
  const daysSince = toFinite(data.daysSinceLastStudy, null);
  const normalizedScore = clamp(
    data.normalizedScore ?? data.urgencyScore ?? data.score,
    0,
    100,
    0
  );

  const causes = [];

  if (probability !== null) {
    if (probability < 25) {
      causes.push(`Probabilidade muito baixa (${Math.round(probability)}%) de atingir a meta.`);
    } else if (probability < 45) {
      causes.push(`Probabilidade baixa (${Math.round(probability)}%) de atingir a meta.`);
    } else if (probability < 70) {
      causes.push(`Probabilidade moderada (${Math.round(probability)}%) de atingir a meta.`);
    }
  }

  if (volatility !== null && volatility > domain * 0.08) {
    causes.push('Alta instabilidade nas notas recentes.');
  }

  const trendThreshold = Math.max(0.5 * (domain / 100), domain * 0.02);
  const severeTrendThreshold = Math.max(1.0 * (domain / 100), domain * 0.03);

  if (trend !== null && trend < -trendThreshold) {
    causes.push('Tendência de queda no desempenho recente.');
  }

  if (trend !== null && trend > trendThreshold) {
    causes.push('Tendência de melhora no desempenho recente.');
  }

  if (daysSince !== null && daysSince >= 7) {
    causes.push(`Sem estudo relevante há ${Math.round(daysSince)} dias.`);
  }

  if (data.srsLabel) {
    causes.push(String(data.srsLabel));
  }

  if (data.groupCutoffRisk === 'critical') {
    causes.push('Bloco da disciplina abaixo da nota de corte eliminatória.');
  } else if (data.groupCutoffRisk === 'warning') {
    causes.push('Bloco da disciplina próximo do limite eliminatório.');
  }

  const pacingRatio = toFinite(data.pacingRatio, null);
  if (pacingRatio !== null && pacingRatio > 1.15) {
    causes.push(`Tempo por questão acima do orçamento da prova (${pacingRatio.toFixed(2)}×).`);
  }

  const overconfidenceRate = toFinite(data.overconfidenceRate, null);
  if (overconfidenceRate !== null && overconfidenceRate >= 0.2) {
    causes.push(`Taxa elevada de erros com certeza (${Math.round(overconfidenceRate * 100)}%).`);
  } else if (data.dominantErrorType) {
    causes.push(`Padrão recorrente de erro por ${String(data.dominantErrorType)}.`);
  }

  if (data.isBurnoutRisk) {
    causes.push('Sinais de volume alto de estudo sem progresso correspondente.');
  }

  if (causes.length === 0) {
    causes.push('Desempenho estável dentro do padrão esperado.');
  }

  let severity = 'low';

  if (
    data.riskLabel === 'critical' ||
    (probability !== null && probability < 25)
  ) {
    severity = 'critical';
  } else if (
    (probability !== null && probability < 45) ||
    (trend !== null && trend < -severeTrendThreshold) ||
    normalizedScore >= 80
  ) {
    severity = 'high';
  } else if (
    (probability !== null && probability < 70) ||
    (volatility !== null && volatility > domain * 0.10) ||
    (daysSince !== null && daysSince > 10)
  ) {
    severity = 'medium';
  } else {
    severity = 'low';
  }

  const headlineBase =
    data.categoryName || 'Disciplina';

  let headline = '';

  if (severity === 'critical') {
    headline = `Risco crítico em ${headlineBase}`;
  } else if (severity === 'high') {
    headline = `Atenção alta em ${headlineBase}`;
  } else if (severity === 'medium') {
    headline = `Atenção moderada em ${headlineBase}`;
  } else {
    headline = `Situação estável em ${headlineBase}`;
  }

  if (probability !== null) {
    headline += ` (${Math.round(probability)}%)`;
  }

  let recommendation = '';

  if (severity === 'critical') {
    recommendation =
      'Reduza a meta intermediária, aumente a prática de questões e revise os erros mais recentes com foco em fundamentos.';
  } else if (severity === 'high') {
    recommendation =
      'Priorize tópicos fracos com evidência real e faça uma sessão de prática dirigida nos próximos dias.';
  } else if (severity === 'medium') {
    recommendation =
      'Mantenha prática regular, revise pontos instáveis e evite trocar de método sem dados suficientes.';
  } else {
    recommendation =
      'Mantenha o ritmo atual e use revisões espaçadas para preservar o desempenho.';
  }

  if (data.originalRecommendation) {
    recommendation = String(data.originalRecommendation).slice(0, 300);
  }

  let confidence = 0.45;

  const sampleSize = toFinite(data.sampleSize, null);
  if (sampleSize !== null) {
    confidence += Math.min(0.35, sampleSize / 40);
  }

  const calibrationPenalty = toFinite(data.calibrationPenalty, 0);
  if (calibrationPenalty > 0) {
    confidence -= calibrationPenalty * 0.6;
  }

  if (probability === null) {
    confidence -= 0.1;
  }

  confidence = clamp(confidence, 0.15, 0.95, 0.5);

  return {
    headline: headline.slice(0, 160),
    severity,
    causes: causes.slice(0, 6),
    recommendation: recommendation.slice(0, 320),
    confidence: Number(confidence.toFixed(4)),
    tone: severity === 'critical' ? 'urgent_but_calm' : 'neutral',
  };
}

/**
 * Explica métricas do Coach.
 *
 * Com flag ativa e provider disponível, tenta usar LLM.
 * Caso contrário, usa fallback determinístico.
 */
export async function explainCoachMetrics(input = {}, options = {}) {
  const useLLM =
    getFeature(options, 'useLLMExplanations', false) ||
    getFeature(options, 'useOrchestratorLLM', false);
  const strict = getFeature(options, 'useLLMStrictValidation', false);

  const fallback = deterministicCoachExplanation(input);

  if (!useLLM) {
    return {
      ...fallback,
      source: 'fallback',
      provider: null,
      cached: false,
    };
  }

  const provider = getLLMProvider();
  if (!provider) {
    return {
      ...fallback,
      source: 'fallback',
      provider: null,
      cached: false,
      reason: 'llm_provider_not_configured',
    };
  }

  const temperature = options.temperature ?? 0.2;
  const maxTokens = options.maxTokens ?? 800;

  let cacheKey = null;
  try {
    const cachePayload = {
      ...input,
      originalRecommendation: String(input?.originalRecommendation || ''),
    };
    cacheKey = hashString(
      JSON.stringify({
        payload: cachePayload,
        strict,
        providerId: provider.id || 'unknown',
        temperature,
        maxTokens,
      })
    );
  } catch {
    cacheKey = null;
  }

  const now = Date.now();
  const cached = cacheKey ? explanationCache.get(cacheKey) : null;

  if (cached && now - cached.timestamp < CACHE_TTL_MS) {
    // Atualiza ordem LRU e retorna cópia defensiva para evitar mutação externa do cache
    explanationCache.delete(cacheKey);
    explanationCache.set(cacheKey, cached);
    return {
      ...cached.output,
      causes: Array.isArray(cached.output.causes) ? [...cached.output.causes] : [],
      cached: true,
    };
  }

  try {
    const prompt = buildCoachExplanationPrompt(input);
    let failureReason = null;

    const raw = await generateStructuredLLM({
      system: COACH_EXPLANATION_SYSTEM_PROMPT,
      user: prompt,
      timeoutMs: options.timeoutMs,
      temperature,
      maxTokens,
      signal: options.signal,
      onFailure: (reason) => {
        failureReason = reason;
      },
    });

    const valid = validateCoachExplanation(raw, { strict });

    if (valid) {
      const output = {
        ...valid,
        causes: Array.isArray(valid.causes) ? [...valid.causes] : [],
        source: 'llm',
        provider: provider.id || 'unknown',
        cached: false,
      };

      if (cacheKey) {
        if (explanationCache.has(cacheKey)) {
          explanationCache.delete(cacheKey);
        } else if (explanationCache.size >= CACHE_MAX_SIZE) {
          const oldestKey = explanationCache.keys().next().value;
          explanationCache.delete(oldestKey);
        }

        explanationCache.set(cacheKey, {
          timestamp: now,
          output: {
            ...output,
            causes: [...output.causes],
          },
        });
      }

      return output;
    }

    return {
      ...fallback,
      source: 'fallback',
      provider: provider.id || 'unknown',
      cached: false,
      reason: failureReason || 'llm_invalid_output',
    };
  } catch {
    return {
      ...fallback,
      source: 'fallback',
      provider: provider.id || 'unknown',
      cached: false,
      reason: 'llm_error',
    };
  }
}

/**
 * Aprimora um resultado do Coach com explicação LLM.
 *
 * Não altera score, normalizedScore, details, probability, etc.
 * Apenas adiciona `llmExplanation`.
 */
export async function enhanceCoachResultWithLLM(coachResult = {}, options = {}) {
  const context = options.context || {};

  const normalizedInput = normalizeCoachExplanationInput(
    coachResult,
    context
  );

  let llmExplanation = null;
  try {
    llmExplanation = await explainCoachMetrics(normalizedInput, options);
  } catch (err) {
    console.warn('[CoachLLM] enhanceCoachResultWithLLM failed, falling back to deterministic explanation:', err?.message || String(err));
    llmExplanation = {
      ...deterministicCoachExplanation(normalizedInput),
      source: 'fallback',
      provider: null,
      cached: false,
      reason: 'llm_error',
    };
  }

  return {
    ...coachResult,
    llmExplanation,
  };
}

export default {
  normalizeCoachExplanationInput,
  deterministicCoachExplanation,
  explainCoachMetrics,
  enhanceCoachResultWithLLM,
  clearLLMExplanationCache,
};

