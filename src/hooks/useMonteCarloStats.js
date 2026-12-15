// ✅ LOTE-04 FIX: default import React removido (não há JSX neste hook)
import { useMemo, useState, useEffect, useRef } from 'react';
import { useAppStore } from '../store/useAppStore';
import { useShallow } from 'zustand/react/shallow';
import { useMonteCarloWorker } from './useMonteCarloWorker';
import { runMonteCarloAnalysis, simulateNormalDistribution } from '../engine/monteCarlo';
import { normalCDF_complement } from '../engine/math/gaussian.js';
import { computeNonLinearTrend } from '../engine/projection.js';
import { getDateKey, normalizeDate, parseNoonLocal, daysUntilGoal, getAppTimezone } from '../utils/dateHelper';
import {
  shrinkProbabilityToNeutral,
  recordPredictionEvent,
  computeCalibrationSummary
} from '../utils/calibration.js';
import { reconcileContestCalibration } from '../utils/simuladoCalibration.js';
import { calibrationCohort, computeForecastBiasCalibration, trimForecastHistory } from '../utils/forecastHistory.js';
import {
  getConfidenceTier,
  buildHumanExplanation,
  detectPerformanceDrift,
  humanizeVolatility,
  validatePrediction
} from '../utils/explanationEngine.js';
import { buildExamWeights } from '../utils/weightedSubjectScore';
import { getFlashcardImmunity } from '../utils/analytics.js';
import {
  MAX_CALIBRATION_PENALTY,
  regularizeVolatility,
  computeCalibrationPenalty,
  generateAnalyticsStats
} from '../engine/analyticsStats.js';
import {
  clamp,
  safeClamp,
  shrinkToNeutral,
  calibrateSpreadWithFloor,
  expandCIWithRatio,
  buildSubjectsOpts,
  getCachedSubjectSim,
  setCachedSubjectSim,
} from './mcStatsHelpers.js';

const EMPTY_ARRAY = Object.freeze([]);
const BASE_SIMULATIONS = 5000;
const LOG_DAMPING_FACTOR = 45;

const isStrictNum = (val) => (
  val !== null &&
  val !== undefined &&
  typeof val !== 'boolean' &&
  String(val).trim() !== '' &&
  Number.isFinite(Number(val))
);

function maybeRecordGlobalCalibrationPrediction({
  result, contestId, minScore, maxScore, subjects,
  projectDays,
  isTimeTraveling,
  pureStatsHash,
  debouncedTarget,
  historicalCutoffs,
  lastRecordedGlobalPredRef,
}) {
  try {
    const storeState = useAppStore.getState();
    const setDataFn = storeState.setData;
    const activeId = storeState.appState?.activeId;
    if (activeId !== contestId || !(projectDays > 0 && !isTimeTraveling && setDataFn && isStrictNum(result?.probability))) return;

    const validCutoffs = Array.isArray(historicalCutoffs)
      ? historicalCutoffs.filter(isStrictNum).map(Number)
      : [];
    const effectiveCalibTarget = validCutoffs.length > 0
      ? validCutoffs.reduce((a, b) => a + b, 0) / validCutoffs.length
      : debouncedTarget;

    const hash = `${pureStatsHash}-${effectiveCalibTarget}`;
    if (lastRecordedGlobalPredRef.current === hash) return;
    lastRecordedGlobalPredRef.current = hash;

    const prob01 = Number(result.probability) / 100;
    const nextEffN = result.diagnostics?.effectiveN ?? null;
    const today = getDateKey(new Date());
    const existingContest = storeState.appState?.contests?.[activeId];
    const existingEvents = Object.values(existingContest?.calibrationEvents || {});
    const lastGlobal = [...existingEvents].reverse().find(e => e && e.category === 'global' && e.horizonDays === projectDays);

    if (lastGlobal && lastGlobal.observed == null) {
      const prevDay = getDateKey(lastGlobal.timestamp);
      const sameDay = Boolean(today && prevDay && prevDay === today);
      const sameProb = Number.isFinite(Number(lastGlobal.probability)) && Math.abs(Number(lastGlobal.probability) - prob01) < 0.005;
      const sameTarget = Number.isFinite(Number(lastGlobal.targetScore)) && Math.abs(Number(lastGlobal.targetScore) - Number(effectiveCalibTarget)) <= 0.1;
      const sameEffN = (lastGlobal.effectiveN ?? null) === (Number.isFinite(Number(nextEffN)) ? Number(nextEffN) : null);
      if (sameDay && sameProb && sameTarget && sameEffN) return;
    }

    const ev = recordPredictionEvent({
      timestamp: Date.now(),
      probability: prob01,
      targetScore: effectiveCalibTarget,
      horizonDays: projectDays, minScore, maxScore, subjects,
      forecastMean: result.mean,
      forecastLow: result.ci95StatLow ?? result.ci95Low,
      forecastHigh: result.ci95StatHigh ?? result.ci95High,
      sims: result.simulationCount,
      effectiveN: nextEffN,
      category: 'global'
    });

    if (ev) {
      setDataFn(contest => {
        const evs = Object.values(contest.calibrationEvents || {});
        return { ...contest, calibrationEvents: trimForecastHistory([...evs, ev]) };
      });
    }
  } catch {
    // best effort
  }
}

export function useMonteCarloStats({
  categories,
  goalDate,
  targetScore,
  timeIndex,
  timelineDates,
  minScore,
  maxScore,
  effectiveSimulateToday,
  simuladoRows: propSimuladoRows,
  // T-040 FIX: permite adiar o cálculo pesado de probabilidades por matéria.
  // enablePerSubject = false é intencional — apenas documente que o painel de matérias só calcula quando aberto.
  enablePerSubject = false
}) {
  const isMountedRef = useRef(true);
  useEffect(() => {
    isMountedRef.current = true;
    return () => { isMountedRef.current = false; };
  }, []);

  const activeId = useAppStore(state => state.appState?.activeId);

  const weights = useAppStore(useShallow(state => {
    const currentActiveId = state.appState?.activeId;
    return state.appState?.contests?.[currentActiveId]?.mcWeights || {};
  }));
  const equalWeightsMode = useAppStore(state => {
    const currentActiveId = state.appState?.activeId;
    const contest = state.appState?.contests?.[currentActiveId];
    if (contest && typeof contest.mcEqualWeights === 'boolean') return contest.mcEqualWeights;
    return state.appState?.mcEqualWeights ?? true;
  });

  const mcHistory = useAppStore(useShallow(state => {
    const currentActiveId = state.appState?.activeId;
    const arr = state.appState?.contests?.[currentActiveId]?.monteCarloHistory;
    return Array.isArray(arr) ? arr : Object.values(arr || {});
  }));

  const flashcardDecks = useAppStore(useShallow(state => {
    const currentActiveId = state.appState?.activeId;
    const arr = state.appState?.contests?.[currentActiveId]?.flashcardDecks;
    return Array.isArray(arr) ? arr : Object.values(arr || {});
  }));

  const historicalCutoffs = useAppStore(useShallow(state => {
    const currentActiveId = state.appState?.activeId;
    const arr = state.appState?.contests?.[currentActiveId]?.historicalCutoffs;
    return Array.isArray(arr) ? arr : Object.values(arr || {});
  }));

  const examGroupCutoffs = useAppStore(state => {
    const currentActiveId = state.appState?.activeId;
    return state.appState?.contests?.[currentActiveId]?.examGroupCutoffs || null;
  });

  // ✅ LOTE-03 FIX (A2): assinar APENAS simuladoRows em vez do concurso inteiro.
  // Antes, qualquer campo do concurso (studyLogs, flashcards, tasks, sessões...)
  // trocava a referência de `contest` e re-renderizava os DOIS gauges.
  const contestSimuladoRows = useAppStore(state => {
    const currentActiveId = state.appState?.activeId;
    return state.appState?.contests?.[currentActiveId]?.simuladoRows;
  });

  const contestStudyLogs = useAppStore(state => {
    const currentActiveId = state.appState?.activeId;
    return state.appState?.contests?.[currentActiveId]?.studyLogs;
  });

  const calibrationEvents = useAppStore(useShallow(state => {
    const currentActiveId = state.appState?.activeId;
    const evs = state.appState?.contests?.[currentActiveId]?.calibrationEvents;
    return Array.isArray(evs) ? evs : Object.values(evs || {});
  }));

  const examDurationMinutes = useAppStore(state => {
    const currentActiveId = state.appState?.activeId;
    return state.appState?.contests?.[currentActiveId]?.examDurationMinutes || 240;
  });
  const defaultExamTotalQuestions = useAppStore(state => {
    const currentActiveId = state.appState?.activeId;
    return state.appState?.contests?.[currentActiveId]?.examTotalQuestions || 100;
  });

  const rawSimuladoRows = useMemo(() => {
    const source = propSimuladoRows ?? contestSimuladoRows ?? [];
    // ✅ LOTE-03 FIX (M8): simuladoRows podem vir como OBJETO no Firebase.
    // O guard `rawSimuladoRows.length === 0` do efeito de backfill falhava
    // silenciosamente com objetos (undefined !== 0) e .map() quebraria.
    return Array.isArray(source) ? source : Object.values(source);
  }, [propSimuladoRows, contestSimuladoRows]);

  const projectDays = useMemo(() => {
    if (effectiveSimulateToday) return 0;
    if (!goalDate) return 30;

    let currentDate = parseNoonLocal(getDateKey(new Date())) || new Date();

    if (timeIndex >= 0 && timeIndex < timelineDates.length - 1) {
      // T-025 FIX: evitar new Date('YYYY-MM-DD') diretamente.
      const parsedTimelineDate = parseNoonLocal(timelineDates[timeIndex]) ||
        normalizeDate(timelineDates[timeIndex]);

      if (parsedTimelineDate && Number.isFinite(parsedTimelineDate.getTime())) {
        currentDate = parsedTimelineDate;
      }
    }

    let goal;
    if (typeof goalDate === 'string') {
      goal = parseNoonLocal(goalDate) || normalizeDate(goalDate);
    } else if (goalDate instanceof Date) {
      goal = parseNoonLocal(getDateKey(goalDate));
    } else {
      goal = new Date(goalDate);
    }

    if (!goal || !Number.isFinite(goal.getTime())) return 30;

    if (!currentDate || !Number.isFinite(currentDate.getTime())) {
      currentDate = parseNoonLocal(getDateKey(new Date())) || new Date();
    }

    // FIX-GOAL-02 + B7 FIX: delegar ao helper único com fuso APP_TIMEZONE
    return daysUntilGoal(goal, { fallback: 30, min: 0, referenceDate: currentDate, timeZone: getAppTimezone() });
  }, [goalDate, effectiveSimulateToday, timeIndex, timelineDates]);

  const calibrationSummary = useMemo(() => {
    const cohort = calibrationCohort(calibrationEvents, projectDays);
    return calibrationEvents.length >= 3 ? computeCalibrationSummary(cohort, { bins: 6, category: 'global' }) : null;
  }, [calibrationEvents, projectDays]);

  const forecastCalibration = useMemo(() => {
    const isTimeTraveling = timeIndex >= 0 && timeIndex < timelineDates.length - 1;
    if (effectiveSimulateToday || isTimeTraveling || !(projectDays > 0)) {
      return { sampleSize: 0, biasPct: null, biasCorrectionPct: 0, intervalScale: 1, coverage: null };
    }
    return computeForecastBiasCalibration(calibrationEvents, 'global', projectDays);
  }, [calibrationEvents, effectiveSimulateToday, projectDays, timeIndex, timelineDates.length]);

  const modelHealth = useMemo(() => {
    if (!calibrationSummary) return 0.5;

    const hasValidBrier = calibrationSummary.avgBrier !== null &&
      calibrationSummary.avgBrier !== undefined &&
      calibrationSummary.avgBrier !== '' &&
      Number.isFinite(Number(calibrationSummary.avgBrier));

    const brierHealth = hasValidBrier
      ? Math.max(0, Math.min(1, 1 - (Number(calibrationSummary.avgBrier) - 0.12) / 0.2))
      : 0.5;
    const trendHealth = calibrationSummary.trend === 'improving'
      ? 0.2
      : (calibrationSummary.trend === 'degrading' ? -0.2 : 0);

    return Math.max(0.1, Math.min(1, (brierHealth + 0.5 + trendHealth) / 1.5));
  }, [calibrationSummary]);

  const modelWeight = useMemo(() => {
    if (!calibrationSummary || calibrationSummary.avgBrier == null || !Number.isFinite(Number(calibrationSummary.avgBrier))) return 0.25;

    const brier = Math.max(0.12, Math.min(0.3, Number(calibrationSummary.avgBrier)));
    return Math.max(0.1, Math.min(0.45, 0.25 + (0.18 - brier) * 2.5));
  }, [calibrationSummary]);

  const dynamicSimulations = useMemo(() => {
    let sims = BASE_SIMULATIONS;

    if (calibrationSummary && calibrationSummary.avgBrier > 0.2) {
      sims = Math.min(15000, BASE_SIMULATIONS + Math.floor((calibrationSummary.avgBrier - 0.18) * 20000));
    }

    if (modelHealth > 0.8) {
      sims = Math.max(2000, Math.floor(sims * 0.8));
    } else if (modelHealth < 0.4) {
      sims = Math.min(20000, Math.floor(sims * 1.3));
    }

    return sims;
  }, [calibrationSummary, modelHealth]);

  const dynamicSimulationsRef = useRef(dynamicSimulations);
  useEffect(() => {
    dynamicSimulationsRef.current = dynamicSimulations;
  }, [dynamicSimulations]);

  const modelWeightRef = useRef(modelWeight);
  useEffect(() => {
    modelWeightRef.current = modelWeight;
  }, [modelWeight]);

  const setWeights = useAppStore(state => state.setMonteCarloWeights);
  const recordMonteCarloSnapshot = useAppStore(state => state.recordMonteCarloSnapshot);
  const setEqualWeightsMode = useAppStore(state => state.setMcEqualWeights);

  // T-018/T-024 FIX: normalizar categories antes de filter
  const safeCategories = useMemo(() => {
    return Array.isArray(categories)
      ? categories
      : Object.values(categories || {});
  }, [categories]);

  // Keep the debounced input stable when history changes but subject identities do not.
  const selectWeights = useShallow(list => buildExamWeights(list, weights, equalWeightsMode));
  const effectiveWeights = selectWeights(safeCategories);

  const [debouncedTarget, setDebouncedTarget] = useState(targetScore);
  const [debouncedWeights, setDebouncedWeights] = useState(() => effectiveWeights);
  const [simulationData, setSimulationData] = useState({ status: 'waiting', missing: 'data', contestId: activeId });

  const lastRecordedGlobalPredRef = useRef('');
  const lastRecordedSubjectPredsRef = useRef('');
  const prevActiveIdRef = useRef(activeId);

  // B3 FIX: sincronizar imediatamente target, pesos e invalidar simulationData ao trocar de concurso ativo
  // (impede vazamento da nota projetada do concurso anterior para o novo durante o debounce de 150ms)
  useEffect(() => {
    if (prevActiveIdRef.current !== activeId) {
      prevActiveIdRef.current = activeId;
      setDebouncedTarget(targetScore);
      setDebouncedWeights(effectiveWeights);
      setSimulationData({ status: 'waiting', missing: 'switching', contestId: activeId });
      lastRecordedGlobalPredRef.current = '';
      lastRecordedSubjectPredsRef.current = '';
    }
  }, [activeId, targetScore, effectiveWeights]);

  useEffect(() => {
    const timer = setTimeout(() => setDebouncedTarget(targetScore), 300);
    return () => clearTimeout(timer);
  }, [targetScore]);

  useEffect(() => {
    const timer = setTimeout(() => setDebouncedWeights(effectiveWeights), 300);
    return () => clearTimeout(timer);
  }, [effectiveWeights]);

  const isGoalDateExpired = !effectiveSimulateToday && Boolean(goalDate) && projectDays === 0;

  const pureStatsData = useMemo(() => {
    return generateAnalyticsStats({
      // T-018 FIX: usar categorias já normalizadas
      categories: safeCategories,
      debouncedWeights,
      timeIndex,
      timelineDates,
      minScore,
      maxScore,
      simuladoRows: rawSimuladoRows
    });
  }, [safeCategories, debouncedWeights, timeIndex, timelineDates, minScore, maxScore, rawSimuladoRows]);

  const calibrationPenalty = useMemo(() => {
    let pen = computeCalibrationPenalty(
      mcHistory,
      pureStatsData?.globalHistory,
      maxScore,
      calibrationSummary,
      minScore // ✅ LOTE-03 FIX (M9): resíduo normalizado pelo domínio real [min, max]
    );

    if (modelHealth < 0.6) {
      pen = Math.min(MAX_CALIBRATION_PENALTY, pen * (1 + (0.6 - modelHealth)));
    }

    return pen;
  }, [mcHistory, pureStatsData?.globalHistory, maxScore, minScore, calibrationSummary, modelHealth]);

  const statsData = useMemo(() => {
    if (!pureStatsData) return null;

    if (calibrationPenalty <= 0) {
      return {
        ...pureStatsData,
        rawPooledSD: pureStatsData.pooledSD,
        calibrationPenalty: 0
      };
    }

    const safeMin = isStrictNum(minScore) ? Number(minScore) : 0;
    const safeMax = isStrictNum(maxScore) ? Number(maxScore) : 100;
    const domainSpan = Math.max(1e-6, safeMax - safeMin);
    const aleatoricFloor = domainSpan * 0.02;

    const calibratedPooledSD = calibrateSpreadWithFloor(pureStatsData.pooledSD, aleatoricFloor, calibrationPenalty);
    const calibratedDailySD = calibrateSpreadWithFloor(pureStatsData.dailySD, aleatoricFloor, calibrationPenalty);

    const ratioPooled = pureStatsData.pooledSD > 1e-6
      ? calibratedPooledSD / pureStatsData.pooledSD
      : (1 + calibrationPenalty * 2.5);

    const calibratedBayesianCI = expandCIWithRatio(pureStatsData.bayesianCI, ratioPooled, safeMin, safeMax);

    const calibratedCategoryStats = Array.isArray(pureStatsData.categoryStats)
      ? pureStatsData.categoryStats.map(cat => {
        const cMin = isStrictNum(cat.minScore) ? Number(cat.minScore) : safeMin;
        const cMax = isStrictNum(cat.maxScore) && Number(cat.maxScore) > cMin ? Number(cat.maxScore) : Math.max(cMin + 1, safeMax);
        const cFloor = Math.max(1e-6, cMax - cMin) * 0.02;
        const calSd = calibrateSpreadWithFloor(cat.sd, cFloor, calibrationPenalty);
        const calBayesSd = cat.bayesianSd != null ? calibrateSpreadWithFloor(cat.bayesianSd, cFloor, calibrationPenalty) : cat.bayesianSd;
        const calTempBayesSd = cat.temporalBayesianSd != null ? calibrateSpreadWithFloor(cat.temporalBayesianSd, cFloor, calibrationPenalty) : cat.temporalBayesianSd;
        const calVol = cat.volatility != null ? calibrateSpreadWithFloor(cat.volatility, cFloor, calibrationPenalty) : cat.volatility;
        const catBaseSd = Number(cat.bayesianSd ?? cat.sd ?? 0);
        const catNextSd = Number(calBayesSd ?? calSd ?? 0);
        const catRatio = catBaseSd > 1e-6 ? catNextSd / catBaseSd : ratioPooled;
        return {
          ...cat,
          sd: calSd,
          bayesianSd: calBayesSd,
          temporalBayesianSd: calTempBayesSd,
          volatility: calVol,
          bayesianCI: expandCIWithRatio(cat.bayesianCI, catRatio, cMin, cMax)
        };
      })
      : pureStatsData.categoryStats;

    return {
      ...pureStatsData,
      categoryStats: calibratedCategoryStats,
      pooledSD: calibratedPooledSD,
      dailySD: calibratedDailySD,
      rawPooledSD: pureStatsData.pooledSD,
      bayesianCI: calibratedBayesianCI,
      calibrationPenalty,
      __calibratedInStatsData: true
    };
  }, [pureStatsData, calibrationPenalty, maxScore, minScore]);

  const cutoffsHashKey = useMemo(
    () => (Array.isArray(historicalCutoffs) ? historicalCutoffs.join(',') : ''),
    [historicalCutoffs]
  );
  const examGroupCutoffsHashKey = useMemo(() => {
    if (!examGroupCutoffs || typeof examGroupCutoffs !== 'object') return '';
    return Object.keys(examGroupCutoffs)
      .sort()
      .map((k) => {
        const v = examGroupCutoffs[k];
        return isStrictNum(v) ? `${k}:${Number(v)}` : '';
      })
      .filter(Boolean)
      .join(',');
  }, [examGroupCutoffs]);
  const flashcardDecksHashKey = useMemo(() => {
    const decks = Array.isArray(flashcardDecks) ? flashcardDecks : [];
    let totalCards = 0;
    let mastered = 0;
    let reviews = 0;
    decks.forEach(d => {
      const cards = Array.isArray(d?.cards) ? d.cards : Object.values(d?.cards || {});
      cards.forEach(c => {
        if (!c || typeof c !== 'object') return;
        totalCards++;
        const r = Number(c.reviews) || 0;
        reviews += r;
        if (r >= 3 && (Number(c.interval) || 1) >= 6) mastered++;
      });
    });
    return `${decks.length}:${totalCards}:${mastered}:${reviews}`;
  }, [flashcardDecks]);

  const studyTimeHashKey = useMemo(() => {
    const cats = Array.isArray(safeCategories) ? safeCategories : Object.values(safeCategories || {});
    let histTimeTotal = 0;
    let histTimedQTotal = 0;
    let topicEntriesCount = 0;
    let catMinutesTotal = 0;
    cats.forEach(cat => {
      if (!cat) return;
      catMinutesTotal += Number(cat.totalMinutes) || 0;
      const hist = Array.isArray(cat.simuladoStats?.history)
        ? cat.simuladoStats.history
        : Object.values(cat.simuladoStats?.history || {});
      hist.forEach(h => {
        if (!h || h.valid === false) return;
        const hTime = Number(h.timeSpent) || 0;
        const hTimedQ = Number(h.timedQuestoes) || 0;
        const topics = Array.isArray(h.topics) ? h.topics : Object.values(h.topics || {});
        let topicsTime = 0;
        let topicsTimedQ = 0;
        topics.forEach(t => {
          if (!t) return;
          topicEntriesCount++;
          topicsTime += Number(t.timeSpent) || 0;
          topicsTimedQ += Number(t.timedQuestoes) || 0;
        });
        histTimeTotal += hTime > 0 ? hTime : topicsTime;
        histTimedQTotal += hTimedQ > 0 ? hTimedQ : topicsTimedQ;
      });
    });
    const rootLogs = Array.isArray(contestStudyLogs)
      ? contestStudyLogs
      : Object.values(contestStudyLogs || {});
    let logsMinutesTotal = 0;
    rootLogs.forEach(l => {
      if (!l) return;
      logsMinutesTotal += Number(l.minutes ?? l.minutos) || 0;
    });
    const effectiveStudyMins = logsMinutesTotal > 0 ? logsMinutesTotal : catMinutesTotal;
    return `${Math.round(histTimeTotal)}:${Math.round(histTimedQTotal)}:${topicEntriesCount}:${Math.round(effectiveStudyMins)}`;
  }, [safeCategories, contestStudyLogs]);

  // ✅ PATCH-04: Hash deve incluir o timeIndex, target, estudo cronometrado e configurações de prova/cortes
  const pureStatsHash = `${pureStatsData?.statsHash || 'null'}-ti${timeIndex}-ms${minScore}-ms${maxScore}-tgt${debouncedTarget ?? 'na'}-pd${projectDays}-st${effectiveSimulateToday ? 1 : 0}-ed${examDurationMinutes}-eq${defaultExamTotalQuestions}-hc${cutoffsHashKey}-egc${examGroupCutoffsHashKey}-fd${flashcardDecksHashKey}-stf${studyTimeHashKey}-cp${Number(calibrationPenalty || 0).toFixed(4)}`;

  const pureStatsDataRef = useRef(pureStatsData);
  useEffect(() => {
    pureStatsDataRef.current = pureStatsData;
  }, [pureStatsData]);

  // T-012 FIX: Ref para usar statsData já calibrado dentro do efeito principal.
  // Sem isso, o motor calculava pooledSD/dailySD calibrados mas continuava
  // usando pureStatsData na simulação.
  const statsDataRef = useRef(statsData);
  useEffect(() => {
    statsDataRef.current = statsData;
  }, [statsData]);

  const { runAnalysis, runSubjectBatch } = useMonteCarloWorker();
  const [subjectBatchTick, setSubjectBatchTick] = useState(0);

  useEffect(() => {
    if (!calibrationEvents || calibrationEvents.length === 0) return;

    try {
      const live = useAppStore.getState();
      if (live.appState?.activeId !== activeId) return;
      const contest = live.appState?.contests?.[activeId];
      if (!contest) return;
      const snapshot = { ...contest, simuladoRows: contest.simuladoRows ?? rawSimuladoRows };
      reconcileContestCalibration(snapshot, equalWeightsMode);
      if (snapshot.calibrationEvents !== contest.calibrationEvents) {
        const setD = useAppStore.getState().setData;
        if (setD) {
          setD(c => ({ ...c, calibrationEvents: snapshot.calibrationEvents }));
        }
      }
    } catch {
      // ignore
    }
  }, [activeId, rawSimuladoRows, contestSimuladoRows, maxScore, minScore, calibrationEvents, safeCategories, weights, equalWeightsMode]);

  const projectDaysRef = useRef(projectDays);
  useEffect(() => { projectDaysRef.current = projectDays; }, [projectDays]);

  const minScoreRef = useRef(minScore);
  useEffect(() => { minScoreRef.current = minScore; }, [minScore]);

  const maxScoreRef = useRef(maxScore);
  useEffect(() => { maxScoreRef.current = maxScore; }, [maxScore]);

  const examDurationRef = useRef(examDurationMinutes);
  useEffect(() => { examDurationRef.current = examDurationMinutes; }, [examDurationMinutes]);

  const examQuestionsRef = useRef(defaultExamTotalQuestions);
  useEffect(() => { examQuestionsRef.current = defaultExamTotalQuestions; }, [defaultExamTotalQuestions]);

  const flashcardDecksRef = useRef(flashcardDecks);
  useEffect(() => { flashcardDecksRef.current = flashcardDecks; }, [flashcardDecks]);

  const historicalCutoffsRef = useRef(historicalCutoffs);
  useEffect(() => { historicalCutoffsRef.current = historicalCutoffs; }, [historicalCutoffs]);
  const examGroupCutoffsRef = useRef(examGroupCutoffs);
  useEffect(() => { examGroupCutoffsRef.current = examGroupCutoffs; }, [examGroupCutoffs]);

  const rawSimuladoRowsRef = useRef(rawSimuladoRows);
  useEffect(() => { rawSimuladoRowsRef.current = rawSimuladoRows; }, [rawSimuladoRows]);

  // FIX C-06: hash de identidade do statsData para re-executar a simulação
  // sempre que os dados calibrados mudarem (não só quando estimatedRho muda).
  const statsDataFingerprint = statsData
    ? `${statsData.pooledSD}|${statsData.dailySD}|${statsData.bayesianMean}|${statsData.globalHistory?.length || 0}`
    : 'null';

  useEffect(() => {
    const rawPureStatsData = pureStatsDataRef.current;

    // T-012 FIX: usa statsData calibrado quando disponível.
    // Mantemos o nome `pureStatsData` para não precisar reescrever o efeito inteiro.
    const pureStatsData = statsDataRef.current || rawPureStatsData;

    if (!pureStatsData) {
      setSimulationData(prev =>
        prev?.status === 'waiting' && prev?.missing === 'data'
          ? prev
          : { status: 'waiting', missing: 'data' }
      );
      return;
    }

    let totalPoints = 0;
    pureStatsData.categoryStats.forEach(cat => {
      totalPoints += Number.isFinite(Number(cat.n)) ? Number(cat.n) : 0;
    });
    if (totalPoints < 1) return;

    let cancelled = false;

    const isFuture = projectDaysRef.current > 0;
    const domain = Math.max(1e-6, maxScoreRef.current - minScoreRef.current);

    const { globalImmunityFactor, subjectImmunityMap } = getFlashcardImmunity(flashcardDecksRef.current);

    const computeProjectedExamTimeSeconds = () => {
      let totalGlobalTimeSpent = 0;
      let totalGlobalTimedQuestions = 0;

      const safeTimeCategories = safeCategories;
      const cutoffDate = (timeIndex >= 0 && timeIndex < timelineDates.length)
        ? timelineDates[timeIndex]
        : getDateKey(new Date());

      safeTimeCategories.forEach(cat => {
        const w = debouncedWeights?.[cat?.id] ?? debouncedWeights?.[cat?.name] ?? 1;
        if (Number(w) <= 0) return;

        const rawHistory = cat?.simuladoStats?.history;
        const histArray = Array.isArray(rawHistory)
          ? rawHistory
          : Object.values(rawHistory || {});

        histArray.forEach(h => {
          if (!h || h.valid === false || h.validated === false || h.source === 'manual-error-notebook') return;
          if (cutoffDate) {
            const dk = getDateKey(h.date || h.createdAt);
            if (!dk || dk > cutoffDate) return;
          }

          const rawTopics = h?.topics;
          const topicsList = Array.isArray(rawTopics)
            ? rawTopics
            : (rawTopics && typeof rawTopics === 'object' ? Object.values(rawTopics) : []);
          let usedTopicsTime = false;
          if (topicsList.length > 0) {
            let tSum = 0;
            let qSum = 0;
            topicsList.forEach(t => {
              const ts = Number(t?.timeSpent);
              const tq = Number(t?.timedQuestoes ?? t?.total ?? t?.questoes ?? t?.totalQuestoes ?? t?.questions);
              if (Number.isFinite(ts) && ts > 0 && Number.isFinite(tq) && tq > 0) {
                tSum += ts;
                qSum += tq;
              }
            });
            if (tSum > 0 && qSum > 0) {
              totalGlobalTimeSpent += tSum;
              totalGlobalTimedQuestions += qSum;
              usedTopicsTime = true;
            }
          }

          if (!usedTopicsTime) {
            const timeSpent = Number(h?.timeSpent);
            const timedQuestoes = Number(h?.timedQuestoes ?? h?.total ?? h?.questoes ?? h?.totalQuestoes ?? h?.questions);

            if (
              Number.isFinite(timeSpent) &&
              Number.isFinite(timedQuestoes) &&
              timeSpent > 0 &&
              timedQuestoes > 0
            ) {
              totalGlobalTimeSpent += timeSpent;
              totalGlobalTimedQuestions += timedQuestoes;
            }
          }
        });
      });

      const globalAvgSeconds = totalGlobalTimedQuestions > 0
        ? (totalGlobalTimeSpent / totalGlobalTimedQuestions)
        : 0;

      return examQuestionsRef.current * globalAvgSeconds;
    };

    const applyConservativeTrendCap = (result) => {
      if (
        result &&
        result.trendType === 'log_time_available' &&
        Number.isFinite(result.projectedMean) &&
        Number.isFinite(result.currentMean) &&
        result.projectedMean > result.currentMean
      ) {
        const capVal = result.currentMean + (domain * 0.15);
        if (result.projectedMean > capVal) {
          // M4 FIX: ao limitar projectedMean, transladar coerente e proporcionalmente
          // mean, intervalos (IC 95%/conformal), kdeData e recalcular probability.
          const oldMean = result.projectedMean;
          const delta = capVal - oldMean; // < 0
          const loBound = minScoreRef.current;
          const hiBound = maxScoreRef.current;

          result.projectedMean = capVal;
          if (Number.isFinite(result.mean)) {
            result.mean = clamp(result.mean + delta, loBound, hiBound);
          }
          if (Number.isFinite(result.ci95Low) && Number.isFinite(result.ci95High)) {
            const nextLow = clamp(result.ci95Low + delta, loBound, hiBound);
            const nextHigh = clamp(result.ci95High + delta, loBound, hiBound);
            result.ci95Low = Math.min(nextLow, nextHigh);
            result.ci95High = Math.max(nextLow, nextHigh);
          }
          if (Number.isFinite(result.ciConformalLow) && Number.isFinite(result.ciConformalHigh)) {
            const nextCLow = clamp(result.ciConformalLow + delta, loBound, hiBound);
            const nextCHigh = clamp(result.ciConformalHigh + delta, loBound, hiBound);
            result.ciConformalLow = Math.min(nextCLow, nextCHigh);
            result.ciConformalHigh = Math.max(nextCLow, nextCHigh);
          }
          if (Array.isArray(result.kdeData)) {
            result.kdeData = result.kdeData.map((pt) =>
              pt && Number.isFinite(Number(pt.x))
                ? { ...pt, x: clamp(Number(pt.x) + delta, loBound, hiBound) }
                : pt
            );
          }
          const validCutoffs = Array.isArray(historicalCutoffsRef.current)
            ? historicalCutoffsRef.current.map(Number).filter(Number.isFinite)
            : [];
          const effTarget = validCutoffs.length > 0
            ? validCutoffs.reduce((a, b) => a + b, 0) / validCutoffs.length
            : Number(debouncedTarget);
          const safeSd = Math.max(Number(result.sd) || 0, domain * 0.02);
          if (Number.isFinite(effTarget) && safeSd > 0 && Number.isFinite(result.probability)) {
            const shiftedProb = normalCDF_complement((effTarget - capVal) / safeSd) * 100;
            const prevProb = Number(result.probability);
            // Preserva restrições de minCutoff/grupo nunca permitindo que o cap para baixo aumente a probabilidade
            result.probability = clamp(Math.min(prevProb, shiftedProb), 0, 100);
          }
        }
      }

      return result;
    };

    const doAnalysis = async () => {
      const projectedTotalTimeSeconds = isFuture ? computeProjectedExamTimeSeconds() : 0;
      const activeCutoffDate = (timeIndex >= 0 && timeIndex < timelineDates.length)
        ? timelineDates[timeIndex]
        : getDateKey(new Date());
      const timeFilteredSimuladoRows = (rawSimuladoRowsRef.current || []).filter(r => {
        if (!r || r.valid === false || r.validated === false || r.source === 'manual-error-notebook') return false;
        const dk = getDateKey(r.date || r.createdAt);
        return !dk || !activeCutoffDate || dk <= activeCutoffDate;
      });

      const buildRunConfig = (simCount) => {
        const useFuturePath = isFuture && pureStatsData.globalHistory?.length > 0;
        const subjectsOpts = buildSubjectsOpts(pureStatsData, subjectImmunityMap, {
          isFuture: useFuturePath,
          minScoreVal: minScoreRef.current,
          maxScoreVal: maxScoreRef.current
        });

        if (useFuturePath) {
          const regularizedSD = regularizeVolatility(
            pureStatsData.dailySD,
            projectDaysRef.current,
            pureStatsData.globalHistory.length,
            domain
          );
          const effectiveDays = projectDaysRef.current === 0 ? 1 : projectDaysRef.current;
          return {
            useFuturePath: true,
            payload: {
              values: pureStatsData.globalHistory,
              dates: pureStatsData.globalHistory.map(h => h.date),
              meta: debouncedTarget,
              simulations: simCount,
              projectionDays: effectiveDays,
              forcedVolatility: regularizedSD,
              forcedBaseline: pureStatsData.bayesianMean,
              currentMean: pureStatsData.bayesianMean,
              minScore: minScoreRef.current,
              maxScore: maxScoreRef.current,
              subjects: subjectsOpts,
              projectedTotalTimeSeconds,
              examDurationMinutes: examDurationRef.current,
              flashcardImmunity: globalImmunityFactor,
              historicalCutoffs: historicalCutoffsRef.current,
              examGroupCutoffs: examGroupCutoffsRef.current,
              simuladoRows: timeFilteredSimuladoRows,
              categoryNames: subjectsOpts.map(s => s.name),
              cacheKey: `${pureStatsHash}-t${projectDaysRef.current}-s${simCount}-tgt${debouncedTarget}`
            }
          };
        }

        const normalSD = regularizeVolatility(
          pureStatsData.pooledSD,
          0, // horizonte "hoje"
          pureStatsData.globalHistory?.length || 1,
          domain
        );

        return {
          useFuturePath: false,
          payload: {
            mode: 'normal',
            mean: pureStatsData.bayesianMean,
            sd: normalSD,
            targetScore: debouncedTarget,
            simulations: simCount,
            currentMean: pureStatsData.bayesianMean,
            bayesianCI: pureStatsData.bayesianCI,
            minScore: minScoreRef.current,
            maxScore: maxScoreRef.current,
            subjects: subjectsOpts,
            flashcardImmunity: globalImmunityFactor,
            historicalCutoffs: historicalCutoffsRef.current,
            examGroupCutoffs: examGroupCutoffsRef.current,
            simuladoRows: timeFilteredSimuladoRows,
            categoryNames: subjectsOpts.map(s => s.name),
            historyLength: pureStatsData.globalHistory?.length || 0
          }
        };
      };

      try {
        let result;
        const { useFuturePath, payload } = buildRunConfig(dynamicSimulationsRef.current);

        result = await runAnalysis(payload);

        if (!useFuturePath && (!result || result.probability == null)) {
          result = simulateNormalDistribution({ ...payload, historicalCutoffs: historicalCutoffsRef.current });
        }

        if (!cancelled) {
          if (!isMountedRef.current) return;

          if (result) {
            result.targetUsed = debouncedTarget;
            result.diagnostics = {
              ...(result.diagnostics || {}),
              trendType: result.trendType || 'linear',
              rhoUsed: statsData?.estimatedRho
            };

            applyConservativeTrendCap(result);
          }

          if (isMountedRef.current) {
            setSimulationData({ status: 'ready', data: result, contestId: activeId });
          }

          maybeRecordGlobalCalibrationPrediction({
            result, contestId: activeId, minScore: minScoreRef.current, maxScore: maxScoreRef.current,
            subjects: payload.subjects,
            projectDays: projectDaysRef.current,
            isTimeTraveling: timeIndex >= 0 && timeIndex < timelineDates.length - 1,
            pureStatsHash,
            debouncedTarget,
            historicalCutoffs: historicalCutoffsRef.current,
            lastRecordedGlobalPredRef,
          });
        }
      } catch (err) {
        console.warn('[MC Worker] Simulation failed, using sync fallback:', err);

        if (!cancelled) {
          const { useFuturePath, payload } = buildRunConfig(Math.min(dynamicSimulationsRef.current, 2000));
          const result = useFuturePath
            ? runMonteCarloAnalysis(payload)
            : simulateNormalDistribution(payload);

          if (!isMountedRef.current) return;

          if (result) {
            result.targetUsed = debouncedTarget;
            result.diagnostics = {
              ...(result.diagnostics || {}),
              trendType: result.trendType || 'linear',
              rhoUsed: statsData?.estimatedRho
            };

            applyConservativeTrendCap(result);
          }

          if (isMountedRef.current) {
            setSimulationData({ status: 'ready', data: result, contestId: activeId });
          }

          maybeRecordGlobalCalibrationPrediction({
            result, contestId: activeId, minScore: minScoreRef.current, maxScore: maxScoreRef.current,
            subjects: payload.subjects,
            projectDays: projectDaysRef.current,
            isTimeTraveling: timeIndex >= 0 && timeIndex < timelineDates.length - 1,
            pureStatsHash,
            debouncedTarget,
            historicalCutoffs: historicalCutoffsRef.current,
            lastRecordedGlobalPredRef,
          });
        }
      }
    };

    const timerId = setTimeout(doAnalysis, 150);

    return () => {
      cancelled = true;
      clearTimeout(timerId);
    };
    // ✅ LOTE-03 FIX (A7): o efeito captura safeCategories no closure para o
    // cálculo de agilidade (timeSpent/timedQuestoes). Antes, entrava apenas
    // indiretamente via pureStatsHash — mudanças estruturais nas categorias
    // que não alterassem o hash usavam dados stale.
  }, [
    activeId,
    pureStatsHash,
    runAnalysis,
    debouncedTarget,
    calibrationPenalty,
    projectDays,
    effectiveSimulateToday,
    safeCategories,
    debouncedWeights,
    statsDataFingerprint,
    statsData?.estimatedRho,
    timeIndex,
    timelineDates
  ]);

  const probabilityData = useMemo(() => {
    const rawProbability = simulationData?.data?.probability ?? 0;

    // M2 FIX: a variância da distribuição (largura do IC 95%) JÁ está integrada na probabilidade
    // de Monte Carlo; aplicar um segundo shrinkToNeutral proporcional a confWidth criava
    // dupla contagem (inflando alunos reprovados de ~0% para ~7% e travando aprovados em ~91%).
    // Mantemos apenas o shrinkage de calibração (Brier) e saúde degradada do modelo,
    // preservando confFactor apenas para a banda informativa probabilityLower/Upper.
    let confFactor = 0;

    if (
      simulationData?.data?.ciConformalLow != null &&
      simulationData?.data?.ciConformalHigh != null
    ) {
      const confWidth = simulationData.data.ciConformalHigh - simulationData.data.ciConformalLow;

      if (confWidth > 0) {
        const confDomain = Math.max(1e-9, Number(maxScore) - Number(minScore));
        confFactor = Math.min(0.2, confWidth / (confDomain * 1.2)) * (1 - modelWeight);
      }
    }

    const effectivePenalty = modelHealth > 0.7
      ? calibrationPenalty * (1 - ((modelHealth - 0.7) / 0.3) * 0.3)
      : calibrationPenalty;

    let finalProb = shrinkProbabilityToNeutral(rawProbability, effectivePenalty, 50, 0.5);

    // Suavização leve apenas quando há evidência real de saúde degradada do modelo (< 0.5)
    let healthProb = finalProb;

    if (modelHealth < 0.5) {
      const healthFactor = (0.5 - modelHealth) / 0.5;
      healthProb = shrinkToNeutral(healthProb, healthFactor * 0.15, 50);
    }

    const prob = clamp(healthProb, 0, 100);

    // FIX: expor incerteza e limites para decisão conservadora
    const uncertainty =
      ((1 - modelHealth) * 12) +
      (calibrationPenalty * 35) +
      (confFactor * 20);

    const probabilityLower = clamp(prob - uncertainty, 0, 100);
    const probabilityUpper = clamp(prob + uncertainty, 0, 100);

    const healthAdjustedProb = clamp(
      prob * modelHealth + (50 * (1 - modelHealth)),
      0,
      100
    );

    const rawProjectedMean = simulationData?.data?.projectedMean ?? simulationData?.data?.mean ?? 0;
    const pMean = clamp(rawProjectedMean, minScore, maxScore);

    const cMean = (
      pureStatsData?.bayesianMean === null ||
      pureStatsData?.bayesianMean === undefined ||
      pureStatsData?.bayesianMean === ''
    )
      ? (simulationData?.data?.currentMean ?? pMean)
      : (
        Number.isFinite(Number(pureStatsData.bayesianMean))
          ? Number(pureStatsData.bayesianMean)
          : (simulationData?.data?.currentMean ?? pMean)
      );

    return {
      probability: prob,
      probabilityLower,
      probabilityUpper,
      projectedMean: pMean,
      currentMean: cMean,
      healthAdjustedProb,
      rawProbability,
      uncertainty
    };
  }, [
    simulationData,
    pureStatsData,
    maxScore,
    minScore,
    calibrationPenalty,
    modelHealth,
    modelWeight
  ]);

  const probabilityDataResult = probabilityData;

  const probability = probabilityDataResult.probability;
  const probabilityLower = probabilityDataResult.probabilityLower;
  const probabilityUpper = probabilityDataResult.probabilityUpper;
  const projectedMean = probabilityDataResult.projectedMean;
  const currentMean = probabilityDataResult.currentMean;
  const rawProbability = probabilityDataResult.rawProbability;
  const probabilityUncertainty = probabilityDataResult.uncertainty;

  const healthAdjustedProb = probabilityDataResult.healthAdjustedProb ?? clamp(
    (probabilityDataResult.probability || 0) * (modelHealth || 0.5) + (50 * (1 - (modelHealth || 0.5))),
    0,
    100
  );

  const effectiveSimulationData = useMemo(() => {
    if (!statsData) return { status: 'waiting', missing: 'data' };

    let totalPoints = 0;
    statsData.categoryStats.forEach(cat => {
      totalPoints += Number.isFinite(Number(cat.n)) ? Number(cat.n) : 0;
    });

    if (totalPoints < 1) return { status: 'waiting', missing: 'count', count: totalPoints };

    const base = simulationData;

    // Impede que dados prontos de um concurso anterior sejam expostos durante a troca de activeId
    if (base?.contestId && activeId && base.contestId !== activeId) {
      return { status: 'waiting', missing: 'switching', contestId: activeId };
    }

    if (base?.status === 'ready' && base.data) {
      const safeMinNum = isStrictNum(minScore) ? Number(minScore) : 0;
      const safeMaxNum = isStrictNum(maxScore) ? Number(maxScore) : 100;
      const domainWidth = Math.max(1e-9, safeMaxNum - safeMinNum);
      const penaltyScale = (calibrationPenalty > 0 && !statsData?.__calibratedInStatsData)
        ? (1 + calibrationPenalty * 2.5)
        : 1;
      const biasShiftPts = (Number(forecastCalibration?.biasCorrectionPct) || 0) * domainWidth / 100;
      const confIntervalScale = Math.max(1, Number(forecastCalibration?.intervalScale) || 1);
      const totalScale = penaltyScale * confIntervalScale;
      const calibratedCenter = clamp(projectedMean + biasShiftPts, safeMinNum, safeMaxNum);

      let calibratedKdeData = base.data.kdeData;
      if (
        Array.isArray(base.data.kdeData) &&
        base.data.kdeData.length > 0 &&
        (Math.abs(biasShiftPts) > 1e-6 || Math.abs(totalScale - 1) > 1e-6)
      ) {
        const mapped = base.data.kdeData
          .map((pt) => {
            if (!pt || !Number.isFinite(Number(pt.x)) || !Number.isFinite(Number(pt.y))) return null;
            const nextX = calibratedCenter + (Number(pt.x) - projectedMean) * totalScale;
            return { ...pt, x: nextX, y: Number(pt.y) };
          })
          .filter(Boolean);

        const inDomain = mapped.filter((pt) => pt.x >= safeMinNum && pt.x <= safeMaxNum);
        const selected = inDomain.length >= 2
          ? inDomain
          : mapped.map((pt) => ({ ...pt, x: clamp(pt.x, safeMinNum, safeMaxNum) }));

        let maxY = 0;
        for (let i = 0; i < selected.length; i++) {
          if (selected[i].y > maxY) maxY = selected[i].y;
        }
        calibratedKdeData = maxY > 0
          ? selected.map((pt) => ({ ...pt, y: pt.y / maxY }))
          : selected;
      }

      return {
        ...base,
        data: {
          ...base.data,
          kdeData: calibratedKdeData,
          calibrationSummary,
          diagnostics: {
            ...(base.data.diagnostics || {}),
            calibrationSummary,
            modelHealth,
            modelWeight
          },
          healthAdjustedProb: base.data.healthAdjustedProb ?? healthAdjustedProb,
          probabilityLower: base.data.probabilityLower ?? probabilityLower,
          probabilityUpper: base.data.probabilityUpper ?? probabilityUpper
        }
      };
    }

    return base;
  }, [
    activeId,
    statsData,
    simulationData,
    calibrationSummary,
    modelHealth,
    modelWeight,
    healthAdjustedProb,
    probabilityLower,
    probabilityUpper,
    minScore,
    maxScore,
    projectedMean,
    calibrationPenalty,
    forecastCalibration
  ]);

  const subjectSimPlans = useMemo(() => {
    if (!enablePerSubject) return [];
    if (!statsData?.categoryStats?.length) return [];
    if (simulationData?.status !== 'ready') return [];

    const { subjectImmunityMap } = getFlashcardImmunity(flashcardDecks);
    const isFutureHorizon = !effectiveSimulateToday && projectDays > 0;

    return statsData.categoryStats
      .filter(cat => cat.weight > 0)
      .map(cat => {
        const catMaxScore = isStrictNum(cat.maxScore) && Number(cat.maxScore) > 0 ? Number(cat.maxScore) : maxScore;
        const catMinScore = isStrictNum(cat.minScore) ? Number(cat.minScore) : minScore;

        const currentBaseline = cat.temporalBayesianMean ?? cat.bayesianMean ?? cat.mean;

        // T-004 FIX: trend pode vir como string ('up'/'down'/'stable').
        const rawTrend = cat.trendValue ?? cat.trend ?? 0;
        const trendPer30Days = Number.isFinite(Number(rawTrend)) ? Number(rawTrend) : 0;

        const projectedDaysAmortized = LOG_DAMPING_FACTOR * Math.log(1 + projectDays / LOG_DAMPING_FACTOR);
        const dailyTrend = trendPer30Days / 30;

        let totalTrendProjection = dailyTrend * projectedDaysAmortized;

        try {
          const simHistory = cat.simuladoStats?.history || cat.history || [];

          if (Array.isArray(simHistory) && simHistory.length >= 4) {
            const nl = computeNonLinearTrend(simHistory, catMaxScore, { minScore: catMinScore });

            if (nl && nl.logTimeFit && Math.abs(nl.slope) > 0) {
              const nlWeight = modelWeight;
              const validDatesMs = simHistory
                .filter(h => h && h.valid !== false && (h.date || h.createdAt))
                .map(h => normalizeDate(h.date || h.createdAt)?.getTime())
                .filter(Number.isFinite)
                .sort((a, b) => a - b);
              const tEnd = validDatesMs.length >= 2
                ? Math.max(0, (validDatesMs[validDatesMs.length - 1] - validDatesMs[0]) / 86400000)
                : 0;
              // M11 FIX: usar projectDays bruto dentro de log1p (evita duplo amortecimento log(log(t)))
              const nlProjection = nl.slope * (Math.log1p(tEnd + projectDays) - Math.log1p(tEnd));
              totalTrendProjection = totalTrendProjection * (1 - nlWeight) + nlProjection * nlWeight;
            }
          }
        } catch {
          // ignore
        }

        // FIX: reduzir projeção quando a tendência é fraca perto da incerteza
        const trendUncertainty = Number(cat.temporalBayesianSd ?? cat.bayesianSd ?? cat.sd ?? 0);
        const trendSignificance = Math.abs(trendPer30Days) / Math.max(1e-6, trendUncertainty);

        if (trendSignificance < 0.5) {
          totalTrendProjection *= 0.5;
        }

        const catRange = Math.max(1e-9, catMaxScore - catMinScore);

        // T-005 FIX: limitar projeção de tendência a ±15% do domínio da disciplina.
        totalTrendProjection = safeClamp(
          totalTrendProjection,
          -0.15 * catRange,
          0.15 * catRange,
          0
        );

        const baseline = isFutureHorizon
          ? safeClamp(
            currentBaseline + totalTrendProjection,
            catMinScore,
            catMaxScore,
            currentBaseline
          )
          : currentBaseline;

        // M11 FIX: expandir incerteza no modo Futuro proporcionalmente ao horizonte de projeção
        // e propagar flashcardImmunity da disciplina.
        const rawSubjSd = Number(cat.temporalBayesianSd ?? cat.bayesianSd ?? cat.sd ?? 0);
        const subjSd = isFutureHorizon
          ? regularizeVolatility(rawSubjSd, projectDays, cat.n || 1, catRange) * Math.sqrt(1 + Math.min(1, projectDays / 90))
          : regularizeVolatility(rawSubjSd, 0, cat.n || 1, catRange);
        const subjImmunity = subjectImmunityMap[String(cat.name || '').toLowerCase().trim()] ?? 1.0;

        // ✅ LOTE-01 FIX: meta projetada no INTERVALO real, respeitando minScore e historicalCutoffs
        const validHistCutoffs = Array.isArray(historicalCutoffs)
          ? historicalCutoffs.map(Number).filter(Number.isFinite)
          : [];
        const effectiveGlobalTarget = validHistCutoffs.length > 0
          ? validHistCutoffs.reduce((a, b) => a + b, 0) / validHistCutoffs.length
          : Number(debouncedTarget);
        const globalRange = Math.max(1e-9, Number(maxScore) - Number(minScore));
        const targetRatio = clamp((effectiveGlobalTarget - Number(minScore)) / globalRange, 0, 1);
        const subjectTarget = clamp(catMinScore + targetRatio * catRange, catMinScore, catMaxScore);
        const simulationsCount = Math.min(dynamicSimulations || 2000, 3000);

        const simRowsSig = Array.isArray(rawSimuladoRows)
          ? rawSimuladoRows
            .map(r => `${r?.id || ''}:${r?.date || ''}:${r?.categoryId || ''}:${r?.score ?? r?.correct ?? ''}:${r?.total ?? ''}`)
            .join(',')
          : '';
        // ✅ Cache por matéria com TTL (Performance #16)
        const simKey = [
          activeId || 'none',
          cat.id || '',
          cat.name,
          Number(baseline).toFixed(3),
          Number(subjSd).toFixed(3),
          Number(cat.bayesianCI?.ciLow ?? 0).toFixed(3),
          Number(cat.bayesianCI?.ciHigh ?? 0).toFixed(3),
          Number(subjectTarget).toFixed(3),
          simulationsCount,
          catMinScore,
          catMaxScore,
          cat.n || 0,
          projectDays,
          effectiveSimulateToday ? 1 : 0,
          Number(subjImmunity).toFixed(3),
          Number(calibrationPenalty || 0).toFixed(4),
          simRowsSig.length
        ].join('|') + '|' + simRowsSig;

        return {
          cat,
          catMinScore,
          catMaxScore,
          catRange,
          baseline,
          subjectTarget,
          simKey,
          simInput: {
            mean: baseline,
            sd: subjSd,
            targetScore: subjectTarget,
            simulations: simulationsCount,
            categoryName: cat.name,
            minScore: catMinScore,
            maxScore: catMaxScore,
            flashcardImmunity: subjImmunity,
            historyLength: cat.n || 0,
            bayesianCI: cat.bayesianCI ? { ...cat.bayesianCI, n: cat.bayesianCI.n ?? (cat.n || 1) } : null
          }
        };
      });
  }, [
    activeId,
    statsData,
    debouncedTarget,
    simulationData?.status,
    maxScore,
    effectiveSimulateToday,
    projectDays,
    minScore,
    modelWeight,
    rawSimuladoRows,
    dynamicSimulations,
    calibrationPenalty,
    flashcardDecks,
    historicalCutoffs,
    enablePerSubject
  ]);

  // Executa simulações por matéria fora da main thread quando Worker está disponível
  useEffect(() => {
    if (!enablePerSubject || simulationData?.status !== 'ready' || subjectSimPlans.length === 0) return;
    if (typeof Worker === 'undefined') return;

    const uncached = [];
    for (let i = 0; i < subjectSimPlans.length; i++) {
      const plan = subjectSimPlans[i];
      if (!getCachedSubjectSim(plan.simKey)) {
        uncached.push({ simKey: plan.simKey, input: plan.simInput });
      }
    }
    if (uncached.length === 0) return;

    let cancelled = false;
    runSubjectBatch(uncached, rawSimuladoRows)
      .then((results) => {
        if (cancelled || !isMountedRef.current) return;
        let updated = false;
        for (let i = 0; i < results.length; i++) {
          const entry = results[i];
          if (entry?.simKey && entry?.result) {
            setCachedSubjectSim(entry.simKey, entry.result);
            updated = true;
          }
        }
        if (updated) {
          setSubjectBatchTick(t => t + 1);
        }
      })
      .catch(() => {
        if (cancelled || !isMountedRef.current) return;
        for (let i = 0; i < uncached.length; i++) {
          const entry = uncached[i];
          const res = simulateNormalDistribution({ ...entry.input, simuladoRows: rawSimuladoRows });
          setCachedSubjectSim(entry.simKey, res);
        }
        setSubjectBatchTick(t => t + 1);
      });

    return () => {
      cancelled = true;
    };
  }, [enablePerSubject, simulationData?.status, subjectSimPlans, rawSimuladoRows, runSubjectBatch]);

  const perSubjectProbs = useMemo(() => {
    void subjectBatchTick;
    if (!subjectSimPlans.length) return [];

    return subjectSimPlans
      .map(plan => {
        const { cat, catRange, baseline, subjectTarget, simKey, simInput } = plan;
        let result = getCachedSubjectSim(simKey);
        if (!result) {
          // Sem Web Worker (testes Vitest/SSR), mantém fallback síncrono imediato
          if (typeof Worker !== 'undefined') {
            return null;
          }
          result = simulateNormalDistribution({
            ...simInput,
            simuladoRows: rawSimuladoRows
          });
          setCachedSubjectSim(simKey, result);
        }

        const subjDiag = {
          ...(result.diagnostics || {}),
          trendType: result.trendType || 'linear',
          calibrationSummary,
          modelHealth,
          modelWeight
        };

        // M11 FIX: alinhar perSubjectProbs com probabilityData global — aplicar apenas shrinkage
        // de calibração/saúde degradada, sem dupla contagem de largura do IC nem reversão via modelHealth > 0.7.
        const effectiveSubjPenalty = modelHealth > 0.7
          ? calibrationPenalty * (1 - ((modelHealth - 0.7) / 0.3) * 0.3)
          : calibrationPenalty;
        let subjProb = shrinkProbabilityToNeutral(result.probability, effectiveSubjPenalty, 50, 0.5);
        if (modelHealth < 0.5) {
          const healthFactor = (0.5 - modelHealth) / 0.5;
          subjProb = shrinkToNeutral(subjProb, healthFactor * 0.15, 50);
        }

        let subjConfFactor = 0;
        if (result.ciConformalLow != null && result.ciConformalHigh != null) {
          const subjConfWidth = result.ciConformalHigh - result.ciConformalLow;
          if (subjConfWidth > 0) {
            subjConfFactor = Math.min(0.15, subjConfWidth / (catRange * 1.5)) * (1 - modelWeight);
          }
        }

        const subjUncertainty =
          ((1 - modelHealth) * 10) +
          (calibrationPenalty * 30) +
          (subjConfFactor * 18);

        return {
          name: cat.name,
          categoryId: cat.id ?? cat.key,
          minScore: simInput.minScore, maxScore: simInput.maxScore,
          simulations: simInput.simulations,
          targetScore: subjectTarget,
          prob: clamp(subjProb, 0, 100),
          probabilityLower: clamp(subjProb - subjUncertainty, 0, 100),
          probabilityUpper: clamp(subjProb + subjUncertainty, 0, 100),
          mean: baseline,
          trend: cat.trend,
          diagnostics: subjDiag,
          ciConformalLow: result.ciConformalLow,
          ciConformalHigh: result.ciConformalHigh,
          ciLow: result.ciConformalLow ?? result.ci95Low,
          ciHigh: result.ciConformalHigh ?? result.ci95High,
          modelHealth,
          modelWeight,
          healthAdjustedProb: clamp(
            subjProb * modelHealth + (50 * (1 - modelHealth)),
            0,
            100
          )
        };
      })
      .filter(Boolean); // ordem estável = ordem das categorias (idêntica nos dois gauges)
  }, [
    subjectSimPlans,
    subjectBatchTick,
    rawSimuladoRows,
    modelHealth,
    modelWeight,
    calibrationSummary,
    calibrationPenalty
  ]);

  useEffect(() => {
    // T-015 FIX: não gravar calibração de subjects em modo "hoje" ou durante viagem no tempo
    const isTimeTravelingSubj = timeIndex >= 0 && timeIndex < timelineDates.length - 1;
    if (projectDays <= 0 || isTimeTravelingSubj || simulationData?.contestId !== activeId) return;

    if (!perSubjectProbs || perSubjectProbs.length === 0 || simulationData?.status !== 'ready') return;

    try {
      const hash = `${pureStatsHash}-${debouncedTarget}`;
      if (lastRecordedSubjectPredsRef.current === hash) return;

      lastRecordedSubjectPredsRef.current = hash;

      const storeState = useAppStore.getState();
      const setDataFn = storeState.setData;
      if (!setDataFn) return;

      if (storeState.appState?.activeId !== activeId) return;
      const existingContest = storeState.appState?.contests?.[activeId];
      const existingEvents = Object.values(existingContest?.calibrationEvents || {});
      const today = getDateKey(new Date());

      const newEvents = [];
      perSubjectProbs.forEach(subj => {
        if (subj.prob == null) return;

        const catName = subj.name || 'subject';
        const prob01 = Number(subj.prob) / 100;
        const targetVal = subj.targetScore != null ? subj.targetScore : debouncedTarget;
        const nextEffN = subj.diagnostics?.effectiveN ?? null;

        const lastSubjEv = [...existingEvents].reverse().find(e => e && e.horizonDays === projectDays &&
          (subj.categoryId != null ? e.categoryId === String(subj.categoryId) : e.category === catName));
        if (lastSubjEv && lastSubjEv.observed == null) {
          const prevDay = getDateKey(lastSubjEv.timestamp);
          const sameDay = Boolean(today && prevDay && prevDay === today);
          const sameProb = Number.isFinite(Number(lastSubjEv.probability)) && Math.abs(Number(lastSubjEv.probability) - prob01) < 0.005;
          const sameTarget = Number.isFinite(Number(lastSubjEv.targetScore)) && Math.abs(Number(lastSubjEv.targetScore) - Number(targetVal)) <= 0.1;
          const sameEffN = (lastSubjEv.effectiveN ?? null) === (Number.isFinite(Number(nextEffN)) ? Number(nextEffN) : null);
          if (sameDay && sameProb && sameTarget && sameEffN) return;
        }

        const ev = recordPredictionEvent({
          timestamp: Date.now(),
          probability: prob01,
          targetScore: targetVal,
          horizonDays: projectDays,
          categoryId: subj.categoryId, minScore: subj.minScore, maxScore: subj.maxScore,
          forecastMean: subj.mean, forecastLow: subj.ciLow, forecastHigh: subj.ciHigh,
          sims: subj.simulations,
          category: catName,
          effectiveN: nextEffN
        });

        if (ev) newEvents.push(ev);
      });

      if (newEvents.length > 0) {
        setDataFn(contest => {
          const evs = Object.values(contest.calibrationEvents || {});
          return { ...contest, calibrationEvents: trimForecastHistory([...evs, ...newEvents]) };
        });
      }
    } catch {
      // ignore
    }
  }, [
    perSubjectProbs, activeId, simulationData?.contestId,
    debouncedTarget,
    simulationData?.status,
    pureStatsHash,
    // T-015 FIX: dependência explícita do modo futuro/hoje
    projectDays,
    timeIndex,
    timelineDates.length
  ]);

  const derivedMetrics = useMemo(() => {
    let sd = simulationData?.data?.sd ?? 0;
    let sdLeft = simulationData?.data?.sdLeft ?? sd;
    let sdRight = simulationData?.data?.sdRight ?? sd;

    let ci95Low = simulationData?.data?.ciConformalLow ?? simulationData?.data?.ci95Low ?? 0;
    let ci95High = simulationData?.data?.ciConformalHigh ?? simulationData?.data?.ci95High ?? 0;

    if (simulationData?.data?.ciConformalLow != null) {
      ci95Low = simulationData.data.ciConformalLow;
      ci95High = simulationData.data.ciConformalHigh;
    }

    const effectiveDrift = simulationData?.data?.diagnostics?.effectiveDriftSlope ?? (simulationData?.data?.drift / 30 || 0);

    if (calibrationPenalty > 0 && !statsData?.__calibratedInStatsData) {
      const ciMid = (ci95Low + ci95High) / 2;
      const ciExpand = 1 + (calibrationPenalty * 2.5);

      ci95Low = Math.max(minScore, ciMid - ((ciMid - ci95Low) * ciExpand));
      ci95High = Math.min(maxScore, ciMid + ((ci95High - ciMid) * ciExpand));

      sd = sd * (1 + calibrationPenalty * 2.5);
      sdLeft = sdLeft * (1 + calibrationPenalty * 2.5);
      sdRight = sdRight * (1 + calibrationPenalty * 2.5);
    }

    // T-017 FIX: domínio seguro para evitar divisão por zero ou negativa
    const domainWidth = Math.max(1e-9, Number(maxScore) - Number(minScore));
    const safeMinNum = isStrictNum(minScore) ? Number(minScore) : 0;
    const safeMaxNum = isStrictNum(maxScore) ? Number(maxScore) : 100;

    const biasShiftPts = (Number(forecastCalibration?.biasCorrectionPct) || 0) * domainWidth / 100;
    const confIntervalScale = Math.max(1, Number(forecastCalibration?.intervalScale) || 1);
    const calibratedProjectedMean = Math.max(safeMinNum, Math.min(safeMaxNum, projectedMean + biasShiftPts));

    if (Math.abs(biasShiftPts) > 1e-6 || confIntervalScale > 1) {
      const shiftedMid = ((ci95Low + ci95High) / 2) + biasShiftPts;
      const halfLow = Math.max(0, ((ci95Low + ci95High) / 2) - ci95Low) * confIntervalScale;
      const halfHigh = Math.max(0, ci95High - ((ci95Low + ci95High) / 2)) * confIntervalScale;
      ci95Low = Math.max(safeMinNum, Math.min(safeMaxNum, shiftedMid - halfLow));
      ci95High = Math.max(ci95Low, Math.min(safeMaxNum, shiftedMid + halfHigh));
      sd *= confIntervalScale;
      sdLeft *= confIntervalScale;
      sdRight *= confIntervalScale;
    }

    const icWidth = ci95High - ci95Low;

    const saturation = Math.min(1, domainWidth > 0 ? icWidth / domainWidth : 1);
    const projectionConfidence = Math.max(0, 1 - Math.pow(saturation, 1.5));

    // B4 FIX: quando historicalCutoffs está preenchido, o motor MC avalia contra a média dos cortes históricos
    const validCutoffs = Array.isArray(historicalCutoffs)
      ? historicalCutoffs.map(Number).filter(Number.isFinite)
      : [];
    const hasHistoricalCutoffs = validCutoffs.length > 0;
    const effectiveDisplayTarget = hasHistoricalCutoffs
      ? validCutoffs.reduce((a, b) => a + b, 0) / validCutoffs.length
      : debouncedTarget;

    // FIX: piso mínimo de volatilidade para evitar probabilidade degenerada
    const safeSdForTrend = Math.max(
      Number.isFinite(sd) && sd > 0 ? sd : 1,
      domainWidth * 0.02
    );

    const pTrend = normalCDF_complement((effectiveDisplayTarget - calibratedProjectedMean) / safeSdForTrend) * 100;
    const biasBlend = forecastCalibration?.sampleSize >= 2 && Math.abs(biasShiftPts) > 1e-6
      ? Math.min(0.5, forecastCalibration.sampleSize / (forecastCalibration.sampleSize + 6))
      : 0;
    const pAdjusted = biasBlend > 0
      ? Math.max(0, Math.min(100, probability * (1 - biasBlend) + pTrend * biasBlend))
      : probability;

    const nHistory = Array.isArray(statsData?.globalHistory)
      ? statsData.globalHistory.length
      : (timelineDates?.length || 0);

    const confidenceObj = getConfidenceTier({
      calibrationPenalty,
      volatility: sd,
      sampleSize: nHistory,
      maxScore: safeMaxNum,
      minScore: safeMinNum
    });

    const explanations = buildHumanExplanation({
      calibrationPenalty,
      volatility: sd,
      trend: (calibratedProjectedMean - currentMean),
      confidenceTier: confidenceObj.tier,
      intervalWidth: ci95High - ci95Low,
      maxScore: safeMaxNum,
      minScore: safeMinNum
    });

    // B1 FIX: comparar a média RECENTE (últimos 2–3 simulados) contra a linha de base ANTERIOR,
    // em vez de passar currentMean === bayesianMean (o que zerava diff e desativava o detector de queda).
    const gHist = Array.isArray(statsData?.globalHistory) ? statsData.globalHistory : [];
    let driftRecentMean = currentMean;
    let driftBaselineMean = statsData?.bayesianMean ?? currentMean;
    if (gHist.length >= 4) {
      const recentWindow = Math.min(3, Math.floor(gHist.length / 2));
      const recentSlice = gHist.slice(-recentWindow);
      const earlierSlice = gHist.slice(0, -recentWindow);
      const avgOf = (arr) => arr.reduce((acc, item) => acc + (Number(item?.score) || 0), 0) / Math.max(1, arr.length);
      driftRecentMean = avgOf(recentSlice);
      driftBaselineMean = avgOf(earlierSlice);
    }

    const driftAlerts = detectPerformanceDrift({
      recentMean: driftRecentMean,
      baselineMean: driftBaselineMean,
      recentVolatility: sdLeft,
      maxScore: safeMaxNum,
      minScore: safeMinNum
    });

    const humanVol = humanizeVolatility(sdLeft, safeMaxNum, safeMinNum);

    try {
      validatePrediction({
        probability: pAdjusted,
        interval: { low: ci95Low, high: ci95High },
        confidenceTier: confidenceObj.tier
      });
    } catch (e) {
      console.error('Monte Carlo Validation Error:', e);
    }

    return {
      sd,
      sdLeft,
      sdRight,
      ci95Low,
      ci95High,
      saturation,
      projectionConfidence,
      pAdjusted,
      pTrend,
      probability: pAdjusted,
      probabilityLower,
      probabilityUpper,
      rawProbability,
      probabilityUncertainty,
      effectiveDisplayTarget,
      hasHistoricalCutoffs,
      confidenceTier: confidenceObj.label,
      confidenceColor: confidenceObj.tier === 'HIGH'
        ? 'text-emerald-400'
        : confidenceObj.tier === 'MEDIUM'
          ? 'text-amber-400'
          : 'text-rose-400',
      confidenceObj,
      explanations,
      humanVol,
      driftAlerts,
      ciConformalLow: simulationData?.data?.ciConformalLow,
      ciConformalHigh: simulationData?.data?.ciConformalHigh,
      trendType: simulationData?.data?.trendType || 'linear',
      calibrationSummary,
      forecastCalibration,
      calibratedProjectedMean,
      rawProjectedMean: projectedMean,
      effectiveDrift,
      modelHealth,
      modelWeight
    };
  }, [
    simulationData?.data,
    maxScore,
    minScore,
    debouncedTarget,
    historicalCutoffs,
    projectedMean,
    calibrationPenalty,
    currentMean,
    statsData,
    timelineDates,
    probability,
    probabilityLower,
    probabilityUpper,
    rawProbability,
    probabilityUncertainty,
    calibrationSummary,
    forecastCalibration,
    modelHealth,
    modelWeight
  ]);

  useMonteCarloHistoryRecorder({
    activeId,
    simulationData,
    timeIndex,
    timelineDates,
    effectiveSimulateToday,
    projectDays,
    goalDate,
    debouncedTarget,
    currentMean,
    projectedMean: derivedMetrics.calibratedProjectedMean,
    pAdjusted: derivedMetrics.pAdjusted,
    ci95Low: derivedMetrics.ci95Low,
    ci95High: derivedMetrics.ci95High,
    calibrationSummary: derivedMetrics.calibrationSummary,
    trendType: derivedMetrics.trendType,
    effectiveDrift: derivedMetrics.effectiveDrift,
    modelHealth: derivedMetrics.modelHealth,
    modelWeight: derivedMetrics.modelWeight,
    recordMonteCarloSnapshot
  });

  const memoizedStats = useMemo(() => ({
    statsData,
    simulationData: effectiveSimulationData,
    perSubjectProbs,
    projectDays,
    isGoalDateExpired,
    debouncedTarget,
    effectiveWeights,
    setWeights,
    probability,
    probabilityLower,
    probabilityUpper,
    rawProbability,
    projectedMean: derivedMetrics.calibratedProjectedMean,
    rawProjectedMean: projectedMean,
    currentMean,
    healthAdjustedProb: healthAdjustedProb ?? clamp(
      (probability || 0) * (modelHealth || 0.5) + (50 * (1 - (modelHealth || 0.5))),
      0,
      100
    ),
    ...derivedMetrics,
    equalWeightsMode,
    setEqualWeightsMode,
    calibrationPenalty,
    calibrationSummary,
    trendType: derivedMetrics.trendType || 'linear',
    effectiveDrift: derivedMetrics.effectiveDrift,
    modelHealth: derivedMetrics.modelHealth,
    modelWeight: derivedMetrics.modelWeight
  }), [
    statsData,
    effectiveSimulationData,
    perSubjectProbs,
    projectDays,
    isGoalDateExpired,
    debouncedTarget,
    effectiveWeights,
    setWeights,
    probability,
    probabilityLower,
    probabilityUpper,
    rawProbability,
    projectedMean,
    currentMean,
    healthAdjustedProb,
    derivedMetrics,
    equalWeightsMode,
    setEqualWeightsMode,
    calibrationPenalty,
    calibrationSummary,
    modelHealth
  ]);

  return useMemo(() => ({
    ...memoizedStats,
    isFlashing: false
  }), [memoizedStats]);
}

function useMonteCarloHistoryRecorder({
  activeId,
  simulationData,
  timeIndex,
  timelineDates,
  effectiveSimulateToday,
  projectDays,
  goalDate,
  debouncedTarget,
  currentMean,
  projectedMean,
  pAdjusted,
  ci95Low,
  ci95High,
  calibrationSummary,
  trendType,
  effectiveDrift,
  modelHealth,
  modelWeight,
  recordMonteCarloSnapshot
}) {
  const lastRecordTime = useRef(0);
  const lastRecordHash = useRef('');

  useEffect(() => {
    const prob = Number.isFinite(pAdjusted) ? pAdjusted : 0;
    const isTimeTraveling = timeIndex >= 0 && timeIndex < timelineDates.length - 1;
    const safeTargetNumCheck = Number.isFinite(Number(debouncedTarget)) ? Number(debouncedTarget) : 0;
    const simTargetUsed = Number(simulationData?.data?.targetUsed);
    const targetMatchesSim = Number.isFinite(simTargetUsed) && Math.abs(simTargetUsed - safeTargetNumCheck) <= 0.05;

    if (
      simulationData?.status === 'ready' &&
      targetMatchesSim &&
      Number.isFinite(prob) &&
      prob >= 0 &&
      !effectiveSimulateToday &&
      !isTimeTraveling &&
      activeId
    ) {
      const doRecord = () => {
        const today = getDateKey(new Date());
        const currentProb = Number(prob.toFixed(1));
        const safeTargetNum = Number.isFinite(Number(debouncedTarget)) ? Number(debouncedTarget) : 0;

        const hash = `${activeId}-${today}-${currentProb}-${safeTargetNum.toFixed(1)}`;
        if (hash === lastRecordHash.current) return;

        const rawHistory = useAppStore.getState().appState?.contests?.[activeId]?.monteCarloHistory || [];
        const safeHistory = Array.isArray(rawHistory) ? rawHistory : Object.values(rawHistory || {});
        const existing = safeHistory.find(h => h && h.date === today && !h.categoryId) || null;

        const currentTarget = Number(safeTargetNum.toFixed(1));
        // FIX: converter existing.probability/prob/target para Number antes de .toFixed(1)
        const rawExistingProb = Number(existing?.probability ?? existing?.prob ?? 0);
        const rawExistingTarget = Number(existing?.target ?? 0);
        const existingProb = Number((Number.isFinite(rawExistingProb) ? rawExistingProb : 0).toFixed(1));
        const existingTarget = Number((Number.isFinite(rawExistingTarget) ? rawExistingTarget : 0).toFixed(1));

        const targetChanged = !existing || Math.abs(existingTarget - currentTarget) > 0.05;

        const isCICollapsed = existing && Number.isFinite(existing.mean) && Number.isFinite(existing.ci95Low)
          ? Math.abs(existing.mean - existing.ci95Low) < 0.01
          : false;

        const needsUpdate = !existing || existing.ci95Low === undefined || (isCICollapsed && projectDays > 0);
        const probChanged = existing && Math.abs(existingProb - currentProb) > 0.3;

        if (probChanged || targetChanged || needsUpdate) {
          lastRecordTime.current = Date.now();
          lastRecordHash.current = hash;

          recordMonteCarloSnapshot(today, prob, {
            mean: Number((Number(currentMean) || 0).toFixed(2)),
            projectedMean: Number((Number(projectedMean) || 0).toFixed(2)),
            ci95Low: Number((Number(ci95Low) || 0).toFixed(2)),
            ci95High: Number((Number(ci95High) || 0).toFixed(2)),
            target: Number(safeTargetNum.toFixed(2)),
            targetDate: goalDate,
            trendType: trendType || 'linear',
            effectiveDrift: Number((effectiveDrift || 0).toFixed(4)),
            calibrationBrier: (calibrationSummary && calibrationSummary.avgBrier !== null && calibrationSummary.avgBrier !== undefined && Number.isFinite(Number(calibrationSummary.avgBrier)))
              ? Number(Number(calibrationSummary.avgBrier).toFixed(4))
              : null,
            modelHealth: Number((modelHealth || 0.5).toFixed(3)),
            modelWeight: Number((modelWeight || 0.25).toFixed(3))
          });
        }
      };

      const now = Date.now();
      const timeSinceLast = now - lastRecordTime.current;

      if (timeSinceLast < 5000) {
        const timerId = setTimeout(doRecord, 5000 - timeSinceLast);
        return () => clearTimeout(timerId);
      } else {
        doRecord();
      }
    }
  }, [
    simulationData?.status,
    simulationData?.data?.targetUsed,
    effectiveSimulateToday,
    recordMonteCarloSnapshot,
    timeIndex,
    timelineDates,
    currentMean,
    projectedMean,
    debouncedTarget,
    activeId,
    ci95Low,
    ci95High,
    pAdjusted,
    goalDate,
    projectDays,
    calibrationSummary,
    effectiveDrift,
    modelHealth,
    modelWeight,
    trendType
  ]);
}

