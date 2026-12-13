import { safeClone } from '../utils/safeClone.js';
import { sanitizeWeightUnit } from '../utils/weightedSubjectScore.js';
import { trimForecastHistory } from '../utils/forecastHistory.js';
import { INITIAL_DATA } from '../data/initialData.js';
import { generateId } from '../utils/idGenerator.js';
import { normalize, aliases, isSubjectMatch } from '../utils/normalization.js';
import { getDateKey, toDateMs } from '../utils/dateHelper.js';
import { getStudyRecordMinutes, studyEntries } from '../utils/studyRecords.js';
import { computeCategorySimuladoStats, getSimuladoRowTotal, isRealSimuladoRow, reconcileContestCategoriesHistory, summarizeExamRows } from '../utils/simuladoReconciler.js';
import { createRecoveredDireito, needsDireitoRecovery } from '../data/legacyDireito.js';
import { getSyntheticTotal, getSafeScore, toFiniteNumber, resolveCategoryScoreDomain, resolveExamScoreDomain } from '../utils/scoreHelper.js';
import { computeEffectiveScoreRatio } from '../utils/measurement.js';
import { normalizeHexColor, normalizePriority } from '../utils/colorHelper.js';

export const DEFAULT_TARGET_SCORE = 75; // Unificando como 75 (meio termo entre 70 e 80)

/**
 * Validação Ultra-Resiliente (Sem Zod)
 * Garante que o app sempre tenha uma estrutura válida, mesmo com dados corrompidos.
 */

/**
 * REPAIR ENGINE: Rebuilds category history from raw simulation logs
 * if discrepancies are detected. This is a SILENT repair that happens
 * during each state update from Firebase or LocalStorage.
 */
const extractRowDate = (r) => {
  if (!r) return null;

  if (r.date && typeof r.date === 'object' && Number.isFinite(Number(r.date._seconds))) {
    return new Date(Number(r.date._seconds) * 1000);
  }

  if (r.createdAt && typeof r.createdAt === 'object' && Number.isFinite(Number(r.createdAt._seconds))) {
    return new Date(Number(r.createdAt._seconds) * 1000);
  }

  return r.date || r.createdAt || null;
};

const hasReportedScore = row => [row.scorePoints, row.scorePct, row.score, row.value]
  .some(value => Number.isFinite(toFiniteNumber(value, NaN)));

/**
 * Normalizes a single history entry into [catMin, catMax] points while resolving
 * question/correct field aliases, topic fallbacks, and percentage scores safely.
 */
const normalizeHistoryEntry = (h, catMax = 100, catMin = 0, options = {}) => {
  const safeMin = Number.isFinite(Number(catMin)) ? Number(catMin) : 0;
  const safeMax = Math.max(safeMin + 1e-9, Number(catMax) || 100);
  const scoreRange = Math.max(1e-9, safeMax - safeMin);

  let total = getSimuladoRowTotal(h);
  const rawCorrect = toFiniteNumber(h.correct ?? h.acertos ?? h.correctCount, NaN);
  let correct = Number.isFinite(rawCorrect) ? Math.max(0, Math.min(total, Math.trunc(rawCorrect))) : undefined;
  const penalty = Math.max(0, toFiniteNumber(h.penaltyPerWrong, toFiniteNumber(options.penaltyPerWrong)));
  let rawBlanks = Math.max(0, toFiniteNumber(h.blanks));
  let resolvedScore = hasReportedScore(h)
    ? getSafeScore({ ...h, topics: undefined, penaltyPerWrong: penalty }, safeMax, safeMin)
    : NaN;
  const usedPctInput = Boolean(
    h.isPercentage === true ||
    h.unit === 'pct' ||
    h.unit === 'percentage' ||
    h.scoreUnit === 'pct'
  );

  if (total === 0 && h.topics != null) {
    const topics = Object.values(h.topics).filter(isRealSimuladoRow);
    const summary = summarizeExamRows(topics, safeMax, safeMin, penalty);
    if (summary) {
      total = summary.total ?? 0;
      correct = summary.correct;
      rawBlanks = summary.blanks ?? rawBlanks;
      if (!Number.isFinite(resolvedScore) || (resolvedScore === safeMin && h.scorePoints == null && h.scorePct == null)) {
        resolvedScore = summary.score;
      }
    }
  }

  if (!Number.isFinite(resolvedScore) && total > 0 && correct != null) {
    const eff = computeEffectiveScoreRatio(correct, total, {
      blanks: rawBlanks, penaltyPerWrong: penalty, minScore: safeMin, maxScore: safeMax,
    });
    resolvedScore = safeMin + eff.ratio * scoreRange;
  }
  const hasValidScore = Number.isFinite(resolvedScore);
  const clampedScore = hasValidScore ? Math.min(safeMax, Math.max(safeMin, resolvedScore)) : safeMin;
  const ratio = Math.max(0, Math.min(1, (clampedScore - safeMin) / scoreRange));

  let syntheticVolume = Boolean(h.syntheticVolume || h.isSynthetic || h.type === 'percent-only');
  if (total === 0 && hasValidScore && options.allowSynthetic !== false) {
    total = getSyntheticTotal(safeMax);
    correct = Math.round(ratio * total);
    syntheticVolume = true;
  }
  const blanks = Math.min(Math.max(0, total - (correct ?? 0)), rawBlanks);

  const normalizedScore = Number(clampedScore.toFixed(2));
  const out = {
    ...h,
    score: normalizedScore,
    total,
    correct,
    blanks,
    syntheticVolume,
  };

  if (correct == null) {
    delete out.correct;
    delete out.netPoints;
  }
  if (h.sourceMinScore != null || h.sourceMaxScore != null || h.minScore != null || h.maxScore != null) {
    out.sourceMinScore = safeMin;
    out.sourceMaxScore = safeMax;
  }
  if (options.preserveDate !== true) {
    out.date = h.date || h.createdAt;
  }
  if (usedPctInput) {
    out.isPercentage = false;
    if (h.unit === 'pct' || h.unit === 'percentage') out.unit = 'points';
    if (h.scoreUnit === 'pct') out.scoreUnit = 'points';
  }
  if (h.scorePoints != null) {
    out.scorePoints = normalizedScore;
  }
  if (h.scorePct != null) {
    out.scorePct = Number((ratio * 100).toFixed(2));
  }
  return out;
};

// ✅ FIX 2 & BUG-01: Reconciliação do Histórico das Categorias com base nos Registros Brutos dos Simulados
export const repairContestHistory = (rawData, maxScore = 100, minScore = 0) => {
  if (!rawData || typeof rawData !== 'object') return rawData;

  if (Array.isArray(rawData)) {
    const safeMin = Number.isFinite(Number(minScore)) ? Number(minScore) : 0;
    const safeMax = Math.max(safeMin + 1e-9, Number(maxScore) || 100);
    return rawData.map(r => {
      if (!r || typeof r !== 'object') return r;
      return normalizeHistoryEntry(r, safeMax, safeMin, { preserveDate: true });
    });
  }

  const data = safeClone(rawData);
  const rows = Array.isArray(data.simuladoRows)
    ? data.simuladoRows
    : (data.simuladoRows && typeof data.simuladoRows === 'object' ? Object.values(data.simuladoRows) : []);
  if (rows.length === 0 || !data.categories) return data;
  let hasRepaired = false;

  const categoriesArray = Array.isArray(data.categories) ? data.categories : Object.values(data.categories || {});
  const domain = resolveExamScoreDomain(categoriesArray, data.maxScore ?? data.settings?.maxScore, data.minScore ?? data.settings?.minScore);
  categoriesArray.forEach(cat => {
    if (!cat || typeof cat !== 'object') return;
    const catNorm = normalize(cat.name);
    const catAliases = aliases[catNorm] || [];

    const myRows = rows.filter(r => {
      if (!r || r.valid === false || r.validated === false || r.source === 'manual-error-notebook') return false;
      if (r.categoryId != null && r.categoryId !== '' && cat.id != null) return String(r.categoryId) === String(cat.id);

      const rawSub = r.subject || r.categoryName || r.materia || r.disciplina || '';
      const subNorm = normalize(rawSub);
      if (!subNorm) return false;

      return subNorm === catNorm ||
        catAliases.some(a => normalize(a) === subNorm) ||
        isSubjectMatch(rawSub, cat.name);
    });

    if (myRows.length === 0) return;

    const currentHistory = Object.values(cat.simuladoStats?.history || {});
    const { maxScore, minScore } = resolveCategoryScoreDomain(cat, domain.maxScore, domain.minScore);

    const currentUniqueDays = new Set(
      currentHistory
        .map(h => getDateKey(h?.date || h?.createdAt))
        .filter(Boolean)
    ).size;

    const hasCorruptedHistory = currentHistory.some(h =>
      !h ||
      typeof h !== 'object' ||
      (!h.date && !h.createdAt) ||
      (h.total === undefined && h.questoes === undefined && h.totalQuestoes === undefined && h.questions === undefined &&
       h.score === undefined && h.correct === undefined && h.scorePoints === undefined && h.scorePct === undefined &&
       h.topics === undefined) ||
      (h.score !== undefined && h.score !== null && Number.isNaN(Number(h.score))) ||
      (h.scorePoints !== undefined && h.scorePoints !== null && Number.isNaN(Number(h.scorePoints))) ||
      (h.total !== undefined && h.total !== null && Number.isNaN(Number(h.total)))
    );

    // C-10 FIX: dateCompressionBug pode ser falso positivo quando
    // simuladoRows tem datas duplicadas legítimas (2 simulados no mesmo dia).
    // Adicionar verificação de que as datas nos logs são realmente distintas.
    const uniqueLogDates = new Set(
      myRows.map(r => getDateKey(extractRowDate(r))).filter(Boolean)
    );
    const realDateCompression = uniqueLogDates.size > 1 && currentUniqueDays <= 1 && currentHistory.length > 0;

    if (
      hasCorruptedHistory ||
      realDateCompression ||
      currentHistory.length === 0
    ) {
      hasRepaired = true;

      const contestPenalty = Math.max(0, Number(rawData?.penaltyPerWrong) || 0);
      const unallocatedTimes = new Map();
      const preparedRows = myRows.flatMap(r => {
        const date = getDateKey(extractRowDate(r));
        if (!date) return [];
        const row = {
          ...r, date, topic: r.topic || r.assunto || r.topicName || 'Geral',
          penaltyPerWrong: Math.max(0, toFiniteNumber(r.penaltyPerWrong, contestPenalty)),
        };
        if (!Number.isFinite(getSafeScore(row, maxScore, minScore))) return [];
        if (getSimuladoRowTotal(row) === 0 && row.topics != null) {
          // Um registro sem cabeçalho deve conservar as regras e os nomes de cada assunto.
          if (!hasReportedScore(row)) {
            const topics = Object.values(row.topics).filter(t =>
              isRealSimuladoRow(t) && Number.isFinite(getSafeScore(t, maxScore, minScore))
            );
            if (topics.length && Number(row.timeSpent) > 0 && !topics.some(t => Number(t.timeSpent) > 0)) {
              const timing = unallocatedTimes.get(date) ?? { timeSpent: 0, timedQuestoes: 0 };
              timing.timeSpent += Number(row.timeSpent);
              timing.timedQuestoes += Number(row.timedQuestoes) > 0 ? Number(row.timedQuestoes)
                : topics.reduce((sum, t) => sum + getSimuladoRowTotal(t), 0);
              unallocatedTimes.set(date, timing);
            }
            return topics.map(t => ({
              ...t, date, categoryId: row.categoryId, subject: row.subject || cat.name,
              topic: t.name || t.topic || t.assunto || row.topic,
              batchId: t.batchId ?? row.batchId,
              penaltyPerWrong: Math.max(0, toFiniteNumber(t.penaltyPerWrong, row.penaltyPerWrong)),
              difficulty: t.difficulty ?? row.difficulty,
            }));
          }
          const normalized = normalizeHistoryEntry(row, maxScore, minScore, { allowSynthetic: false });
          return [{ ...normalized, scorePoints: normalized.score }];
        }
        return [row];
      });
      const [rebuilt] = reconcileContestCategoriesHistory(
        [{ id: cat.id, name: cat.name, minScore, maxScore }],
        preparedRows, maxScore, minScore, { penaltyPerWrong: contestPenalty }
      );
      const rebuiltHistory = (rebuilt.simuladoStats?.history || []).map(entry => {
        const normalized = normalizeHistoryEntry(entry, maxScore, minScore);
        const timing = unallocatedTimes.get(entry.date);
        if (timing) {
          normalized.timeSpent = (normalized.timeSpent || 0) + timing.timeSpent;
          normalized.timedQuestoes = (normalized.timedQuestoes || 0) + timing.timedQuestoes;
        }
        return normalized;
      });

      if (rebuiltHistory.length >= currentHistory.length || currentHistory.length === 0) {
        cat.simuladoStats = computeCategorySimuladoStats(
          cat,
          rebuiltHistory,
          maxScore,
          minScore
        );
      } else {
        console.warn(`[Repair] Reconstrução produziria menos dados (${rebuiltHistory.length} < ${currentHistory.length}). Mantendo original.`);
      }
    }
  });

  if (hasRepaired && (!data.lastUpdated || isNaN(new Date(data.lastUpdated).getTime()))) {
    data.lastUpdated = new Date().toISOString();
  }

  return data;
};

const toSafeObjArray = (val) => {
  if (Array.isArray(val)) return val;
  if (val && typeof val === 'object') return Object.values(val);
  return [];
};

export const sanitizeContest = (data, contestId = '') => {
  if (!data || typeof data !== 'object') return safeClone(INITIAL_DATA);

  const hasSimRows = Array.isArray(data.simuladoRows)
    ? data.simuladoRows.length > 0
    : Boolean(data.simuladoRows && typeof data.simuladoRows === 'object' && Object.keys(data.simuladoRows).length > 0);
  let source = hasSimRows
    ? repairContestHistory(data)
    : data;

  if (needsDireitoRecovery(contestId, source)) {
    const recovered = createRecoveredDireito();
    source = {
      ...source,
      contestName: 'Direito',
      user: { ...recovered.user, ...(source.user || {}) },
      categories: recovered.categories
    };
  }

  const { minScore: contestMin, maxScore: contestMax } = resolveExamScoreDomain(
    source.categories, source.maxScore ?? source.settings?.maxScore, source.minScore ?? source.settings?.minScore
  );
  const scaleDefaultTarget = (contestMin === 0 && contestMax === 100)
    ? DEFAULT_TARGET_SCORE
    : Math.round(contestMin + 0.75 * (contestMax - contestMin));

  // FORTRESS-01: Defensive initialization for all top-level keys
  return {
    user: {
      ...(source.user && typeof source.user === 'object' ? source.user : {}),
      name: source.user?.name || "Estudante",
      avatar: source.user?.avatar || "👤",
      startDate: source.user?.startDate || getDateKey(new Date()),
      goalDate: source.user?.goalDate || null,
      targetScore: (source.user?.targetScore != null && source.user?.targetScore !== '' && typeof source.user?.targetScore !== 'boolean' && Number.isFinite(Number(source.user.targetScore)))
        ? Number(source.user.targetScore)
        : scaleDefaultTarget,
      xp: Number.isFinite(Number(source.user?.xp)) ? Math.max(0, Number(source.user.xp)) : 0,
      level: Number.isFinite(Number(source.user?.level)) ? Math.max(1, Math.floor(Number(source.user.level))) : 1,
      achievements: (Array.isArray(source.user?.achievements) ? source.user.achievements : [])
        .map(a => typeof a === 'string' ? a : a?.id)
        .filter(Boolean),
      studiedEarly: Boolean(source.user?.studiedEarly),
      studiedLate: Boolean(source.user?.studiedLate),
      targetProbability: (source.user?.targetProbability != null && Number.isFinite(Number(source.user.targetProbability)))
        ? Math.max(0, Math.min(100, Number(source.user.targetProbability)))
        : 70
      },
    ...(source.maxScore !== undefined && source.maxScore !== null && Number.isFinite(Number(source.maxScore))
      ? { maxScore: Number(source.maxScore) }
      : {}),
    ...(source.minScore !== undefined && source.minScore !== null && Number.isFinite(Number(source.minScore))
      ? { minScore: Number(source.minScore) }
      : {}),
    ...(source.examDurationMinutes !== undefined && source.examDurationMinutes !== null && Number.isFinite(Number(source.examDurationMinutes)) && Number(source.examDurationMinutes) > 0
      ? { examDurationMinutes: Number(source.examDurationMinutes) }
      : {}),
    ...(source.examTotalQuestions !== undefined && source.examTotalQuestions !== null && Number.isFinite(Number(source.examTotalQuestions)) && Number(source.examTotalQuestions) > 0
      ? { examTotalQuestions: Math.round(Number(source.examTotalQuestions)) }
      : {}),
    ...(typeof source.examBoard === 'string' && source.examBoard.trim()
      ? { examBoard: source.examBoard.trim().slice(0, 40) }
      : {}),
    ...(source.penaltyPerWrong !== undefined && source.penaltyPerWrong !== null && Number.isFinite(Number(source.penaltyPerWrong)) && Number(source.penaltyPerWrong) >= 0
      ? { penaltyPerWrong: Math.min(2, Number(source.penaltyPerWrong)) }
      : {}),
    ...(source.examGroupCutoffs && typeof source.examGroupCutoffs === 'object' && !Array.isArray(source.examGroupCutoffs)
      ? { examGroupCutoffs: source.examGroupCutoffs }
      : {}),
    ...(source.coachFeatureFlags && typeof source.coachFeatureFlags === 'object' && !Array.isArray(source.coachFeatureFlags)
      ? {
          coachFeatureFlags: Object.fromEntries(
            Object.entries(source.coachFeatureFlags).filter(([k, v]) => typeof k === 'string' && typeof v === 'boolean')
          )
        }
      : {}),
    ...(source.coachManualFlagOverrides && typeof source.coachManualFlagOverrides === 'object' && !Array.isArray(source.coachManualFlagOverrides)
      ? {
          coachManualFlagOverrides: Object.fromEntries(
            Object.entries(source.coachManualFlagOverrides).filter(([k, v]) => typeof k === 'string' && typeof v === 'boolean')
          )
        }
      : {}),
    coachPlan: Array.isArray(source.coachPlan)
      ? source.coachPlan
      : (typeof source.coachPlan === 'object' && source.coachPlan !== null)
        ? Object.values(source.coachPlan)
        : [],
    calibrationMetrics: (source.calibrationMetrics && typeof source.calibrationMetrics === 'object' && !Array.isArray(source.calibrationMetrics)) ? source.calibrationMetrics : {},
    calibrationHistoryByCategory: (source.calibrationHistoryByCategory && typeof source.calibrationHistoryByCategory === 'object' && !Array.isArray(source.calibrationHistoryByCategory))
      ? Object.fromEntries(
          Object.entries(source.calibrationHistoryByCategory).map(([catKey, hist]) => [
            catKey,
            Array.isArray(hist) ? hist.filter(e => e && typeof e === 'object').slice(-100) : []
          ])
        )
      : {},
    calibrationOps: (source.calibrationOps && typeof source.calibrationOps === 'object' && !Array.isArray(source.calibrationOps)) ? source.calibrationOps : {},
    calibrationAuditLog: toSafeObjArray(source.calibrationAuditLog)
      .filter(e => e && typeof e === 'object')
      .slice(-150),
    coachScore: (source.coachScore !== null && source.coachScore !== undefined && (
      (typeof source.coachScore === 'object' && !Array.isArray(source.coachScore)) ||
      (typeof source.coachScore === 'number' && Number.isFinite(source.coachScore))
    )) ? source.coachScore : null,
    coachPlanner: (source.coachPlanner && typeof source.coachPlanner === 'object')
      ? source.coachPlanner
      : { mon: [], tue: [], wed: [], thu: [], fri: [], sat: [], sun: [] },
    categories: (Array.isArray(source.categories) ? source.categories : Object.values(source.categories || {})).filter(cat => cat && typeof cat === 'object').map(cat => {
      const { minScore: catMin, maxScore: catMax, range: scoreRange } = resolveCategoryScoreDomain(cat, contestMax, contestMin);

      const rawTasks = (Array.isArray(cat.tasks) ? cat.tasks : Object.values(cat.tasks || {})).filter(t => t && typeof t === 'object').map(t => ({
        id: t.id === 0 ? '0' : t.id || generateId('task'),
        text: t.text || t.title || t.topic || "Nova Tarefa",
        title: t.title || t.text || t.topic || "Nova Tarefa",
        ...(t.topic ? { topic: String(t.topic) } : {}),
        ...(t.topicName ? { topicName: String(t.topicName) } : {}),
        completed: Boolean(t.completed),
        completedAt: t.completedAt || null,
        lastStudiedAt: t.lastStudiedAt || null,
        ...(t.createdAt ? { createdAt: t.createdAt } : {}),
        ...(t.updatedAt ? { updatedAt: t.updatedAt } : {}),
        ...(t.lastUpdated ? { lastUpdated: t.lastUpdated } : {}),
        priority: normalizePriority(t.priority || "medium"),
        ...(t.notes ? { notes: String(t.notes) } : {}),
        ...(t.awardedXP != null && Number.isFinite(Number(t.awardedXP)) ? { awardedXP: Number(t.awardedXP) } : {}),
        ...(t.status ? { status: t.status } : {})
      })).filter(t => t.id && (t.text || t.title));

      const seenTaskNames = new Set();
      const dedupedTasks = rawTasks.filter(t => {
        const normName = normalize(t.text || t.title || '');
        if (seenTaskNames.has(normName)) return false;
        seenTaskNames.add(normName);
        return true;
      });

      // Deep sanitize simulado history and reconcile stats
      const rawHistory = (Array.isArray(cat.simuladoStats?.history)
        ? cat.simuladoStats.history
        : Object.values(cat.simuladoStats?.history || {}))
        .filter(h => h && typeof h === 'object' && (h.date || h.createdAt));

      const cleanHistory = rawHistory
        .map(h => normalizeHistoryEntry(h, catMax, catMin, { penaltyPerWrong: source.penaltyPerWrong }))
        .sort((a, b) => {
          const da = toDateMs(a.date || a.createdAt);
          const db = toDateMs(b.date || b.createdAt);
          return (Number.isFinite(da) ? da : 0) - (Number.isFinite(db) ? db : 0);
        });

      let average = Number(cat.simuladoStats?.average);
      const reconciledStats = cleanHistory.length > 0
        ? computeCategorySimuladoStats(
            { ...cat, minScore: catMin, maxScore: catMax },
            cleanHistory,
            catMax,
            catMin
          )
        : null;

      if (reconciledStats) {
        average = reconciledStats.averagePerExam;
      } else if (
        !Number.isFinite(average) ||
        average < catMin ||
        average > catMax
      ) {
        average = Number.isFinite(average)
          ? Math.min(catMax, Math.max(catMin, average))
          : catMin;
      }

      let lastAttempt = Number(cat.simuladoStats?.lastAttempt);
      if (reconciledStats) {
        lastAttempt = reconciledStats.lastAttempt;
      } else if (
        !Number.isFinite(lastAttempt) ||
        lastAttempt < catMin ||
        lastAttempt > catMax
      ) {
        lastAttempt = Number.isFinite(lastAttempt)
          ? Math.min(catMax, Math.max(catMin, lastAttempt))
          : catMin;
      }

      let level = reconciledStats?.level || cat.simuladoStats?.level;
      if (!level) {
        level = average >= (catMin + 0.7 * scoreRange)
          ? 'ALTO'
          : average >= (catMin + 0.4 * scoreRange)
            ? 'MÉDIO'
            : 'BAIXO';
      }
      const trend = reconciledStats?.trend || cat.simuladoStats?.trend || 'stable';

      const hasExplicitMinCutoff = cat.minCutoff !== undefined &&
        cat.minCutoff !== null &&
        cat.minCutoff !== '' &&
        typeof cat.minCutoff !== 'boolean' &&
        Number.isFinite(Number(cat.minCutoff));

      return {
        id: cat.id === 0 ? '0' : cat.id || generateId('cat'),
        name: cat.name || "Sem Nome",
        color: normalizeHexColor(cat.color, "#3b82f6"),
        icon: cat.icon || "📚",
        tasks: dedupedTasks,
        weight: sanitizeWeightUnit(cat.weight, 10),
        maxScore: catMax,
        minScore: catMin,
        minCutoff: hasExplicitMinCutoff ? Math.max(catMin, Math.min(catMax, Number(cat.minCutoff))) : null,
        ...(typeof cat.examGroup === 'string' && cat.examGroup.trim() ? { examGroup: cat.examGroup.trim().slice(0, 40) } : {}),
        level: Number(cat.level) || 0,
        totalMinutes: Number(cat.totalMinutes) || 0,
        lastStudiedAt: cat.lastStudiedAt || null,
        ...(cat.createdAt ? { createdAt: cat.createdAt } : {}),
        ...(cat.updatedAt ? { updatedAt: cat.updatedAt } : {}),
        ...(cat.lastUpdated ? { lastUpdated: cat.lastUpdated } : {}),
        ...(cat.flashcardReviews != null && Number.isFinite(Number(cat.flashcardReviews)) ? { flashcardReviews: Math.max(0, Number(cat.flashcardReviews)) } : {}),
        ...(cat.lastFlashcardReview ? { lastFlashcardReview: cat.lastFlashcardReview } : {}),
        ...(cat.flashcardCorrect != null && Number.isFinite(Number(cat.flashcardCorrect)) ? { flashcardCorrect: Math.max(0, Number(cat.flashcardCorrect)) } : {}),
        ...(Array.isArray(cat.deletedTaskIds) && cat.deletedTaskIds.length > 0 ? { deletedTaskIds: cat.deletedTaskIds.slice(-100) } : {}),
        ...(cat.knowledgeGraph && typeof cat.knowledgeGraph === 'object' ? { knowledgeGraph: cat.knowledgeGraph } : {}),
        ...(cat.prerequisites && typeof cat.prerequisites === 'object' ? { prerequisites: cat.prerequisites } : {}),
        ...(Array.isArray(cat.graphEdges) ? { graphEdges: cat.graphEdges } : {}),
        ...(cat.bayesianStats && typeof cat.bayesianStats === 'object' ? { bayesianStats: cat.bayesianStats } : {}),
        simuladoStats: {
          history: cleanHistory,
          average,
          ...(reconciledStats
            ? {
                averagePerExam: reconciledStats.averagePerExam,
                averagePerQuestion: reconciledStats.averagePerQuestion
              }
            : {}),
          lastAttempt,
          trend,
          level: String(level).toUpperCase() === 'MEDIO' ? 'MÉDIO' : String(level).toUpperCase()
        }
      };
    }),
    simuladoRows: (Array.isArray(source.simuladoRows) ? source.simuladoRows : Object.values(source.simuladoRows || {})).filter(r => r && r.id),
    ...(Array.isArray(source.deletedSimuladoRowIds) ? { deletedSimuladoRowIds: source.deletedSimuladoRowIds.slice(-2000) } : {}),
    ...(Array.isArray(source.deletedSimuladoIds) ? { deletedSimuladoIds: source.deletedSimuladoIds.slice(-2000) } : {}),
    simulados: (Array.isArray(source.simulados) ? source.simulados : Object.values(source.simulados || {})).filter(s => s && s.id),
    studyLogs: studyEntries(source.studyLogs)
      .filter(l => l && typeof l === 'object')
      .map(l => ({
        ...l,
        id: l.id == null || l.id === '' ? generateId('log') : String(l.id),
        minutes: getStudyRecordMinutes(l),
        date: l.date || l.startTime || l.timestamp || l.createdAt || l.lastUpdated || null
      })),
    studySessions: studyEntries(source.studySessions)
      .filter(s => s && typeof s === 'object')
      .map(s => ({
        ...s,
        id: s.id == null || s.id === '' ? generateId('session') : String(s.id),
        ...(s.logReferenceId != null ? { logReferenceId: String(s.logReferenceId) } : {}),
        duration: getStudyRecordMinutes(s),
        startTime: s.startTime || s.timestamp || s.date || s.createdAt || s.lastUpdated || null
      })),
    notes: typeof source.notes === 'string' ? source.notes : "",
    // NEW TOOLS
    flashcardDecks: toSafeObjArray(source.flashcardDecks).filter(d => d && typeof d === 'object'),
    agenda: toSafeObjArray(source.agenda).filter(ev => ev && typeof ev === 'object'),
    studyNotes: toSafeObjArray(source.studyNotes).filter(n => n && typeof n === 'object'),
    ...(Array.isArray(source.deletedStudyLogIds) && source.deletedStudyLogIds.length > 0
      ? { deletedStudyLogIds: source.deletedStudyLogIds.slice(-1000) }
      : {}),
    ...(Array.isArray(source.deletedStudySessionIds) && source.deletedStudySessionIds.length > 0
      ? { deletedStudySessionIds: source.deletedStudySessionIds.slice(-1000) }
      : {}),
    ...(Array.isArray(source.deletedFlashcardDeckIds) && source.deletedFlashcardDeckIds.length > 0
      ? { deletedFlashcardDeckIds: source.deletedFlashcardDeckIds.slice(-100) }
      : {}),
    ...(Array.isArray(source.deletedAgendaIds) && source.deletedAgendaIds.length > 0
      ? { deletedAgendaIds: source.deletedAgendaIds.slice(-100) }
      : {}),
    ...(Array.isArray(source.deletedStudyNoteIds) && source.deletedStudyNoteIds.length > 0
      ? { deletedStudyNoteIds: source.deletedStudyNoteIds.slice(-100) }
      : {}),
    // Math / Calibration history (lightweight for continuous calibration)
    calibrationEvents: trimForecastHistory(toSafeObjArray(source.calibrationEvents).filter(e => e && typeof e === 'object')),
    settings: {
      ...(source.settings && typeof source.settings === 'object' && !Array.isArray(source.settings) ? source.settings : {}),
      darkMode: source.settings?.darkMode ?? true,
      soundEnabled: source.settings?.soundEnabled ?? true,
      pomodoroWork: Number(source.settings?.pomodoroWork) || 25,
      pomodoroBreak: Number(source.settings?.pomodoroBreak) || 5,
      pomodoroLongBreak: Number(source.settings?.pomodoroLongBreak) || 15,
      longBreakAfter: Number(source.settings?.longBreakAfter) || 4,
      sessions: Number(source.settings?.sessions) || 0,
      completedCycles: Number(source.settings?.completedCycles) || 0,
      adaptiveCalibrationEnabled: source.settings?.adaptiveCalibrationEnabled ?? true,
    },
    mcWeights: (source.mcWeights && typeof source.mcWeights === 'object') ? source.mcWeights : {},
    ...(typeof source.mcEqualWeights === 'boolean' ? { mcEqualWeights: source.mcEqualWeights } : {}),
    mcSavedCustomWeights: (source.mcSavedCustomWeights && typeof source.mcSavedCustomWeights === 'object' && !Array.isArray(source.mcSavedCustomWeights))
      ? source.mcSavedCustomWeights
      : {},
    historicalCutoffs: (Array.isArray(source.historicalCutoffs) ? source.historicalCutoffs : Object.values(source.historicalCutoffs || {}))
      .filter(v => v !== null && v !== undefined && v !== '' && typeof v !== 'boolean')
      .map(Number)
      .filter(n => Number.isFinite(n)),
    ...(source.historicalCutoffsUpdatedAt ? { historicalCutoffsUpdatedAt: source.historicalCutoffsUpdatedAt } : {}),
    // BUG-10 REVERSION: monteCarloHistory MUST be an Array for charts and slices to work.
    // Migration: If it's an object (legacy), convert it to an array of {date, probability}.
    monteCarloHistory: (() => {
      const raw = source.monteCarloHistory;
      const arr = Array.isArray(raw)
        ? raw
        : (raw && typeof raw === 'object'
          ? Object.entries(raw).map(([date, data]) => ({
            date,
            probability: typeof data === 'object' ? data?.probability : data,
            ...(typeof data === 'object' ? data : {})
          }))
          : []);

      return arr
        .filter(item => item && typeof item === 'object' && item.date)
        .map(item => ({
          ...item,
          date: String(item.date).trim(),
          probability: Number.isFinite(Number(item.probability))
            ? Math.max(0, Math.min(100, Number(item.probability)))
            : 0
        }))
        .sort((a, b) => String(a.date).localeCompare(String(b.date)));
    })(),
    contestName: (typeof source.contestName === 'string' && source.contestName.trim())
      || (typeof source.name === 'string' && source.name.trim())
      || (typeof source.user?.name === 'string' && source.user.name.trim())
      || "Novo Concurso",
    ...(typeof source.unit === 'string' && source.unit.trim() ? { unit: source.unit.trim() } : {}),
    ...(source.pomodorosCompleted != null && Number.isFinite(Number(source.pomodorosCompleted))
      ? { pomodorosCompleted: Math.max(0, Number(source.pomodorosCompleted)) }
      : {}),
    ...(source.lastPomodoroDate ? { lastPomodoroDate: source.lastPomodoroDate } : {}),
    lastUpdated: (source.lastUpdated && !isNaN(new Date(source.lastUpdated).getTime())) ? source.lastUpdated : new Date().toISOString(),
  };
};

export const extractCore = (obj, depth = 0) => {
  if (depth > 5 || !obj || typeof obj !== 'object') return null;
  if (obj.contests || (obj.categories && Array.isArray(obj.categories))) return obj;
  if (obj.appState) return extractCore(obj.appState, depth + 1);
  if (obj.state) return extractCore(obj.state, depth + 1);
  return null;
};

export const validateAppState = (data) => {
  try {
    if (!data) return { contests: { 'default': safeClone(INITIAL_DATA) }, activeId: 'default', lastUpdated: null };

    let coreData = extractCore(data);
    let d = coreData || data;

    // Migração de formato Legado (único concurso) para Multi-Concurso
    if (d.categories && !d.contests) {
      const contestData = { ...d };
      d = {
        contests: { 'default': contestData },
        activeId: 'default',
        lastUpdated: d.lastUpdated ?? null
      };
    }

    const validatedContests = {};
    const rawContests = (d.contests && typeof d.contests === 'object') ? d.contests : { 'default': safeClone(INITIAL_DATA) };

    const sanitizeContestKey = (key) =>
      String(key).replace(/[.#$/\\[\]]/g, '').trim() || 'default';

    // ✅ PATCH 11 FIX: Sanitização das chaves do dicionário para assegurar formato adequado para Firebase e IndexedDB
    Object.keys(rawContests).forEach((id) => {
      // ✅ Filtrar chaves inválidas ANTES de sanitizar
      if (id === 'length' || !rawContests[id] || typeof rawContests[id] !== 'object') return;
      const cleanId = sanitizeContestKey(id);
      const sanitized = sanitizeContest(rawContests[id], cleanId);
      if (sanitized) {
        validatedContests[cleanId] = sanitized;
      }
    });

    const rawTrash = Array.isArray(d.trash)
      ? d.trash
      : (d.trash && typeof d.trash === 'object' ? Object.values(d.trash) : []);
    const rawDeletedContestIds = Array.isArray(d.deletedContestIds) ? d.deletedContestIds : [];

    // Identificar concursos deletados explicitamente pelo usuário (não por auto-trash de sync)
    const explicitUserDeletedIds = new Set();
    rawTrash.forEach((item) => {
      if (item && item.type === 'contest' && item.contestId && item.reason !== 'cloud-sync') {
        explicitUserDeletedIds.add(sanitizeContestKey(item.contestId));
      }
    });
    rawDeletedContestIds.forEach((entry) => {
      const cid = typeof entry === 'string' ? entry : entry?.contestId;
      if (cid) explicitUserDeletedIds.add(sanitizeContestKey(cid));
    });

    // Resgatar automaticamente concursos que foram movidos indevidamente para a lixeira por 'cloud-sync'
    const rescuedTrashItemIds = new Set();
    rawTrash.forEach((item) => {
      if (!item || item.type !== 'contest' || item.reason !== 'cloud-sync' || !item.data) return;
      const cleanId = sanitizeContestKey(item.contestId || item.data?.id || generateId('contest'));
      if (!explicitUserDeletedIds.has(cleanId) && !validatedContests[cleanId]) {
        const sanitized = sanitizeContest(item.data, cleanId);
        if (sanitized) {
          validatedContests[cleanId] = sanitized;
          if (item.id) rescuedTrashItemIds.add(item.id);
        }
      } else if (!explicitUserDeletedIds.has(cleanId) && validatedContests[cleanId]) {
        // Já existe em contests — remover duplicata fantasma de cloud-sync da lixeira
        if (item.id) rescuedTrashItemIds.add(item.id);
      }
    });

    if (Object.keys(validatedContests).length === 0) {
      validatedContests['default'] = sanitizeContest(INITIAL_DATA, 'default');
    }

    let activeId = d.activeId || 'default';

    // C4 FIX: Removed silent auto-redirect to 'Direito' to prevent unexpected focus loss.

    if (!validatedContests[activeId]) activeId = Object.keys(validatedContests)[0] || 'default';

    const dedupDeletedMap = new Map();
    rawDeletedContestIds.forEach((entry) => {
      const rawCid = typeof entry === 'string' ? entry : entry?.contestId;
      if (!rawCid) return;
      const cid = sanitizeContestKey(rawCid);
      if (validatedContests[cid]) return; // Concurso ativo não pode permanecer marcado como deletado
      const deletedAtIso = (entry && typeof entry === 'object' && entry.deletedAt && !isNaN(new Date(entry.deletedAt).getTime()))
        ? entry.deletedAt
        : new Date().toISOString();
      const deletedAtMs = new Date(deletedAtIso).getTime();
      if ((Date.now() - deletedAtMs) / (1000 * 60 * 60 * 24) > 90) return;
      const prev = dedupDeletedMap.get(cid);
      if (!prev || new Date(prev.deletedAt).getTime() < deletedAtMs) {
        dedupDeletedMap.set(cid, { contestId: cid, deletedAt: deletedAtIso });
      }
    });

    const finalState = {
      contests: validatedContests,
      activeId: activeId,
      dashboardFilter: d.dashboardFilter || 'all',
      pomodoro: {
        ...(d.pomodoro && typeof d.pomodoro === 'object' ? d.pomodoro : {}),
        isRunning: Boolean(d.pomodoro?.isRunning),
        activeSubject: d.pomodoro?.activeSubject || null,
        targetCycles: Math.max(1, Number(d.pomodoro?.targetCycles) || 1),
        mode: ['work', 'break', 'long_break'].includes(d.pomodoro?.mode) ? d.pomodoro.mode : 'work',
        sessions: Math.max(1, Number(d.pomodoro?.sessions) || 1),
        completedCycles: Math.max(0, Number(d.pomodoro?.completedCycles) || 0),
        accumulatedMinutes: Math.max(0, Number(d.pomodoro?.accumulatedMinutes) || 0),
        neuralMode: Boolean(d.pomodoro?.neuralMode),
        neuralQueue: Array.isArray(d.pomodoro?.neuralQueue) ? d.pomodoro.neuralQueue : [],
      },

      history: Array.isArray(d.history) ? d.history : [],
      trash: rawTrash.filter(item => {
        if (!item) return false;
        if (item.id && rescuedTrashItemIds.has(item.id)) return false;
        if (item.type === 'contest' && item.reason === 'cloud-sync' && !explicitUserDeletedIds.has(sanitizeContestKey(item.contestId || ''))) {
          return false;
        }

        const parsedDeletedAt = item.deletedAt ? new Date(item.deletedAt) : null;
        const deletedAt = parsedDeletedAt && !isNaN(parsedDeletedAt.getTime())
          ? parsedDeletedAt
          : new Date();

        return (new Date() - deletedAt) / (1000 * 60 * 60 * 24) <= 30;
      }),
      deletedContestIds: Array.from(dedupDeletedMap.values()).slice(-50),
      ...(Array.isArray(d.dismissedTrashIds) ? { dismissedTrashIds: d.dismissedTrashIds.slice(-500) } : {}),
      hasSeenTour: Boolean(d.hasSeenTour),
      lastSeenTourDate: typeof d.lastSeenTourDate === 'string' ? d.lastSeenTourDate : '',
      lastHistoryTime: Number(d.lastHistoryTime) || 0,
      version: Number(d.version) || 0,
      mcEqualWeights: d.mcEqualWeights ?? true,
      lastUpdated: d.lastUpdated ?? null
    };


    return finalState;
  } catch (err) {
    console.error("[Validate] Erro catastrófico, retornando inicial:", err);
    return { contests: { 'default': safeClone(INITIAL_DATA) }, activeId: 'default', lastUpdated: null };
  }
};

