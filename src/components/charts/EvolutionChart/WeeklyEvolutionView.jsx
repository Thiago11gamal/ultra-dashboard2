import React, { useMemo, useState, useCallback } from 'react';
import {
    LineChart, Line, BarChart, Bar, XAxis, YAxis, CartesianGrid,
    Tooltip, ResponsiveContainer, ReferenceLine, ReferenceArea, Legend, Brush
} from 'recharts';
import { TrendingUp, BarChart3, HelpCircle, Zap, Info, CheckCircle2 } from 'lucide-react';
import { getSafeScore, formatValue, getSyntheticTotal, extractTopicsTotals, resolveEffectiveCorrect } from "../../../utils/scoreHelper";
import WeeklyPerformanceChart from './WeeklyPerformanceChart';
import { BenchmarkStrip } from '../../ui/BenchmarkStrip';
import { computeTopRegressions } from '../../../utils/weeklyEvolutionInsights.js';
import { getDateKey } from '../../../utils/dateHelper';
import { compareClosedWeeks } from './periodComparison';
import { getMondayKey } from '../../../utils/heatmapAggregation.js';
import { toArray, getHistoryDate } from '../../../utils/evolutionGuards';
import { filterHistoryByTimeWindow } from '../../../hooks/useSubjectAggData';
import { ratioToPoints } from '../../../utils/scoreHelper.conversions';

const hasValidNumber = (v) =>
    v !== null && v !== undefined && typeof v !== 'boolean' && String(v).trim() !== '' && Number.isFinite(Number(v));

const isSameId = (a, b) =>
    a !== null && a !== undefined && b !== null && b !== undefined && String(a) === String(b);

const createDeltaBarShape = (seriesKey, isOtherHovered) => function DeltaBarShape(props) {
    const { x, y, width, height, payload } = props;
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(width) || !Number.isFinite(height)) {
        return null;
    }
    const absH = Math.abs(height);
    if (absH < 0.5 || width <= 0) return null;
    const rectY = height < 0 ? y + height : y;
    const fill = payload?.[`deltaColor_${seriesKey}`] || '#94a3b8';
    return (
        <rect
            x={x}
            y={rectY}
            width={width}
            height={absH}
            rx={4}
            ry={4}
            fill={fill}
            fillOpacity={isOtherHovered ? 0.4 : 0.85}
        />
    );
};

const WeeklyTooltip = React.memo(({ active, payload, label, hiddenKeys = {}, unit, stableThreshold = 2, targetScore = null, isDeltaMode = false }) => {
    if (!active || !payload || !payload.length) return null;

    const hasValidData = payload.some(entry =>
        hasValidNumber(entry?.value)
    );
    if (!hasValidData) return null;

    const visibleEntries = payload.filter((entry) => {
        const dataKey = String(entry.dataKey || '');
        const isDelta = isDeltaMode && dataKey.startsWith('delta_');
        const baseKey = isDelta ? dataKey.slice(6) : dataKey;
        return !hiddenKeys[baseKey] && hasValidNumber(entry.value);
    });

    if (visibleEntries.length === 0) return null;

    return (
        <div className="bg-slate-950/95 border border-white/15 p-3.5 rounded-2xl shadow-2xl backdrop-blur-xl min-w-[220px] max-w-[320px] break-words whitespace-normal">
            <p className="text-[10px] font-black text-slate-400 uppercase tracking-widest mb-2.5 border-b border-white/10 pb-2">
                Semana de {label}
            </p>
            <div className="space-y-2.5">
                {visibleEntries.map((entry, idx) => {
                    const dataKey = String(entry.dataKey || '');
                    const isDelta = isDeltaMode && dataKey.startsWith('delta_');
                    const baseKey = isDelta ? dataKey.slice(6) : dataKey;

                    if (hiddenKeys[baseKey]) return null;

                    const val = entry.value;
                    if (val == null) return null;

                    const meta = entry.payload[`meta_${baseKey}`];

                    if (isDelta) {
                        const isStable = Math.abs(val) <= stableThreshold;
                        const color = entry.payload[`deltaColor_${baseKey}`] || (isStable ? '#eab308' : val > 0 ? '#10b981' : val < 0 ? '#ef4444' : '#94a3b8');
                        const prefix = val > 0 ? '+' : '';
                        const currentPct = hasValidNumber(meta?.currPct) ? Number(meta.currPct) : entry.payload?.[baseKey];

                        return (
                            <div key={idx} className="flex flex-col gap-0.5">
                                <div className="flex justify-between items-center text-[11px]">
                                    <span style={{ color: entry.color || '#fff' }} className="font-bold flex items-center gap-1.5">
                                        <span className="w-1.5 h-1.5 rounded-sm" style={{ backgroundColor: entry.color }}></span>
                                        {entry.name.replace(' (Var.)', '')}
                                    </span>
                                    <span style={{ color }} className="font-mono font-black text-xs tabular-nums">
                                        {prefix}{formatValue(val)}{unit}
                                    </span>
                                </div>
                                {meta && hasValidNumber(meta.prevPct) && hasValidNumber(currentPct) && (
                                    <div className="flex justify-between text-[10px] text-slate-400 pl-3 tabular-nums">
                                        <span>De {formatValue(meta.prevPct)}{unit}</span>
                                        <span>
                                            Para {formatValue(currentPct)}{unit} <strong style={{ color }}>(Δ {prefix}{formatValue(val)}{unit})</strong>
                                        </span>
                                    </div>
                                )}
                            </div>
                        );
                    } else {
                        const diffTarget = hasValidNumber(targetScore) ? (Number(val) - Number(targetScore)) : null;
                        const gapUnit = unit === '%' ? 'pp' : ` ${unit}`;
                        const realVol = meta && meta.realTot !== undefined ? meta.realTot : (meta?.currTot || 0);
                        return (
                            <div key={idx} className="flex flex-col gap-0.5">
                                <div className="flex justify-between items-center text-[11px] gap-2">
                                    <span style={{ color: entry.color || '#fff' }} className="font-bold flex items-center gap-1.5">
                                        <span className="w-2 h-2 rounded-sm" style={{ backgroundColor: entry.color }}></span>
                                        {entry.name}
                                    </span>
                                    <div className="flex items-center gap-1.5 font-mono tabular-nums">
                                        <span className="font-bold text-white text-xs">
                                            {formatValue(val)}{unit}
                                        </span>
                                        {diffTarget != null && (
                                            <span className={`text-[10px] font-bold px-1 rounded ${diffTarget >= 0 ? 'bg-emerald-500/15 text-emerald-300' : 'bg-rose-500/15 text-rose-300'}`}>
                                                {diffTarget >= 0 ? `+${formatValue(diffTarget)}${gapUnit}` : `${formatValue(diffTarget)}${gapUnit}`}
                                            </span>
                                        )}
                                    </div>
                                </div>
                                {meta && realVol > 0 && (
                                    <span className="text-[10px] text-slate-400 pl-3.5">
                                        Volume: {Math.round(realVol)} questões
                                    </span>
                                )}
                            </div>
                        );
                    }
                })}
            </div>
        </div>
    );
});

const getMondayStr = (dateStr) => {
    const monday = getMondayKey(dateStr);
    if (!monday || monday.startsWith('sem-')) {
        console.warn(`[WeeklyEvolution] Data inválida ignorada: ${dateStr}`);
        return null;
    }
    return monday;
};

const formatWeek = (isoString) => {
    if (!isoString || typeof isoString !== 'string') return '--/--';
    const [year, month, day] = isoString.split('-');
    if (!year || !month || !day) return '--/--';
    return `${day}/${month}`;
};

const shortenLabel = (value, max = 18) => {
    const text = String(value || '').trim();
    if (!text) return '—';
    return text.length > max ? `${text.slice(0, max - 1)}…` : text;
};

export const WeeklyEvolutionView = React.memo(function WeeklyEvolutionView({
    categories,
    studyDay = getDateKey(new Date()),
    studyLogs = [],
    showOnlyFocus,
    focusSubjectId,
    timeWindow = 'all',
    targetScore = null,
    maxScore = 100,
    minScore = 0,
    unit = '%'
}) {
    const [viewMode, setViewMode] = useState('performance');

    const focusKey = `${showOnlyFocus}-${focusSubjectId}`;
    const [lastFocusKey, setLastFocusKey] = useState(focusKey);
    const [userToggles, setUserToggles] = useState({});

    if (lastFocusKey !== focusKey) {
        setLastFocusKey(focusKey);
        setUserToggles({});
    }

    const [hoveredLine, setHoveredLine] = useState(null);

    const safeCategories = useMemo(
        () => toArray(categories).filter(Boolean),
        [categories]
    );

    const hasFocusId = focusSubjectId !== null && focusSubjectId !== undefined && String(focusSubjectId).trim() !== '';

    const { chartData, activeKeys, rankedKeys } = useMemo(() => {
        let itemsMap = {};
        const toSafeKey = (name) => {
            const clean = String(name || '')
                .trim()
                .normalize('NFD')
                .replace(/[\u0300-\u036f]/g, '')
                .toLowerCase()
                .replace(/[^a-z0-9_]/g, '_');
            return `top_${clean}`;
        };

        const resolveTaskTopicName = (tasks, taskId) => {
            const foundTask = toArray(tasks).find(task => task && isSameId(task.id, taskId));
            const rawTaskText = foundTask?.text || foundTask?.title || 'Assunto';
            return String(rawTaskText).replace(/^\[(.*?)\]\s*/i, '').trim() || 'Assunto';
        };
        const resolveTopicEntryName = (tasks, entry) => {
            const rawDirect = entry?.name || entry?.topic || entry?.assunto || entry?.subtopic || entry?.topicName;
            if (rawDirect) {
                return String(rawDirect).replace(/^\[(.*?)\]\s*/i, '').trim();
            }
            if (entry?.taskId != null && String(entry.taskId).trim() !== '') {
                return resolveTaskTopicName(tasks, entry.taskId);
            }
            return '';
        };

        if (!showOnlyFocus || !hasFocusId) {
            safeCategories.forEach(cat => {
                if (cat?.id === null || cat?.id === undefined || String(cat.id).trim() === '') return;
                const fullName = String(cat.name || 'Matéria').replace(/Direito /gi, 'D. ');
                const safeName = shortenLabel(fullName, 18);
                const safeColor = typeof cat.color === 'string' ? cat.color : '#3b82f6';
                itemsMap[String(cat.id)] = { name: safeName, fullName: fullName, color: safeColor };
            });
        } else {
            const cat = safeCategories.find(c => isSameId(c?.id, focusSubjectId));
            if (cat) {
                const SUBTOPIC_PALETTE = [
                    '#38bdf8', '#a855f7', '#34d399', '#fb923c', '#f472b6',
                    '#facc15', '#60a5fa', '#c084fc', '#4ade80', '#f87171',
                    '#2dd4bf', '#818cf8'
                ];
                let colorIdx = 0;
                const nextColor = () => SUBTOPIC_PALETTE[colorIdx++ % SUBTOPIC_PALETTE.length];

                toArray(cat.tasks).forEach(task => {
                    const tName = String(task?.text || task?.title || '').replace(/^\[(.*?)\]\s*/i, '').trim();
                    if (!tName) return;
                    const key = toSafeKey(tName);
                    if (!itemsMap[key]) {
                        itemsMap[key] = { name: shortenLabel(tName, 18), color: nextColor(), fullName: tName };
                    }
                });

                const hArray = filterHistoryByTimeWindow(cat.simuladoStats?.history || [], timeWindow);
                hArray.forEach(h => {
                    const topics = toArray(h.topics).filter(t => t && typeof t === 'object' && t.valid !== false && t.validated !== false);

                    if (topics.length > 0) {
                        topics.forEach(t => {
                            const tName = resolveTopicEntryName(cat.tasks, t);
                            if (!tName) return;
                            const key = toSafeKey(tName);
                            if (!itemsMap[key]) {
                                itemsMap[key] = { name: shortenLabel(tName, 18), color: nextColor(), fullName: tName };
                            }
                        });
                    } else if (h.taskId != null && String(h.taskId).trim() !== '') {
                        const tName = resolveTaskTopicName(cat.tasks, h.taskId);
                        const key = toSafeKey(tName);
                        if (!itemsMap[key]) {
                            itemsMap[key] = { name: shortenLabel(tName, 18), color: nextColor(), fullName: tName };
                        }
                    } else if (h.topic || h.assunto || h.subtopic || h.topicName) {
                        const rawTopicText = h.topic || h.assunto || h.subtopic || h.topicName;
                        const tName = String(rawTopicText).replace(/^\[(.*?)\]\s*/i, '').trim() || 'Assunto';
                        const key = toSafeKey(tName);
                        if (!itemsMap[key]) {
                            itemsMap[key] = { name: shortenLabel(tName, 18), color: nextColor(), fullName: tName };
                        }
                    } else {
                        if (!itemsMap['top_geral']) {
                            itemsMap['top_geral'] = { name: 'Geral', color: cat.color || nextColor(), fullName: 'Geral' };
                        }
                    }
                });
            }
        }

        const validIds = Object.keys(itemsMap);
        if (validIds.length === 0) return { chartData: [], activeKeys: {}, rankedKeys: [] };

        const focusedCat = (showOnlyFocus && hasFocusId)
            ? safeCategories.find(c => isSameId(c?.id, focusSubjectId))
            : null;
        const globalMin = hasValidNumber(minScore) ? Number(minScore) : 0;
        const globalMax = hasValidNumber(maxScore) && Number(maxScore) > globalMin ? Number(maxScore) : Math.max(100, globalMin + 1);
        const focusedCatMax = (focusedCat && hasValidNumber(focusedCat?.maxScore) && Number(focusedCat.maxScore) > 0)
            ? Number(focusedCat.maxScore)
            : null;
        const safeMinScore = (focusedCat && hasValidNumber(focusedCat?.minScore))
            ? Number(focusedCat.minScore)
            : (focusedCatMax != null && focusedCatMax <= globalMin ? 0 : globalMin);
        const safeMaxScore = (focusedCatMax != null && focusedCatMax > safeMinScore)
            ? focusedCatMax
            : (globalMax > safeMinScore ? globalMax : safeMinScore + 1);
        const lowerBound = Math.min(safeMinScore, safeMaxScore);
        const upperBound = Math.max(safeMinScore, safeMaxScore);
        const scoreRange = Math.max(1e-9, upperBound - lowerBound);
        const stableThreshold = Math.max(0.5, scoreRange * 0.02);
        const fromRatio = (ratio) => ratioToPoints(ratio, upperBound, lowerBound);
        const weeksTemp = {};

        const pushWeekEntry = (weekStr, itemId, totalQ, corr, isReal) => {
            if (!(totalQ > 0) || !Number.isFinite(corr)) return;
            const safeCorr = Math.max(0, Math.min(totalQ, corr));
            if (!weeksTemp[weekStr]) weeksTemp[weekStr] = { week: weekStr };
            if (!weeksTemp[weekStr][itemId]) weeksTemp[weekStr][itemId] = { correct: 0, total: 0, realTotal: 0 };
            weeksTemp[weekStr][itemId].total += totalQ;
            weeksTemp[weekStr][itemId].correct += safeCorr;
            if (isReal) weeksTemp[weekStr][itemId].realTotal += totalQ;
        };

        const processHistory = (historyArray, itemId, cMax = upperBound, cMin = lowerBound) => {
            if (!Array.isArray(historyArray) || !itemId) return;
            const cRange = Math.max(1e-9, cMax - cMin);
            historyArray.forEach(h => {
                if (!h || h.valid === false || h.validated === false) return;
                const weekStr = getMondayStr(getHistoryDate(h));
                if (!weekStr) return;

                const isSynthEntry = Boolean(h.syntheticVolume || h.isSynthetic || h.type === 'percent-only');
                let totalQ = isSynthEntry ? 0 : Math.max(0, Number(h.total ?? h.questoes ?? h.totalQuestoes ?? h.questions) || 0);
                let corr = NaN;
                let isReal = !isSynthEntry && totalQ > 0;
                const rawCorrVal = h.correct ?? h.acertos ?? h.correctCount;
                const hasValidC = !isSynthEntry && !h.isPercentage && hasValidNumber(rawCorrVal);
                if (totalQ === 0 && !isSynthEntry && h?.topics != null) {
                    const tf = extractTopicsTotals(h, cMax, cMin);
                    if (tf.total > 0) {
                        pushWeekEntry(weekStr, itemId, tf.total, tf.correct, true);
                        return;
                    }
                    if (tf.hasTopicsScore && Number.isFinite(tf.score)) {
                        const synthTot = getSyntheticTotal(cMax);
                        const synthCorr = Math.max(0, Math.min(1, (tf.score - cMin) / cRange)) * synthTot;
                        pushWeekEntry(weekStr, itemId, synthTot, synthCorr, false);
                        return;
                    }
                }
                const score = getSafeScore(h, cMax, cMin);
                if (totalQ > 0) {
                    if (!hasValidC && !Number.isFinite(score)) return;
                    const rawC = hasValidC ? Math.max(0, Number(rawCorrVal)) : 0;
                    corr = resolveEffectiveCorrect(h, score, totalQ, hasValidC, rawC, cMax, cMin);
                    isReal = true;
                } else {
                    if (!Number.isFinite(score)) return;
                    totalQ = getSyntheticTotal(cMax);
                    corr = Math.max(0, Math.min(1, (score - cMin) / cRange)) * totalQ;
                    isReal = false;
                }
                pushWeekEntry(weekStr, itemId, totalQ, corr, isReal);
            });
        };

        if (!showOnlyFocus || !hasFocusId) {
            safeCategories.forEach(cat => {
                if (cat?.id === null || cat?.id === undefined || String(cat.id).trim() === '') return;
                const hArray = filterHistoryByTimeWindow(cat.simuladoStats?.history || [], timeWindow);
                const cMax = hasValidNumber(cat?.maxScore) && Number(cat.maxScore) > 0 ? Number(cat.maxScore) : upperBound;
                const cMin = hasValidNumber(cat?.minScore)
                    ? Math.min(Number(cat.minScore), cMax)
                    : (lowerBound < cMax ? lowerBound : 0);
                processHistory(hArray, String(cat.id), cMax, cMin);
            });
        } else {
            const cat = safeCategories.find(c => isSameId(c?.id, focusSubjectId));
            if (cat) {
                const cMax = hasValidNumber(cat?.maxScore) && Number(cat.maxScore) > 0 ? Number(cat.maxScore) : upperBound;
                const cMin = hasValidNumber(cat?.minScore)
                    ? Math.min(Number(cat.minScore), cMax)
                    : (lowerBound < cMax ? lowerBound : 0);
                const cRange = Math.max(1e-9, cMax - cMin);
                const hArray2 = filterHistoryByTimeWindow(cat.simuladoStats?.history || [], timeWindow);
                hArray2.forEach(h => {
                    if (!h || h.valid === false || h.validated === false) return;
                    const topics = toArray(h.topics).filter(t => t && typeof t === 'object' && t.valid !== false && t.validated !== false);

                    const parentPenalty = Number(h.penaltyPerWrong) || 0;
                    if (topics.length > 0) {
                        const shouldCopyBlanks = topics.length === 1 && h.blanks != null;
                        topics.forEach(rawTopic => {
                            const t = {
                                ...rawTopic,
                                ...(parentPenalty > 0 && rawTopic.penaltyPerWrong == null ? { penaltyPerWrong: parentPenalty } : {}),
                                ...(shouldCopyBlanks && rawTopic.blanks == null ? { blanks: h.blanks } : {}),
                            };
                            const tName = resolveTopicEntryName(cat.tasks, t);
                            if (!tName) return;
                            const tId = toSafeKey(tName);
                            const weekStr = getMondayStr(getHistoryDate(h));
                            if (!weekStr) return;

                            const isSynthTopic = Boolean(t.syntheticVolume || t.isSynthetic || t.type === 'percent-only');
                            let totalQ = isSynthTopic ? 0 : Math.max(0, Number(t.total ?? t.questoes ?? t.totalQuestoes ?? t.questions) || 0);
                            let corr = NaN;
                            let isReal = !isSynthTopic && totalQ > 0;
                            const rawCorrVal = t.correct ?? t.acertos ?? t.correctCount;
                            const hasValidC = !isSynthTopic && !t.isPercentage && hasValidNumber(rawCorrVal);
                            const topicScore = getSafeScore(t, cMax, cMin);
                            if (totalQ > 0) {
                                if (!hasValidC && !Number.isFinite(topicScore)) return;
                                const rawC = hasValidC ? Math.max(0, Number(rawCorrVal)) : 0;
                                corr = resolveEffectiveCorrect(t, topicScore, totalQ, hasValidC, rawC, cMax, cMin);
                                isReal = true;
                            } else {
                                if (!Number.isFinite(topicScore)) return;
                                totalQ = getSyntheticTotal(cMax);
                                corr = Math.max(0, Math.min(1, (topicScore - cMin) / cRange)) * totalQ;
                                isReal = false;
                            }
                            pushWeekEntry(weekStr, tId, totalQ, corr, isReal);
                        });
                    } else if (h.taskId != null && String(h.taskId).trim() !== '') {
                        const tName = resolveTaskTopicName(cat.tasks, h.taskId);
                        const tId = toSafeKey(tName);
                        processHistory([h], tId, cMax, cMin);
                    } else if (h.topic || h.assunto || h.subtopic || h.topicName) {
                        const rawTopicText = h.topic || h.assunto || h.subtopic || h.topicName;
                        const tName = String(rawTopicText).replace(/^\[(.*?)\]\s*/i, '').trim() || 'Assunto';
                        const tId = toSafeKey(tName);
                        processHistory([h], tId, cMax, cMin);
                    } else {
                        processHistory([h], 'top_geral', cMax, cMin);
                    }
                });
            }
        }

        const sortedWeeks = Object.values(weeksTemp).sort((a, b) => a.week.localeCompare(b.week));
        if (sortedWeeks.length === 0) return { chartData: [], activeKeys: {}, rankedKeys: [] };

        const memoryByItem = {};

        const finalData = sortedWeeks.map(weekObj => {
            const dataPoint = {
                week: weekObj.week,
                displayDate: formatWeek(weekObj.week)
            };

            const [wy, wm, wd] = String(weekObj.week || '').split('-').map(Number);
            const expectedPrevDt = (Number.isFinite(wy) && Number.isFinite(wm) && Number.isFinite(wd))
                ? new Date(Date.UTC(wy, wm - 1, wd - 7))
                : null;
            const expectedPrevKey = (expectedPrevDt && !Number.isNaN(expectedPrevDt.getTime()))
                ? `${expectedPrevDt.getUTCFullYear()}-${String(expectedPrevDt.getUTCMonth() + 1).padStart(2, '0')}-${String(expectedPrevDt.getUTCDate()).padStart(2, '0')}`
                : null;

            validIds.forEach(id => {
                const currentData = weekObj[id];

                if (currentData && currentData.total > 0) {
                    const ratio = currentData.correct / currentData.total;
                    const currentScore = fromRatio(ratio);
                    const safeCurrentScore = Number.isFinite(currentScore) ? currentScore : 0;
                    const currentPct = Number(
                        Math.max(lowerBound, Math.min(upperBound, safeCurrentScore)).toFixed(2)
                    );

                    dataPoint[id] = currentPct;

                    const last = memoryByItem[id];

                    if (last && last.week === expectedPrevKey) {
                        const prevPct = last.pct;
                        const safeDelta = Number.isFinite(currentPct - prevPct)
                            ? currentPct - prevPct
                            : 0;

                        const delta = Number(safeDelta.toFixed(2));
                        const isStable = Math.abs(delta) <= stableThreshold;

                        dataPoint[`delta_${id}`] = delta;
                        dataPoint[`deltaColor_${id}`] = isStable
                            ? '#eab308'
                            : delta > 0
                                ? '#10b981'
                                : '#ef4444';

                        dataPoint[`meta_${id}`] = {
                            currTot: currentData.total,
                            realTot: currentData.realTotal || 0,
                            currPct: currentPct,
                            prevPct,
                            prevTot: last.total
                        };
                    } else {
                        dataPoint[`delta_${id}`] = null;
                        dataPoint[`deltaColor_${id}`] = '#94a3b8';

                        dataPoint[`meta_${id}`] = {
                            currTot: currentData.total,
                            realTot: currentData.realTotal || 0,
                            currPct: currentPct,
                            prevPct: null,
                            prevTot: 0
                        };
                    }

                    memoryByItem[id] = {
                        pct: currentPct,
                        total: currentData.total,
                        week: weekObj.week
                    };
                } else {
                    dataPoint[id] = null;
                    dataPoint[`delta_${id}`] = null;
                    dataPoint[`deltaColor_${id}`] = '#94a3b8';
                }
            });

            return dataPoint;
        });

        const volumeTracker = {};
        validIds.forEach(id => { volumeTracker[id] = 0; });
        finalData.forEach(week => {
            validIds.forEach(id => {
                const meta = week[`meta_${id}`];
                if (meta && hasValidNumber(meta.currTot)) volumeTracker[id] += Number(meta.currTot);
            });
        });
        const idsWithVolume = validIds.filter(id => volumeTracker[id] > 0);
        const effectiveIds = idsWithVolume.length > 0 ? idsWithVolume : validIds;
        const filteredActiveKeys = {};
        effectiveIds.forEach(id => { filteredActiveKeys[id] = itemsMap[id]; });
        const rankedKeys = [...effectiveIds].sort((a, b) => volumeTracker[b] - volumeTracker[a]);

        return { chartData: finalData, activeKeys: filteredActiveKeys, rankedKeys };
    }, [safeCategories, showOnlyFocus, hasFocusId, focusSubjectId, timeWindow, maxScore, minScore]);

    const keys = useMemo(() => Object.keys(activeKeys), [activeKeys]);

    const hiddenKeys = useMemo(() => {
        const result = {};
        rankedKeys?.forEach((key, idx) => {
            const defaultHide = idx >= 6;
            if (userToggles[key] !== undefined) {
                result[key] = userToggles[key];
            } else {
                result[key] = defaultHide;
            }
        });
        return result;
    }, [rankedKeys, userToggles]);

    const topRegressions = useMemo(() => computeTopRegressions({ viewMode, chartData, keys, activeKeys, hiddenKeys }), [viewMode, chartData, keys, activeKeys, hiddenKeys]);
    const [comparisonWeeks, setComparisonWeeks] = useState(1);
    const comparison = useMemo(() => compareClosedWeeks(chartData, keys, hiddenKeys, comparisonWeeks, studyDay, timeWindow),
        [chartData, keys, hiddenKeys, comparisonWeeks, studyDay, timeWindow]);

    const stripSeriesKey = useCallback((rawKey) => {
        const s = String(rawKey || '');
        return (viewMode === 'variation' && s.startsWith('delta_')) ? s.slice(6) : s;
    }, [viewMode]);

    const handleLegendClick = useCallback((e) => {
        const dataKey = e?.dataKey;
        if (!dataKey) return;
        const keyID = stripSeriesKey(dataKey);
        setUserToggles(prev => ({
            ...prev,
            [keyID]: !hiddenKeys[keyID]
        }));
    }, [hiddenKeys, stripSeriesKey]);

    const handleLegendHover = useCallback((e) => {
        if (e && e.dataKey) setHoveredLine(stripSeriesKey(e.dataKey));
    }, [stripSeriesKey]);

    const handleLegendLeave = useCallback(() => {
        setHoveredLine(null);
    }, []);

    const renderLegendText = useCallback((value, entry) => {
        const keyID = stripSeriesKey(entry.dataKey);
        const isHidden = hiddenKeys[keyID];
        const fullName = activeKeys[keyID]?.fullName || String(value || '');
        return (
            <span
                className={`text-[10px] font-black uppercase tracking-widest transition-opacity cursor-pointer ${isHidden ? 'opacity-20' : 'opacity-100'}`}
                title={fullName}
            >
                {String(value || '').replace(' (Var.)', '')}
            </span>
        );
    }, [hiddenKeys, activeKeys, stripSeriesKey]);

    const focusedCategoryObj = useMemo(() => {
        if (!showOnlyFocus || !hasFocusId) return null;
        return safeCategories.find(c => isSameId(c?.id, focusSubjectId)) || null;
    }, [safeCategories, showOnlyFocus, hasFocusId, focusSubjectId]);

    const effectiveMaxScore = useMemo(() => {
        const gMin = hasValidNumber(minScore) ? Number(minScore) : 0;
        if (focusedCategoryObj && hasValidNumber(focusedCategoryObj?.maxScore) && Number(focusedCategoryObj.maxScore) > 0) {
            return Number(focusedCategoryObj.maxScore);
        }
        return hasValidNumber(maxScore) && Number(maxScore) > gMin ? Number(maxScore) : Math.max(100, gMin + 1);
    }, [focusedCategoryObj, maxScore, minScore]);

    const effectiveMinScore = useMemo(() => {
        if (focusedCategoryObj && hasValidNumber(focusedCategoryObj?.minScore)) {
            return Math.min(Number(focusedCategoryObj.minScore), effectiveMaxScore);
        }
        const gMin = hasValidNumber(minScore) ? Number(minScore) : 0;
        return gMin < effectiveMaxScore ? gMin : 0;
    }, [focusedCategoryObj, minScore, effectiveMaxScore]);

    const stableThreshold = useMemo(() => {
        const scoreRange = Math.max(1e-9, Math.abs(effectiveMaxScore - effectiveMinScore));
        return Math.max(0.5, scoreRange * 0.02);
    }, [effectiveMinScore, effectiveMaxScore]);

    const hasAnyConsecutiveDelta = useMemo(() => {
        if (!Array.isArray(chartData) || chartData.length < 2) return false;
        return chartData.some(pt => keys.some(k => hasValidNumber(pt?.[`delta_${k}`])));
    }, [chartData, keys]);

    const hasVisibleConsecutiveDelta = useMemo(() => {
        if (!hasAnyConsecutiveDelta) return false;
        return chartData.some(pt => keys.some(k => !hiddenKeys[k] && hasValidNumber(pt?.[`delta_${k}`])));
    }, [hasAnyConsecutiveDelta, chartData, keys, hiddenKeys]);

    const handleShowAllSeries = useCallback(() => {
        const next = {};
        keys.forEach((k) => { next[k] = false; });
        setUserToggles(next);
    }, [keys]);

    const effectiveTargetScore = useMemo(() => {
        const range = Math.max(1e-9, effectiveMaxScore - effectiveMinScore);
        if (hasValidNumber(targetScore)) {
            return Math.max(effectiveMinScore, Math.min(effectiveMaxScore, Number(targetScore)));
        }
        return effectiveMinScore + range * 0.8;
    }, [targetScore, effectiveMinScore, effectiveMaxScore]);

    const weeklyBenchmark = useMemo(() => {
        if (!chartData.length || !keys.length) return null;
        const visibleKeys = keys.filter((k) => !hiddenKeys[k]);
        if (!visibleKeys.length) return null;
        const latestWeek = [...chartData].reverse().find(row => visibleKeys.some(k => hasValidNumber(row[k])));
        const latestVals = visibleKeys.map(k => latestWeek?.[k]).filter(hasValidNumber).map(Number);
        if (!latestVals.length) return null;
        const avg = latestVals.reduce((a, b) => a + b, 0) / latestVals.length;
        const diff = avg - effectiveTargetScore;
        const range = Math.max(1e-9, effectiveMaxScore - effectiveMinScore);
        const gapUnit = unit === '%' ? 'pp' : ` ${unit}`;
        const aboveCount = latestVals.filter((v) => v >= effectiveTargetScore).length;
        return {
            currentValue: `${formatValue(avg)}${unit}`,
            targetValue: `${formatValue(effectiveTargetScore)}${unit}`,
            gapLabel: Math.abs(diff) < 0.05 ? 'Na meta ✓' : (diff > 0 ? `+${formatValue(diff)}${gapUnit} acima` : `Faltam ${formatValue(Math.abs(diff))}${gapUnit}`),
            status: diff >= -0.05 ? 'success' : diff >= -(range * 0.1) ? 'warning' : 'danger',
            progressPct: effectiveTargetScore > effectiveMinScore
                ? ((avg - effectiveMinScore) / Math.max(1e-9, effectiveTargetScore - effectiveMinScore)) * 100
                : 100,
            extra: `Semana de ${latestWeek.displayDate} · ${aboveCount}/${latestVals.length} na meta`,
        };
    }, [chartData, keys, hiddenKeys, effectiveTargetScore, effectiveMinScore, effectiveMaxScore, unit]);

    const renderWeeklyTooltip = useCallback(
        (props) => <WeeklyTooltip {...props} hiddenKeys={hiddenKeys} unit={unit} stableThreshold={stableThreshold} targetScore={effectiveTargetScore} isDeltaMode={viewMode === 'variation'} />,
        [hiddenKeys, unit, stableThreshold, effectiveTargetScore, viewMode]
    );

    const hasWeeklyChartData = chartData.length >= 1;

    return (
        <div className="w-full pt-2 animate-fade-in relative flex flex-col">
            <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between mb-5 px-1 gap-3 shrink-0">
                <div>
                    <span className="text-[10px] font-black text-indigo-400 uppercase tracking-widest block mb-0.5">
                        Raio-X Temporal Avançado
                    </span>
                    <h3 className="text-base sm:text-lg font-black text-white tracking-tight">
                        {showOnlyFocus && hasFocusId ? 'Semanas por Assunto' : 'Semanas por Matéria'}
                    </h3>
                </div>

                <div className="flex items-center gap-1 bg-slate-950/80 border border-white/[0.08] rounded-xl p-1 shadow-inner">
                    <button
                        type="button"
                        onClick={() => setViewMode('performance')}
                        aria-label="Alternar para visão de desempenho semanal"
                        aria-pressed={viewMode === 'performance'}
                        className={`flex items-center justify-center gap-1.5 px-2.5 sm:px-3 py-1.5 rounded-lg text-[11px] font-bold border transition-all ${viewMode === 'performance'
                            ? 'bg-indigo-500/25 text-indigo-100 border-indigo-400/45 shadow-sm'
                            : 'text-slate-400 hover:text-slate-200 hover:bg-white/[0.04] border-transparent'
                            }`}
                    >
                        <Zap size={13} className="shrink-0" /> <span className="sm:hidden">7 dias</span><span className="hidden sm:inline">Desempenho (7d)</span>
                    </button>
                    <button
                        type="button"
                        onClick={() => setViewMode('evolution')}
                        aria-label="Alternar para visão de evolução semanal"
                        aria-pressed={viewMode === 'evolution'}
                        className={`flex items-center justify-center gap-1.5 px-2.5 sm:px-3 py-1.5 rounded-lg text-[11px] font-bold border transition-all ${viewMode === 'evolution'
                            ? 'bg-indigo-500/25 text-indigo-100 border-indigo-400/45 shadow-sm'
                            : 'text-slate-400 hover:text-slate-200 hover:bg-white/[0.04] border-transparent'
                            }`}
                    >
                        <TrendingUp size={13} className="shrink-0" /> <span className="sm:hidden">Evol.</span><span className="hidden sm:inline">Evolução</span>
                    </button>
                    <button
                        type="button"
                        onClick={() => setViewMode('variation')}
                        aria-label="Alternar para visão de variação semanal"
                        aria-pressed={viewMode === 'variation'}
                        className={`flex items-center justify-center gap-1.5 px-2.5 sm:px-3 py-1.5 rounded-lg text-[11px] font-bold border transition-all ${viewMode === 'variation'
                            ? 'bg-indigo-500/25 text-indigo-100 border-indigo-400/45 shadow-sm'
                            : 'text-slate-400 hover:text-slate-200 hover:bg-white/[0.04] border-transparent'
                            }`}
                    >
                        <BarChart3 size={13} className="shrink-0" /> <span className="sm:hidden">Delta</span><span className="hidden sm:inline">Delta</span>
                    </button>
                </div>
            </div>

            {viewMode !== 'performance' && chartData.length > 1 && (
                <div className="flex flex-wrap items-center gap-2 text-xs rounded-xl border border-white/10 bg-slate-950/50 p-3 text-slate-300">
                    <select className="bg-slate-900 p-1.5 rounded-lg" aria-label="Comparar semanas completas"
                        value={comparisonWeeks} onChange={e => setComparisonWeeks(Number(e.target.value))}>
                        {[1, 2, 4].map(n => <option key={n} value={n}>Comparar {n} × {n} semanas completas</option>)}
                    </select>
                    {comparison ? <>
                        <span>De {formatWeek(comparison.previousStart)} a {formatWeek(comparison.end)} · {comparison.matched} séries em comum</span>
                        <strong className="text-white">{formatValue(comparison.previous)}{unit} → {formatValue(comparison.current)}{unit}</strong>
                        <strong className={comparison.delta < 0 ? 'text-rose-300' : 'text-emerald-300'}>
                            {comparison.delta > 0 ? '+' : ''}{formatValue(comparison.delta)}{unit === '%' ? ' pp' : unit}
                        </strong>
                    </> : <span>O filtro precisa incluir os dois períodos e pelo menos uma série com dados em todas as semanas.</span>}
                </div>
            )}
            {viewMode !== 'performance' && weeklyBenchmark && (
                <BenchmarkStrip
                    currentLabel={viewMode === 'variation' ? 'Última semana' : 'Média semanal atual'}
                    currentValue={weeklyBenchmark.currentValue}
                    targetLabel="Meta"
                    targetValue={weeklyBenchmark.targetValue}
                    gapLabel={weeklyBenchmark.gapLabel}
                    status={weeklyBenchmark.status}
                    progressPct={weeklyBenchmark.progressPct}
                    extra={viewMode === 'variation' ? `Alvo delta: > +${formatValue(stableThreshold)}${unit}/sem` : weeklyBenchmark.extra}
                    compact
                    className="mb-3"
                />
            )}

            <div className={`${viewMode === 'performance' ? 'min-h-[380px]' : 'h-[380px] sm:h-[400px]'} w-full mt-2 relative`}>
                {!hasWeeklyChartData && !(Array.isArray(studyLogs) ? studyLogs.length > 0 : Boolean(studyLogs && typeof studyLogs === 'object' && Object.keys(studyLogs).length > 0)) ? (
                    <div className="h-full min-h-[340px] flex flex-col items-center justify-center bg-slate-950/55 rounded-2xl border border-white/[0.08] p-6 text-center">
                        <HelpCircle size={36} className="text-indigo-400/50 mb-3" />
                        <p className="text-sm font-semibold text-slate-300">Dados insuficientes</p>
                        <p className="text-slate-400 text-xs mt-1.5 text-center max-w-[280px]">
                            Cadastre pelo menos uma semana de simulados no período selecionado para visualizar a curva de evolução e a variação semanal.
                        </p>
                    </div>
                ) : viewMode === 'performance' ? (
                    <WeeklyPerformanceChart
                        categories={categories}
                        studyLogs={studyLogs}
                        showOnlyFocus={showOnlyFocus}
                        focusSubjectId={focusSubjectId}
                        targetScore={effectiveTargetScore}
                        maxScore={effectiveMaxScore}
                        minScore={effectiveMinScore}
                        unit={unit}
                    />
                ) : !hasWeeklyChartData ? (
                    <div className="h-full flex flex-col items-center justify-center bg-slate-950/55 rounded-2xl border border-white/[0.08] p-6 text-center">
                        <HelpCircle size={36} className="text-indigo-400/50 mb-3" />
                        <p className="text-sm font-semibold text-slate-300">Dados insuficientes</p>
                        <p className="text-slate-400 text-xs mt-1.5 text-center max-w-[280px]">
                            Cadastre pelo menos uma semana de simulados no período selecionado para visualizar a curva de evolução e a variação semanal.
                        </p>
                    </div>
                ) : viewMode === 'variation' && !hasAnyConsecutiveDelta ? (
                    <div className="h-full flex flex-col items-center justify-center bg-slate-950/55 rounded-2xl border border-white/[0.08] p-6 text-center">
                        <BarChart3 size={34} className="text-indigo-400/50 mb-2.5" />
                        <p className="text-sm font-bold text-slate-300">Semanas consecutivas necessárias</p>
                        <p className="text-xs text-slate-400 mt-1 max-w-xs">Registre simulados em pelo menos 2 semanas seguidas para calcular o acelerômetro de variação (Delta).</p>
                    </div>
                ) : viewMode === 'variation' && !hasVisibleConsecutiveDelta ? (
                    <div className="h-full flex flex-col items-center justify-center bg-slate-950/55 rounded-2xl border border-white/[0.08] p-6 text-center gap-2.5">
                        <BarChart3 size={34} className="text-indigo-400/50" />
                        <p className="text-sm font-bold text-slate-300">Nenhuma série visível tem semanas consecutivas</p>
                        <p className="text-xs text-slate-400 max-w-xs">As séries com variação semanal estão ocultas no filtro da legenda.</p>
                        <button
                            type="button"
                            onClick={handleShowAllSeries}
                            className="mt-1 px-3.5 py-1.5 rounded-xl bg-indigo-500/20 hover:bg-indigo-500/30 border border-indigo-400/40 text-indigo-200 text-xs font-bold transition-colors"
                        >
                            Mostrar todas as séries
                        </button>
                    </div>
                ) : (
                    <ResponsiveContainer width="100%" height="100%" minHeight={320} minWidth={1}>
                        {viewMode === 'evolution' ? (
                            <LineChart data={chartData} margin={{ top: 10, right: 10, left: 8, bottom: 0 }}>
                                <CartesianGrid strokeDasharray="3 3" stroke="rgba(255,255,255,0.06)" vertical={false} />

                                <XAxis dataKey="displayDate" stroke="#64748b" fontSize={10} fontWeight={600} tickLine={false} axisLine={{ stroke: 'rgba(255,255,255,0.1)' }} dy={10} minTickGap={15} />
                                <YAxis domain={[effectiveMinScore, effectiveMaxScore]} stroke="#64748b" fontSize={10} fontWeight={600} tickLine={false} axisLine={{ stroke: 'rgba(255,255,255,0.1)' }} allowDataOverflow={false} tickFormatter={(v) => `${formatValue(v)}${unit}`} />
                                <Tooltip offset={20} content={renderWeeklyTooltip} cursor={{ stroke: 'rgba(255,255,255,0.15)', strokeWidth: 1.5, strokeDasharray: '4 4' }} />
                                <ReferenceArea y1={effectiveTargetScore} y2={effectiveMaxScore} fill="#10b981" fillOpacity={0.045} />
                                <ReferenceLine
                                    y={effectiveTargetScore}
                                    stroke="#10b981"
                                    strokeDasharray="5 3"
                                    strokeWidth={1.6}
                                    label={{ value: `Meta: ${formatValue(effectiveTargetScore)}${unit}`, position: 'insideTopRight', fill: '#34d399', fontSize: 10, fontWeight: 700 }}
                                />
                                <Legend verticalAlign="bottom" height={40} iconType="circle" formatter={renderLegendText} onClick={handleLegendClick} onMouseEnter={handleLegendHover} onMouseLeave={handleLegendLeave} wrapperStyle={{ paddingTop: '20px' }} />

                                {keys.map(key => {
                                    const isHovered = hoveredLine === key;
                                    const isOtherHovered = hoveredLine && hoveredLine !== key;

                                    return (
                                        <Line connectNulls
                                            key={key}
                                            type="monotoneX"
                                            dataKey={key}
                                            name={activeKeys[key].name}
                                            stroke={activeKeys[key].color}
                                            strokeWidth={isHovered ? 3.5 : (isOtherHovered ? 1.5 : 2)}
                                            strokeOpacity={isOtherHovered ? 0.4 : 1}
                                            dot={{ r: 3, strokeWidth: 1.5, stroke: activeKeys[key].color, fill: '#0f172a', strokeOpacity: isOtherHovered ? 0.4 : 1, fillOpacity: isOtherHovered ? 0.4 : 1 }}
                                            activeDot={{ r: 5, strokeWidth: 2, stroke: '#ffffff', fill: activeKeys[key].color, className: 'shadow-lg', opacity: isOtherHovered ? 0.4 : 1 }}
                                            hide={hiddenKeys[key]}
                                            isAnimationActive={true}
                                            animationDuration={800}
                                            animationEasing="ease-out"
                                            style={{ transition: 'all 0.3s ease' }}
                                        />
                                    );
                                })}

                                {chartData.length > 8 && (
                                    <Brush
                                        dataKey="week"
                                        height={22}
                                        stroke="#6366f1"
                                        fill="#0f172a"
                                        tickFormatter={formatWeek}
                                        className="text-[9px] font-mono"
                                        travellerWidth={10}
                                    />
                                )}
                            </LineChart>
                        ) : (
                            <BarChart data={chartData} margin={{ top: 10, right: 10, left: 8, bottom: 0 }}>
                                <CartesianGrid strokeDasharray="3 3" stroke="rgba(255,255,255,0.06)" vertical={false} />

                                <XAxis dataKey="displayDate" stroke="#64748b" fontSize={10} fontWeight={600} tickLine={false} axisLine={{ stroke: 'rgba(255,255,255,0.1)' }} dy={10} minTickGap={15} />
                                <YAxis
                                    stroke="#64748b"
                                    fontSize={10}
                                    fontWeight={600}
                                    tickLine={false}
                                    axisLine={{ stroke: 'rgba(255,255,255,0.1)' }}
                                    tickFormatter={(v) => {
                                        const formatted = formatValue(v);
                                        if (formatted === "0.00" || formatted === "0") return `${formatted}${unit}`;
                                        return `${v > 0 ? '+' : ''}${formatted}${unit}`;
                                    }}
                                />
                                <Tooltip offset={20} content={renderWeeklyTooltip} cursor={{ fill: 'rgba(255,255,255,0.04)' }} />
                                <Legend
                                    verticalAlign="bottom"
                                    height={60}
                                    iconType="square"
                                    formatter={renderLegendText}
                                    onClick={handleLegendClick}
                                    onMouseEnter={handleLegendHover}
                                    onMouseLeave={handleLegendLeave}
                                    wrapperStyle={{ paddingTop: '20px' }}
                                />
                                <ReferenceLine y={0} stroke="rgba(255,255,255,0.22)" strokeDasharray="3 3" label={{ value: 'Estável (0)', position: 'insideTopLeft', fill: '#94a3b8', fontSize: 9 }} />
                                <ReferenceLine y={stableThreshold} stroke="#10b981" strokeOpacity={0.45} strokeDasharray="4 4" label={{ value: `Ganho (+${formatValue(stableThreshold)}${unit})`, position: 'insideTopRight', fill: '#34d399', fontSize: 9 }} />

                                {chartData.length > 8 && (
                                    <Brush
                                        dataKey="week"
                                        height={22}
                                        stroke="#6366f1"
                                        fill="#0f172a"
                                        tickFormatter={formatWeek}
                                        className="text-[9px] font-mono"
                                        travellerWidth={10}
                                    />
                                )}

                                {keys.map(key => {
                                    const isOtherHovered = hoveredLine && hoveredLine !== key;

                                    return (
                                        <Bar
                                            key={`delta_${key}`}
                                            dataKey={`delta_${key}`}
                                            name={`${activeKeys[key].name} (Var.)`}
                                            fill={activeKeys[key].color}
                                            radius={[4, 4, 4, 4]}
                                            hide={hiddenKeys[key]}
                                            shape={createDeltaBarShape(key, isOtherHovered)}
                                            style={{ transition: 'all 0.3s ease' }}
                                        />
                                    );
                                })}
                            </BarChart>
                        )}
                    </ResponsiveContainer>
                )}
            </div>

            {viewMode === 'variation' && (
                <div className="mt-4 rounded-2xl border border-rose-500/25 bg-rose-950/20 backdrop-blur-sm p-4">
                    <p className="text-[10px] font-black uppercase tracking-widest text-rose-300 mb-2.5 flex items-center gap-1.5">
                        <span className="w-1.5 h-1.5 rounded-full bg-rose-400 animate-pulse"></span> Principais quedas na semana
                    </p>
                    {topRegressions.length > 0 ? (
                        <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
                            {topRegressions.map(item => (
                                <div key={item.key} className="rounded-xl bg-slate-950/65 border border-white/[0.08] px-3 py-2 text-[11px] flex items-center justify-between min-w-0 gap-2">
                                    <span className="truncate min-w-0 font-bold" style={{ color: item.color }} title={item.fullName}>{item.name}</span>
                                    <span className="font-mono font-black tabular-nums text-rose-300 bg-rose-500/15 px-1.5 py-0.5 rounded-md border border-rose-500/25">{formatValue(item.delta)}{unit}</span>
                                </div>
                            ))}
                        </div>
                    ) : (
                        <p className="text-slate-300 text-xs flex items-center justify-center gap-1.5 py-2.5">
                            <CheckCircle2 size={14} className="text-emerald-400 shrink-0" />
                            <span>Nenhuma queda visível no filtro atual.</span>
                        </p>
                    )}
                </div>
            )}

            {viewMode !== 'performance' && (
                <div className="flex justify-center mt-3">
                    <p className="inline-flex items-center gap-1.5 text-[11px] text-slate-400 font-medium bg-slate-950/65 px-3 py-1 rounded-xl border border-white/[0.08] shrink-0 select-none">
                        <Info size={12} className="text-indigo-400 shrink-0" />
                        <span>Dica: clique nos itens da legenda para ocultar ou isolar séries no gráfico.</span>
                    </p>
                </div>
            )}
        </div>
    );
});
