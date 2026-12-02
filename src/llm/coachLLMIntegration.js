/**
 * coachLLMIntegration.js
 *
 * Lote 6 — Integração opcional do mini-LLM com funções síncronas do Coach.
 *
 * Como o Coach principal é síncrono, esta camada cria wrappers assíncronos.
 */
import { getSuggestedFocus } from '../utils/coachLogic.js';
import { enhanceCoachResultWithLLM } from './explanationAgent.js';

/**
 * Wrapper assíncrono de getSuggestedFocus com explicação LLM.
 *
 * FIX: try/catch no motor síncrono (evita unhandled rejection) e
 * degradação graciosa se o LLM falhar (retorna focus sem enhancement).
 */
export async function getSuggestedFocusWithLLM(
  categories,
  simulados,
  studyLogs = [],
  options = {}
) {
  // FIX: getSuggestedFocus é síncrono e pode lançar — proteger
  let focus = null;
  try {
    focus = getSuggestedFocus(categories, simulados, studyLogs, options);
  } catch (err) {
    console.warn('[CoachLLM] getSuggestedFocus failed:', err);
    return null;
  }

  if (!focus) return null;

  // FIX: só enhance se urgency for um objeto válido
  if (!focus.urgency || typeof focus.urgency !== 'object') return focus;

  try {
    const rawExtraContext =
      options?.context && typeof options.context === 'object' ? options.context : {};
    const definedExtraContext = Object.fromEntries(
      Object.entries(rawExtraContext).filter(([, val]) => val !== undefined)
    );
    const globalMax = Number.isFinite(Number(options.maxScore)) && Number(options.maxScore) > 0 ? Number(options.maxScore) : 100;
    const globalMin = Number.isFinite(Number(options.minScore)) ? Number(options.minScore) : 0;
    const resolvedMaxScore =
      Number.isFinite(Number(focus.maxScore)) && Number(focus.maxScore) > 0
        ? Number(focus.maxScore)
        : globalMax;
    const resolvedMinScore =
      focus.minScore !== null &&
      focus.minScore !== undefined &&
      focus.minScore !== '' &&
      Number.isFinite(Number(focus.minScore))
        ? Number(focus.minScore)
        : globalMin;
    const rawMinCutoff = Number(focus.minCutoff);
    const hasPositiveCutoff =
      focus.minCutoff !== null &&
      focus.minCutoff !== undefined &&
      focus.minCutoff !== '' &&
      typeof focus.minCutoff !== 'boolean' &&
      Number.isFinite(rawMinCutoff) &&
      rawMinCutoff > resolvedMinScore;
    const mcTarget = focus?.urgency?.details?.monteCarlo?.effectiveMCTarget;
    const rescaledGlobalTarget =
      Number.isFinite(Number(options.targetScore)) && globalMax > globalMin
        ? resolvedMinScore +
          ((Number(options.targetScore) - globalMin) / (globalMax - globalMin)) *
            Math.max(1e-6, resolvedMaxScore - resolvedMinScore)
        : options.targetScore;
    const resolvedTargetScore = Number.isFinite(Number(mcTarget))
      ? Number(mcTarget)
      : (hasPositiveCutoff ? rawMinCutoff : rescaledGlobalTarget);

    const enhancedUrgency = await enhanceCoachResultWithLLM(focus.urgency, {
      ...options,
      context: {
        categoryName: focus.name || focus.categoryName || null,
        maxScore: resolvedMaxScore,
        minScore: resolvedMinScore,
        targetScore: resolvedTargetScore,
        ...definedExtraContext,
      },
    });

    // FIX: se o enhancement retornar algo inválido, mantém o original
    if (!enhancedUrgency || typeof enhancedUrgency !== 'object') {
      return focus;
    }

    return {
      ...focus,
      urgency: {
        ...focus.urgency,
        ...enhancedUrgency,
        details: enhancedUrgency.details ?? focus.urgency.details,
      },
    };
  } catch (err) {
    // FIX: LLM é opcional — nunca quebrar o Coach por causa dele
    console.warn('[CoachLLM] enhanceCoachResultWithLLM failed:', err);
    return focus;
  }
}

/**
 * Wrapper simples para explicar qualquer resultado do calculateUrgency.
 *
 * FIX: valida input e degrada graciosamente (retorna o input se falhar).
 */
export async function explainUrgencyResult(urgencyResult, options = {}) {
  if (!urgencyResult || typeof urgencyResult !== 'object') {
    return urgencyResult ?? null;
  }
  try {
    const enhanced = await enhanceCoachResultWithLLM(urgencyResult, options);
    return enhanced && typeof enhanced === 'object' ? enhanced : urgencyResult;
  } catch (err) {
    console.warn('[CoachLLM] explainUrgencyResult failed:', err);
    return urgencyResult;
  }
}

export default {
  getSuggestedFocusWithLLM,
  explainUrgencyResult,
};

