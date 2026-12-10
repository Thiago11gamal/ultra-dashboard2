/**
 * coachEvolutionSignals.js
 *
 * Unifica os sinais analíticos do menu Evolução no motor do Coach AI:
 * - Grupo 1 (sempre ativos com dados válidos):
 *   1. Pesos customizados (`mcWeights` / `mcEqualWeights`), `examGroupCutoffs` e `historicalCutoffs`
 *   2. Orçamento real de tempo da prova (`examDurationMinutes` / `examTotalQuestions` — Exam Pacing)
 *   3. Telemetria metacognitiva (`questionTelemetry`: `confidence`, `errorType`, fadiga intra-prova, guarda n >= 8)
 *   4. Meia-vida empírica (`estimateEmpiricalHalfLife`) convertida para estabilidade FSRS (H / 9) sem dupla contagem
 * - Grupo 2 (protegidos por gate de maturidade N2/N3 + amostra mínima n >= 8):
 *   5. Psicometria TRI / IRT (`estimateIRTAbility`)
 *   6. Regimes de correlação inter-matérias (`getAdaptiveInterSubjectCorrelation`)
 */

import { syllabusWeight, relativeWeight } from './studyPlanRules.js';
import { sanitizeWeightUnit } from '../weightedSubjectScore.js';
import { isSubjectMatch, normalize } from '../normalization.js';
import { getSafeScore } from '../scoreHelper.js';
import { estimateEmpiricalHalfLife } from '../../engine/adaptive/empiricalRetention.js';
import { evaluateContestMaturity, shrinkageAlpha } from '../../engine/adaptive/adaptiveMaturityEngine.js';
import { estimateIRTAbility } from '../../engine/adaptive/irtEngine.js';
import { getAdaptiveInterSubjectCorrelation, INTER_SUBJECT_CORRELATION } from '../../engine/variance.js';

const safeArray = (val) => {
  if (Array.isArray(val)) return val.filter(Boolean);
  if (val && typeof val === 'object') return Object.values(val).filter(Boolean);
  return [];
};

const isStrictNum = (v) =>
  v !== null && v !== undefined && typeof v !== 'boolean' && String(v).trim() !== '' && Number.isFinite(Number(v));

const clamp = (v, min, max) => Math.min(max, Math.max(min, v));

/**
 * 1A. Peso efetivo da disciplina alinhado ao Tornado / Monte Carlo (`mcWeights` quando `mcEqualWeights === false`).
 */
export function resolveCoachEffectiveWeight(category, allCategories = [], options = {}) {
  const safeCat = category || {};
  const cats = safeArray(allCategories);
  const mcWeights = options?.mcWeights && typeof options.mcWeights === 'object' ? options.mcWeights : null;
  const useCustomMcWeights = options?.mcEqualWeights === false && mcWeights !== null;

  const pickRawFor = (c) => {
    if (!c) return 1;
    if (useCustomMcWeights) {
      const stored = mcWeights[c.id] ?? mcWeights[c.name];
      if (isStrictNum(stored)) {
        return sanitizeWeightUnit(stored);
      }
    }
    if (isStrictNum(c.weight) && Number(c.weight) === 0) {
      return 0;
    }
    return syllabusWeight(c.weight);
  };

  const rawWeight = pickRawFor(safeCat);
  let boundedWeight = 0;
  if (rawWeight > 0) {
    const positiveCats = cats
      .map((c) => ({ ...c, weight: pickRawFor(c) }))
      .filter((c) => c.weight > 0);
    boundedWeight = relativeWeight(rawWeight, positiveCats);
  }

  return {
    rawWeight,
    boundedWeight,
    usedCustomMcWeight: Boolean(useCustomMcWeights && isStrictNum(mcWeights?.[safeCat.id] ?? mcWeights?.[safeCat.name])),
  };
}

/**
 * 1B. Corte histórico médio (`historicalCutoffs`) no domínio global da prova.
 */
export function resolveHistoricalCutoffStats(options = {}, globalMin = 0, globalMax = 100) {
  const rawList = safeArray(options?.historicalCutoffs);
  const valid = rawList
    .filter(isStrictNum)
    .map(Number)
    .filter((n) => n >= globalMin && n <= globalMax);
  if (valid.length === 0) {
    return { hasHistoricalCutoffs: false, meanCutoff: null, maxCutoff: null, count: 0 };
  }
  const meanCutoff = valid.reduce((a, b) => a + b, 0) / valid.length;
  const maxCutoff = valid.reduce((max, score) => Math.max(max, score));
  return {
    hasHistoricalCutoffs: true,
    meanCutoff: Number(meanCutoff.toFixed(2)),
    maxCutoff: Number(maxCutoff.toFixed(2)),
    count: valid.length,
  };
}

/**
 * 1C. Sinal de corte eliminatório por bloco/grupo (`examGroupCutoffs`).
 */
export function computeGroupCutoffSignal(
  category,
  allCategories = [],
  options = {},
  categoryAverageScore = null,
  minScore = 0,
  maxScore = 100,
  globalMin = 0,
  globalMax = 100
) {
  const groupName = typeof category?.examGroup === 'string' ? category.examGroup.trim() : '';
  const groupCutoffs = options?.examGroupCutoffs && typeof options.examGroupCutoffs === 'object'
    ? options.examGroupCutoffs
    : null;

  if (!groupName || !groupCutoffs || !isStrictNum(groupCutoffs[groupName])) {
    return {
      hasGroupCutoff: false,
      groupName: groupName || null,
      cutoffScore: null,
      estimatedGroupScore: null,
      deficit: 0,
      groupCutoffRisk: null,
      urgencyBoost: 0,
    };
  }

  const cutoffScore = Number(groupCutoffs[groupName]);
  const globalRange = Math.max(1e-6, globalMax - globalMin);
  if (!(cutoffScore > globalMin && cutoffScore <= globalMax)) {
    return {
      hasGroupCutoff: false,
      groupName,
      cutoffScore: null,
      estimatedGroupScore: null,
      deficit: 0,
      groupCutoffRisk: null,
      urgencyBoost: 0,
    };
  }

  const catsInGroup = safeArray(allCategories).filter(
    (c) => typeof c?.examGroup === 'string' && c.examGroup.trim() === groupName
  );

  const mapCatMeanToGlobal = (c) => {
    const isSelf = (category?.id && c?.id && String(c.id) === String(category.id)) ||
      (category?.name && c?.name && isSubjectMatch(category.name, c.name));
    if (isSelf && Number.isFinite(Number(categoryAverageScore))) {
      const cDom = Math.max(1e-6, maxScore - minScore);
      const ratio = clamp((Number(categoryAverageScore) - minScore) / cDom, 0, 1);
      return globalMin + ratio * globalRange;
    }
    const cMin = isStrictNum(c?.minScore) ? Number(c.minScore) : globalMin;
    const cMax = isStrictNum(c?.maxScore) && Number(c.maxScore) > cMin ? Number(c.maxScore) : globalMax;
    const cRange = Math.max(1e-6, cMax - cMin);
    const hist = safeArray(c?.simuladoStats?.history).filter((h) => h && h.valid !== false && h.validated !== false);
    if (hist.length > 0) {
      const scores = hist.map((h) => getSafeScore(h, cMax, cMin)).filter(Number.isFinite);
      if (scores.length > 0) {
        const avg = scores.reduce((a, b) => a + b, 0) / scores.length;
        return globalMin + clamp((avg - cMin) / cRange, 0, 1) * globalRange;
      }
    }
    if (isStrictNum(c?.simuladoStats?.average) && Number(c.simuladoStats.average) > cMin) {
      return globalMin + clamp((Number(c.simuladoStats.average) - cMin) / cRange, 0, 1) * globalRange;
    }
    return null;
  };

  let weightedSum = 0;
  let weightTotal = 0;
  const effectiveMembers = catsInGroup.length > 0 ? catsInGroup : [category];
  const selfEffectiveWeight = resolveCoachEffectiveWeight(category, allCategories, options).rawWeight;
  effectiveMembers.forEach((c) => {
    const gScore = mapCatMeanToGlobal(c);
    if (!Number.isFinite(gScore)) return;
    const { rawWeight } = resolveCoachEffectiveWeight(c, allCategories, options);
    if (rawWeight <= 0) return;
    weightedSum += gScore * rawWeight;
    weightTotal += rawWeight;
  });

  if (weightTotal <= 0) {
    return {
      hasGroupCutoff: true,
      groupName,
      cutoffScore,
      estimatedGroupScore: null,
      deficit: 0,
      groupCutoffRisk: null,
      urgencyBoost: 0,
    };
  }

  const estimatedGroupScore = weightedSum / weightTotal;
  const deficit = Math.max(0, cutoffScore - estimatedGroupScore);
  const selfGlobalScore = mapCatMeanToGlobal(category);
  const selfHasPositiveWeight = selfEffectiveWeight > 0;
  const selfIsDraggingOrNear = selfHasPositiveWeight && (!Number.isFinite(selfGlobalScore) || selfGlobalScore < cutoffScore + globalRange * 0.06);
  const marginRatio = (estimatedGroupScore - cutoffScore) / globalRange;

  let groupCutoffRisk = 'safe';
  let urgencyBoost = 0;

  if (deficit > 0) {
    groupCutoffRisk = 'critical';
    if (selfIsDraggingOrNear) {
      urgencyBoost = clamp(4 + (deficit / globalRange) * 40, 4, 12);
    }
  } else if (marginRatio <= 0.05) {
    groupCutoffRisk = 'warning';
    if (selfIsDraggingOrNear) {
      urgencyBoost = clamp(2 + (0.05 - marginRatio) * 60, 2, 5);
    }
  }

  return {
    hasGroupCutoff: true,
    groupName,
    cutoffScore: Number(cutoffScore.toFixed(2)),
    estimatedGroupScore: Number(estimatedGroupScore.toFixed(2)),
    deficit: Number(deficit.toFixed(2)),
    groupCutoffRisk,
    urgencyBoost: Number(urgencyBoost.toFixed(2)),
  };
}

/**
 * 2. Orçamento real de tempo por questão (`examDurationMinutes` / `examTotalQuestions`).
 */
export function resolveExamBudgetSeconds(options = {}) {
  const mins = isStrictNum(options?.examDurationMinutes) ? Number(options.examDurationMinutes) : NaN;
  const totalQ = isStrictNum(options?.examTotalQuestions) ? Number(options.examTotalQuestions) : NaN;
  if (Number.isFinite(mins) && mins > 0 && Number.isFinite(totalQ) && totalQ > 0) {
    return clamp((mins * 60) / totalQ, 30, 600);
  }
  return null;
}

export function buildExamPacingTelemetry(avgSeconds, options = {}) {
  const budgetSeconds = resolveExamBudgetSeconds(options);
  const safeAvg = Number(avgSeconds) || 0;
  if (safeAvg <= 0 || budgetSeconds === null) {
    return {
      hasExamBudget: budgetSeconds !== null,
      budgetSeconds: budgetSeconds !== null ? Math.round(budgetSeconds) : 120,
      avgSeconds: Math.round(safeAvg),
      pacingRatio: null,
      pacingStatus: null,
    };
  }
  const pacingRatio = Number((safeAvg / budgetSeconds).toFixed(2));
  let pacingStatus = 'comfortable';
  if (pacingRatio > 1.15) pacingStatus = 'over_budget';
  else if (pacingRatio > 0.95) pacingStatus = 'tight';

  return {
    hasExamBudget: true,
    budgetSeconds: Math.round(budgetSeconds),
    avgSeconds: Math.round(safeAvg),
    pacingRatio,
    pacingStatus,
  };
}

/**
 * 3. Telemetria metacognitiva e fadiga intra-prova (`questionTelemetry`), com guarda amostral n >= 8.
 */
export function computeMetacognitionSignal(category, simuladoRows = [], minSample = 8) {
  const catId = category?.id != null ? String(category.id) : '';
  const catName = category?.name || '';
  const seenItemKeys = new Set();
  const answeredItems = [];
  const sessionsForFatigue = [];

  const belongsToCategory = (rec) => {
    if (!rec || rec.valid === false || rec.validated === false) return false;
    if (catId && rec.categoryId != null && String(rec.categoryId) === catId) return true;
    const rawSub = rec.subject || rec.categoryName || rec.materia || rec.disciplina || '';
    return Boolean(catName && rawSub && isSubjectMatch(rawSub, catName));
  };

  const collectFromRecord = (rec, sessionKeyPrefix) => {
    const tel = safeArray(rec?.questionTelemetry);
    if (tel.length === 0) return;
    const sessionAnswered = [];
    tel.forEach((q, idx) => {
      if (!q || typeof q !== 'object' || q.wasAnswered === false) return;
      const dedupKey = q.id ? String(q.id) : `${sessionKeyPrefix}_${idx}`;
      if (seenItemKeys.has(dedupKey)) return;
      seenItemKeys.add(dedupKey);
      const item = {
        correct: Boolean(q.correct),
        confidence: typeof q.confidence === 'string' ? q.confidence.trim().toLowerCase() : null,
        errorType: typeof q.errorType === 'string' ? q.errorType.trim().toLowerCase() : null,
        timeSec: Math.max(0, Number(q.timeSec) || 0),
        idx: Number.isFinite(Number(q.idx)) ? Number(q.idx) : idx,
      };
      answeredItems.push(item);
      sessionAnswered.push(item);
    });
    if (sessionAnswered.length >= 6) {
      sessionsForFatigue.push(sessionAnswered.sort((a, b) => a.idx - b.idx));
    }
  };

  safeArray(simuladoRows).forEach((row, rIdx) => {
    if (row?.source === 'manual-error-notebook') return;
    if (belongsToCategory(row)) {
      collectFromRecord(row, `row_${row.id || rIdx}`);
    }
  });

  safeArray(category?.simuladoStats?.history).forEach((h, hIdx) => {
    collectFromRecord(h, `hist_${h?.id || h?.date || hIdx}`);
  });

  if (answeredItems.length < minSample) {
    return {
      hasSufficientSample: false,
      sampleSize: answeredItems.length,
      overconfidenceRate: null,
      overconfidentErrorCount: 0,
      dominantErrorType: null,
      intraExamFatigueDrop: null,
      prescribedAction: null,
      urgencyBoost: 0,
    };
  }

  let overconfidentErrors = 0;
  const errorTypeCounts = { teoria: 0, atencao: 0, interpretacao: 0 };
  let typedErrorsTotal = 0;

  answeredItems.forEach((item) => {
    if (!item.correct) {
      if (item.confidence === 'certeza') {
        overconfidentErrors += 1;
      }
      if (item.errorType && Object.prototype.hasOwnProperty.call(errorTypeCounts, item.errorType)) {
        errorTypeCounts[item.errorType] += 1;
        typedErrorsTotal += 1;
      }
    }
  });

  const overconfidenceRate = Number((overconfidentErrors / answeredItems.length).toFixed(4));

  let dominantErrorType = null;
  if (typedErrorsTotal >= 3) {
    const sortedTypes = Object.entries(errorTypeCounts).sort((a, b) => b[1] - a[1]);
    if (sortedTypes[0][1] / typedErrorsTotal >= 0.4) {
      dominantErrorType = sortedTypes[0][0];
    }
  }

  let intraExamFatigueDrop = null;
  if (sessionsForFatigue.length > 0) {
    let firstAccSum = 0;
    let lastAccSum = 0;
    sessionsForFatigue.forEach((sess) => {
      const k = Math.max(2, Math.floor(sess.length / 3));
      const head = sess.slice(0, k);
      const tail = sess.slice(-k);
      const headAcc = head.filter((x) => x.correct).length / head.length;
      const tailAcc = tail.filter((x) => x.correct).length / tail.length;
      firstAccSum += headAcc;
      lastAccSum += tailAcc;
    });
    intraExamFatigueDrop = Number(((firstAccSum - lastAccSum) / sessionsForFatigue.length).toFixed(4));
  }

  let prescribedAction = null;
  if (overconfidenceRate >= 0.2) {
    prescribedAction = 'Revisar pegadinhas e letra de lei no Caderno de Erros (erros com certeza elevada).';
  } else if (dominantErrorType === 'teoria') {
    prescribedAction = 'Reforçar base teórica antes da próxima bateria de questões.';
  } else if (dominantErrorType === 'atencao') {
    prescribedAction = 'Treinar leitura ativa de comando da questão para cortar erros por desatenção.';
  } else if (dominantErrorType === 'interpretacao') {
    prescribedAction = 'Resolver questões comentadas da banca focando em interpretação de enunciado.';
  } else if (intraExamFatigueDrop !== null && intraExamFatigueDrop >= 0.2) {
    prescribedAction = 'Queda de acerto no terço final da bateria — fracionar blocos para conter fadiga de prova.';
  }

  // Micro-ajuste estritamente limitado [0..3] apenas para ilusão de competência (evita dupla contagem da nota bruta)
  const urgencyBoost = overconfidenceRate >= 0.2
    ? Number(clamp((overconfidenceRate - 0.15) * 12, 0.5, 3).toFixed(2))
    : 0;

  return {
    hasSufficientSample: true,
    sampleSize: answeredItems.length,
    overconfidenceRate,
    overconfidentErrorCount: overconfidentErrors,
    dominantErrorType,
    intraExamFatigueDrop,
    prescribedAction,
    urgencyBoost,
  };
}

/**
 * 4. Converte a meia-vida empírica (`effectiveHalfLife` em dias onde R = (1 + t/H)^-1)
 * para a escala de estabilidade FSRS (`S = H / 9`, onde R = (1 + t/(9S))^-1) sem dupla contagem.
 */
export function resolveEmpiricalFsrsStability(category, studyLogs = [], minScore = 0, maxScore = 100) {
  try {
    const emp = estimateEmpiricalHalfLife(category, { studyLogs, minScore, maxScore });
    if (!emp || emp.samplePairs < 1 || !Number.isFinite(emp.effectiveHalfLife) || emp.effectiveHalfLife <= 0) {
      return null;
    }
    return {
      stabilityDays: Number(Math.max(0.3, emp.effectiveHalfLife / 9).toFixed(2)),
      effectiveHalfLife: emp.effectiveHalfLife,
      empiricalHalfLife: emp.empiricalHalfLife,
      samplePairs: emp.samplePairs,
      shrinkageWeight: emp.shrinkageWeight,
    };
  } catch {
    return null;
  }
}

/**
 * 5 & 6. Grupo 2 (Psicometria TRI + Correlação Inter-Matérias), estritamente protegido por Maturidade >= N2 e amostra >= 8.
 */
export function computeMaturityGatedPsychometrics({
  category,
  relevantSimulados = [],
  allCategories = [],
  simuladoRows = [],
  studyLogs = [],
  options = {},
  minScore = 0,
  maxScore = 100,
  globalMin = 0,
  globalMax = 100,
}) {
  const simCount = safeArray(relevantSimulados).length;
  let maturityStage = isStrictNum(options?.maturityStage) ? Number(options.maturityStage) : null;
  if (maturityStage === null) {
    try {
      maturityStage = evaluateContestMaturity({
        categories: allCategories,
        studyLogs,
        simuladoRows,
      })?.stage ?? 0;
    } catch {
      maturityStage = 0;
    }
  }

  if (maturityStage < 2 || simCount < 8) {
    return {
      gated: true,
      maturityStage,
      irt: null,
      correlationRegime: null,
      urgencyAdjustment: 0,
    };
  }

  let irt = null;
  let urgencyAdjustment = 0;
  try {
    const irtRes = estimateIRTAbility(relevantSimulados, { minScore, maxScore });
    if (irtRes?.hasData && irtRes.totalItems >= 15) {
      const trust = shrinkageAlpha(Math.max(0, simCount - 6), 8);
      irt = {
        theta: irtRes.theta,
        thetaSe: irtRes.thetaSe,
        recommendedDifficulty: irtRes.recommendedDifficulty,
        pedagogicalIncoherence: Boolean(irtRes.pedagogicalIncoherence),
        incoherenceMessage: irtRes.incoherenceMessage || null,
        totalItems: irtRes.totalItems,
        effectiveItems: irtRes.effectiveItems,
      };
      if (irtRes.pedagogicalIncoherence) {
        urgencyAdjustment = Number(clamp(2.5 * trust, 0, 2.5).toFixed(2));
      }
    }
  } catch {
    irt = null;
  }

  let correlationRegime = null;
  const cats = safeArray(allCategories);
  const rows = safeArray(simuladoRows);
  if (cats.length >= 2 && rows.length >= 8) {
    try {
      const catNames = cats.map((c) => c?.name || c?.id).filter(Boolean);
      const rho = getAdaptiveInterSubjectCorrelation([], rows, catNames, INTER_SUBJECT_CORRELATION, globalMax, globalMin);
      if (Number.isFinite(rho)) {
        correlationRegime = {
          rho: Number(rho.toFixed(3)),
          regime: rho >= 0.55 ? 'coupled' : rho <= 0.15 ? 'decoupled' : 'moderate',
        };
      }
    } catch {
      correlationRegime = null;
    }
  }

  const normCatName = normalize(category?.name || '');
  void normCatName;

  return {
    gated: false,
    maturityStage,
    irt,
    correlationRegime,
    urgencyAdjustment,
  };
}
