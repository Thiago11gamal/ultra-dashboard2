import React, { useMemo, useState, useId, useCallback } from 'react';
import { Clock, TrendingDown, ArrowRight } from 'lucide-react';
import {
    BarChart, Bar, XAxis, YAxis, CartesianGrid, Tooltip,
    ResponsiveContainer, LabelList, Cell, ReferenceLine,
    LineChart, Line, Legend
} from "recharts";
import { normalizeDate, getDateKey, formatDisplayDate, parseNoonLocal } from "../../../utils/dateHelper";
import { getSafeScore, formatValue, getSyntheticTotal, resolveEffectiveCorrect } from "../../../utils/scoreHelper";
import { toArray, getHistoryDate } from "../../../utils/evolutionGuards";
import { filterHistoryByTimeWindow } from "../../../hooks/useSubjectAggData";
import { sanitizeWeightUnit } from "../../../utils/weightedSubjectScore";
import { ChartFrame } from "../ChartFrame";
import { BenchmarkStrip } from "../../ui/BenchmarkStrip";

const CustomTooltipStyle = {
    backgroundColor: 'rgba(15, 23, 42, 0.9)',
    backdropFilter: 'blur(16px)',
    border: '1px solid rgba(255, 255, 255, 0.1)',
    borderRadius: '12px',
    padding: '12px 16px',
    fontSize: '12px',
    boxShadow: '0 25px 50px -12px rgba(0, 0, 0, 0.5)',
};

const MEGA_PALETTE = [
    "#ef4444", "#f97316", "#f59e0b", "#84cc16", "#22c55e",
    "#10b981", "#14b8a6", "#06b6d4", "#0ea5e9", "#3b82f6",
    "#6366f1", "#8b5cf6", "#a855f7", "#d946ef", "#ec4899",
    "#f43f5e", "#fb7185", "#34d399", "#fbbf24", "#a3e635"
];

const hasValidNumber = (v) =>
    v !== null && v !== undefined && typeof v !== 'boolean' && String(v).trim() !== '' && Number.isFinite(Number(v));

const CustomLineTooltip = React.memo(({ active, payload, label, targetScorePct }) => {
    const safeFix = (v, d = 0) => (Number.isFinite(Number(v)) ? Number(v).toFixed(d) : "0");

    if (active && payload && payload.length) {
        const validPayload = payload.filter(entry => entry && hasValidNumber(entry.value));
        if (validPayload.length === 0) return null;

        const sortedPayload = [...validPayload].sort((a, b) => Number(b.value) - Number(a.value));

        return (
            <div className="bg-slate-950/95 border border-white/10 p-4 rounded-2xl shadow-[0_15px_40px_rgba(0,0,0,0.7)] backdrop-blur-xl min-w-[320px] z-50">
                {(() => {
                    const formattedLabel = (typeof label === 'string' && /^\d{4}-\d{2}-\d{2}/.test(label))
                        ? formatDisplayDate(label)
                        : (getDateKey(label) ? formatDisplayDate(getDateKey(label)) : String(label));

                    return (
                        <p className="text-[10px] font-black text-amber-400 uppercase tracking-widest mb-3 border-b border-white/10 pb-2 flex justify-between items-center">
                            <span>📅 {formattedLabel}</span>
                            <span>Meta: {safeFix(targetScorePct, 1)}%</span>
                        </p>
                    );
                })()}
                <div className="space-y-4">
                    {sortedPayload.map((entry, index) => {
                        const pct = Math.max(0, Math.min(100, entry.value));
                        const topicKey = entry.dataKey;
                        const total = Math.round(Number(entry.payload[`${topicKey}_total`]) || 0);
                        const correct = Math.round(Number(entry.payload[`${topicKey}_correct`]) || 0);
                        const isSyntheticPoint = Boolean(entry.payload[`${topicKey}_synthetic`]);
                        const delta = entry.payload[`${topicKey}_delta`];

                        const isTargetMet = pct >= targetScorePct;
                        const gap = isTargetMet ? 0 : Math.max(0, targetScorePct - pct);

                        return (
                            <div key={`item-${index}`} className="flex flex-col gap-1.5">
                                <div className="flex justify-between items-end">
                                    <div className="flex flex-col gap-0.5">
                                        <span style={{ color: entry.color }} className="font-bold flex items-center gap-2 min-w-0 max-w-[200px]" title={entry.name}>
                                            <span className="w-2 h-2 rounded-sm shrink-0" style={{ backgroundColor: entry.color, boxShadow: `0 0 8px ${entry.color}88` }}></span>
                                            <span className="truncate">{entry.name}</span>
                                            {isTargetMet && <span title="Meta atingida" className="text-[10px] shrink-0 drop-shadow-md">🔥</span>}
                                        </span>
                                        <span className="text-[9px] text-slate-400 font-mono ml-4 flex items-center gap-1.5">
                                            {!isSyntheticPoint && total > 0 && (
                                                <span className="bg-slate-900 px-1 rounded border border-white/5">Vol: {correct}/{total}</span>
                                            )}
                                            {gap > 0 && <span className="text-rose-400/70">Falta {safeFix(gap, 1)}%</span>}
                                        </span>
                                    </div>
                                    <div className="flex flex-col items-end gap-0.5 shrink-0">
                                        <span className="font-mono font-black text-white text-[13px] drop-shadow-md leading-none">
                                            {safeFix(entry.value, 1)}%
                                        </span>
                                        {delta !== undefined && delta !== null && (
                                            <span className={`text-[9px] font-black font-mono leading-none ${delta > 0 ? 'text-emerald-400' : delta < 0 ? 'text-rose-400' : 'text-slate-500'}`}>
                                                {delta > 0 ? '▲ +' : delta < 0 ? '▼ ' : '■ '}{safeFix(delta, 1)}%
                                            </span>
                                        )}
                                    </div>
                                </div>
                                <div className="w-full h-1.5 bg-slate-900/80 rounded-full overflow-hidden border border-white/5 shadow-inner mt-0.5">
                                    <div
                                        className="h-full rounded-full transition-all duration-500 ease-out relative"
                                        style={{ width: `${pct}%`, backgroundColor: entry.color, boxShadow: `0 0 10px ${entry.color}88` }}
                                    >
                                        <div className="absolute right-0 top-0 bottom-0 w-4 bg-gradient-to-l from-white/30 to-transparent"></div>
                                    </div>
                                </div>
                            </div>
                        );
                    })}
                </div>
            </div>
        );
    }
    return null;
});

export const SubtopicsPerformanceChart = React.memo(({
    categories = [],
    focusSubjectId,
    showOnlyFocus,
    timeWindow,
    targetScore = 80,
    minScore = 0,
    maxScore = 100,
    studyDay = null,
    mcWeights = null,
    onPracticeTopic = null
}) => {
    const instanceId = useId().replace(/:/g, "");
    const [viewMode, setViewMode] = useState('bars');
    const accuracyUnit = '%';

    const safeCategories = useMemo(
        () => toArray(categories).filter(Boolean),
        [categories]
    );

    // Garantir range mínimo e fallback sensato (respeitando escala e meta da matéria em foco quando showOnlyFocus está ativo)
    const hasFocusId = focusSubjectId !== null && focusSubjectId !== undefined && String(focusSubjectId).trim() !== '';
    const isSameId = (a, b) => a !== null && a !== undefined && b !== null && b !== undefined && String(a) === String(b);

    const focusedCategory = (showOnlyFocus && hasFocusId)
        ? safeCategories.find(cat => cat && isSameId(cat.id, focusSubjectId))
        : null;
    const globalMinScorePct = hasValidNumber(minScore) ? Number(minScore) : 0;
    const globalMaxScorePct = hasValidNumber(maxScore) && Number(maxScore) > globalMinScorePct ? Number(maxScore) : Math.max(100, globalMinScorePct + 1);
    const globalRangePct = Math.max(1e-9, globalMaxScorePct - globalMinScorePct);

    const focusedCatMax = (focusedCategory && hasValidNumber(focusedCategory.maxScore) && Number(focusedCategory.maxScore) > 0)
        ? Number(focusedCategory.maxScore)
        : null;
    const safeMinScorePct = (focusedCategory && hasValidNumber(focusedCategory.minScore))
        ? Number(focusedCategory.minScore)
        : (focusedCatMax != null && focusedCatMax <= globalMinScorePct ? 0 : globalMinScorePct);
    const safeMaxScorePct = (focusedCatMax != null && focusedCatMax > safeMinScorePct)
        ? focusedCatMax
        : (globalMaxScorePct > safeMinScorePct ? globalMaxScorePct : safeMinScorePct + 1);
    const safeRangePct = Math.max(1e-9, safeMaxScorePct - safeMinScorePct);

    const safeTargetScorePctRaw = (focusedCategory && hasValidNumber(focusedCategory.minCutoff) && Number(focusedCategory.minCutoff) > safeMinScorePct)
        ? Number(focusedCategory.minCutoff)
        : (hasValidNumber(targetScore)
            ? (safeMaxScorePct === globalMaxScorePct && safeMinScorePct === globalMinScorePct
                ? Number(targetScore)
                : safeMinScorePct + ((Number(targetScore) - globalMinScorePct) / globalRangePct) * safeRangePct)
            : safeMinScorePct);

    const safeTargetScorePctClamped = Math.max(
        safeMinScorePct,
        Math.min(safeMaxScorePct, safeTargetScorePctRaw)
    );

    const targetScorePct = Math.max(
        0,
        Math.min(
            100,
            ((safeTargetScorePctClamped - safeMinScorePct) / safeRangePct) * 100
        )
    );

    const renderLineTooltip = useCallback(
        (props) => <CustomLineTooltip {...props} targetScorePct={targetScorePct} />,
        [targetScorePct]
    );

    const relevantCategories = useMemo(() => {
        if (showOnlyFocus && hasFocusId) {
            return safeCategories.filter(cat => isSameId(cat.id, focusSubjectId));
        }
        const getW = (cat) => sanitizeWeightUnit(mcWeights?.[cat?.id] ?? mcWeights?.[cat?.name] ?? cat?.weight, 1);
        const positive = safeCategories.filter(cat => getW(cat) > 0);
        return positive.length > 0 ? positive : safeCategories;
    }, [safeCategories, showOnlyFocus, hasFocusId, focusSubjectId, mcWeights]);

    const chartData = useMemo(() => {
        const topicMap = {};
        const safeMinScore = hasValidNumber(minScore) ? Number(minScore) : 0;
        const safeMaxScore = hasValidNumber(maxScore) && Number(maxScore) > safeMinScore ? Number(maxScore) : Math.max(100, safeMinScore + 1);
        const scopeByCat = !showOnlyFocus && relevantCategories.length > 1;

        relevantCategories.forEach(cat => {
            const recentHistory = filterHistoryByTimeWindow(cat.simuladoStats?.history || [], timeWindow, studyDay);
            if (!recentHistory.length) return;

            const catMax = hasValidNumber(cat.maxScore) && Number(cat.maxScore) > 0 ? Number(cat.maxScore) : safeMaxScore;
            const catMin = hasValidNumber(cat.minScore)
                ? Math.min(Number(cat.minScore), catMax)
                : (safeMinScore < catMax ? safeMinScore : 0);
            const catRange = Math.max(1e-9, catMax - catMin);
            const tasksList = toArray(cat.tasks);

            for (let i = 0; i < recentHistory.length; i++) {
                const h = recentHistory[i];
                let topicList = toArray(h.topics).filter(t => t && typeof t === 'object' && t.valid !== false && t.validated !== false);
                const parentPenalty = Number(h.penaltyPerWrong) || 0;
                if (topicList.length === 0) {
                    const matchedTask = h.taskId != null ? tasksList.find(tk => tk && isSameId(tk.id, h.taskId)) : null;
                    const fallbackName = matchedTask?.title || matchedTask?.text || matchedTask?.name || h.topic || h.assunto || h.subtopic || h.topicName;
                    if (fallbackName) {
                        topicList = [{
                            name: fallbackName,
                            total: h.total ?? h.questoes ?? h.totalQuestoes ?? h.questions,
                            correct: h.correct ?? h.acertos ?? h.correctCount,
                            score: h.score,
                            scorePoints: h.scorePoints,
                            scorePct: h.scorePct,
                            value: h.value,
                            unit: h.unit,
                            scoreUnit: h.scoreUnit,
                            source: h.source,
                            sourceMinScore: h.sourceMinScore,
                            sourceMaxScore: h.sourceMaxScore,
                            penaltyPerWrong: h.penaltyPerWrong,
                            blanks: h.blanks,
                            netPoints: h.netPoints,
                            isPercentage: h.isPercentage,
                            syntheticVolume: h.syntheticVolume,
                            isSynthetic: h.isSynthetic,
                            type: h.type
                        }];
                    }
                } else {
                    const shouldCopyBlanks = topicList.length === 1 && h.blanks != null;
                    if (parentPenalty > 0 || shouldCopyBlanks) {
                        topicList = topicList.map(t => ({
                            ...t,
                            ...(parentPenalty > 0 && t.penaltyPerWrong == null ? { penaltyPerWrong: parentPenalty } : {}),
                            ...(shouldCopyBlanks && t.blanks == null ? { blanks: h.blanks } : {}),
                        }));
                    }
                }

                topicList.forEach(t => {
                    const rawTopicTitle = t.name || t.topic || t.assunto || t.title || t.subtopic || t.topicName || '';
                    const rawName = String(rawTopicTitle).replace(/^\[(.*?)\]\s*/i, '').replace(/<[^>]*>?/gm, '').trim();
                    const n = rawName ? rawName.charAt(0).toUpperCase() + rawName.slice(1) : '';
                    if (!n || n.toLowerCase() === 'nenhum') return;
                    const rawKey = n.toLowerCase();
                    const catScope = String(cat.id ?? cat.name ?? '');
                    const key = scopeByCat ? `${catScope}::${rawKey}` : rawKey;

                    if (!topicMap[key]) {
                        topicMap[key] = { name: n, rawTopicName: n, rawKey, catId: cat.id ?? null, catName: cat.name || '', correct: 0, total: 0, realCorrect: 0, realTotal: 0 };
                    }

                    const isSynthFlag = Boolean(t.syntheticVolume || t.isSynthetic || t.type === 'percent-only');
                    const rawTotParsed = isSynthFlag ? 0 : (parseInt(t.total ?? t.questoes ?? t.totalQuestoes ?? t.questions, 10) || 0);
                    const hasTopicScore = hasValidNumber(t.score) || hasValidNumber(t.scorePoints) || hasValidNumber(t.scorePct) || hasValidNumber(t.percentage) || hasValidNumber(t.value);
                    const isSynthTopic = rawTotParsed <= 0;
                    let total = rawTotParsed;
                    if (isSynthTopic && (t.isPercentage || hasTopicScore || isSynthFlag)) {
                        total = getSyntheticTotal(catMax);
                    }
                    if (total <= 0) return;

                    const hasValidC = !t.isPercentage && (
                        (t.correct !== null && t.correct !== undefined && String(t.correct).trim() !== '') ||
                        (t.acertos !== null && t.acertos !== undefined && String(t.acertos).trim() !== '') ||
                        (t.correctCount !== null && t.correctCount !== undefined && String(t.correctCount).trim() !== '')
                    );
                    const parsedC = Number(t.correct ?? t.acertos ?? t.correctCount);
                    const topicForScore = (t.score == null && t.scorePct == null && t.percentage != null)
                        ? { ...t, scorePct: t.percentage }
                        : t;
                    const rawScore = getSafeScore(topicForScore, catMax, catMin);
                    let correctCount;
                    if (isSynthTopic) {
                        if (!Number.isFinite(rawScore)) return;
                        correctCount = ((Math.max(catMin, Math.min(catMax, rawScore)) - catMin) / catRange) * total;
                    } else {
                        if (!hasValidC && !Number.isFinite(rawScore)) return;
                        correctCount = resolveEffectiveCorrect(t, rawScore, total, hasValidC && Number.isFinite(parsedC), parsedC, catMax, catMin);
                    }
                    if (!Number.isFinite(correctCount)) return;
                    correctCount = Math.max(0, Math.min(total, correctCount));

                    topicMap[key].total += total;
                    topicMap[key].correct += correctCount;
                    if (!isSynthTopic) {
                        topicMap[key].realTotal += total;
                        topicMap[key].realCorrect += correctCount;
                    }
                });
            }
        });

        const nameFrequency = {};
        Object.values(topicMap).forEach(item => {
            nameFrequency[item.rawKey] = (nameFrequency[item.rawKey] || 0) + 1;
        });

        return Object.values(topicMap)
            .filter(d => d.total > 0)
            .map(d => {
                const effTotal = d.realTotal > 0 ? d.realTotal : d.total;
                const effCorrect = d.realTotal > 0 ? d.realCorrect : d.correct;
                const rawAcc = (effCorrect / effTotal) * 100;
                const acc = Number.isFinite(rawAcc) ? rawAcc : 0;
                const isSynthetic = d.realTotal === 0;
                const displayFullName = (nameFrequency[d.rawKey] > 1 && d.catName)
                    ? `${d.name} (${d.catName.replace(/Direito /gi, 'D. ')})`
                    : d.name;
                return {
                    name: displayFullName.length > 25 ? displayFullName.substring(0, 23) + '...' : displayFullName,
                    fullName: displayFullName,
                    rawTopicName: d.rawTopicName || d.name,
                    catId: d.catId ?? null,
                    catName: d.catName || '',
                    correct: Math.round(isSynthetic ? d.correct : d.realCorrect),
                    total: Math.round(isSynthetic ? d.total : d.realTotal),
                    realCorrect: Math.round(d.realCorrect),
                    realTotal: Math.round(d.realTotal),
                    isSynthetic,
                    accuracy: Number(acc.toFixed(2)),
                };
            })
            .sort((a, b) => a.accuracy - b.accuracy);
    }, [relevantCategories, timeWindow, showOnlyFocus, maxScore, minScore, studyDay]);

    const { timeSeriesData, uniqueTopics } = useMemo(() => {
        const dateMap = {};
        const topicVolumeMap = {};
        const safeMinScore = hasValidNumber(minScore) ? Number(minScore) : 0;
        const safeMaxScore = hasValidNumber(maxScore) && Number(maxScore) > safeMinScore ? Number(maxScore) : Math.max(100, safeMinScore + 1);
        const scopeByCat = !showOnlyFocus && relevantCategories.length > 1;

        const toTopicKey = (name) => {
            const normalized = String(name || '').trim().toLowerCase();
            const slug = normalized.replace(/[^a-z0-9]+/g, '_');
            let h1 = 0x811c9dc5;
            let h2 = 0x01000193;
            for (let i = 0; i < normalized.length; i++) {
                const c = normalized.charCodeAt(i);
                h1 = Math.imul(h1 ^ c, 0x01000193);
                h2 = Math.imul(h2 ^ c, 0x85ebca6b);
            }
            return `top_${slug}_${(h1 >>> 0).toString(36)}${(h2 >>> 0).toString(36)}`;
        };

        relevantCategories.forEach(cat => {
            const recentHistory = filterHistoryByTimeWindow(cat.simuladoStats?.history || [], timeWindow, studyDay);
            if (!recentHistory.length) return;

            const catMax = hasValidNumber(cat.maxScore) && Number(cat.maxScore) > 0 ? Number(cat.maxScore) : safeMaxScore;
            const catMin = hasValidNumber(cat.minScore)
                ? Math.min(Number(cat.minScore), catMax)
                : (safeMinScore < catMax ? safeMinScore : 0);
            const catRange = Math.max(1e-9, catMax - catMin);
            const tasksList = toArray(cat.tasks);

            for (const h of recentHistory) {
                const d = normalizeDate(getHistoryDate(h));
                if (!d) continue;
                const dateKey = getDateKey(d);
                if (!dateKey) continue;
                const dateLabel = formatDisplayDate(dateKey);
                const dayNoonMs = parseNoonLocal(dateKey)?.getTime() ?? d.getTime();

                if (!dateMap[dateKey]) {
                    dateMap[dateKey] = { dateKey, dateLabel, originalDate: dayNoonMs };
                }

                let topicList = toArray(h.topics).filter(t => t && typeof t === 'object' && t.valid !== false && t.validated !== false);
                const parentPenalty = Number(h.penaltyPerWrong) || 0;
                if (topicList.length === 0) {
                    const matchedTask = h.taskId != null ? tasksList.find(tk => tk && isSameId(tk.id, h.taskId)) : null;
                    const fallbackName = matchedTask?.title || matchedTask?.text || matchedTask?.name || h.topic || h.assunto || h.subtopic || h.topicName;
                    if (fallbackName) {
                        topicList = [{
                            name: fallbackName,
                            total: h.total ?? h.questoes ?? h.totalQuestoes ?? h.questions,
                            correct: h.correct ?? h.acertos ?? h.correctCount,
                            score: h.score,
                            scorePoints: h.scorePoints,
                            scorePct: h.scorePct,
                            value: h.value,
                            unit: h.unit,
                            scoreUnit: h.scoreUnit,
                            source: h.source,
                            sourceMinScore: h.sourceMinScore,
                            sourceMaxScore: h.sourceMaxScore,
                            penaltyPerWrong: h.penaltyPerWrong,
                            blanks: h.blanks,
                            netPoints: h.netPoints,
                            isPercentage: h.isPercentage,
                            syntheticVolume: h.syntheticVolume,
                            isSynthetic: h.isSynthetic,
                            type: h.type
                        }];
                    }
                } else {
                    const shouldCopyBlanks = topicList.length === 1 && h.blanks != null;
                    if (parentPenalty > 0 || shouldCopyBlanks) {
                        topicList = topicList.map(t => ({
                            ...t,
                            ...(parentPenalty > 0 && t.penaltyPerWrong == null ? { penaltyPerWrong: parentPenalty } : {}),
                            ...(shouldCopyBlanks && t.blanks == null ? { blanks: h.blanks } : {}),
                        }));
                    }
                }

                topicList.forEach(t => {
                    const rawTopicTitle = t.name || t.topic || t.assunto || t.title || t.subtopic || t.topicName || '';
                    const rawName = String(rawTopicTitle).replace(/^\[(.*?)\]\s*/i, '').replace(/<[^>]*>?/gm, '').trim();
                    const topicName = rawName ? rawName.charAt(0).toUpperCase() + rawName.slice(1) : '';
                    if (!topicName || topicName.toLowerCase() === 'nenhum') return;

                    const isSynthFlag = Boolean(t.syntheticVolume || t.isSynthetic || t.type === 'percent-only');
                    const rawTotParsed = isSynthFlag ? 0 : (parseInt(t.total ?? t.questoes ?? t.totalQuestoes ?? t.questions, 10) || 0);
                    const hasTopicScore = hasValidNumber(t.score) || hasValidNumber(t.scorePoints) || hasValidNumber(t.scorePct) || hasValidNumber(t.percentage) || hasValidNumber(t.value);
                    const isSynthTopic = rawTotParsed <= 0;
                    let total = rawTotParsed;
                    if (isSynthTopic && (t.isPercentage || hasTopicScore || isSynthFlag)) {
                        total = getSyntheticTotal(catMax);
                    }
                    if (total <= 0) return;

                    const hasValidC = !t.isPercentage && (
                        (t.correct !== null && t.correct !== undefined && String(t.correct).trim() !== '') ||
                        (t.acertos !== null && t.acertos !== undefined && String(t.acertos).trim() !== '') ||
                        (t.correctCount !== null && t.correctCount !== undefined && String(t.correctCount).trim() !== '')
                    );
                    const parsedC = Number(t.correct ?? t.acertos ?? t.correctCount);
                    const topicForScore = (t.score == null && t.scorePct == null && t.percentage != null)
                        ? { ...t, scorePct: t.percentage }
                        : t;
                    const rawScore = getSafeScore(topicForScore, catMax, catMin);
                    let correct;
                    if (isSynthTopic) {
                        if (!Number.isFinite(rawScore)) return;
                        correct = ((Math.max(catMin, Math.min(catMax, rawScore)) - catMin) / catRange) * total;
                    } else {
                        if (!hasValidC && !Number.isFinite(rawScore)) return;
                        correct = resolveEffectiveCorrect(t, rawScore, total, hasValidC && Number.isFinite(parsedC), parsedC, catMax, catMin);
                    }
                    if (!Number.isFinite(correct)) return;
                    correct = Math.max(0, Math.min(total, correct));

                    const scopedId = scopeByCat ? `${cat.id ?? cat.name ?? ''}::${topicName}` : topicName;
                    const sKey = toTopicKey(scopedId);
                    if (!topicVolumeMap[sKey]) {
                        topicVolumeMap[sKey] = { name: topicName, rawKey: topicName.toLowerCase(), catName: cat.name || '', key: sKey, volume: 0, realVolume: 0 };
                    }
                    topicVolumeMap[sKey].volume += total;
                    if (!isSynthTopic) {
                        topicVolumeMap[sKey].realVolume += total;
                    }

                    const totKey = `${sKey}_total`;
                    const corKey = `${sKey}_correct`;
                    const realTotKey = `${sKey}_real_total`;
                    const realCorKey = `${sKey}_real_correct`;

                    if (dateMap[dateKey][totKey] === undefined) {
                        dateMap[dateKey][totKey] = 0;
                        dateMap[dateKey][corKey] = 0;
                        dateMap[dateKey][realTotKey] = 0;
                        dateMap[dateKey][realCorKey] = 0;
                    }
                    dateMap[dateKey][totKey] += total;
                    dateMap[dateKey][corKey] += correct;
                    if (!isSynthTopic) {
                        dateMap[dateKey][realTotKey] += total;
                        dateMap[dateKey][realCorKey] += correct;
                    }
                });
            }
        });

        const seriesNameFreq = {};
        Object.values(topicVolumeMap).forEach(item => {
            seriesNameFreq[item.rawKey] = (seriesNameFreq[item.rawKey] || 0) + 1;
        });

        const topTopics = Object.values(topicVolumeMap)
            .sort((a, b) => (b.realVolume - a.realVolume) || (b.volume - a.volume))
            .slice(0, 8)
            .map(({ name, rawKey, catName, key }) => ({
                name: (seriesNameFreq[rawKey] > 1 && catName)
                    ? `${name} (${catName.replace(/Direito /gi, 'D. ')})`
                    : name,
                key
            }));

        let series = Object.values(dateMap).sort((a, b) => a.originalDate - b.originalDate);

        let prevAccMap = {};
        series.forEach(entry => {
            topTopics.forEach(topic => {
                const realTot = entry[`${topic.key}_real_total`] || 0;
                const realCor = entry[`${topic.key}_real_correct`] || 0;
                const allTot = entry[`${topic.key}_total`];
                const allCor = entry[`${topic.key}_correct`];
                const isSynth = realTot === 0;
                const effTot = isSynth ? allTot : realTot;
                const effCor = isSynth ? allCor : realCor;
                if (effTot !== undefined && effTot > 0) {
                    const accRaw = (effCor / effTot) * 100;
                    const safeAccRaw = Number.isFinite(accRaw) ? accRaw : 0;
                    const acc = Number(Math.max(0, Math.min(100, safeAccRaw)).toFixed(2));
                    entry[topic.key] = acc;
                    entry[`${topic.key}_total`] = effTot;
                    entry[`${topic.key}_correct`] = effCor;
                    entry[`${topic.key}_synthetic`] = isSynth;

                    if (prevAccMap[topic.key] !== undefined) {
                        entry[`${topic.key}_delta`] = Number((acc - prevAccMap[topic.key]).toFixed(2));
                    } else {
                        entry[`${topic.key}_delta`] = null;
                    }
                    prevAccMap[topic.key] = acc;
                }
            });
        });

        series = series.filter(entry => {
            return topTopics.some(topic => entry[topic.key] !== undefined);
        });

        return { timeSeriesData: series, uniqueTopics: topTopics };
    }, [relevantCategories, timeWindow, showOnlyFocus, maxScore, minScore, studyDay]);

    const renderYAxisTick = useCallback((props) => {
        const { x, y, payload } = props;
        const text = payload?.value || "";
        const fullText = payload?.payload?.fullName || text;
        const maxLen = 24;
        const truncated = text.length > maxLen ? text.substring(0, maxLen - 3) + '...' : text;
        return (
            <g transform={`translate(${x},${y})`}>
                <text x={-6} y={0} dy={4} textAnchor="end" fill="#cbd5e1" fontSize={11} fontWeight={600}>
                    <title>{fullText}</title>
                    {truncated}
                </text>
            </g>
        );
    }, []);

    const renderBarLabel = useCallback((props) => {
        const { x, y, width, height, value, index } = props;
        const entry = chartData[index];
        if (!entry) return null;
        return (
            <text x={x + width + 8} y={y + height / 2 + 4}>
                <tspan fill="#ffffff" fontSize={11} fontWeight="900">{formatValue(value)}%</tspan>
                {!entry.isSynthetic && (
                    <tspan fill="#94a3b8" fontSize={9.5} fontWeight="700" dx={6}>({entry.realCorrect ?? entry.correct}/{entry.realTotal ?? entry.total})</tspan>
                )}
            </text>
        );
    }, [chartData]);

    const barsContainerHeight = useMemo(() => {
        return Math.max(420, chartData.length * 42);
    }, [chartData.length]);

    const subtopicsBenchmark = useMemo(() => {
        if (!chartData.length) return null;
        let weightedAcc = 0;
        let weightSum = 0;
        let onTarget = 0;
        chartData.forEach((item) => {
            const effVol = Number(item.realTotal) > 0 ? Number(item.realTotal) : Number(item.total);
            const w = Math.max(1, Number.isFinite(effVol) && effVol > 0 ? effVol : 1);
            weightedAcc += (Number(item.accuracy) || 0) * w;
            weightSum += w;
            if ((Number(item.accuracy) || 0) >= targetScorePct) onTarget += 1;
        });
        const avgAcc = weightSum > 0 ? weightedAcc / weightSum : 0;
        const diff = avgAcc - targetScorePct;
        return {
            currentValue: `${formatValue(avgAcc)}%`,
            targetValue: `${formatValue(targetScorePct)}%`,
            gapLabel: Math.abs(diff) < 0.05 ? 'Na meta ✓' : (diff > 0 ? `+${formatValue(diff)}pp acima` : `Faltam ${formatValue(Math.abs(diff))}pp`),
            status: diff >= -0.05 ? 'success' : diff >= -10 ? 'warning' : 'danger',
            progressPct: targetScorePct > 0 ? (avgAcc / targetScorePct) * 100 : 100,
            extra: `${onTarget}/${chartData.length} tópicos na meta`,
        };
    }, [chartData, targetScorePct]);

    return (
        <div className="rounded-2xl border border-white/[0.08] bg-slate-900/65 backdrop-blur-xl p-4 sm:p-5 shadow-xl w-full min-h-[540px]" id={`subtopics_container_${instanceId}`}>
            <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between mb-4 px-1 gap-3">
                <div>
                    <h3 className="text-base sm:text-lg font-black text-white mb-0.5 tracking-tight">
                        Raio-X de Tópicos
                    </h3>
                    <p className="text-slate-400 text-xs mt-0.5">Taxa de acertos real por assunto e volume de questões realizadas.</p>
                </div>

                <div className="flex flex-wrap items-center gap-2 shrink-0 w-full sm:w-auto">
                    {typeof onPracticeTopic === 'function' && chartData.length > 0 && chartData[0].accuracy < targetScorePct && (
                        <button
                            type="button"
                            onClick={() => onPracticeTopic({
                                categoryId: chartData[0].catId,
                                subject: chartData[0].catName,
                                topic: chartData[0].rawTopicName || chartData[0].fullName,
                            })}
                            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-rose-500/15 hover:bg-rose-500/25 border border-rose-400/35 text-rose-200 text-[11px] font-bold transition-colors"
                            title={`Treinar o tópico mais fraco (${chartData[0].fullName}) em Simulados`}
                        >
                            <span>Treinar gargalo: {chartData[0].name} ({formatValue(chartData[0].accuracy)}%)</span>
                            <ArrowRight size={11} />
                        </button>
                    )}
                    <div className="flex items-center gap-1 bg-slate-950/80 border border-white/[0.08] p-1 rounded-xl shadow-inner shrink-0 flex-1 sm:flex-none">
                    <button
                        type="button"
                        onClick={() => setViewMode('bars')}
                        className={`flex-1 sm:flex-none px-3.5 py-1.5 text-[11px] font-bold rounded-lg border transition-all ${viewMode === 'bars' ? 'bg-amber-500/20 text-amber-200 border-amber-400/45 shadow-sm' : 'text-slate-400 hover:text-slate-200 border-transparent hover:bg-white/[0.04]'}`}
                        aria-pressed={viewMode === 'bars'}
                    >
                        Ranking (Barras)
                    </button>
                    <button
                        type="button"
                        onClick={() => setViewMode('lines')}
                        className={`flex-1 sm:flex-none px-3.5 py-1.5 text-[11px] font-bold rounded-lg border transition-all ${viewMode === 'lines' ? 'bg-indigo-500/25 text-indigo-100 border-indigo-400/45 shadow-sm' : 'text-slate-400 hover:text-slate-200 border-transparent hover:bg-white/[0.04]'}`}
                        aria-pressed={viewMode === 'lines'}
                    >
                        Tempo (Linhas)
                    </button>
                    </div>
                </div>
            </div>

            {subtopicsBenchmark && (
                <BenchmarkStrip
                    currentLabel="Média dos assuntos"
                    currentValue={subtopicsBenchmark.currentValue}
                    targetLabel="Meta"
                    targetValue={subtopicsBenchmark.targetValue}
                    gapLabel={subtopicsBenchmark.gapLabel}
                    status={subtopicsBenchmark.status}
                    progressPct={subtopicsBenchmark.progressPct}
                    extra={subtopicsBenchmark.extra}
                    compact
                    className="mb-4"
                />
            )}

            {chartData.length === 0 ? (
                <div className="h-[280px] flex flex-col items-center justify-center gap-3 rounded-2xl border border-white/[0.08] bg-slate-950/55 mt-4 p-6 text-center">
                    <div className="w-12 h-12 rounded-2xl bg-amber-500/10 border border-amber-400/25 flex items-center justify-center text-amber-300/75">
                        <Clock size={22} />
                    </div>
                    <div className="text-center">
                        <p className="text-slate-200 font-bold text-sm mb-1">Nenhum assunto no período atual</p>
                        <p className="text-slate-400 text-xs mt-1">Altere o filtro de período para <b className="text-slate-200">Tudo</b> caso seus simulados sejam mais antigos.</p>
                    </div>
                </div>
            ) : viewMode === 'bars' ? (
                <div className="w-full max-h-[640px] overflow-y-auto custom-scrollbar overflow-x-auto pb-2">
                    <div className="min-w-[520px] lg:min-w-full relative" style={{ height: barsContainerHeight }}>
                        <ChartFrame minHeight={420} label="Analisando subtópicos">
                            <ResponsiveContainer width="100%" height="100%" minHeight={420} minWidth={1}>
                                <BarChart data={chartData} layout="vertical" margin={{ top: 24, right: 110, left: 0, bottom: 0 }}>
                                    <defs>
                                        <linearGradient id={`gradGood_${instanceId}`} x1="0" y1="0" x2="1" y2="0">
                                            <stop offset="0%" stopColor="#10b981" stopOpacity={0.7} />
                                            <stop offset="100%" stopColor="#34d399" stopOpacity={1} />
                                        </linearGradient>
                                        <linearGradient id={`gradWarn_${instanceId}`} x1="0" y1="0" x2="1" y2="0">
                                            <stop offset="0%" stopColor="#f59e0b" stopOpacity={0.7} />
                                            <stop offset="100%" stopColor="#fbbf24" stopOpacity={1} />
                                        </linearGradient>
                                        <linearGradient id={`gradBad_${instanceId}`} x1="0" y1="0" x2="1" y2="0">
                                            <stop offset="0%" stopColor="#ef4444" stopOpacity={0.7} />
                                            <stop offset="100%" stopColor="#f87171" stopOpacity={1} />
                                        </linearGradient>
                                    </defs>
                                    <CartesianGrid strokeDasharray="3 3" stroke="rgba(255,255,255,0.06)" horizontal={false} />

                                    <XAxis
                                        type="number"
                                        domain={[0, 100]}
                                        stroke="#94a3b8"
                                        tick={{ fontSize: 10, fill: '#94a3b8', fontWeight: 600 }}
                                        axisLine={{ stroke: 'rgba(255,255,255,0.1)' }}
                                        tickLine={false}
                                        tickFormatter={(v) => `${v}${accuracyUnit}`}
                                        allowDataOverflow={true}
                                    />

                                    <YAxis
                                        type="category"
                                        dataKey="fullName"
                                        stroke="#cbd5e1"
                                        tick={renderYAxisTick}
                                        axisLine={false}
                                        tickLine={false}
                                        width={150}
                                    />

                                    <Tooltip
                                        offset={30}
                                        cursor={{ fill: 'rgba(255,255,255,0.04)' }}
                                        contentStyle={CustomTooltipStyle}
                                        itemStyle={{ color: '#e2e8f0', fontWeight: 'bold' }}
                                        formatter={(value, name, props) => {
                                            const entry = props?.payload;
                                            if (!entry) return [value, name];
                                            const diff = Number(value) - targetScorePct;
                                            const gapText = Number.isFinite(diff)
                                                ? (diff >= 0 ? ` · +${formatValue(diff)}pp meta` : ` · ${formatValue(diff)}pp meta`)
                                                : '';
                                            if (entry.isSynthetic) {
                                                return [`${formatValue(value)}% (simulado percentual)${gapText}`, 'Precisão'];
                                            }
                                            return [`${formatValue(value)}% (${entry.realCorrect ?? entry.correct ?? 0}/${entry.realTotal ?? entry.total ?? 0} acertos)${gapText}`, 'Precisão'];
                                        }}
                                        labelFormatter={(label) => <span className="font-black text-amber-400 tracking-wider uppercase text-[10px]">{label}</span>}
                                    />

                                    <ReferenceLine
                                        x={targetScorePct}
                                        stroke="#10b981"
                                        strokeDasharray="5 3"
                                        strokeWidth={2}
                                        strokeOpacity={0.8}
                                        label={{ position: 'top', value: 'META', fill: '#34d399', fontSize: 10, fontWeight: 'bold' }}
                                    />

                                    <Bar dataKey="accuracy" radius={[0, 8, 8, 0]} barSize={24} fill="#6366f1" background={{ fill: 'rgba(255,255,255,0.03)', radius: [0, 8, 8, 0] }} isAnimationActive={true} animationDuration={800}>
                                        {chartData.map((entry, index) => {
                                            let barColor = `url(#gradBad_${instanceId})`;
                                            const warnThreshold = targetScorePct > 35 ? Math.max(25, targetScorePct * 0.75) : targetScorePct * 0.75;
                                            if (entry.accuracy >= targetScorePct) barColor = `url(#gradGood_${instanceId})`;
                                            else if (entry.accuracy >= warnThreshold) barColor = `url(#gradWarn_${instanceId})`;
                                            return <Cell key={`cell-${index}`} fill={barColor} />;
                                        })}
                                        <LabelList
                                            dataKey="accuracy"
                                            position="right"
                                            content={renderBarLabel}
                                        />
                                    </Bar>
                                </BarChart>
                            </ResponsiveContainer>
                        </ChartFrame>
                    </div>
                </div>
            ) : (
                <div className="w-full relative min-h-[500px]">
                    <div className="flex justify-end mb-1.5 text-[11px] text-indigo-300/85 font-mono tabular-nums pr-2">
                        {uniqueTopics.length} tópicos plotados simultaneamente
                    </div>
                    {timeSeriesData.length > 0 ? (
                        <div className="w-full overflow-x-auto custom-scrollbar pb-2">
                            <div className="min-w-[700px] lg:min-w-full">
                                <ChartFrame minHeight={480} label="Analisando subtópicos">
                                    <ResponsiveContainer width="100%" height={480} minWidth={1}>
                                        <LineChart data={timeSeriesData} margin={{ top: 15, right: 30, left: 0, bottom: 50 }}>
                                            <CartesianGrid strokeDasharray="2 2" stroke="#1e2937" vertical={false} />

                                            <XAxis
                                                dataKey="dateKey"
                                                stroke="#64748b"
                                                tick={{ fontSize: 11, fill: '#94a3b8' }}
                                                axisLine={{ stroke: 'rgba(255,255,255,0.1)' }}
                                                tickLine={false}
                                                tickFormatter={(val) => {
                                                    if (typeof val === 'string' && /^\d{4}-\d{2}-\d{2}/.test(val)) {
                                                        return formatDisplayDate(val);
                                                    }
                                                    const candidate = typeof val === 'number' ? new Date(val) : parseNoonLocal(val);
                                                    const d = Number.isFinite(candidate?.getTime?.()) ? candidate : new Date(val);
                                                    if (!Number.isFinite(d?.getTime?.())) return String(val ?? '');
                                                    return `${String(d.getDate()).padStart(2, '0')}/${String(d.getMonth() + 1).padStart(2, '0')}`;
                                                }}
                                            />

                                            <YAxis
                                                stroke="#64748b"
                                                domain={[0, 100]}
                                                tick={{ fontSize: 11, fill: '#94a3b8' }}
                                                axisLine={false}
                                                tickLine={false}
                                                tickFormatter={(v) => `${v}%`}
                                                allowDataOverflow={true}
                                            />

                                            <Tooltip
                                                offset={40}
                                                content={renderLineTooltip}
                                                cursor={{ stroke: 'rgba(255,255,255,0.1)', strokeWidth: 1, strokeDasharray: '4 4' }}
                                            />

                                            <ReferenceLine y={targetScorePct} stroke="rgba(52, 211, 153, 0.4)" strokeDasharray="4 4" label={{ position: 'top', value: 'META', fill: '#6ee7b7', fontSize: 10 }} />

                                            <Legend
                                                wrapperStyle={{ fontSize: '10px', paddingTop: '20px' }}
                                                iconType="circle"
                                            />

                                            {uniqueTopics.map((topic, index) => {
                                                const color = MEGA_PALETTE[index % MEGA_PALETTE.length];
                                                return (
                                                    <Line connectNulls
                                                        key={topic.key || topic.name}
                                                        type="monotoneX"
                                                        dataKey={topic.key || topic.name}
                                                        name={topic.name}
                                                        stroke={color}
                                                        strokeWidth={3}
                                                        dot={{ r: 3, fill: '#0f172a', strokeWidth: 1.5, stroke: color }}
                                                        activeDot={{ r: 5, fill: color, stroke: '#ffffff', strokeWidth: 2 }}
                                                        animationDuration={1500}
                                                        animationEasing="ease-in-out"
                                                    />
                                                );
                                            })}
                                        </LineChart>
                                    </ResponsiveContainer>
                                </ChartFrame>
                            </div>
                        </div>
                    ) : (
                        <div className="h-[250px] flex flex-col items-center justify-center rounded-2xl border border-white/[0.08] bg-slate-950/55 text-slate-400 gap-2 p-6 text-center">
                            <div className="w-11 h-11 rounded-xl bg-slate-900/80 border border-white/[0.08] flex items-center justify-center text-slate-400">
                                <TrendingDown size={20} />
                            </div>
                            <p className="text-sm font-bold text-slate-300">Dados insuficientes no período.</p>
                            <p className="text-xs text-slate-400">Faça simulados em dias diferentes para formar a linha do tempo.</p>
                        </div>
                    )}
                </div>
            )}
        </div>
    );
});
