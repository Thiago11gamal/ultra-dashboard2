import React, { useState, useEffect, useMemo, useCallback, useRef } from 'react';
import {
    Brain,
    Zap,
    AlertCircle,
    ArrowUpRight,
    ArrowDownRight,
    ShieldCheck,
    Dna,
    List,
    BookOpen
} from 'lucide-react';
import { motion as Motion, AnimatePresence } from 'framer-motion';
import { useAppStore } from '../store/useAppStore';
import { useShallow } from 'zustand/react/shallow';
import { useMonteCarloStats } from '../hooks/useMonteCarloStats';
import { calculateAdaptiveSlope } from '../engine/projection.js';
import PageHeader from '../components/header/PageHeader';
import AICoachView from '../components/AICoachView';
import CoachMenuNav from '../components/coach/CoachMenuNav';
import CoachControlCenter from '../components/coach/CoachControlCenter';
import { AdaptiveMaturityBadge } from '../components/ui/AdaptiveMaturityBadge';
import { QuickStat, GovernanceBanner } from '../components/coach/CoachHeaderWidgets';
import MonteCarloDebugger from '../components/MonteCarloDebugger';
import ReliabilityCurveChart from '../components/charts/ReliabilityCurveChart';
import { CalibrationDriftChart } from '../components/charts/Coach/CalibrationDriftChart';
import { getFlashcardDueTodayCount } from '../utils/analytics';
import { useSubscription } from '../hooks/useSubscription';
import { useAuth } from '../context/useAuth';
import { PageErrorBoundary } from '../components/ErrorBoundary';
import { getSuggestedFocus, generateDailyGoals, clearMcCache, clearUrgencyCache, clearTopicsCache, getCombinedHistory } from '../utils/coachLogic';
import { useToast } from '../hooks/useToast';
import { useNavigate } from 'react-router-dom';
import { logCalibrationTelemetryEvent } from '../utils/calibrationTelemetry';
import { CRITICAL_BRIER_THRESHOLD, HIGH_PENALTY_THRESHOLD, ALERT_COOLDOWN_MS } from '../utils/calibration.js';
import { displaySubject } from '../utils/displaySubject';
import { formatDateTimePtBR, toDateMs, getDateKey } from '../utils/dateHelper';
import { getSafeId } from '../utils/idGenerator';
import { ensureCoachTaskId } from '../utils/coachTaskId';
import { getCalibrationKey, getCalibrationHistoryFor } from '../utils/coachSafe';
import { isSystemAlertTask } from '../utils/coachText';
import { resolveUserTargetScorePoints } from '../utils/scoreHelper';
import { computeCategorySimCounts, reconcileContestCategoriesHistory, isRealSimuladoRow } from '../utils/simuladoReconciler';
import { getCoachFeature } from '../utils/coachFeatures';
import { setCoachFeatureContestScope, readFlags, subscribeFlags } from '../utils/coachFeatureStore';
import { loadPersistedCoachFlags } from '../engine/optimization/flagOptimizer';
import { isSubjectMatch, normalize } from '../utils/normalization';
import { isAdminUser, syncAdminCoachFlags } from '../utils/adminAccess';
import {
    loadCausalModel,
    buildCausalEventsFromHistory,
    trainCausalModel,
    rerankCoachTasksWithCausalPolicy,
    mergeSimuladosWithCategoryHistory
} from '../utils/coachCausal';
import { saveEvaluationResult } from '../utils/coachEvaluation';

const isAnalysisEqual = (a, b, seen = new WeakSet(), depth = 0) => {
    if (Object.is(a, b)) return true;
    if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
    if (depth > 8) return false;
    if (seen.has(a)) return false;
    const isArrA = Array.isArray(a);
    if (isArrA !== Array.isArray(b)) return false;
    if (isArrA) {
        if (a.length !== b.length) return false;
        seen.add(a);
        for (let i = 0; i < a.length; i++) {
            if (!isAnalysisEqual(a[i], b[i], seen, depth + 1)) return false;
        }
        return true;
    }
    const keysA = Object.keys(a);
    const keysB = Object.keys(b);
    if (keysA.length !== keysB.length) return false;
    seen.add(a);
    for (let i = 0; i < keysA.length; i++) {
        const key = keysA[i];
        if (!Object.prototype.hasOwnProperty.call(b, key)) return false;
        if (!isAnalysisEqual(a[key], b[key], seen, depth + 1)) return false;
    }
    return true;
};

const getSafeCategoryKey = (value) => {
    if (value === null || value === undefined || value === '') return '';
    if (typeof value === 'number' && Number.isFinite(value)) return String(value);
    if (value && typeof value === 'object' && value.id != null) {
        if (typeof value.id === 'number' && Number.isFinite(value.id)) return String(value.id);
    }
    const id = getSafeId(value);
    if (!id || id === 'task-null-sentinel') return '';
    return String(id).trim();
};

// BUG-09 FIX: displaySubject moved to src/utils/displaySubject.js (single source of truth)

const CALIBRATION_HISTORY_RETENTION_MS = 1000 * 60 * 60 * 24 * 45; // 45 dias
const CALIBRATION_ALERT_CACHE_MAX = 200;
// P15 PERF FIX: Freeze for referential stability (matches pattern used elsewhere)
const EMPTY_ARRAY = Object.freeze([]);

export default function Coach() {
    const isMountedRef = useRef(true);
    const topRef = useRef(null);
    const calibrationAlertCacheRef = useRef(new Map());
    const [suggestedFocus, setSuggestedFocus] = useState(null);
    const lastPushedScoreRef = useRef(null);
    const activeId = useAppStore(state => state.appState.activeId);

    // LEAK-MCCACHE FIX: limpar o cache do Monte Carlo ao trocar de concurso.
    // O hash já previne resultados errados, mas entradas do concurso anterior
    // ocupam memória desnecessariamente até o cap de 50 ser atingido.
    useEffect(() => {
        clearMcCache();
        clearUrgencyCache();
        clearTopicsCache();
        // G-03 FIX: Limpar cache de alertas ao trocar de concurso
        calibrationAlertCacheRef.current.clear();
        lastPersistByCategoryRef.current.clear();
        lastPushedScoreRef.current = null;

        const timer = setTimeout(() => {
            if (isMountedRef.current) {
                setSuggestedFocus(null);
            }
        }, 0);
        return () => clearTimeout(timer);
    }, [activeId]);

    // G-03 FIX: Cleanup periódico do cache de alertas (evita leak)
    useEffect(() => {
        const interval = setInterval(() => {
            const now = Date.now();
            for (const [key, ts] of calibrationAlertCacheRef.current.entries()) {
                if (now - ts > ALERT_COOLDOWN_MS) calibrationAlertCacheRef.current.delete(key);
            }
        }, 60000); // a cada 60s
        return () => clearInterval(interval);
    }, []);

    useEffect(() => {
        // Garantir que a tela do Coach AI seja perfeitamente enquadrada a partir do topo
        if (typeof window !== 'undefined') {
            window.scrollTo({ top: 0, behavior: 'smooth' });
        }
        if (topRef.current) {
            const mainContainer = topRef.current.closest('main');
            if (mainContainer) {
                mainContainer.scrollTo({ top: 0, behavior: 'smooth' });
            }
        }
    }, [activeId]);

    const [flagRevision, setFlagRevision] = useState(0);
    const { currentUser } = useAuth();
    const isAdmin = isAdminUser(currentUser);

    useEffect(() => {
        const scope = activeId || 'default';
        setCoachFeatureContestScope(scope);
        if (Object.keys(readFlags(scope)).length === 0) {
            loadPersistedCoachFlags(scope);
        }
        if (isAdmin) {
            const activeContestObj = useAppStore.getState()?.appState?.contests?.[scope] || null;
            syncAdminCoachFlags(scope, activeContestObj);
        }
    }, [activeId, isAdmin]);

    useEffect(() => {
        return subscribeFlags(() => {
            if (isMountedRef.current) {
                setFlagRevision(r => r + 1);
            }
        });
    }, []);

    const data = useAppStore(useShallow(state => {
        const contest = state.appState?.contests?.[state.appState?.activeId] || {};
        return {
            simuladoRows: contest.simuladoRows,
            simulados: contest.simulados,
            categories: contest.categories,
            flashcardDecks: contest.flashcardDecks,
            user: contest.user,
            calibrationHistoryByCategory: contest.calibrationHistoryByCategory,
            calibrationOps: contest.calibrationOps,
            calibrationAuditLog: contest.calibrationAuditLog,
            maxScore: contest.maxScore,
            minScore: contest.minScore,
            studyLogs: contest.studyLogs,
            settings: contest.settings,
            coachPlan: contest.coachPlan,
            coachPlanner: contest.coachPlanner,
            coachScore: contest.coachScore,
            mcWeights: contest.mcWeights,
            mcEqualWeights: contest.mcEqualWeights ?? state.appState?.mcEqualWeights ?? true,
            historicalCutoffs: contest.historicalCutoffs,
            examGroupCutoffs: contest.examGroupCutoffs,
            examDurationMinutes: contest.examDurationMinutes,
            examTotalQuestions: contest.examTotalQuestions,
            examBoard: contest.examBoard,
            penaltyPerWrong: contest.penaltyPerWrong,
        };
    }));
    const isHydrated = useAppStore(state => state.appState.isHydrated);
    const setData = useAppStore(state => state.setData);
    const patchData = useAppStore(state => state.patchData);
    const showToast = useToast();
    const showToastRef = useRef(showToast); // FIX: Estabilização de referência para evitar loops

    useEffect(() => {
        showToastRef.current = showToast;
    }, [showToast]);

    const rawHistory = data?.simuladoRows || EMPTY_ARRAY;
    const history = useMemo(() => (Array.isArray(rawHistory) ? rawHistory : Object.values(rawHistory || {})).filter(Boolean), [rawHistory]);

    const rawSimulados = data?.simulados || EMPTY_ARRAY;
    const simulados = useMemo(() => (Array.isArray(rawSimulados) ? rawSimulados : Object.values(rawSimulados || {})).filter(Boolean), [rawSimulados]);

    const rawCategories = data?.categories || EMPTY_ARRAY;
    const currentMaxScoreForReconcile = data?.maxScore ?? data?.settings?.maxScore ?? 100;
    const currentMinScoreForReconcile = data?.minScore ?? data?.settings?.minScore ?? 0;
    const contestPenaltyForReconcile = Number(data?.penaltyPerWrong) || 0;
    const categories = useMemo(() => {
        const baseCats = (Array.isArray(rawCategories) ? rawCategories : Object.values(rawCategories || {})).filter(Boolean).map(c => ({
            ...c,
            tasks: (Array.isArray(c.tasks) ? c.tasks : Object.values(c.tasks || {})).filter(Boolean)
        }));
        if (!baseCats.length || !history.some(isRealSimuladoRow)) return baseCats;
        return reconcileContestCategoriesHistory(
            baseCats,
            history,
            currentMaxScoreForReconcile,
            currentMinScoreForReconcile,
            { penaltyPerWrong: contestPenaltyForReconcile }
        );
    }, [rawCategories, history, currentMaxScoreForReconcile, currentMinScoreForReconcile, contestPenaltyForReconcile]);

    const rawFlashcardDecks = data?.flashcardDecks || EMPTY_ARRAY;
    const flashcardDecks = useMemo(() => (Array.isArray(rawFlashcardDecks) ? rawFlashcardDecks : Object.values(rawFlashcardDecks || {})).filter(Boolean), [rawFlashcardDecks]);

    const rawStudyLogs = data?.studyLogs || EMPTY_ARRAY;
    const studyLogs = useMemo(() => (Array.isArray(rawStudyLogs) ? rawStudyLogs : Object.values(rawStudyLogs || {})).filter(Boolean), [rawStudyLogs]);
    const flashcardDue = useMemo(() => {
        return getFlashcardDueTodayCount(flashcardDecks);
    }, [flashcardDecks]);
    const userProfile = data?.user;

    const updateCoachScore = useAppStore(state => state.updateCoachScore);
    const { isPremium } = useSubscription(currentUser);
    const navigate = useNavigate();

    const [activeTab, setActiveTab] = useState('insights');
    const showControlCenter = isAdmin || getCoachFeature({ contestId: activeId }, 'useCoachControlCenter', false);

    const VALID_TABS = new Set(showControlCenter ? ['insights', 'analytics', 'control'] : ['insights', 'analytics']);
    const safeActiveTab = VALID_TABS.has(activeTab) ? activeTab : 'insights';

    useEffect(() => {
        if (activeTab && activeTab !== safeActiveTab) {
            console.warn(`[Coach.jsx] Estado de aba inválido recebido: ${activeTab}, ativando fallback.`);
        }
    }, [activeTab, safeActiveTab]);

    const [isAnalyzing, setIsAnalyzing] = useState(true);
    const [planRefreshTick, setPlanRefreshTick] = useState(0);
    const lastProcessedManualRefreshRef = useRef(0);
    const calibrationHistoryRef = useRef(data?.calibrationHistoryByCategory || {});

    useEffect(() => {
        isMountedRef.current = true;
        return () => { isMountedRef.current = false; };
    }, []);

    useEffect(() => {
        calibrationHistoryRef.current = data?.calibrationHistoryByCategory || {};
    }, [data?.calibrationHistoryByCategory]);

    const categoriesRef = useRef(data?.categories || []);
    useEffect(() => {
        categoriesRef.current = data?.categories || [];
    }, [data?.categories]);

    // Backfill de simulados agora é gerenciado no hook useMonteCarloStats via rawSimuladoRows (evita duplicação).

    const lastPersistByCategoryRef = useRef(new Map());
    const persistCalibrationMetric = useCallback((metric) => {
        if ((!metric?.categoryId && !metric?.categoryName) || !isMountedRef.current) return;

        // RATE-LIMIT: Evita loops por categoria se métricas forem emitidas em sequência rápida
        const now = Date.now();
        const normalizedCategoryId = getSafeCategoryKey(metric?.categoryId ?? metric?.categoryName);
        if (!normalizedCategoryId) return;
        const storageCategoryKey = getCalibrationKey(normalizedCategoryId) || normalizedCategoryId;

        const catKey = String(storageCategoryKey);
        if (now - (lastPersistByCategoryRef.current.get(catKey) || 0) < 500) return;

        const toFinite = (value, fallback = null) => {
            if (value === null || value === undefined || value === '') return fallback;
            const n = Number(value);
            return Number.isFinite(n) ? n : fallback;
        };
        const metricTimestamp = metric?.timestamp || now;
        const avgBrier = toFinite(metric?.avgBrier, null);
        const ece = toFinite(metric?.ece, null);
        const probability = toFinite(metric?.probability, null);
        const calibrationPenalty = toFinite(metric?.calibrationPenalty, 0);
        const reliability = Array.isArray(metric?.reliability) ? metric.reliability : [];
        const isDegraded = metric?.degraded === true ||
            calibrationPenalty >= HIGH_PENALTY_THRESHOLD ||
            (avgBrier !== null && avgBrier >= CRITICAL_BRIER_THRESHOLD);

        // DATA-QUALITY GATE: evita persistir eventos sem calibração real (ex.: n < 8 simulados onde avgBrier e ece são null)
        // que poluem o histórico, escondem a barra de formação de amostra (X/8) e geram linhas com '-' no Log de Auditoria.
        const hasUsefulSignal = avgBrier !== null || ece !== null || calibrationPenalty > 0 || reliability.length > 0 || isDegraded;
        if (!hasUsefulSignal) return;
        lastPersistByCategoryRef.current.set(catKey, now);

        const normalizedMetric = {
            ...metric,
            categoryId: normalizedCategoryId,
            categoryName: metric?.categoryName || normalizedCategoryId,
            timestamp: metricTimestamp,
            avgBrier,
            ece,
            probability,
            calibrationPenalty,
            reliability,
            degraded: isDegraded
        };

        let didSkipPersist = false;
        // BUG-3 FIX: Immer mutation pattern — explicit return undefined to document intent
        setData(prev => {
            if (!prev) return prev;
            const current = prev.calibrationHistoryByCategory || {};
            const categoryHistory = getCalibrationHistoryFor(
                current,
                storageCategoryKey,
                normalizedCategoryId,
                metric?.categoryId,
                metric?.categoryName
            );

            // Verificação de redundância (Brier + ECE + penalty + probabilidade)
            // Evita descartar eventos onde o Brier ficou estável, mas ECE/penalty mudaram.
            const lastEntry = categoryHistory[categoryHistory.length - 1];
            const hasComparableLast = lastEntry && toFinite(lastEntry?.timestamp, null) !== null;
            if (hasComparableLast) {
                const metricDelta = (currentValue, previousValue) => {
                    const curVal = toFinite(currentValue, null);
                    const prevVal = toFinite(previousValue, null);
                    if (curVal !== null && prevVal !== null) return Math.abs(prevVal - curVal);
                    if (curVal === null && prevVal === null) return 0;
                    return Infinity;
                };

                const toReliabilitySignature = (bucketList = []) => (Array.isArray(bucketList) ? bucketList : [])
                    .map((bucket) => {
                        const meanPred = toFinite(bucket?.meanPred, null);
                        const observedRate = toFinite(bucket?.observedRate, null);
                        const gap = toFinite(bucket?.gap, null);
                        const count = Number(bucket?.count) || 0;
                        return `${count}|${meanPred !== null ? meanPred.toFixed(3) : 'na'}|${observedRate !== null ? observedRate.toFixed(3) : 'na'}|${gap !== null ? gap.toFixed(3) : 'na'}`;
                    })
                    .join('::');

                const brierDelta = metricDelta(avgBrier, lastEntry.avgBrier);
                const eceDelta = metricDelta(ece, lastEntry.ece);
                const penaltyDelta = Math.abs(toFinite(lastEntry.calibrationPenalty, 0) - calibrationPenalty);
                const probabilityDelta = metricDelta(probability, lastEntry.probability);
                const reliabilitySignatureChanged =
                    toReliabilitySignature(lastEntry?.reliability) !== toReliabilitySignature(reliability);
                const degradationChanged = Boolean(lastEntry.degraded) !== Boolean(isDegraded);

                const lastBrierVal = toFinite(lastEntry.avgBrier, null);
                const lastEceVal = toFinite(lastEntry.ece, null);
                const prevBrierBase = lastBrierVal !== null ? Math.max(0.001, Math.abs(lastBrierVal)) : 0.001;
                const prevEceBase = lastEceVal !== null ? Math.max(0.001, Math.abs(lastEceVal)) : 0.001;

                // BUG 6 FIX: Lowered absolute thresholds to capture low-variance micro-movements
                const shouldSkipPersist =
                    (brierDelta < 0.001 || (brierDelta / prevBrierBase) < 0.05) &&
                    (eceDelta < 0.001 || (eceDelta / prevEceBase) < 0.05) &&
                    penaltyDelta < 0.001 &&
                    probabilityDelta < 0.01 &&
                    !reliabilitySignatureChanged;

                if (shouldSkipPersist && !degradationChanged) {
                    didSkipPersist = true;
                    return prev;
                }
            }

            const cutoff = now - CALIBRATION_HISTORY_RETENTION_MS;
            const cleaned = categoryHistory.filter(item => Number.isFinite(Number(item?.timestamp)) && Number(item.timestamp) >= cutoff);
            const nextHistory = [...cleaned, normalizedMetric].slice(-60);

            const recent7 = nextHistory.filter(item => Number(item?.timestamp || 0) >= (now - 1000 * 60 * 60 * 24 * 7));
            const recent7Brier = recent7.map(item => toFinite(item?.avgBrier, null)).filter(val => val !== null);
            const avgBrier7d = recent7Brier.length > 0
                ? recent7Brier.reduce((acc, val) => acc + val, 0) / recent7Brier.length
                : null;

            const calibrationOps = {
                ...(prev.calibrationOps || {}),
                [storageCategoryKey]: {
                    categoryName: normalizedMetric.categoryName,
                    avgBrier7d: Number.isFinite(avgBrier7d) ? Number(avgBrier7d.toFixed(4)) : null,
                    sample7d: recent7.length,
                    degraded: isDegraded,
                    updatedAt: now
                }
            };
            const nextHistoryByCategory = {
                ...(prev.calibrationHistoryByCategory || {}),
                [storageCategoryKey]: nextHistory
            };
            if (normalizedCategoryId && normalizedCategoryId !== storageCategoryKey) {
                delete calibrationOps[normalizedCategoryId];
                delete nextHistoryByCategory[normalizedCategoryId];
            }

            const calibrationAuditLog = [...(prev.calibrationAuditLog || []), {
                ...normalizedMetric,
                categoryId: storageCategoryKey,
                avgBrier7d: Number.isFinite(avgBrier7d) ? Number(avgBrier7d.toFixed(4)) : null,
                degraded: isDegraded,
                source: 'coach'
            }].slice(-500);
            return {
                calibrationHistoryByCategory: nextHistoryByCategory,
                calibrationOps,
                calibrationAuditLog
            };
        });

        if (didSkipPersist) return;

        const telemetryContestId = useAppStore.getState()?.appState?.activeId || 'default';
        if (normalizedMetric.calibrationPenalty >= HIGH_PENALTY_THRESHOLD) {
            logCalibrationTelemetryEvent({ ...normalizedMetric, contestId: telemetryContestId, eventType: 'high_penalty_alert' });
        } else {
            logCalibrationTelemetryEvent({ ...normalizedMetric, contestId: telemetryContestId });
        }

        if (isDegraded) {
            const currentTime = Date.now();
            // LEAK-CALIBRATION-CACHE FIX: antes, entradas eram removidas apenas por tamanho.
            // Entradas com >12h de idade deveriam ser prunadas para liberar memória e permitir
            // re-disparo legítimo do alerta. Agora fazemos uma varredura de cleanup antes de inserir.
            for (const [key, ts] of calibrationAlertCacheRef.current.entries()) {
                if (currentTime - ts > ALERT_COOLDOWN_MS) calibrationAlertCacheRef.current.delete(key);
            }
            const lastAlertAt = Number(calibrationAlertCacheRef.current.get(normalizedCategoryId) || 0);
            if (currentTime - lastAlertAt > ALERT_COOLDOWN_MS) {
                // VIS-FIX: avgBrier pode ser null (degradação só por penalty) → antes exibia "Brier 0.00".
                const brierLabel = avgBrier !== null ? ` (Brier ${avgBrier.toFixed(2)})` : '';
                showToastRef.current(`⚠️ Calibração crítica em ${displaySubject(normalizedMetric.categoryName || normalizedCategoryId || 'categoria', categoriesRef.current)}${brierLabel}.`, 'warning');
                calibrationAlertCacheRef.current.delete(normalizedCategoryId);
                calibrationAlertCacheRef.current.set(normalizedCategoryId, currentTime);
                if (calibrationAlertCacheRef.current.size > CALIBRATION_ALERT_CACHE_MAX && calibrationAlertCacheRef.current.size > 0) {
                    const oldestKey = calibrationAlertCacheRef.current.keys().next().value;
                    if (oldestKey !== undefined) calibrationAlertCacheRef.current.delete(oldestKey);
                }
            }
        }
    }, [setData]);

    // BUG-11 FIX: Pass explicit defaults for timeIndex and timelineDates
    const currentMaxScore = data?.maxScore ?? data?.settings?.maxScore ?? 100;
    const currentMinScore = data?.minScore ?? data?.settings?.minScore ?? 0;

    // BUG-26 FIX: Deduplicating history entries safely with correct scale
    const combinedHistory = useMemo(
        () => getCombinedHistory(history, simulados, currentMaxScore, currentMinScore),
        [history, simulados, currentMaxScore, currentMinScore]
    );

    // Converte targetScore ou targetProbability em pontos na escala da prova (com fallback para média de cortes históricos)
    const historicalCutoffs = data?.historicalCutoffs;
    const mcWeights = data?.mcWeights;
    const mcEqualWeights = data?.mcEqualWeights;
    const examGroupCutoffs = data?.examGroupCutoffs;
    const examDurationMinutes = data?.examDurationMinutes;
    const examTotalQuestions = data?.examTotalQuestions;
    const examBoard = data?.examBoard;
    const penaltyPerWrong = data?.penaltyPerWrong;

    const targetScorePoints = useMemo(() => {
        const safeMax = Math.max(1, Number(currentMaxScore) || 100);
        const safeMin = Number.isFinite(Number(currentMinScore)) ? Math.min(Number(currentMinScore), safeMax - 1) : 0;
        const hasExplicitUserTarget =
            (userProfile?.targetScore != null && String(userProfile.targetScore).trim() !== '' && Number.isFinite(Number(userProfile.targetScore))) ||
            (userProfile?.targetProbability != null && String(userProfile.targetProbability).trim() !== '' && Number.isFinite(Number(userProfile.targetProbability)));
        if (!hasExplicitUserTarget && Array.isArray(historicalCutoffs)) {
            const validHist = historicalCutoffs
                .filter(v => v !== null && v !== undefined && typeof v !== 'boolean' && String(v).trim() !== '')
                .map(Number)
                .filter(n => Number.isFinite(n) && n >= safeMin && n <= safeMax);
            if (validHist.length > 0) {
                const meanCut = validHist.reduce((a, b) => a + b, 0) / validHist.length;
                return Math.max(safeMin, Math.min(safeMax, meanCut));
            }
        }
        return resolveUserTargetScorePoints(userProfile, safeMin, safeMax, 0.8);
    }, [userProfile, currentMinScore, currentMaxScore, historicalCutoffs]);

    const mcStats = useMonteCarloStats({
        categories: categories,
        goalDate: userProfile?.goalDate,
        targetScore: targetScorePoints,
        timeIndex: -1,
        timelineDates: EMPTY_ARRAY,
        minScore: currentMinScore,
        maxScore: currentMaxScore,
        simuladoRows: data?.simuladoRows || EMPTY_ARRAY
    });

    const isMcStatsReady = mcStats?.simulationData?.status === 'ready';
    const projectedScore = mcStats?.projectedMean ?? 0;
    // UX-STABILITY: Para o card de volatilidade, preferimos pooledSD (determinístico)
    // ao sd da simulação MC (estocástico), reduzindo "pisca/pula" visual.
    const rawVolatility = mcStats?.statsData?.pooledSD ?? mcStats?.sd ?? 0;
    const volatility = Number.isFinite(Number(rawVolatility)) ? Number(rawVolatility) : 0;
    const normalizedVolatility = useMemo(() => {
        const domain = Math.max(1e-9, (Number(currentMaxScore) || 100) - (Number(currentMinScore) || 0));
        return (volatility / domain) * 100;
    }, [volatility, currentMaxScore, currentMinScore]);
    const drift = useMemo(() => calculateAdaptiveSlope(combinedHistory, currentMaxScore, { minScore: currentMinScore }), [combinedHistory, currentMaxScore, currentMinScore]);
    const normalizedDrift = useMemo(() => {
        const safeDrift = Number.isFinite(Number(drift)) ? Number(drift) : 0;
        const domain = Math.max(1e-9, (Number(currentMaxScore) || 100) - (Number(currentMinScore) || 0));
        const val = ((safeDrift * 30) / domain) * 100;
        return Number.isFinite(val) ? val : 0;
    }, [drift, currentMaxScore, currentMinScore]);
    const formattedDrift = useMemo(() => {
        if (Math.abs(normalizedDrift) < 0.05) return "0.0pp";
        return `${normalizedDrift > 0 ? '+' : ''}${normalizedDrift.toFixed(1)}pp`;
    }, [normalizedDrift]);
    const totalSimulados = useMemo(() => combinedHistory.length, [combinedHistory]);

    // VIS-FIX: projectedMean está na escala da prova (pontos), não em %.
    // Antes o banner exibia "Global MC: 742%" para provas com maxScore=1000.
    const globalProjection = useMemo(() => {
        const rawMean = suggestedFocus?.globalProjectedMean ?? suggestedFocus?.globalMcContext?.projectedMean;
        if (rawMean === null || rawMean === undefined || rawMean === '' || typeof rawMean === 'boolean') return null;
        const mean = Number(rawMean);
        if (!Number.isFinite(mean)) return null;
        const safeMax = Math.max(1, Number(currentMaxScore) || 100);
        const safeMin = Number.isFinite(Number(currentMinScore)) ? Math.min(Number(currentMinScore), safeMax - 1) : 0;
        const pct = Math.max(0, Math.min(100, ((mean - safeMin) / (safeMax - safeMin)) * 100));
        const rawProb = suggestedFocus?.globalMcContext?.probability;
        const prob = (rawProb !== null && rawProb !== undefined && rawProb !== '' && typeof rawProb !== 'boolean')
            ? Number(rawProb)
            : NaN;
        return {
            points: mean,
            max: safeMax,
            pct,
            probability: Number.isFinite(prob) ? Math.max(0, Math.min(100, prob)) : null
        };
    }, [suggestedFocus?.globalProjectedMean, suggestedFocus?.globalMcContext, currentMaxScore, currentMinScore]);

    const degradedCount = useMemo(() => {
        const ops = data?.calibrationOps || {};
        const historyByCategory = data?.calibrationHistoryByCategory || {};
        let count = 0;
        const seenCanonical = new Set();

        categories.forEach(cat => {
            if (!cat) return;
            const canonicalKey = getSafeCategoryKey(cat.id ?? cat.name);
            if (!canonicalKey || seenCanonical.has(canonicalKey)) return;
            seenCanonical.add(canonicalKey);

            const candidateKeys = [
                cat.id != null && String(cat.id),
                cat.id != null && getSafeCategoryKey(cat.id),
                cat.id != null && getCalibrationKey(cat.id),
                cat.id != null && getCalibrationKey(getSafeCategoryKey(cat.id)),
                cat.name && String(cat.name),
                cat.name && getSafeCategoryKey(cat.name),
                cat.name && getCalibrationKey(cat.name),
                cat.name && getCalibrationKey(getSafeCategoryKey(cat.name))
            ].filter(Boolean);

            const op = candidateKeys.map(k => ops[k]).find(Boolean);
            if (op?.degraded) {
                count++;
                return;
            }

            const history = getCalibrationHistoryFor(
                historyByCategory,
                cat.id,
                getSafeCategoryKey(cat.id),
                cat.name,
                getSafeCategoryKey(cat.name)
            );
            if (Array.isArray(history) && history.length > 0) {
                // Alinha critério com RaioXDashboard (média móvel de 7 dias ancorada no último registro — pura)
                const getTs = (entry) => {
                    if (!entry?.timestamp) return 0;
                    if (typeof entry.timestamp === 'number' && Number.isFinite(entry.timestamp)) return entry.timestamp;
                    const n = Number(entry.timestamp);
                    if (Number.isFinite(n)) return n;
                    const ms = toDateMs(entry.timestamp);
                    return Number.isFinite(ms) ? ms : 0;
                };
                const maxTs = history.reduce((max, entry) => Math.max(max, getTs(entry)), 0);
                const sevenDaysAgo = maxTs > 0 ? maxTs - 7 * 24 * 60 * 60 * 1000 : 0;
                const recent = maxTs > 0 ? history.filter(h => getTs(h) >= sevenDaysAgo) : history;
                const base = recent.length > 0 ? recent : history;
                const brierVals = base
                    .filter(h => h?.avgBrier != null && h?.avgBrier !== '' && Number.isFinite(Number(h.avgBrier)))
                    .map(h => Number(h.avgBrier));
                const penVals = base
                    .filter(h => h?.calibrationPenalty != null && h?.calibrationPenalty !== '' && Number.isFinite(Number(h.calibrationPenalty)))
                    .map(h => Number(h.calibrationPenalty));
                const avgBrier7d = brierVals.length > 0 ? brierVals.reduce((acc, v) => acc + v, 0) / brierVals.length : null;
                const avgPen7d = penVals.length > 0 ? penVals.reduce((acc, v) => acc + v, 0) / penVals.length : 0;
                const latest = history[history.length - 1];
                if (Boolean(latest?.degraded) || (avgBrier7d !== null && avgBrier7d >= CRITICAL_BRIER_THRESHOLD) || avgPen7d >= HIGH_PENALTY_THRESHOLD) {
                    count++;
                }
            }
        });
        return count;
    }, [data?.calibrationOps, data?.calibrationHistoryByCategory, categories]);

    const mcStatsContext = useMemo(() => {
        if (!isMcStatsReady) return null;
        return {
            projectedMean: mcStats?.projectedMean,
            currentMean: mcStats?.currentMean,
            probability: mcStats?.probability,
            statsData: mcStats?.statsData,
            sd: mcStats?.sd
        };
    }, [isMcStatsReady, mcStats?.projectedMean, mcStats?.currentMean, mcStats?.probability, mcStats?.statsData, mcStats?.sd]);

    // Chave primitiva estável para hidratar getSuggestedFocus/generateDailyGoals assim que
    // o Worker de Monte Carlo concluir (sem disparar loop #185 por mudança de referência de objeto).
    const mcStatsSyncKey = useMemo(() => {
        if (!isMcStatsReady || mcStats?.projectedMean === null || mcStats?.projectedMean === undefined) return '';
        const meanNum = Number(mcStats.projectedMean);
        if (!Number.isFinite(meanNum)) return '';
        const probRaw = mcStats?.probability;
        const probNum = (probRaw !== null && probRaw !== undefined && probRaw !== '') ? Number(probRaw) : NaN;
        const curMeanRaw = mcStats?.currentMean;
        const curMeanNum = (curMeanRaw !== null && curMeanRaw !== undefined && curMeanRaw !== '') ? Number(curMeanRaw) : NaN;
        const sdRaw = mcStats?.statsData?.pooledSD ?? mcStats?.sd;
        const sdNum = (sdRaw !== null && sdRaw !== undefined && sdRaw !== '') ? Number(sdRaw) : NaN;
        return `${meanNum.toFixed(1)}|${Number.isFinite(probNum) ? probNum.toFixed(1) : 'na'}|${Number.isFinite(curMeanNum) ? curMeanNum.toFixed(1) : 'na'}|${Number.isFinite(sdNum) ? sdNum.toFixed(2) : 'na'}`;
    }, [isMcStatsReady, mcStats?.projectedMean, mcStats?.currentMean, mcStats?.probability, mcStats?.statsData?.pooledSD, mcStats?.sd]);

    // FIX-#185: Stable ref so the analysis useEffect doesn't need mcStatsContext
    // as a dependency. Without this, any isFlashing toggle inside useMonteCarloStats
    // creates a new mcStats object → new mcStatsContext → effect fires → setData()
    // → store update → re-render → infinite loop (React error #185).
    const mcStatsContextRef = useRef(mcStatsContext);
    useEffect(() => { mcStatsContextRef.current = mcStatsContext; }, [mcStatsContext]);

    // Sincroniza projeção global quando o cálculo do Monte Carlo conclui a simulação
    useEffect(() => {
        if (!isMcStatsReady || mcStats?.projectedMean == null) return;
        const projectedVal = Number(mcStats.projectedMean.toFixed(1));
        const probVal = mcStats.probability != null ? Number(mcStats.probability.toFixed(1)) : null;
        const timer = setTimeout(() => {
            if (!isMountedRef.current) return;
            setSuggestedFocus(prev => {
                if (!prev) return prev;
                if (prev.globalProjectedMean === projectedVal && prev.globalMcContext?.probability === probVal) {
                    return prev;
                }
                return {
                    ...prev,
                    globalProjectedMean: projectedVal,
                    globalMcContext: {
                        projectedMean: projectedVal,
                        probability: probVal,
                        source: 'useMonteCarloStats'
                    }
                };
            });
        }, 0);
        return () => clearTimeout(timer);
    }, [isMcStatsReady, mcStats?.projectedMean, mcStats?.probability]);

    useEffect(() => {
        if (!isHydrated) return;
        if (!data?.categories || categories.length === 0) {
            const timer = setTimeout(() => {
                if (isMountedRef.current) {
                    setSuggestedFocus(null);
                    setIsAnalyzing(false);
                    const currentData = useAppStore.getState().appState?.contests?.[activeId];
                    const hasResidualPlan = Array.isArray(currentData?.coachPlan)
                        ? currentData.coachPlan.length > 0
                        : Object.keys(currentData?.coachPlan || {}).length > 0;
                    const hasResidualPlanner = currentData?.coachPlanner && typeof currentData.coachPlanner === 'object'
                        ? Object.values(currentData.coachPlanner).some(arr => (Array.isArray(arr) ? arr : Object.values(arr || {})).length > 0)
                        : false;
                    if (hasResidualPlan || hasResidualPlanner) {
                        patchData(() => ({
                            coachPlan: [],
                            coachPlanner: { mon: [], tue: [], wed: [], thu: [], fri: [], sat: [], sun: [] }
                        }));
                    }
                }
            }, 0);
            return () => clearTimeout(timer);
        }

        let metricsTimer = null;
        let nestedTimeouts = [];
        // UX-FLUIDITY FIX: agenda o cálculo pesado para o próximo ciclo.
        // Se o usuário sair rapidamente do Coach, o cleanup cancela tudo e o menu
        // lateral não fica "preso" aguardando cálculo síncrono.
        const analysisTimer = setTimeout(() => {
            try {
                const safeTargetScore = Number.isFinite(Number(targetScorePoints)) ? Number(targetScorePoints) : null;
                const safeMax = Number.isFinite(Number(currentMaxScore)) ? Number(currentMaxScore) : 100;
                const safeMin = Number.isFinite(Number(currentMinScore)) ? Number(currentMinScore) : 0;
                const collectedMetrics = [];
                const collectedMetricKeys = new Set();
                const isManualRefresh = planRefreshTick !== lastProcessedManualRefreshRef.current;
                lastProcessedManualRefreshRef.current = planRefreshTick;

                const baseCoachOptions = {
                    contestId: activeId,
                    user: data?.user,
                    ...(safeTargetScore !== null ? { targetScore: safeTargetScore } : {}),
                    maxScore: safeMax,
                    minScore: safeMin,
                    calibrationHistoryByCategory: calibrationHistoryRef.current,
                    flashcardDecks,
                    flashcardDue,
                    onCalibrationMetric: (metric) => {
                        const rawKey = getSafeCategoryKey(metric?.categoryId ?? metric?.categoryName);
                        const dedupKey = rawKey ? (getCalibrationKey(rawKey) || rawKey) : '';
                        if (dedupKey && !collectedMetricKeys.has(dedupKey)) {
                            collectedMetricKeys.add(dedupKey);
                            collectedMetrics.push(metric);
                        }
                    },
                    onCoachEvaluationSnapshot: (snapshot) => {
                        try {
                            if (snapshot && getCoachFeature({ contestId: activeId }, 'useEvaluationTelemetry', false)) {
                                saveEvaluationResult(snapshot, activeId);
                            }
                        } catch { /* ignore telemetry errors */ }
                    },
                    // Pass global MC stats for richer integration (see analysis of Coach + MC)
                    // FIX-#185: Read from ref (stable) instead of the reactive mcStatsContext
                    globalMcStats: mcStatsContextRef.current,
                    simuladoRows: data?.simuladoRows,
                    allSimulados: data?.simulados,
                    mcWeights,
                    mcEqualWeights,
                    historicalCutoffs,
                    examGroupCutoffs,
                    examDurationMinutes,
                    examTotalQuestions,
                    examBoard,
                    penaltyPerWrong,
                    config: {
                        contestId: activeId,
                        MC_ENABLE_ADAPTIVE_CALIBRATION: data?.settings?.adaptiveCalibrationEnabled !== false
                    }
                };

                const result = getSuggestedFocus(
                    categories,
                    combinedHistory,
                    studyLogs,
                    baseCoachOptions
                );

                // BEST: enrich the suggestion with global MC context for the UI
                const _mcCtx = mcStatsContextRef.current;
                if (result && _mcCtx && _mcCtx.projectedMean != null) {
                    const projectedVal = Number(_mcCtx.projectedMean.toFixed(1));
                    result.globalProjectedMean = projectedVal;
                    result.globalMcContext = {
                        projectedMean: projectedVal,
                        probability: _mcCtx.probability != null ? Number(_mcCtx.probability.toFixed(1)) : null,
                        source: 'useMonteCarloStats'
                    };
                }
                setSuggestedFocus(result);

                // GERAÇÃO AUTOMÁTICA DO PLANO DE METAS DO COACH (coachPlan)
                try {
                    let newTasks = generateDailyGoals(
                        categories,
                        combinedHistory,
                        studyLogs,
                        baseCoachOptions
                    );

                    // Reordenação por Política Causal quando as flags Lote 11 estiverem ativas
                    const shouldApplyCausalPolicy =
                        Array.isArray(newTasks) &&
                        newTasks.length > 1 &&
                        (
                            getCoachFeature({ contestId: activeId }, 'useCausalTaskSelection', false) ||
                            getCoachFeature({ contestId: activeId }, 'usePersonalizedPolicy', false)
                        );
                    if (shouldApplyCausalPolicy) {
                        try {
                            let activeCausalModel = loadCausalModel(activeId);
                            if (!activeCausalModel || !Number(activeCausalModel.sampleSize)) {
                                const currentSnapshotForCausal = useAppStore.getState().appState?.contests?.[activeId];
                                const mergedSimsForCausal = mergeSimuladosWithCategoryHistory(categories, combinedHistory);
                                const causalEvents = buildCausalEventsFromHistory(
                                    categories,
                                    mergedSimsForCausal,
                                    studyLogs,
                                    {
                                        maxScore: safeMax,
                                        minScore: safeMin,
                                        coachPlan: currentSnapshotForCausal?.coachPlan,
                                        coachPlanner: currentSnapshotForCausal?.coachPlanner
                                    }
                                );
                                if (Array.isArray(causalEvents) && causalEvents.length > 0) {
                                    activeCausalModel = trainCausalModel(causalEvents, {
                                        contestId: activeId,
                                        maxScore: safeMax,
                                        minScore: safeMin,
                                        useBootstrap: getCoachFeature({ contestId: activeId }, 'useCausalBootstrap', false),
                                        save: true
                                    });
                                }
                            }
                            if (activeCausalModel && Number(activeCausalModel.sampleSize) > 0) {
                                newTasks = rerankCoachTasksWithCausalPolicy(newTasks, activeCausalModel, {
                                    maxScore: safeMax,
                                    minScore: safeMin
                                });
                            }
                        } catch (errCausal) {
                            console.warn('[Coach] Falha ao aplicar política causal nas metas:', errCausal);
                        }
                    }

                    if (Array.isArray(newTasks) && isMountedRef.current) {
                        const currentData = useAppStore.getState().appState?.contests?.[activeId];
                        const existingPlan = Array.isArray(currentData?.coachPlan) ? currentData.coachPlan : Object.values(currentData?.coachPlan || {});
                        const existingPlanner = currentData?.coachPlanner && typeof currentData.coachPlanner === 'object'
                            ? currentData.coachPlanner
                            : { mon: [], tue: [], wed: [], thu: [], fri: [], sat: [], sun: [] };
                        const hasExistingPlannerItems = Object.values(existingPlanner).some(arr => (Array.isArray(arr) ? arr : Object.values(arr || {})).length > 0);
                        if (newTasks.length === 0 && existingPlan.length === 0 && !hasExistingPlannerItems) {
                            setIsAnalyzing(false);
                        } else {
                            const todayKey = getDateKey(new Date());
                            const normalizeTaskSid = (rawSid) =>
                                rawSid ? String(rawSid).replace(/(?:__q\d+|-dup\d+-[a-zA-Z0-9_-]+)+$/, '') : '';
                            const isSyllabusTaskCompletedInCategory = (taskCandidate) => {
                                if (!taskCandidate) return false;
                                const srcId = taskCandidate.sourceTaskId ? String(taskCandidate.sourceTaskId) : '';
                                const cid = taskCandidate.categoryId;
                                const matchedCat = categories.find(c => c && (
                                    (cid != null && c.id != null && String(c.id) === String(cid)) ||
                                    (taskCandidate.category && c.name && isSubjectMatch(c.name, taskCandidate.category))
                                ));
                                if (!matchedCat) return false;
                                const catTasks = Array.isArray(matchedCat.tasks) ? matchedCat.tasks : Object.values(matchedCat.tasks || {});
                                if (srcId) {
                                    const byId = catTasks.find(ct => ct && String(ct.id) === srcId);
                                    if (byId) return Boolean(byId.completed);
                                }
                                const rawTopic = String(taskCandidate.topicName || '').replace(/^Avan[çc]o de Edital\s*[—-]\s*/i, '').trim();
                                if (!rawTopic) return false;
                                const normT = normalize(rawTopic);
                                const byTitle = catTasks.find(ct => ct && normalize(String(ct.topicName || ct.topic || ct.text || ct.title || '')) === normT);
                                return byTitle ? Boolean(byTitle.completed) : false;
                            };
                            const shouldPreserveCompletion = (prevDoneTask, freshTask = null) => {
                                if (!prevDoneTask || !prevDoneTask.completed) return false;
                                const sidToCheck = normalizeTaskSid(getSafeCategoryKey(ensureCoachTaskId(freshTask || prevDoneTask)));
                                const isSyllabusItem = Boolean(
                                    (freshTask && freshTask.sourceTaskId) ||
                                    prevDoneTask.sourceTaskId ||
                                    /-syllabus-/.test(sidToCheck)
                                );
                                if (isSyllabusItem && isSyllabusTaskCompletedInCategory(freshTask || prevDoneTask)) {
                                    return true;
                                }
                                // Para tarefas recorrentes (SRS Blitz, Revisão por Recência, Tópicos Fracos, Síntese),
                                // preserva concluído apenas no mesmo dia civil; em dias futuros renascem pendentes.
                                if (!prevDoneTask.completedAt) {
                                    return !isManualRefresh;
                                }
                                const doneDayKey = getDateKey(prevDoneTask.completedAt);
                                return Boolean(doneDayKey && todayKey && doneDayKey === todayKey);
                            };
                            const extractTopicKeyFromSid = (rawSid) => {
                                const clean = normalizeTaskSid(rawSid);
                                const topicMatch = clean.match(/^(.+?-topic-[a-zA-Z0-9]+)-\d+-([a-zA-Z0-9]+)$/);
                                if (topicMatch) return `${topicMatch[1]}-${topicMatch[2]}`;
                                const decayOrSyllabus = clean.match(/^(.+?-(?:decay|syllabus)-[a-zA-Z0-9]+)(?:-\d+)?-([a-zA-Z0-9]+)$/);
                                if (decayOrSyllabus) return decayOrSyllabus[1];
                                const srsOrSynth = clean.match(/^(.+?-(?:srsblitz|synthesis))(?:-\d+)?-([a-zA-Z0-9]+)$/);
                                if (srsOrSynth) return `${srsOrSynth[1]}-${srsOrSynth[2]}`;
                                return null;
                            };

                            const isTaskCategoryValid = (taskItem) => {
                                const cid = taskItem?.categoryId;
                                if (cid == null || cid === '' || ['geral', 'default'].includes(String(cid))) return true;
                                const safeCid = getSafeCategoryKey(cid);
                                return categories.some(c => c && (
                                    (c.id != null && String(c.id) === String(cid)) ||
                                    (safeCid && getSafeCategoryKey(c.id) === safeCid) ||
                                    (taskItem?.category && c.name && isSubjectMatch(c.name, taskItem.category))
                                ));
                            };

                            // Mapear tarefas atribuídas ao planner semanal para preservar a agenda já organizada
                            // e atualizar a telemetria (analysis) caso a tarefa exista nas novas metas calculadas.
                            const freshTasksById = new Map();
                            const freshTasksByTopicKey = new Map();
                            newTasks.forEach(t => {
                                if (t) {
                                    const sid = normalizeTaskSid(getSafeCategoryKey(ensureCoachTaskId(t)));
                                    if (sid) {
                                        freshTasksById.set(sid, t);
                                        const topicKey = extractTopicKeyFromSid(sid);
                                        if (topicKey) freshTasksByTopicKey.set(topicKey, t);
                                    }
                                }
                            });

                            const assignedTasks = [];
                            const assignedIds = new Set();
                            const refreshedPlanner = {};
                            let plannerTelemetryUpdated = false;
                            let plannerChanged = false;
                            Object.entries(existingPlanner).forEach(([dayKey, rawDayVal]) => {
                                const dayArr = Array.isArray(rawDayVal)
                                    ? rawDayVal
                                    : (rawDayVal && typeof rawDayVal === 'object' ? Object.values(rawDayVal) : null);
                                if (dayArr) {
                                    if (!Array.isArray(rawDayVal)) plannerChanged = true;
                                    const nextDay = [];
                                    dayArr.forEach(t => {
                                        if (!t) {
                                            plannerChanged = true;
                                            return;
                                        }
                                        if (!isTaskCategoryValid(t)) {
                                            plannerChanged = true;
                                            return;
                                        }
                                        const rawSid = getSafeCategoryKey(ensureCoachTaskId(t));
                                        const sid = normalizeTaskSid(rawSid);
                                        if (sid) {
                                            const topicKey = extractTopicKeyFromSid(sid);
                                            const fresh = freshTasksById.get(sid) || (topicKey ? freshTasksByTopicKey.get(topicKey) : null);
                                            const staleAlert = !fresh && !t.completed && isSystemAlertTask(t.text || t.title);
                                            const staleCompletedOnManual = Boolean(t.completed) && isManualRefresh && !shouldPreserveCompletion(t, fresh);
                                            const staleOnManual = (!fresh && !t.completed && isManualRefresh) || staleCompletedOnManual;
                                            if (staleAlert || staleOnManual) {
                                                plannerChanged = true;
                                                return;
                                            }
                                            const resolvedSid = fresh ? normalizeTaskSid(getSafeCategoryKey(ensureCoachTaskId(fresh))) : sid;
                                            assignedIds.add(sid);
                                            if (resolvedSid) assignedIds.add(resolvedSid);
                                            if (rawSid !== sid || resolvedSid !== sid) {
                                                plannerChanged = true;
                                            }
                                            const keepCompleted = Boolean(t.completed) && (fresh ? shouldPreserveCompletion(t, fresh) : true);
                                            if (Boolean(t.completed) !== keepCompleted) {
                                                plannerChanged = true;
                                            }
                                            const mergedTask = fresh
                                                ? {
                                                    ...t,
                                                    id: fresh.id || resolvedSid || sid,
                                                    ...(fresh.sourceTaskId ? { sourceTaskId: fresh.sourceTaskId } : {}),
                                                    ...(fresh.actionType ? { actionType: fresh.actionType } : {}),
                                                    text: fresh.text || t.text,
                                                    ...(fresh.title || t.title ? { title: fresh.title || fresh.text || t.title } : {}),
                                                    topicName: fresh.topicName || t.topicName,
                                                    analysis: fresh.analysis || t.analysis,
                                                    priority: fresh.priority || t.priority,
                                                    completed: keepCompleted,
                                                    ...(keepCompleted && t.completedAt ? { completedAt: t.completedAt } : { completedAt: null })
                                                }
                                                : (rawSid !== sid ? { ...t, id: sid } : t);
                                            if (
                                                fresh &&
                                                (
                                                    (fresh.analysis && !isAnalysisEqual(fresh.analysis, t.analysis)) ||
                                                    (fresh.text && fresh.text !== t.text) ||
                                                    (fresh.topicName && fresh.topicName !== t.topicName) ||
                                                    (fresh.priority && fresh.priority !== t.priority)
                                                )
                                            ) {
                                                plannerTelemetryUpdated = true;
                                            }
                                            assignedTasks.push(mergedTask);
                                            nextDay.push(mergedTask);
                                            return;
                                        }
                                        nextDay.push(t);
                                    });
                                    refreshedPlanner[dayKey] = nextDay;
                                } else {
                                    refreshedPlanner[dayKey] = [];
                                }
                            });

                            // Preservar status de tarefas previamente concluídas no backlog
                            const existingCompletedMap = new Map();
                            existingPlan.forEach(t => {
                                if (t && t.completed && isTaskCategoryValid(t)) {
                                    const sid = normalizeTaskSid(getSafeCategoryKey(ensureCoachTaskId(t)));
                                    if (sid) {
                                        existingCompletedMap.set(sid, t);
                                        const topicKey = extractTopicKeyFromSid(sid);
                                        if (topicKey) existingCompletedMap.set(topicKey, t);
                                    }
                                }
                            });

                            const nextPlan = [
                                ...assignedTasks,
                                ...newTasks
                                    .filter(t => {
                                        const sid = normalizeTaskSid(getSafeCategoryKey(ensureCoachTaskId(t)));
                                        return sid && !assignedIds.has(sid);
                                    })
                                    .map(t => {
                                        const sid = normalizeTaskSid(getSafeCategoryKey(ensureCoachTaskId(t)));
                                        const topicKey = extractTopicKeyFromSid(sid);
                                        const prevCompleted = (sid && existingCompletedMap.get(sid)) || (topicKey ? existingCompletedMap.get(topicKey) : null);
                                        if (prevCompleted && shouldPreserveCompletion(prevCompleted, t)) {
                                            return { ...t, completed: true, completedAt: prevCompleted.completedAt };
                                        }
                                        return t;
                                    })
                            ];

                            const hasPlanChanged = plannerTelemetryUpdated ||
                                plannerChanged ||
                                existingPlan.length !== nextPlan.length ||
                                existingPlan.some((t, i) => {
                                    const next = nextPlan[i];
                                    if (!next) return true;
                                    const sid1 = getSafeCategoryKey(ensureCoachTaskId(t));
                                    const sid2 = getSafeCategoryKey(ensureCoachTaskId(next));
                                    return sid1 !== sid2 ||
                                        t.text !== next.text ||
                                        t.priority !== next.priority ||
                                        Boolean(t.completed) !== Boolean(next.completed) ||
                                        !isAnalysisEqual(t.analysis || null, next.analysis || null);
                                });

                            if (hasPlanChanged || !currentData?.coachPlanner) {
                                patchData(() => ({
                                    coachPlan: nextPlan,
                                    coachPlanner: refreshedPlanner
                                }));
                            }
                        }
                    }
                } catch (errGoals) {
                    console.warn('[Coach] Erro ao gerar metas do coach automaticamente:', errGoals);
                }

                if (collectedMetrics.length > 0) {
                    metricsTimer = setTimeout(() => {
                        if (!isMountedRef.current) return;
                        collectedMetrics.forEach((metric) => {
                            persistCalibrationMetric(metric);
                        });
                    }, 1000); // Cooldown de 1s para deixar o dashboard respirar entre análises
                }
            } catch (err) {
                console.error('[Coach] Falha ao processar redes e análise do Coach:', err);
            } finally {
                setIsAnalyzing(false);
            }
        }, 0);

        return () => {
            clearTimeout(analysisTimer);
            if (metricsTimer) clearTimeout(metricsTimer);
            nestedTimeouts.forEach(clearTimeout);
        };
        // FIX-#185: mcStatsContext removed — it's read via mcStatsContextRef.current inside
        // the effect body, so it never needs to be a reactive dependency.
    }, [
        isHydrated,
        activeId,
        data?.categories,
        data?.simuladoRows,
        data?.simulados,
        categories,
        combinedHistory,
        studyLogs,
        data?.user,
        currentMaxScore,
        currentMinScore,
        data?.settings?.adaptiveCalibrationEnabled,
        targetScorePoints,
        flashcardDue,
        flashcardDecks,
        mcWeights,
        mcEqualWeights,
        historicalCutoffs,
        examGroupCutoffs,
        examDurationMinutes,
        examTotalQuestions,
        examBoard,
        penaltyPerWrong,
        persistCalibrationMetric,
        patchData,
        planRefreshTick,
        flagRevision,
        mcStatsSyncKey
    ]);

    useEffect(() => {
        if (!isMcStatsReady) return;
        if (typeof projectedScore !== 'number' || Number.isNaN(projectedScore)) return;
        const persistedScore = (data?.coachScore !== null && data?.coachScore !== undefined && data?.coachScore !== '')
            ? Number(data.coachScore)
            : NaN;
        if (Number.isFinite(persistedScore) && Math.abs(projectedScore - persistedScore) <= 0.01) {
            lastPushedScoreRef.current = projectedScore;
            return;
        }
        if (projectedScore !== lastPushedScoreRef.current) {
            if (lastPushedScoreRef.current === null || Math.abs(projectedScore - lastPushedScoreRef.current) > 0.01) {
                lastPushedScoreRef.current = projectedScore;
                const timer = setTimeout(() => {
                    if (updateCoachScore) updateCoachScore(projectedScore);
                }, 0);
                return () => clearTimeout(timer);
            }
        }
    }, [isMcStatsReady, projectedScore, data?.coachScore, updateCoachScore]);



    const handleChangeTab = useCallback((tab) => {
        if (tab === 'analytics') setActiveTab('analytics');
        else if (tab === 'control' && showControlCenter) setActiveTab('control');
        else setActiveTab('insights');
    }, [showControlCenter]);



    // BUG-8 FIX: Merge both operations into a single patchData call to prevent desync
    const handleClearHistory = useCallback(() => {
        clearMcCache();
        clearUrgencyCache();
        clearTopicsCache();
        patchData(() => ({
            coachPlan: [],
            coachPlanner: { mon: [], tue: [], wed: [], thu: [], fri: [], sat: [], sun: [] }
        }));
    }, [patchData]);

    const handleRegeneratePlan = useCallback(() => {
        clearMcCache();
        clearUrgencyCache();
        clearTopicsCache();
        setPlanRefreshTick(t => t + 1);
    }, []);



    // BUG-FIX: antes, se o concurso não tinha `categories` (usuário novo), o efeito de
    // análise retornava cedo, isAnalyzing nunca virava false e o loader girava para sempre.
    if (!isHydrated || (isAnalyzing && data?.categories)) {
        return (
            <div className="flex flex-col items-center justify-center min-h-[60vh] gap-4">
                <div className="relative">
                    <div className="w-16 h-16 border-4 border-indigo-500/20 border-t-indigo-500 rounded-full animate-spin" />
                    <Brain className="absolute inset-0 m-auto text-indigo-500 animate-pulse" size={24} />
                </div>
                <div className="flex flex-col items-center">
                    <span className="text-white font-black uppercase tracking-widest text-xs">Sincronizando Redes Neurais</span>
                    <span className="text-slate-500 text-[10px] mt-1 uppercase font-bold animate-pulse">Processando Probabilidades...</span>
                </div>
            </div>
        );
    }

    return (
        <PageErrorBoundary pageName="Coach">
            <div ref={topRef} className="max-w-[1560px] mx-auto px-3 sm:px-5 lg:px-6 pt-1 sm:pt-2 pb-10 sm:pb-16">
                <div className="relative z-40 flex flex-col lg:flex-row lg:items-center justify-between gap-3 sm:gap-4 mb-4 sm:mb-5">
                    <PageHeader
                        title="Análise do Coach"
                        description="Mentor estatístico processando seu desempenho para otimizar sua aprovação."
                    />

                    <div className="flex flex-wrap sm:flex-nowrap items-center gap-2.5 sm:gap-3 bg-slate-900/80 border border-white/10 p-2 sm:p-2.5 rounded-2xl backdrop-blur-xl w-full lg:w-auto shadow-xl">
                        <div className="flex items-center justify-between sm:justify-start gap-2 sm:gap-3 px-1 w-full sm:w-auto">
                            <QuickStat label="Volatilidade" value={`${Number.isFinite(normalizedVolatility) ? normalizedVolatility.toFixed(1) : '0.0'}pp`} color="text-amber-400" icon={<Zap size={13} />} />
                            <div className="w-px h-5 bg-white/10 shrink-0" />
                            <QuickStat
                                label="Tendência"
                                value={formattedDrift}
                                color={normalizedDrift >= 0 ? "text-emerald-400" : "text-rose-400"}
                                icon={normalizedDrift >= 0 ? <ArrowUpRight size={13} /> : <ArrowDownRight size={13} />}
                            />
                            <div className="w-px h-5 bg-white/10 shrink-0" />
                            <QuickStat label="Simulados" value={totalSimulados} color="text-indigo-400" icon={<Dna size={13} />} />
                        </div>
                        <div className="hidden sm:block w-px h-5 bg-white/10 shrink-0" />
                        <div className="w-full sm:w-auto flex justify-end border-t border-white/5 pt-1.5 sm:pt-0 sm:border-t-0">
                            <MonteCarloDebugger stats={mcStats} />
                        </div>
                    </div>
                </div>

                {/* VIS-FIX: a condição fica no pai para o AnimatePresence conseguir animar a saída */}
                <AnimatePresence>
                    {degradedCount > 0 && <GovernanceBanner key="governance-banner" degradedCount={degradedCount} />}
                </AnimatePresence>

                <div className="space-y-4 sm:space-y-5">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                        <AdaptiveMaturityBadge compact />
                    </div>
                    <div className="w-full">
                        <CoachMenuNav activeTab={safeActiveTab} onChangeTab={handleChangeTab} isPremium={isPremium} showControlCenter={showControlCenter} />

                        <AnimatePresence mode="wait">
                            <Motion.div
                                key={safeActiveTab}
                                initial={{ opacity: 0 }}
                                animate={{ opacity: 1 }}
                                exit={{ opacity: 0 }}
                                transition={{ duration: 0.2, ease: "easeOut" }}
                                style={{ transform: 'none', filter: 'none', willChange: 'auto' }}
                                className="min-h-[200px]"
                            >
                                <div
                                    role="tabpanel"
                                    id={`coach-panel-${safeActiveTab}`}
                                    aria-labelledby={`coach-tab-${safeActiveTab}`}
                                    tabIndex={0}
                                >
                                    {safeActiveTab === 'insights' ? (
                                        <>
                                            {flashcardDue > 0 && (
                                                <div className="mb-3 flex flex-wrap sm:flex-nowrap items-center gap-3 rounded-xl border border-amber-500/20 bg-amber-500/5 px-3.5 py-2.5 text-xs sm:text-sm">
                                                    <BookOpen className="text-amber-400 shrink-0" size={16} />
                                                    <div className="flex-1 min-w-[180px] text-amber-200">
                                                        <span className="font-semibold">{flashcardDue} flashcard{flashcardDue === 1 ? '' : 's'}</span> pendente{flashcardDue === 1 ? '' : 's'} para hoje. SRS melhora retenção e o modelo.
                                                    </div>
                                                    <button
                                                        type="button"
                                                        onClick={() => navigate('/flashcards', { state: { autoStartReview: true } })}
                                                        className="shrink-0 rounded-lg border border-amber-500/30 bg-amber-500/10 px-2.5 py-1 text-xs font-bold text-amber-200 hover:bg-amber-500/20 transition"
                                                    >
                                                        Revisar agora
                                                    </button>
                                                </div>
                                            )}

                                            {/* Visual global MC context */}
                                            {globalProjection && (
                                                <div className="mb-3 flex flex-wrap items-center gap-x-3 gap-y-1 rounded-xl border border-emerald-500/20 bg-emerald-500/5 px-3.5 py-2 text-xs">
                                                    <span className="font-black uppercase tracking-[0.15em] text-[10px] text-emerald-300">Projeção Global</span>
                                                    <span className="font-mono text-sm sm:text-base font-bold text-emerald-200 tabular-nums">
                                                        {globalProjection.points.toFixed(1)}
                                                        <span className="text-emerald-400/60 text-xs"> / {globalProjection.max} pts</span>
                                                    </span>
                                                    <span className="px-2 py-0.5 rounded-md bg-emerald-500/10 border border-emerald-500/20 font-mono font-bold text-emerald-300 tabular-nums text-xs">{Math.round(globalProjection.pct)}%</span>
                                                    {globalProjection.probability !== null && (
                                                        <span className="text-emerald-400/70 text-xs">· prob. de atingir a meta <span className="font-mono font-bold text-emerald-200">{Math.round(globalProjection.probability)}%</span></span>
                                                    )}
                                                </div>
                                            )}
                                            <AICoachView
                                                suggestedFocus={suggestedFocus}
                                                onClearHistory={handleClearHistory}
                                                onRegeneratePlan={handleRegeneratePlan}
                                            />
                                        </>
                                    ) : safeActiveTab === 'control' && showControlCenter ? (
                                        <CoachControlCenter
                                            embedded
                                            contestId={activeId}
                                            categories={categories}
                                            simulados={combinedHistory}
                                            studyLogs={studyLogs}
                                            maxScore={currentMaxScore}
                                            minScore={currentMinScore}
                                            targetScore={targetScorePoints}
                                            user={data?.user}
                                            globalMcStats={mcStatsContext}
                                            simuladoRows={history}
                                            allSimulados={simulados}
                                            flashcardDecks={flashcardDecks}
                                            flashcardDue={flashcardDue}
                                            coachPlan={data?.coachPlan}
                                            coachPlanner={data?.coachPlanner}
                                            calibrationAuditLog={data?.calibrationAuditLog}
                                            calibrationHistoryByCategory={data?.calibrationHistoryByCategory}
                                        />
                                    ) : (
                                        <RaioXDashboard data={data} />
                                    )}
                                </div>
                            </Motion.div>
                        </AnimatePresence>
                    </div>
                </div>
            </div>
        </PageErrorBoundary>
    );
}

// QuickStat, StatRow e GovernanceBanner extraídos para src/components/coach/CoachHeaderWidgets.jsx

export function RaioXDashboard({ data }) {
    const ops = useMemo(() => data?.calibrationOps || {}, [data?.calibrationOps]);
    const [filter, setFilter] = useState('all');

    const toFiniteNumber = (value, fallback = 0) => {
        if (value === null || value === undefined || value === '') return fallback;
        const n = Number(value);
        return Number.isFinite(n) ? n : fallback;
    };

    const toTimestampMs = (value, fallback = 0) => {
        if (!value) return fallback;
        if (typeof value === 'number' && Number.isFinite(value)) return value;
        const n = Number(value);
        if (Number.isFinite(n)) return n;
        const ms = toDateMs(value);
        return Number.isFinite(ms) ? ms : fallback;
    };

    const categories = useMemo(() => {
        const raw = data?.categories || [];
        return (Array.isArray(raw) ? raw : Object.values(raw || {})).filter(Boolean).map(c => ({
            ...c,
            tasks: Array.isArray(c?.tasks) ? c.tasks : Object.values(c?.tasks || {})
        }));
    }, [data?.categories]);

    const activeCategoryIds = useMemo(() => {
        const set = new Set();
        categories.forEach(c => {
            const cid = getSafeCategoryKey(c?.id);
            if (cid) {
                set.add(String(c.id));
                set.add(cid);
                set.add(normalize(cid));
            }
            const cname = getSafeCategoryKey(c?.name);
            if (cname) {
                set.add(String(c.name));
                set.add(cname);
                set.add(normalize(cname));
            }
        });
        return set;
    }, [categories]);

    const rawSimulados = data?.simulados;
    const rawSimuladoRows = data?.simuladoRows;
    const contestMaxScore = data?.maxScore ?? data?.settings?.maxScore;
    const contestMinScore = data?.minScore ?? data?.settings?.minScore;

    const categorySimCounts = useMemo(
        () => computeCategorySimCounts(categories, rawSimulados, rawSimuladoRows, {
            maxScore: contestMaxScore,
            minScore: contestMinScore
        }),
        [categories, rawSimulados, rawSimuladoRows, contestMaxScore, contestMinScore]
    );

    const isActiveCategoryEntry = useCallback((rawCat) => {
        if (activeCategoryIds.size === 0) return true;
        if (rawCat == null || rawCat === '') return false;
        const safeId = getSafeCategoryKey(rawCat);
        return activeCategoryIds.has(String(rawCat)) ||
            (safeId && activeCategoryIds.has(safeId)) ||
            (safeId && activeCategoryIds.has(normalize(safeId))) ||
            categories.some(c => c && (
                (c.id != null && (String(c.id) === String(rawCat) || getCalibrationKey(c.id) === getCalibrationKey(rawCat))) ||
                (c.name && isSubjectMatch(c.name, rawCat))
            ));
    }, [activeCategoryIds, categories]);

    // Paridade total com GovernanceBanner (degradedCount): janela móvel de 7 dias ancorada por disciplina
    // e suporte a categorias sinalizadas em calibrationOps mesmo sem linhas em calibrationHistoryByCategory.
    const calibrationSummary = useMemo(() => {
        const historyByCategory = data?.calibrationHistoryByCategory || {};
        const mergedByCanonical = new Map();
        Object.entries(historyByCategory)
            .filter(([categoryId]) => isActiveCategoryEntry(categoryId))
            .forEach(([categoryId, history]) => {
                const rows = Array.isArray(history)
                    ? history
                    : (history && typeof history === 'object' ? Object.values(history) : []);
                if (rows.length === 0) return;
                const safeCatKey = getSafeCategoryKey(categoryId);
                const calCatId = getCalibrationKey(categoryId);
                const calSafeCatKey = getCalibrationKey(safeCatKey);
                const matchedCategory = categories.find(c => {
                    if (!c) return false;
                    const cid = getSafeCategoryKey(c.id);
                    const cname = getSafeCategoryKey(c.name);
                    return (cid && (cid === String(categoryId) || cid === safeCatKey || getCalibrationKey(cid) === calCatId || (calSafeCatKey && getCalibrationKey(cid) === calSafeCatKey))) ||
                        (cname && (cname === String(categoryId) || cname === safeCatKey || getCalibrationKey(cname) === calCatId || isSubjectMatch(cname, categoryId)));
                });
                const canonicalId = getSafeCategoryKey(matchedCategory?.id ?? matchedCategory?.name ?? categoryId) || String(categoryId);
                const prev = mergedByCanonical.get(canonicalId) || { categoryId: canonicalId, matchedCategory, rows: [] };
                prev.rows.push(...rows);
                mergedByCanonical.set(canonicalId, prev);
            });

        // Inclui disciplinas ativas marcadas como degradadas em calibrationOps mesmo sem histórico em rows
        Object.entries(ops)
            .filter(([opKey, opVal]) => opVal?.degraded && isActiveCategoryEntry(opKey))
            .forEach(([opKey, opVal]) => {
                const safeOpKey = getSafeCategoryKey(opKey);
                const calOpKey = getCalibrationKey(opKey);
                const matchedCategory = categories.find(c => {
                    if (!c) return false;
                    const cid = getSafeCategoryKey(c.id);
                    const cname = getSafeCategoryKey(c.name);
                    return (cid && (cid === String(opKey) || cid === safeOpKey || getCalibrationKey(cid) === calOpKey)) ||
                        (cname && (cname === String(opKey) || cname === safeOpKey || getCalibrationKey(cname) === calOpKey || isSubjectMatch(cname, opKey)));
                });
                const canonicalId = getSafeCategoryKey(matchedCategory?.id ?? matchedCategory?.name ?? opKey) || String(opKey);
                if (!mergedByCanonical.has(canonicalId)) {
                    mergedByCanonical.set(canonicalId, {
                        categoryId: canonicalId,
                        matchedCategory,
                        rows: [{
                            timestamp: toTimestampMs(opVal.updatedAt),
                            avgBrier: opVal.avgBrier7d ?? null,
                            degraded: true,
                            categoryName: matchedCategory?.name || opVal.categoryName || canonicalId
                        }]
                    });
                }
            });

        const hasFiniteMetric = (v) => v !== null && v !== undefined && v !== '' && Number.isFinite(Number(v));

        return Array.from(mergedByCanonical.values())
            .map(({ categoryId, matchedCategory, rows: rawRows }) => {
                const seenRowKeys = new Set();
                const dedupedRows = [];
                rawRows.forEach((r, rIdx) => {
                    if (!r) return;
                    const ts = toTimestampMs(r.timestamp);
                    const k = r.id ? `id_${r.id}` : (ts > 0 ? `ts_${ts}_${r.avgBrier ?? ''}_${r.ece ?? ''}` : `idx_${rIdx}`);
                    if (!seenRowKeys.has(k)) {
                        seenRowKeys.add(k);
                        dedupedRows.push(r);
                    }
                });
                const rows = dedupedRows.sort((a, b) => toTimestampMs(a?.timestamp) - toTimestampMs(b?.timestamp));
                const catMaxTs = rows.reduce((max, r) => Math.max(max, toTimestampMs(r?.timestamp)), 0);
                const sevenDaysAgo = catMaxTs > 0 ? catMaxTs - 7 * 24 * 60 * 60 * 1000 : 0;
                const recent = catMaxTs > 0 ? rows.filter(h => toTimestampMs(h?.timestamp) >= sevenDaysAgo) : rows;
                const base = recent.length > 0 ? recent : rows;
                const brierValues = base
                    .filter(h => hasFiniteMetric(h?.avgBrier))
                    .map(h => Number(h.avgBrier));
                const eceValues = base
                    .filter(h => hasFiniteMetric(h?.ece))
                    .map(h => Number(h.ece));
                const penaltyValues = base
                    .filter(h => hasFiniteMetric(h?.calibrationPenalty))
                    .map(h => Number(h.calibrationPenalty));
                // FIX: If no brier values exist yet, return null (never a fake 0.00 "perfect" error)
                const avgBrier = brierValues.length > 0 ? brierValues.reduce((acc, val) => acc + val, 0) / brierValues.length : null;
                const avgEce = eceValues.length > 0 ? eceValues.reduce((acc, val) => acc + val, 0) / eceValues.length : null;
                const avgPenalty = penaltyValues.length > 0 ? penaltyValues.reduce((acc, val) => acc + val, 0) / penaltyValues.length : null;
                const latestRow = rows[rows.length - 1] || null;
                const latestDegraded = Boolean(latestRow?.degraded);
                const validCount = base.filter(h =>
                    Boolean(h?.degraded) ||
                    hasFiniteMetric(h?.avgBrier) ||
                    hasFiniteMetric(h?.ece) ||
                    (hasFiniteMetric(h?.calibrationPenalty) && Number(h.calibrationPenalty) > 0)
                ).length;
                if (validCount === 0) return null;
                const label = matchedCategory?.name || latestRow?.categoryName || categoryId;
                const safeCatKey = getSafeCategoryKey(categoryId);
                const safeLabelKey = getSafeCategoryKey(label);
                const calCatId = getCalibrationKey(categoryId);
                const calSafeCatKey = getCalibrationKey(safeCatKey);
                const matchedSim = categorySimCounts.find(c => {
                    if (!c) return false;
                    const cid = getSafeCategoryKey(c.id);
                    const cname = getSafeCategoryKey(c.name);
                    return (cid && (cid === String(categoryId) || cid === safeCatKey || getCalibrationKey(cid) === calCatId || (calSafeCatKey && getCalibrationKey(cid) === calSafeCatKey))) ||
                        (cname && (cname === String(label) || cname === safeLabelKey || isSubjectMatch(cname, label)));
                });
                const latestSampleSize = Number.isFinite(Number(latestRow?.sampleSize))
                    ? Number(latestRow.sampleSize)
                    : null;
                const simCount = (matchedSim && matchedSim.count > 0)
                    ? matchedSim.count
                    : (latestSampleSize !== null && latestSampleSize > 0 ? latestSampleSize : null);
                return { categoryId, label, count: validCount, simCount, avgBrier, avgEce, avgPenalty, latestDegraded };
            })
            .filter(Boolean);
    }, [data?.calibrationHistoryByCategory, ops, isActiveCategoryEntry, categories, categorySimCounts]);

    const calibratedCategoryKeys = useMemo(() => {
        const set = new Set();
        calibrationSummary.forEach(row => {
            if (row.categoryId != null) {
                set.add(String(row.categoryId));
                const sKey = getSafeCategoryKey(row.categoryId);
                if (sKey) set.add(sKey);
                const cKey = getCalibrationKey(row.categoryId);
                if (cKey) set.add(cKey);
            }
            if (row.label) {
                set.add(String(row.label));
                set.add(normalize(row.label));
            }
        });
        return set;
    }, [calibrationSummary]);

    const categoriesInFormation = useMemo(() => {
        return categorySimCounts
            .map(item => {
                const safeId = getSafeCategoryKey(item.id);
                const isCalibrated = calibratedCategoryKeys.has(String(item.id)) ||
                    calibratedCategoryKeys.has(getCalibrationKey(item.id)) ||
                    (safeId && (calibratedCategoryKeys.has(safeId) || calibratedCategoryKeys.has(getCalibrationKey(safeId)))) ||
                    calibratedCategoryKeys.has(item.name) ||
                    calibratedCategoryKeys.has(normalize(item.name));
                return { ...item, isCalibrated };
            })
            .filter(item => item.count < item.target || !item.isCalibrated);
    }, [categorySimCounts, calibratedCategoryKeys]);

    const toPercentLabel = (value) => {
        if (value === null || value === undefined || value === '') return '-';
        const n = Number(value);
        if (!Number.isFinite(n)) return '-';
        const pct = Math.abs(n) <= 1 ? n * 100 : n;
        return `${Math.max(0, Math.min(100, Math.round(pct)))}%`;
    };

    const sortedLogs = useMemo(() => {
        const rawAudit = data?.calibrationAuditLog;
        const source = Array.isArray(rawAudit)
            ? rawAudit
            : (rawAudit && typeof rawAudit === 'object' ? Object.values(rawAudit) : []);
        return source
            .filter(log => log && (isActiveCategoryEntry(log.categoryId) || isActiveCategoryEntry(log.categoryName)))
            .sort((a, b) => toTimestampMs(b?.timestamp) - toTimestampMs(a?.timestamp));
    }, [data?.calibrationAuditLog, isActiveCategoryEntry]);

    const isLogDegraded = useCallback((log) => {
        if (log?.degraded) return true;
        const brier = toFiniteNumber(log?.avgBrier, null);
        if (brier !== null && brier >= CRITICAL_BRIER_THRESHOLD) return true;
        const penalty = toFiniteNumber(log?.calibrationPenalty, 0);
        if (penalty >= HIGH_PENALTY_THRESHOLD) return true;
        return false;
    }, []);

    const filteredLogs = useMemo(() => (sortedLogs
        .filter(log => filter === 'all' || (filter === 'degraded' && isLogDegraded(log)))
        .slice(0, 50)), [sortedLogs, filter, isLogDegraded]);

    // FIX: Canonical category grouping for temporal drift chart using displaySubject and historical telemetry
    const categorySeriesMap = useMemo(() => {
        const historyByCategory = data?.calibrationHistoryByCategory || {};
        const acc = {};

        const addPoint = (rawCat, point) => {
            if (!rawCat || !point) return;
            const catKey = displaySubject(rawCat, categories) || String(rawCat).trim();
            if (!acc[catKey]) acc[catKey] = [];
            const ts = toTimestampMs(point.timestamp || point.ts);
            const brier = toFiniteNumber(point.avgBrier ?? point.brier, null);
            const ece = toFiniteNumber(point.ece, null);
            if (ts > 0 && (brier !== null || ece !== null)) {
                const existing = acc[catKey].find(p => Math.abs(p.ts - ts) < 1000);
                if (!existing) {
                    acc[catKey].push({ ts, brier, ece });
                }
            }
        };

        // 1. Ingest from sortedLogs (audit log) — prefer categoryId when it maps to a renamed active category
        sortedLogs.forEach(log => {
            const rawCat = (log?.categoryId && isActiveCategoryEntry(log.categoryId))
                ? log.categoryId
                : (log?.categoryName || log?.categoryId);
            addPoint(rawCat, log);
        });

        // 2. Ingest from calibrationHistoryByCategory
        Object.entries(historyByCategory)
            .filter(([rawCat]) => isActiveCategoryEntry(rawCat))
            .forEach(([rawCat, history]) => {
                const items = Array.isArray(history)
                    ? history
                    : (history && typeof history === 'object' ? Object.values(history) : []);
                items.forEach(item => addPoint(rawCat, item));
            });

        // Sort ascending by timestamp
        Object.keys(acc).forEach(key => {
            acc[key].sort((a, b) => a.ts - b.ts);
        });

        return acc;
    }, [sortedLogs, data?.calibrationHistoryByCategory, categories, isActiveCategoryEntry]);

    const categoryNames = useMemo(() => Object.keys(categorySeriesMap), [categorySeriesMap]);
    const [seriesCategory, setSeriesCategory] = useState(() => categoryNames[0] || '');
    const effectiveCategory = categoryNames.includes(seriesCategory) ? seriesCategory : (categoryNames[0] || '');

    // FIX-CRASH: Guard against categorySeriesMap[effectiveCategory] being undefined
    const temporalSeries = useMemo(() => {
        if (!effectiveCategory || !categorySeriesMap[effectiveCategory]) return [];
        return [...categorySeriesMap[effectiveCategory]].sort((a, b) => a.ts - b.ts).slice(-12);
    }, [effectiveCategory, categorySeriesMap]);

    const driftTrend = useMemo(() => {
        if (temporalSeries.length < 2) return null;
        const validPoints = temporalSeries.filter(p => p.brier !== null);
        if (validPoints.length < 2) return null;
        const first = validPoints[0];
        const latest = validPoints[validPoints.length - 1];
        const delta = latest.brier - first.brier;
        if (delta <= -0.015) {
            return { label: 'Melhorando (Erro em queda)', color: 'text-emerald-400', bg: 'bg-emerald-500/10 border-emerald-500/20' };
        }
        if (delta >= 0.02) {
            return { label: 'Degradando (Erro em alta)', color: 'text-rose-400', bg: 'bg-rose-500/10 border-rose-500/20' };
        }
        return { label: 'Estável no Tempo', color: 'text-cyan-300', bg: 'bg-cyan-500/10 border-cyan-500/20' };
    }, [temporalSeries]);

    // FIX: Prefer reliability diagram for the selected category, fall back to newest with reliability
    const activeReliabilityLog = useMemo(() => {
        const resolveLogCanonicalName = (log) => {
            if (!log) return '';
            const primary = (log.categoryId && isActiveCategoryEntry(log.categoryId))
                ? log.categoryId
                : (log.categoryName || log.categoryId);
            return displaySubject(primary, categories);
        };

        const historyEntries = Object.entries(data?.calibrationHistoryByCategory || {})
            .filter(([rawCat]) => isActiveCategoryEntry(rawCat))
            .flatMap(([rawCat, hist]) => {
                const arr = Array.isArray(hist) ? hist : (hist && typeof hist === 'object' ? Object.values(hist) : []);
                return arr.filter(Boolean).map(item => ({
                    ...item,
                    categoryId: rawCat || item.categoryId,
                    categoryName: item.categoryName || rawCat
                }));
            });

        const combinedSources = [...sortedLogs, ...historyEntries]
            .sort((a, b) => toTimestampMs(b?.timestamp) - toTimestampMs(a?.timestamp));
        if (effectiveCategory) {
            const match = combinedSources.find(log => {
                const name = resolveLogCanonicalName(log);
                return name === effectiveCategory && Array.isArray(log?.reliability) && log.reliability.length > 0;
            });
            // Quando uma disciplina específica está selecionada, nunca vazar a curva/ECE de outra disciplina
            return match || null;
        }
        return combinedSources.find(log => Array.isArray(log?.reliability) && log.reliability.length > 0) || null;
    }, [sortedLogs, data?.calibrationHistoryByCategory, isActiveCategoryEntry, effectiveCategory, categories]);

    const avgEce = useMemo(() => {
        if (effectiveCategory) {
            const targetLogs = sortedLogs.filter(log => {
                const primary = (log?.categoryId && isActiveCategoryEntry(log.categoryId))
                    ? log.categoryId
                    : (log?.categoryName || log?.categoryId);
                return displaySubject(primary, categories) === effectiveCategory;
            });
            const eceValues = targetLogs
                .map(log => toFiniteNumber(log?.ece, null))
                .filter(val => val !== null);
            if (eceValues.length > 0) {
                return eceValues.reduce((a, b) => a + b, 0) / eceValues.length;
            }
            const summaryMatch = calibrationSummary.find(s => displaySubject(s.label, categories) === effectiveCategory);
            if (summaryMatch && toFiniteNumber(summaryMatch.avgEce, null) !== null) {
                return Number(summaryMatch.avgEce);
            }
            const activeEce = toFiniteNumber(activeReliabilityLog?.ece, null);
            if (activeEce !== null) return activeEce;
            return null;
        }
        const eceValues = sortedLogs
            .map(log => toFiniteNumber(log?.ece, null))
            .filter(val => val !== null);
        if (eceValues.length > 0) {
            return eceValues.reduce((a, b) => a + b, 0) / eceValues.length;
        }
        const summaryEces = calibrationSummary
            .map(s => toFiniteNumber(s.avgEce, null))
            .filter(val => val !== null);
        return summaryEces.length ? (summaryEces.reduce((a, b) => a + b, 0) / summaryEces.length) : null;
    }, [sortedLogs, calibrationSummary, effectiveCategory, categories, activeReliabilityLog, isActiveCategoryEntry]);

    return (
        <div className="space-y-12 animate-fade-in">
            {/* Monitor de Calibração unificado */}
            {calibrationSummary.length > 0 ? (
                <div className="rounded-3xl border border-white/5 bg-slate-900/60 p-6 shadow-inner">
                    <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-6 mb-6">
                        <div>
                            <h3 className="text-[11px] font-black text-cyan-400 uppercase tracking-[0.2em] mb-1 flex items-center gap-2">
                                <ShieldCheck size={14} />
                                Monitor de Calibração
                            </h3>
                            <p className="text-[10px] text-slate-500 font-medium">
                                Acompanhamento de Brier Score (Erro de Projeção) e Degradação
                            </p>
                        </div>
                    </div>

                    <div className="relative z-10 grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-5">
                        {calibrationSummary.map(row => {
                            const safeRowId = getSafeCategoryKey(row.categoryId);
                            const safeRowLabel = row.label ? getSafeCategoryKey(row.label) : '';
                            // FIX: buscar também com getCalibrationKey (lowercase), paridade com calibrationAlertCount
                            const op = ops[row.categoryId]
                                || (safeRowId && ops[safeRowId])
                                || ops[getCalibrationKey(row.categoryId)]
                                || (safeRowId && ops[getCalibrationKey(safeRowId)])
                                || ops[getSafeId(row.categoryId)]
                                || (row.label && ops[getSafeId(row.label)])
                                || (row.label && ops[row.label])
                                || (safeRowLabel && ops[safeRowLabel])
                                || (row.label && ops[getCalibrationKey(row.label)])
                                || (safeRowLabel && ops[getCalibrationKey(safeRowLabel)])
                                || {};
                            const hasBrier = row.avgBrier !== null && Number.isFinite(row.avgBrier);
                            const avgBrier = hasBrier ? Number(row.avgBrier) : null;
                            const penVal = toFiniteNumber(row.avgPenalty);
                            const isDegraded = Boolean(op.degraded || row.latestDegraded || (hasBrier && avgBrier >= CRITICAL_BRIER_THRESHOLD) || penVal >= HIGH_PENALTY_THRESHOLD);

                            const brierPct = hasBrier ? Math.max(0, Math.min(100, (avgBrier / 0.35) * 100)) : 0;
                            const radius = 14;
                            const circ = 2 * Math.PI * radius;
                            const offset = Number.isFinite(circ - (brierPct / 100) * circ) ? circ - (brierPct / 100) * circ : circ;
                            const colorClass = isDegraded ? 'text-rose-500' : (!hasBrier ? 'text-slate-400' : (avgBrier >= CRITICAL_BRIER_THRESHOLD ? 'text-rose-500' : (avgBrier > 0.18 || Math.round(penVal * 100) >= 1 ? 'text-amber-500' : 'text-emerald-500')));

                            return (
                                <div key={row.categoryId} className="group/card relative rounded-2xl border border-white/[0.05] bg-slate-900/50 p-4 sm:p-5 hover:bg-slate-800/60 transition-all duration-300 flex flex-col justify-between">
                                    <div className="flex justify-between items-start gap-4 mb-4">
                                        <div className="flex flex-col min-w-0 flex-1">
                                            <p className="text-sm sm:text-[15px] text-white font-black tracking-tight truncate mb-1.5" title={displaySubject(row.label, categories)}>
                                                {displaySubject(row.label, categories)}
                                            </p>
                                            <div className="flex items-center gap-2 flex-wrap">
                                                <div className={`px-2 py-0.5 rounded-md text-[9px] font-black uppercase tracking-widest flex items-center gap-1.5 shadow-inner ${isDegraded ? 'bg-rose-500/10 text-rose-400 border border-rose-500/20' : 'bg-emerald-500/10 text-emerald-400 border border-emerald-500/20'}`}>
                                                    <div className={`w-1.5 h-1.5 rounded-full ${isDegraded ? 'bg-rose-400' : 'bg-emerald-400'} animate-pulse shadow-[0_0_8px_currentColor]`} />
                                                    {isDegraded ? 'Degradado' : 'Estável'}
                                                </div>
                                                <span className="text-[9px] font-mono text-slate-500 font-bold bg-white/[0.03] border border-white/[0.05] px-1.5 py-0.5 rounded-md" title={`${row.simCount ? `${row.simCount} simulados na amostra técnica · ` : ''}${row.count} auditoria(s) registrada(s)`}>n={row.simCount ?? row.count}</span>
                                            </div>
                                        </div>

                                        <div className="shrink-0 relative w-12 h-12 flex items-center justify-center">
                                            <svg className="w-full h-full -rotate-90 transform drop-shadow-md" viewBox="0 0 36 36">
                                                <circle cx="18" cy="18" r={radius} fill="none" className="stroke-white/10" strokeWidth="3" />
                                                <circle
                                                    cx="18" cy="18" r={radius} fill="none"
                                                    className={`stroke-current ${colorClass} transition-all duration-1000 ease-out`}
                                                    strokeWidth="3"
                                                    strokeDasharray={circ}
                                                    strokeDashoffset={offset}
                                                    strokeLinecap="round"
                                                />
                                            </svg>
                                            <div className="absolute inset-0 flex items-center justify-center">
                                                <span className={`text-[10px] font-black font-mono tracking-tighter ${colorClass}`}>
                                                    {hasBrier ? avgBrier.toFixed(3) : '-'}
                                                </span>
                                            </div>
                                        </div>
                                    </div>

                                    <div className="flex items-center justify-between pt-3 border-t border-white/[0.05] mt-auto gap-2">
                                        <div className="group/tooltip relative flex items-center gap-1.5 cursor-help min-w-0">
                                            <span className="text-[9px] font-black uppercase tracking-widest text-slate-500 group-hover/tooltip:text-slate-300 transition-colors border-b border-dashed border-slate-600 shrink-0">Brier</span>
                                            <span className="text-[10px] font-mono font-bold text-slate-400">{hasBrier ? avgBrier.toFixed(3) : '-'}</span>
                                            {row.avgEce !== null && (
                                                <span className="text-[9px] font-mono text-cyan-400/80 font-bold ml-1 border-l border-white/10 pl-1.5 truncate">
                                                    ECE: {row.avgEce.toFixed(3)}
                                                </span>
                                            )}
                                            <div className="absolute bottom-full left-0 mb-2 w-52 p-2.5 bg-[#0a0c14] text-[10px] font-medium text-slate-300 rounded-lg shadow-2xl border border-white/10 opacity-0 group-hover/tooltip:opacity-100 pointer-events-none transition-opacity z-50">
                                                <strong className="text-white font-black block mb-1">Score de Brier & ECE</strong>
                                                Brier Score mede o erro quadrático das projeções (ideal &lt; 0.18). ECE mede o desvio médio de confiabilidade.
                                            </div>
                                        </div>

                                        {(() => {
                                            // FIX: evitar exibir "-0%" quando penalidade arredonda para 0% (< 0.5%)
                                            const roundedPenPct = Math.round(penVal * 100);
                                            if (roundedPenPct < 1) return null;
                                            return (
                                                <div className="flex items-center gap-1 px-2 py-0.5 rounded-md border border-amber-500/20 bg-amber-500/10 shrink-0">
                                                    <span className="text-[9px] font-black uppercase tracking-widest text-amber-400">Pena: <span className="font-mono">-{roundedPenPct}%</span></span>
                                                </div>
                                            );
                                        })()}
                                    </div>
                                </div>
                            );
                        })}
                    </div>

                    {categoriesInFormation.length > 0 && (
                        <div className="mt-6 pt-6 border-t border-white/5 space-y-3">
                            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-1.5">
                                <h4 className="text-[10.5px] font-black text-indigo-300 uppercase tracking-widest flex items-center gap-2">
                                    <span className="w-1.5 h-1.5 rounded-full bg-indigo-400 animate-pulse" />
                                    {categoriesInFormation.some(c => (Number(c.count) || 0) < (Number(c.target) || 8))
                                        ? 'Amostra em formação (n < 8)'
                                        : 'Calibração estocástica pendente'}
                                </h4>
                                <span className="text-[9px] text-slate-500 font-semibold uppercase tracking-wider">
                                    Requer 8 simulados por disciplina para calibração estocástica
                                </span>
                            </div>

                            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
                                {categoriesInFormation.map((item, idx) => {
                                    const count = Math.max(0, Number(item.count) || 0);
                                    const target = Math.max(1, Number(item.target) || 8);
                                    const pct = Math.min(100, Math.round((count / target) * 100));
                                    const missing = Math.max(0, target - count);
                                    return (
                                        <div key={item.id || item.name || idx} className="p-3.5 rounded-xl bg-slate-900/60 border border-white/[0.05] flex flex-col gap-2">
                                            <div className="flex justify-between items-center text-[11px]">
                                                <span className="font-bold text-slate-200 truncate">{item.name}</span>
                                                <span className="font-mono font-black text-indigo-400 shrink-0">{count}/{target}</span>
                                            </div>
                                            <div className="w-full h-1.5 bg-slate-800 rounded-full overflow-hidden">
                                                <div className="h-full bg-indigo-500 rounded-full transition-all duration-500" style={{ width: `${pct}%` }} />
                                            </div>
                                            <span className="text-[9px] font-bold text-slate-500 uppercase tracking-wider text-right">
                                                {missing > 0 ? `Faltam ${missing} simulados` : (item.isCalibrated ? 'Calibrado' : 'Aguardando calibração')}
                                            </span>
                                        </div>
                                    );
                                })}
                            </div>
                        </div>
                    )}
                </div>
            ) : (
                <div className="py-8 px-5 rounded-2xl border border-white/5 bg-slate-900/40 space-y-4">
                    <div className="text-center space-y-1.5">
                        <p className="text-[11px] text-slate-300 font-black uppercase tracking-widest">Amostra técnica em formação</p>
                        <p className="text-[10px] text-slate-400 font-semibold uppercase tracking-tight max-w-[460px] mx-auto leading-relaxed">
                            O motor estatístico requer no mínimo <span className="text-indigo-400 font-bold">8 simulados por disciplina</span> para calcular Brier Score, ECE e calibração estocástica com rigor preditivo (n=8).
                        </p>
                    </div>

                    {categorySimCounts.length > 0 && (
                        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3 pt-2">
                            {categorySimCounts.map((item, idx) => {
                                const count = Math.max(0, Number(item.count) || 0);
                                const target = Math.max(1, Number(item.target) || 8);
                                const pct = Math.min(100, Math.round((count / target) * 100));
                                const missing = Math.max(0, target - count);
                                return (
                                    <div key={item.id || item.name || idx} className="p-3.5 rounded-xl bg-slate-900/60 border border-white/[0.05] flex flex-col gap-2">
                                        <div className="flex justify-between items-center text-[11px]">
                                            <span className="font-bold text-slate-200 truncate">{item.name}</span>
                                            <span className="font-mono font-black text-indigo-400 shrink-0">{count}/{target}</span>
                                        </div>
                                        <div className="w-full h-1.5 bg-slate-800 rounded-full overflow-hidden">
                                            <div className="h-full bg-indigo-500 rounded-full transition-all duration-500" style={{ width: `${pct}%` }} />
                                        </div>
                                        <span className="text-[9px] font-bold text-slate-500 uppercase tracking-wider text-right">
                                            {missing > 0 ? `Faltam ${missing} simulados` : 'Aguardando calibração'}
                                        </span>
                                    </div>
                                );
                            })}
                        </div>
                    )}
                </div>
            )}
            <div className="p-2 border-t border-white/5 pt-8">
                <div className="flex items-center justify-between mb-6">
                    <h3 className="text-[11px] font-black text-slate-500/80 uppercase tracking-[0.2em] flex items-center gap-2">
                        <List size={14} className="text-indigo-400/80" />
                        Log de Auditoria
                    </h3>
                    <div className="flex gap-1 bg-slate-900/50 border border-white/5 rounded-xl p-0.5" role="group" aria-label="Filtrar log de auditoria">
                        <button
                            type="button"
                            aria-pressed={filter === 'all'}
                            onClick={() => setFilter('all')}
                            className={`px-4 py-1.5 rounded-lg text-[9px] font-black uppercase tracking-widest transition-all duration-200 ${filter === 'all' ? 'bg-white/10 text-white' : 'text-slate-400 hover:text-slate-200'}`}
                        >
                            Tudo
                        </button>
                        <button
                            type="button"
                            aria-pressed={filter === 'degraded'}
                            onClick={() => setFilter('degraded')}
                            className={`px-4 py-1.5 rounded-lg text-[9px] font-black uppercase tracking-widest transition-all duration-200 ${filter === 'degraded' ? 'bg-rose-500/20 text-rose-300' : 'text-slate-400 hover:text-slate-200'}`}
                        >
                            Degradados
                        </button>
                    </div>
                </div>

                <div className="overflow-x-auto rounded-2xl border border-white/5 bg-black/10">
                    <table className="w-full text-left">
                        <thead>
                            <tr className="border-b border-white/10 bg-white/[0.03]">
                                <th className="py-3.5 pl-4 pr-4 text-[9.5px] font-black text-slate-400 uppercase tracking-widest whitespace-nowrap min-w-[120px]">Data</th>
                                <th className="py-3.5 px-4 text-[9.5px] font-black text-slate-400 uppercase tracking-widest whitespace-nowrap min-w-[140px]">Categoria</th>
                                <th className="py-3.5 px-4 text-[9.5px] font-black text-slate-400 uppercase tracking-widest whitespace-nowrap min-w-[100px]" title="Brier Score — quanto menor o valor, mais preciso o motor">Brier (erro)</th>
                                <th className="py-3.5 px-4 text-[9.5px] font-black text-slate-400 uppercase tracking-widest whitespace-nowrap min-w-[100px]" title="Expected Calibration Error — mede calibração probabilística">ECE (calib.)</th>
                                <th className="py-3.5 px-4 text-[9.5px] font-black text-slate-400 uppercase tracking-widest whitespace-nowrap min-w-[110px]">Ajuste</th>
                                <th className="py-3.5 pl-4 pr-4 text-[9.5px] font-black text-slate-400 uppercase tracking-widest whitespace-nowrap min-w-[100px] text-right">Prob Final</th>
                            </tr>
                        </thead>
                        <tbody className="divide-y divide-white/5">
                            {filteredLogs.map((log, idx) => {
                                const brierVal = toFiniteNumber(log?.avgBrier, null);
                                const eceVal = toFiniteNumber(log?.ece, null);
                                const brierColor = brierVal === null ? 'text-slate-500' : (brierVal >= 0.25 ? 'text-rose-400' : (brierVal > 0.18 ? 'text-amber-400' : 'text-emerald-400'));
                                const eceColor = eceVal === null ? 'text-slate-500' : (eceVal > 0.12 ? 'text-amber-400' : 'text-cyan-300');
                                const isDeg = isLogDegraded(log);
                                const logTs = toTimestampMs(log?.timestamp);
                                return (
                                    <tr key={`${logTs || idx}-${log?.categoryName || log?.categoryId || 'cat'}-${idx}`} className="group hover:bg-white/[0.03] transition-colors">
                                        <td className="py-3 pl-4 pr-4 text-[10px] text-slate-400 font-mono whitespace-nowrap">{logTs > 0 ? formatDateTimePtBR(log.timestamp) : '-'}</td>
                                        <td className="py-3 px-4 text-[10px] text-white font-bold whitespace-nowrap">
                                            <div className="flex items-center gap-2">
                                                <span>{displaySubject(log.categoryName || log.categoryId, categories)}</span>
                                                {isDeg && (
                                                    <span className="px-1.5 py-0.5 rounded text-[8px] font-black uppercase tracking-wider bg-rose-500/20 text-rose-300 border border-rose-500/30">
                                                        Degradado
                                                    </span>
                                                )}
                                            </div>
                                        </td>
                                        <td className={`py-3 px-4 text-[10px] font-mono whitespace-nowrap font-bold ${brierColor}`}>{brierVal !== null ? brierVal.toFixed(3) : '-'}</td>
                                        <td className={`py-3 px-4 text-[10px] font-mono whitespace-nowrap font-bold ${eceColor}`}>{eceVal !== null ? eceVal.toFixed(3) : '-'}</td>
                                        <td className="py-3 px-4 text-[10px] text-amber-400 font-bold whitespace-nowrap">
                                            {Math.round(toFiniteNumber(log?.calibrationPenalty) * 100) >= 1 ? `-${Math.round(toFiniteNumber(log.calibrationPenalty) * 100)}% (calibração)` : '-'}
                                        </td>
                                        <td className="py-3 pl-4 pr-4 text-[10px] text-white font-black whitespace-nowrap text-right tabular-nums">{toPercentLabel(log?.probability)}</td>
                                    </tr>
                                );
                            })}
                        </tbody>
                    </table>
                    {filteredLogs.length === 0 && (
                        <div className="py-12 text-center space-y-2 px-4">
                            <p className="text-[11px] text-slate-300 font-black uppercase tracking-widest">
                                {sortedLogs.length > 0 && filter === 'degraded'
                                    ? 'Nenhum evento degradado'
                                    : 'Nenhum evento registrado'}
                            </p>
                            <p className="text-[10px] text-slate-400 font-semibold uppercase tracking-tight max-w-[360px] mx-auto leading-relaxed">
                                {sortedLogs.length > 0 && filter === 'degraded'
                                    ? 'Todas as calibrações registradas estão estáveis.'
                                    : 'Os diagnósticos de auditoria surgirão automaticamente após atingir a maturidade de dados (n=8 por disciplina).'}
                            </p>
                        </div>
                    )}
                </div>
            </div>
            <div className="p-4 sm:p-6 rounded-2xl border border-white/5 bg-slate-900/40">
                <div className="flex items-center justify-between mb-5 gap-3">
                    <div>
                        <h3 className="text-[11px] font-black text-slate-300 uppercase tracking-[0.2em]">Confiabilidade (ECE)</h3>
                        {activeReliabilityLog && (
                            <p className="text-[9px] text-slate-500 font-bold uppercase tracking-wider mt-0.5">
                                {displaySubject(activeReliabilityLog.categoryName || activeReliabilityLog.categoryId, categories)}
                                {toTimestampMs(activeReliabilityLog?.timestamp) > 0 ? ` · ${formatDateTimePtBR(activeReliabilityLog.timestamp)}` : ''}
                            </p>
                        )}
                    </div>
                    <span className="text-[10px] font-black text-cyan-300 shrink-0">
                        {avgEce !== null ? `ECE médio: ${avgEce.toFixed(3)}` : 'Sem ECE'}
                    </span>
                </div>
                {activeReliabilityLog ? (
                    <ReliabilityCurveChart buckets={activeReliabilityLog.reliability} />
                ) : (
                    <p className="text-[10px] text-slate-400 uppercase font-bold tracking-widest text-center py-6">Sem buckets de confiabilidade ainda</p>
                )}
            </div>
            <div className="p-4 sm:p-6 rounded-2xl border border-white/5 bg-slate-900/40">
                <div className="flex flex-col sm:flex-row sm:items-center justify-between mb-5 gap-3">
                    <div className="flex items-center gap-2.5 flex-wrap">
                        <h3 className="text-[11px] font-black text-slate-300 uppercase tracking-[0.2em]">Drift Temporal (Brier/ECE)</h3>
                        {driftTrend && (
                            <span className={`px-2 py-0.5 rounded-md text-[8.5px] font-black uppercase tracking-wider border ${driftTrend.bg} ${driftTrend.color}`}>
                                {driftTrend.label}
                            </span>
                        )}
                        {temporalSeries.length === 1 && (
                            <span className="px-2 py-0.5 rounded-md text-[8.5px] font-black uppercase tracking-wider border bg-indigo-500/10 border-indigo-500/20 text-indigo-300">
                                Linha de Base (1/2 auditorias)
                            </span>
                        )}
                    </div>
                    {categoryNames.length > 1 ? (
                        <select
                            id="select-drift-category"
                            aria-label="Selecionar categoria para análise de Drift Temporal"
                            value={effectiveCategory}
                            onChange={(e) => setSeriesCategory(e.target.value)}
                            className="text-[10px] font-black uppercase tracking-widest text-cyan-300 bg-slate-900/60 border border-white/10 rounded-xl px-3 sm:px-4 py-2 outline-none cursor-pointer hover:bg-slate-800 transition-all backdrop-blur-md max-w-[170px] sm:max-w-[240px] truncate"
                        >
                            {categoryNames.map(cat => (
                                <option key={cat} value={cat}>{displaySubject(cat, categories)}</option>
                            ))}
                        </select>
                    ) : (
                        <span className="text-[10px] text-slate-400 font-bold">
                            {effectiveCategory ? displaySubject(effectiveCategory, categories) : 'Sem categoria'}
                        </span>
                    )}
                </div>

                {temporalSeries.length > 0 ? (
                    <div className="space-y-4">
                        <CalibrationDriftChart series={temporalSeries} height={210} />
                        {/* VIS-FIX: legenda + escala realista */}
                        <div className="flex flex-wrap items-center gap-4 pb-2 text-[9px] font-black uppercase tracking-widest text-slate-500">
                            <span className="flex items-center gap-1.5"><span className="w-2.5 h-1.5 rounded-sm bg-rose-400/80" />Brier (escala 0–0.50)</span>
                            <span className="flex items-center gap-1.5"><span className="w-2.5 h-1.5 rounded-sm bg-cyan-400/80" />ECE (escala 0–0.30)</span>
                        </div>
                        <div className="space-y-2.5">
                            {temporalSeries.map((point, idx) => {
                                const brierPct = Number.isFinite(point.brier) ? Math.max(0, Math.min(100, (point.brier / 0.5) * 100)) : 0;
                                const ecePct = Number.isFinite(point.ece) ? Math.max(0, Math.min(100, (point.ece / 0.3) * 100)) : 0;
                                return (
                                    <div key={`${point.ts}-${idx}`} className="space-y-1">
                                        <div className="flex justify-between gap-3 text-[9px] text-slate-500 font-mono">
                                            <span>{point.ts > 0 ? formatDateTimePtBR(point.ts) : '-'}</span>
                                            <span className="tabular-nums">Brier {point.brier !== null ? point.brier.toFixed(3) : '–'} · ECE {point.ece !== null ? point.ece.toFixed(3) : '–'}</span>
                                        </div>
                                        <div className="grid grid-cols-2 gap-2">
                                            <div className="h-1.5 bg-slate-800 rounded overflow-hidden">
                                                <div className="h-full bg-rose-400/80 rounded transition-all duration-500" style={{ width: `${brierPct}%` }} />
                                            </div>
                                            <div className="h-1.5 bg-slate-800 rounded overflow-hidden">
                                                <div className="h-full bg-cyan-400/80 rounded transition-all duration-500" style={{ width: `${ecePct}%` }} />
                                            </div>
                                        </div>
                                    </div>
                                );
                            })}
                        </div>
                        {temporalSeries.length === 1 && (
                            <p className="text-[9.5px] text-slate-400 font-medium pt-2 border-t border-white/5 leading-relaxed">
                                💡 <strong>Ponto basal registrado.</strong> O cálculo da taxa de drift (evolução e tendência temporal do modelo) será traçado a partir da 2ª auditoria desta disciplina.
                            </p>
                        )}
                    </div>
                ) : (
                    <p className="text-[10px] text-slate-400 uppercase font-bold tracking-widest text-center py-6">Dados temporais insuficientes</p>
                )}
            </div>
        </div>
    );
}
