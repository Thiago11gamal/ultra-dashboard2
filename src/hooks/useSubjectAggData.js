import { useMemo } from 'react';
import { toDateMs, getDateKey } from '../utils/dateHelper';
import { getSafeScore, getSyntheticTotal, resolveEffectiveCorrect, extractTopicsTotals } from '../utils/scoreHelper';
import { sanitizeWeightUnit } from '../utils/weightedSubjectScore';

const isStrictNum = (v) =>
  v !== null && v !== undefined && typeof v !== 'boolean' && String(v).trim() !== '' && Number.isFinite(Number(v));

/**
 * Filtra um histórico por janela de tempo ('30' | '60' | '90' | 'all').
 * Movido do EvolutionChart.jsx (LOTE-05).
 */
export function filterHistoryByTimeWindow(history, timeWindow, studyDay = null) {
  const days = Number.parseInt(timeWindow, 10);
  const safeHistory = Array.isArray(history) ? history : Object.values(history || {});
  const explicitDay = typeof studyDay === 'string' && /^\d{4}-\d{2}-\d{2}/.test(studyDay.trim())
    ? getDateKey(studyDay.trim())
    : null;
  const todayKey = explicitDay || getDateKey(new Date());

  const allDated = safeHistory.filter(Boolean).reduce((acc, h) => {
    if (h?.valid === false || h?.validated === false || h?.source === 'manual-error-notebook') return acc;
    const rawDate = h?.date || h?.createdAt;
    if (!rawDate) return acc;
    const key = getDateKey(rawDate);
    if (!key) return acc;
    acc.push({ h, key });
    return acc;
  }, []);

  const hasNonFuture = todayKey ? allDated.some((x) => x.key <= todayKey) : false;
  const validDated = hasNonFuture ? allDated.filter((x) => x.key <= todayKey) : allDated;
  const validEntries = validDated.map((x) => x.h);

  if (timeWindow === 'all' || !Number.isFinite(days) || days <= 0) {
    return validEntries;
  }
  const withMs = validDated
    .map(({ h, key }) => {
      const ms = toDateMs(key);
      return Number.isFinite(ms) ? { h, ms } : null;
    })
    .filter(Boolean);
  if (!withMs.length) return validEntries;
  const referenceMs = toDateMs(todayKey);
  const limit = referenceMs - days * 24 * 60 * 60 * 1000;
  return withMs.filter((x) => x.ms >= limit).map((x) => x.h);
}

/**
 * Agregação por disciplina (questões, acertos, tempo) para os gráficos de
 * barras, radar e agilidade. Extraído do EvolutionChart.jsx (LOTE-05).
 */
export function useSubjectAggData({
  categories,
  showOnlyFocus,
  focusCategory,
  timeWindow,
  maxScore,
  minScore,
  mcWeights = null,
  studyDay = null,
}) {
  const focusId = focusCategory?.id;
  return useMemo(() => {
    if (!Array.isArray(categories) || !categories.length) return [];
    const hasFocusId = focusId !== null && focusId !== undefined && String(focusId).trim() !== '';
    const getCatWeight = (cat) =>
      sanitizeWeightUnit(mcWeights?.[cat?.id] ?? mcWeights?.[cat?.name] ?? cat?.weight, 1);
    const hasPositiveWeight = categories.some((cat) => cat && getCatWeight(cat) > 0);

    return categories
      .filter((cat) => {
        if (!cat) return false;
        if (showOnlyFocus && hasFocusId) {
          return cat?.id != null && String(cat.id) === String(focusId);
        }
        if (hasPositiveWeight && getCatWeight(cat) <= 0) {
          return false;
        }
        return true;
      })
      .map((cat) => {
        const history = filterHistoryByTimeWindow(cat.simuladoStats?.history || [], timeWindow, studyDay)
          .filter((h) => h && h.materia !== 'Simulado Personalizado');

        const safeMin = isStrictNum(minScore) ? Number(minScore) : 0;
        const safeMax = Math.max(safeMin + 1, isStrictNum(maxScore) ? Number(maxScore) : 100);

        const catMax = isStrictNum(cat.maxScore) && Number(cat.maxScore) > 0 ? Number(cat.maxScore) : safeMax;
        const catMin = isStrictNum(cat.minScore) ? Math.min(catMax - 1e-6, Number(cat.minScore)) : Math.min(catMax - 1e-6, safeMin);
        const catRange = Math.max(1e-9, catMax - catMin);

        let realQ = 0;
        let realC = 0;
        let synthQ = 0;
        let synthC = 0;

        history.forEach((h) => {
          let tot = Math.max(0, Number(h.total ?? h.questoes ?? h.totalQuestoes ?? h.questions) || 0);
          let hasRawC = (h.correct !== undefined && h.correct !== null && String(h.correct).trim() !== '') ||
                        (h.acertos !== undefined && h.acertos !== null && String(h.acertos).trim() !== '') ||
                        (h.correctCount !== undefined && h.correctCount !== null && String(h.correctCount).trim() !== '');
          let rawC = Number(h.correct ?? h.acertos ?? h.correctCount);
          let score = getSafeScore(h, catMax, catMin);
          if (tot <= 0) {
            const topicFallback = extractTopicsTotals(h, catMax, catMin);
            if (topicFallback.total > 0) {
              tot = topicFallback.total;
              rawC = topicFallback.correct;
              hasRawC = true;
              if (!Number.isFinite(score) || score === catMin) {
                score = topicFallback.score;
              }
            } else if (!Number.isFinite(score) && topicFallback.hasTopicsScore) {
              score = topicFallback.score;
            }
          }
          if (!Number.isFinite(score)) return;

          const isSynth =
            h?.syntheticVolume === true ||
            h?.isSynthetic === true ||
            h?.type === 'percent-only' ||
            tot === 0;

          if (isSynth && tot === 0) {
            tot = getSyntheticTotal(catMax);
          }
          if (tot <= 0) return;

          let corr = 0;
          if (!isSynth) {
            corr = resolveEffectiveCorrect(h, score, tot, hasRawC && Number.isFinite(rawC), rawC, catMax, catMin);
          } else {
            const normalizedScore = Math.max(catMin, Math.min(catMax, score));
            const derived = ((normalizedScore - catMin) / catRange) * tot;
            corr = Math.max(0, Math.min(tot, Number.isFinite(derived) ? derived : 0));
          }

          if (isSynth) {
            synthQ += tot;
            synthC += corr;
          } else {
            realQ += tot;
            realC += corr;
          }
        });

        const totalQ = realQ > 0 ? realQ : synthQ;
        const totalCorrect = Math.round(realQ > 0 ? realC : synthC);

        const parsePosFinite = (v) => (isStrictNum(v) && Number(v) > 0 ? Number(v) : 0);
        const stats = history.reduce(
          (acc, h) => {
            const rootTs = parsePosFinite(h.timeSpent ?? h.durationSeconds);
            const explicitTimedQ = parsePosFinite(h.timedQuestoes);
            let topicsTs = 0;
            let topicsTimedQ = 0;
            let hasTopicWithTime = false;
            let allTimedTopicsHaveExplicitTq = true;
            const safeTopics = Array.isArray(h.topics) ? h.topics : Object.values(h.topics || {});
            if (safeTopics.length > 0) {
              for (const t of safeTopics) {
                if (!t || typeof t !== 'object') continue;
                const tTs = parsePosFinite(t.timeSpent ?? t.durationSeconds);
                const tExplicitQ = parsePosFinite(t.timedQuestoes);
                const tTot = tExplicitQ > 0
                  ? tExplicitQ
                  : parsePosFinite(t.total ?? t.questoes ?? t.totalQuestoes ?? t.questions);
                if (tTs > 0 && tTot > 0) {
                  topicsTs += tTs;
                  topicsTimedQ += tTot;
                  hasTopicWithTime = true;
                  if (tExplicitQ <= 0) allTimedTopicsHaveExplicitTq = false;
                }
              }
            }
            const rootAuthoritative = rootTs > 0 && explicitTimedQ > 0 && (
              (!allTimedTopicsHaveExplicitTq && topicsTimedQ > explicitTimedQ) ||
              (topicsTs < rootTs)
            );
            if (hasTopicWithTime && !rootAuthoritative) {
              return { ts: acc.ts + topicsTs, tq: acc.tq + topicsTimedQ };
            }
            let rootTot = explicitTimedQ > 0
              ? explicitTimedQ
              : parsePosFinite(h.total ?? h.questoes ?? h.totalQuestoes ?? h.questions);
            if (rootTot <= 0 && h.topics != null) {
              const tf = extractTopicsTotals(h, catMax, catMin);
              if (tf.total > 0) rootTot = tf.total;
            }
            if (rootTs > 0 && rootTot > 0) return { ts: acc.ts + rootTs, tq: acc.tq + rootTot };
            if (rootTs > 0 && (isStrictNum(h.score) || isStrictNum(h.scorePoints) || isStrictNum(h.scorePct))) {
              return { ts: acc.ts + rootTs, tq: acc.tq + getSyntheticTotal(catMax) };
            }
            return acc;
          },
          { ts: 0, tq: 0 }
        );

        const combinedQ = realQ + synthQ;
        const accuracyPct = combinedQ > 0 ? ((realC + synthC) / combinedQ) * 100 : null;
        const avgTimePerQuestion = stats.tq > 0 && stats.ts > 0 ? stats.ts / stats.tq : null;

        const safeName = String(cat.name || 'Sem nome');
        const shortName = safeName.length > 30 ? safeName.substring(0, 28) + '…' : safeName;
        return {
          name: shortName,
          fullName: safeName,
          questoes: totalQ,
          realQuestoes: realQ,
          realAcertos: Math.round(realC),
          realAcertosExact: realC,
          syntheticQuestoes: synthQ,
          syntheticAcertos: Math.round(synthC),
          syntheticAcertosExact: synthC,
          timedQuestoes: stats.tq,
          acertos: totalCorrect,
          timeSpent: stats.ts,
          avgTimePerQuestion,
          accuracyPct,
          color: cat.color,
          id: cat.id
        };
      })
      .filter((d) => d.questoes > 0)
      .sort((a, b) => b.questoes - a.questoes);
  }, [categories, showOnlyFocus, focusId, maxScore, minScore, timeWindow, mcWeights, studyDay]);
}
