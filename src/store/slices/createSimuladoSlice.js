import {
  rebuildCategoryDay,
  isAISimuladoRow,
  computeCategorySimCounts,
  computeCategorySimuladoStats,
  resolveCategoryScoreDomain
} from '../../utils/simuladoReconciler.js';
import { markStorageDirty } from '../../utils/storageSafe.js';
import { getDateKey, normalizeDate } from '../../utils/dateHelper.js';
import { isSubjectMatch, normalize } from '../../utils/normalization.js';
import { getCalibrationKey } from '../../utils/coachSafe.js';
import { reconcileContestCalibration } from '../../utils/simuladoCalibration.js';
import { getSafeId, generateId } from '../../utils/idGenerator.js';
import { safeClone } from '../../utils/safeClone.js';
import { simuladoRecordKey } from '../../utils/tombstones.js';
import { manualDays, refreshDailySummaries, simuladoDay, markSimuladoDeletions } from './simuladoLifecycle.js';

export const createSimuladoSlice = (set) => ({
  resetSimuladoStats: () => set((state) => {
    const activeData = state.appState?.contests?.[state.appState?.activeId];
    if (!activeData) return;

    if (activeData.categories) {
      if (!Array.isArray(activeData.categories)) {
        activeData.categories = typeof activeData.categories === 'object'
          ? Object.values(activeData.categories)
          : [];
      }

      activeData.categories.forEach(c => {
        if (!c || typeof c !== 'object') return;
        const { minScore: catMin } = resolveCategoryScoreDomain(c, activeData.maxScore, activeData.minScore);
        c.simuladoStats = {
          history: [],
          average: 0,
          lastAttempt: catMin,
          trend: 'stable',
          level: 'BAIXO'
        };
      });
    }

    const nowIso = new Date().toISOString();
    markSimuladoDeletions(activeData, activeData.simuladoRows, activeData.simulados, nowIso);
    activeData.simuladoRows = [];
    activeData.simulados = [];
    activeData.calibrationHistoryByCategory = {};
    activeData.calibrationOps = {};
    activeData.calibrationAuditLog = [];
    activeData.lastUpdated = nowIso;
    const equalWeightsMode = typeof activeData.mcEqualWeights === 'boolean'
      ? activeData.mcEqualWeights
      : (state.appState.mcEqualWeights ?? true);
    reconcileContestCalibration(activeData, equalWeightsMode);

    state.appState.version = (state.appState.version || 0) + 1;
    state.appState.lastUpdated = nowIso;
    markStorageDirty();
  }),

  deleteSimulado: (dateInput) => set((state) => {
    const activeData = state.appState.contests[state.appState.activeId];
    if (!activeData || !dateInput) return;

    const normalizedInput = String(dateInput).trim();
    const legacyAiDate = /^ai-(\d{4}-\d{2}-\d{2})$/.exec(normalizedInput)?.[1];
    const hasUnbatchedGroup = legacyAiDate && [
      ...Object.values(activeData.simuladoRows || {}), ...Object.values(activeData.simulados || {})
    ].some(row => isAISimuladoRow(row) && !row.batchId && simuladoDay(row) === legacyAiDate);

    const matchesItem = (item) => {
      if (!item) return false;
      if (item.id && String(item.id).trim() === normalizedInput) {
        return true;
      }
      if (item.batchId && String(item.batchId).trim() === normalizedInput) {
        return true;
      }
      if (item.source === 'manual-error-notebook') {
        return false;
      }
      const raw = item.date || item.createdAt;
      if (!raw) return false;
      const normalizedRaw = String(raw).trim();
      if (normalizedRaw === normalizedInput) return true;

      const toManausDayKey = (val) => {
        if (!val) return '';
        const s = String(val).trim();
        if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
        return getDateKey(normalizeDate(s) || s) || '';
      };
      const inputDayKey = toManausDayKey(normalizedInput);
      const itemDayKey = toManausDayKey(raw);

      if (inputDayKey && itemDayKey && !normalizedInput.startsWith('ai-') && !normalizedInput.startsWith('manual-') && inputDayKey === itemDayKey) {
        return true;
      }

      if (normalizedInput.startsWith('ai-') || normalizedInput.startsWith('manual-')) {
        const prefixStripped = normalizedInput.replace(/^(ai|manual)-/, '');
        const strippedDayKey = toManausDayKey(prefixStripped);
        if (strippedDayKey && itemDayKey === strippedDayKey) {
          const itemIsAi = isAISimuladoRow(item);
          if (normalizedInput.startsWith('ai-') && itemIsAi) return !hasUnbatchedGroup || !item.batchId;
          if (normalizedInput.startsWith('manual-') && !itemIsAi) return true;
        }
      }
      return false;
    };

    const safeRows = Array.isArray(activeData.simuladoRows)
      ? activeData.simuladoRows
      : Object.values(activeData.simuladoRows || {});
    const safeSimulados = Array.isArray(activeData.simulados)
      ? activeData.simulados
      : Object.values(activeData.simulados || {});

    const removedRows = safeRows.filter(matchesItem);
    const remainingRows = safeRows.filter(r => !matchesItem(r));
    const removedDays = manualDays(removedRows);
    const now = new Date().toISOString();
    const remainingSimulados = refreshDailySummaries(
      safeSimulados.filter(s => !matchesItem(s) || (s?.type === 'auto-analyzer' && removedDays.has(simuladoDay(s)))),
      remainingRows, removedDays,
      { ...activeData, mcEqualWeights: activeData.mcEqualWeights ?? state.appState.mcEqualWeights },
      now
    );
    const survivingIds = new Set(remainingSimulados.map(simuladoRecordKey));
    const removedSimulados = safeSimulados.filter(s => s && !survivingIds.has(simuladoRecordKey(s)));
    if (removedRows.length || removedSimulados.length) {
      if (!Array.isArray(state.appState.trash)) state.appState.trash = [];
      const firstRef = removedRows[0] || removedSimulados[0];
      const dateLabel = simuladoDay(firstRef) || normalizedInput;
      const subjLabel = firstRef.subject || firstRef.categoryName || 'Simulado';
      state.appState.trash = [
        ...state.appState.trash,
        {
          id: generateId('trash'), type: 'simulado', contestId: state.appState.activeId,
          deletedAt: now,
          data: {
            title: `${subjLabel} (${dateLabel})`,
            rows: safeClone(removedRows),
            simulados: safeClone(removedSimulados),
            dailySummaries: safeClone(safeSimulados.filter(s => s?.type === 'auto-analyzer' && removedDays.has(simuladoDay(s)))),
          }
        }
      ].slice(-50);
      markSimuladoDeletions(activeData, removedRows, removedSimulados, now);
    }
    activeData.simuladoRows = remainingRows;
    activeData.simulados = remainingSimulados;

    const affectedCategorySet = new Set();
    const affectedCategoryDates = new Map();
    const recordAffectedIfMatches = (c) => {
      if (!c) return false;
      const matchedItems = [...removedRows, ...removedSimulados].filter(item => {
        if (!item) return false;
        if (c.id != null && item.categoryId != null && item.categoryId !== '') return String(item.categoryId) === String(c.id);
        return Boolean(c.name && isSubjectMatch(item.subject || item.categoryName || item.materia || item.disciplina || '', c.name));
      });
      if (matchedItems.length > 0) {
        const catKey = c.id || c.name;
        affectedCategorySet.add(catKey);
        if (!affectedCategoryDates.has(catKey)) {
          affectedCategoryDates.set(catKey, new Set());
        }
        const dateSet = affectedCategoryDates.get(catKey);
        matchedItems.forEach(item => {
          const dk = getDateKey(normalizeDate(item.date || item.createdAt));
          if (dk) dateSet.add(dk);
        });
        return true;
      }
      return false;
    };

    if (activeData.categories) {
        const safeCategories = Array.isArray(activeData.categories)
          ? activeData.categories
          : Object.values(activeData.categories || {});

        activeData.categories = safeCategories.filter(Boolean).map(c => {
          const catMatchedRemoved = recordAffectedIfMatches(c);
          if (!c.simuladoStats?.history) return c;

          const history = Object.values(c.simuladoStats.history);
          const affected = affectedCategoryDates.get(c.id || c.name) || new Set();
          const rebuiltDates = new Set();
          const nextHistory = history.flatMap(entry => {
            if (!entry) return [];
            const day = simuladoDay(entry);
            const sourceGroup = /^(ai|manual)-\d{4}-\d{2}-\d{2}$/.test(normalizedInput);
            const directMatch = matchesItem(entry) && (!sourceGroup || catMatchedRemoved || entry.source || entry.type);
            if (!affected.has(day) && !directMatch) return [entry];
            affectedCategorySet.add(c.id || c.name);
            if (!day || rebuiltDates.has(day)) return [];
            rebuiltDates.add(day);
            const rebuilt = rebuildCategoryDay(c, remainingRows, day, activeData);
            if (!rebuilt) return [];
            return [{
              ...(entry.id != null ? { id: entry.id } : {}),
              ...(entry.createdAt ? { createdAt: entry.createdAt } : {}),
              ...rebuilt,
              lastUpdated: now,
            }];
          });
          if (!affectedCategorySet.has(c.id || c.name)) return c;
          const simuladoStats = computeCategorySimuladoStats(c, nextHistory, activeData.maxScore, activeData.minScore);
          return { ...c, simuladoStats };
        });

      if (affectedCategorySet.size > 0) {
        const updatedCounts = computeCategorySimCounts(
          activeData.categories,
          activeData.simulados,
          activeData.simuladoRows,
          { maxScore: activeData.maxScore, minScore: activeData.minScore }
        );
        const toSafeKey = (v) => {
          const safe = getSafeId(v);
          return safe && safe !== 'task-null-sentinel' ? String(safe).trim() : '';
        };
        const staleKeys = new Set();
        activeData.categories.forEach(c => {
          if (!c || !affectedCategorySet.has(c.id || c.name)) return;
          const countInfo = updatedCounts.find(item => c.id != null ? String(item.id) === String(c.id) : item.name === c.name);
          if (countInfo && countInfo.count < (countInfo.target || 8)) {
            [c.id, c.name].filter(Boolean).forEach(v => {
              const raw = String(v).trim();
              if (!raw) return;
              staleKeys.add(raw.toLowerCase());
              staleKeys.add(toSafeKey(raw).toLowerCase());
              staleKeys.add(getCalibrationKey(raw).toLowerCase());
              staleKeys.add(normalize(raw));
            });
          }
        });
        if (staleKeys.size > 0) {
          const isStaleKey = (k) => {
            if (!k) return false;
            const s = String(k).trim();
            return staleKeys.has(s.toLowerCase()) ||
              staleKeys.has(toSafeKey(s).toLowerCase()) ||
              staleKeys.has(getCalibrationKey(s).toLowerCase()) ||
              staleKeys.has(normalize(s));
          };
          if (activeData.calibrationHistoryByCategory && typeof activeData.calibrationHistoryByCategory === 'object') {
            Object.keys(activeData.calibrationHistoryByCategory).forEach(k => {
              if (isStaleKey(k)) delete activeData.calibrationHistoryByCategory[k];
            });
          }
          if (activeData.calibrationOps && typeof activeData.calibrationOps === 'object') {
            Object.keys(activeData.calibrationOps).forEach(k => {
              if (isStaleKey(k)) delete activeData.calibrationOps[k];
            });
          }
          if (Array.isArray(activeData.calibrationAuditLog)) {
            activeData.calibrationAuditLog = activeData.calibrationAuditLog.filter(
              entry => entry && !isStaleKey(entry.categoryId || entry.categoryName || entry.category)
            );
          }
        }
      }
    }

const nowIso = new Date().toISOString();
activeData.lastUpdated = nowIso;
const equalWeightsMode = typeof activeData.mcEqualWeights === 'boolean'
  ? activeData.mcEqualWeights
  : (state.appState.mcEqualWeights ?? true);
reconcileContestCalibration(activeData, equalWeightsMode);
state.appState.version = (state.appState.version || 0) + 1;
state.appState.lastUpdated = nowIso;
markStorageDirty();
  }),
});

