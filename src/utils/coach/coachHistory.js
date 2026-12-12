import { getSortedHistory } from '../../engine/stats.js';
import { computeForgettingRisk } from '../../engine/diagnostics.js';
import { rankDecisionCandidates } from '../../engine/probabilistic/decisionEngine.js';
import { getSafeScore } from '../scoreHelper.js';
import { summarizeExamRows, getSimuladoRowCorrect, getSimuladoRowTotal, isAISimuladoRow } from '../simuladoReconciler.js';
import { normalizeDate, getDateKey } from '../dateHelper.js';
import { computeACWR } from '../../engine/adaptive/workloadACWR.js';
import { normalize, isSubjectMatch } from '../normalization.js';
import { normalizePriority } from '../colorHelper.js';
import { getCoachFeature } from '../coachFeatures.js';
import { safeArray } from '../coachSafe.js';
import { sanitizeNum, parseOptionalFinite, clamp } from './coachPureHelpers.js';
import { ensureCoachTaskId } from '../coachTaskId.js';

export function analisarDesempenhoHistorico(historico) {
    const safeHist = safeArray(historico);
    if (safeHist.length === 0) {
        return {
            tendencia: 'neutra',
            confiabilidadeDosDados: 'insuficiente',
            projecaoRetencao: 0
        };
    }
    const formattedHistory = safeHist.map((h, i) => {
        if (!h) return { score: 0, total: 100, date: new Date().toISOString() };
        let rawDias = h.diasRevisao;
        if (typeof rawDias === 'string') rawDias = rawDias.replace(',', '.');
        const parsedDias = (rawDias === null || rawDias === undefined || rawDias === '')
            ? i
            : (Number.isFinite(Number(rawDias)) ? Number(rawDias) : i);
        const diasValidos = clamp(parsedDias, 0, 36500);
        const timestamp = Date.now() - (diasValidos * 86400000);
        const safeDate = Number.isFinite(timestamp) && !Number.isNaN(new Date(timestamp).getTime())
            ? new Date(timestamp)
            : new Date();
        const total = Math.max(1, Number(h.total) || 100);
        const acertos = Math.min(total, Math.max(0, Number(h.acertos) || 0));
        return {
            score: (acertos / total) * 100,
            total: total,
            date: safeDate.toISOString()
        };
    });
    const risk = computeForgettingRisk(formattedHistory);
    const safeRetention = Number.isFinite(risk.retentionPct) ? risk.retentionPct : 0;
    return {
        tendencia: safeRetention > 80 ? 'alta' : (safeRetention > 50 ? 'estável' : 'baixa'),
        confiabilidadeDosDados: safeHist.length > 5 ? 'alta' : 'média',
        projecaoRetencao: safeRetention
    };
}

export const getCognitiveState = (studyLogs = [], options = {}) => {
    const safeOpts = options && typeof options === 'object' ? options : {};
    const referenceDate = normalizeDate(safeOpts.now ?? safeOpts.referenceDate) || new Date();
    const acwrMetrics = computeACWR(studyLogs, { now: referenceDate });
    const hours7d = acwrMetrics.acuteHours;
    const minutesToday = acwrMetrics.hoursToday * 60;

    const dailyLoad = Math.min(1, (minutesToday / 60) / 6);
    const weeklyLoad = Math.min(1, hours7d / 40);
    const staticFatigue = clamp(Math.round((dailyLoad * 0.6 + weeklyLoad * 0.4) * 100), 0, 100);

    // Fadiga adaptativa ACWR (7d agudo vs 28d crônico): entra suavemente quando há histórico crônico
    const fatigue = acwrMetrics.hasChronicle
        ? clamp(Math.round(staticFatigue * 0.3 + acwrMetrics.adaptiveFatigue * 0.7), 0, 100)
        : staticFatigue;

    const streakDays = acwrMetrics.series.slice(-7).filter(day => day.hoursToday > 0).length;
    const focus = clamp(Math.round((streakDays / 7) * 100), 0, 100);

    let recommendation = 'Ritmo saudável — mantenha o plano.';
    if (acwrMetrics.hasChronicle && acwrMetrics.zone === 'burnout_risk') {
        recommendation = 'Sobrecarga ACWR (>1.5×) detectada — reduza carga pesada por 48h e foque em revisões leves.';
    } else if (fatigue > 75) recommendation = 'Carga cognitiva alta — prefira revisões leves hoje.';
    else if (fatigue > 50) recommendation = 'Carga moderada — alterne blocos curtos com pausas.';
    else if (focus < 30) recommendation = 'Consistência baixa — comece com um bloco curto para retomar o ritmo.';

    return {
        fatigue,
        focus,
        streakDays,
        acwr: acwrMetrics.acwr,
        acwrZone: acwrMetrics.zone,
        recommendedBlockMinutes: acwrMetrics.recommendedBlockMinutes,
        minutesToday: Math.round(minutesToday),
        hours7d: Number(hours7d.toFixed(2)),
        recommendation
    };
};

export const getBestTask = (categories = [], excludeTaskId = null, options = {}) => {
    let resolvedExcludeId = excludeTaskId;
    let resolvedOptions = options && typeof options === 'object' ? options : {};
    if (excludeTaskId && typeof excludeTaskId === 'object' && !Array.isArray(excludeTaskId)) {
        resolvedOptions = excludeTaskId;
        resolvedExcludeId = excludeTaskId.excludeTaskId ?? null;
    }
    const safeCategories = safeArray(categories);
    const priorityWeight = { high: 3, medium: 2, low: 1 };

    const candidates = [];
    safeCategories.forEach(cat => {
        const tasks = Array.isArray(cat?.tasks) ? cat.tasks : Object.values(cat?.tasks || {});
        tasks.forEach(task => {
            if (!task || task.completed === true) return;
            if (String(task.status || '').toLowerCase() === 'completed') return;
            const resolved = ensureCoachTaskId(task);
            const id = resolved?.id || task.id || task.text || '';
            if (resolvedExcludeId && String(id) === String(resolvedExcludeId)) return;
            const catId = cat?.id || task.categoryId || task.catId || '';
            const parsedWeight = sanitizeNum(cat?.weight);
            candidates.push({
                ...task,
                id,
                catId,
                categoryId: catId,
                catName: cat?.name || task.catName || '',
                catColor: cat?.color || task.catColor || '',
                catIcon: cat?.icon || task.catIcon || '',
                _catWeight: Number.isFinite(parsedWeight) && parsedWeight > 0 ? parsedWeight : 5,
                _originalIndex: candidates.length
            });
        });
    });

    if (candidates.length === 0) return null;

    if (getCoachFeature(resolvedOptions, 'useDecisionUtilityForBestTask', false)) {
        try {
            const cognitiveFatigue = resolvedOptions?.studyLogs
                ? (getCognitiveState(resolvedOptions.studyLogs, { now: resolvedOptions.now })?.fatigue ?? 0)
                : 0;
            const decisionInputs = candidates.map((c) => ({
                id: c.id || `task-${c._originalIndex}`,
                name: c.text || c.title || c.id || `task-${c._originalIndex}`,
                type: 'task',
                priority: c.priority || 'medium',
                priorityValue: (priorityWeight[normalizePriority(c.priority)] ?? 2) / 3,
                weakness: c.analysis ? 0.68 : 0.48,
                uncertainty: 0.42,
                evidence: c.analysis ? 0.7 : 0.4,
                costMinutes: Number(c.estimatedMinutes || c.minutes || 35),
                fatigue: cognitiveFatigue,
                weight: c._catWeight,
                _candidate: c
            }));
            const useBandit = getCoachFeature(resolvedOptions, 'useBanditPlanner', false);
            const refDateForSeed = resolvedOptions?.now ? (normalizeDate(resolvedOptions.now) || new Date()) : new Date();
            const ranked = rankDecisionCandidates(decisionInputs, {
                useBandit,
                contestId: resolvedOptions?.contestId || resolvedOptions?.config?.contestId,
                seed: useBandit
                    ? `best-task-${candidates.length}-${getDateKey(refDateForSeed)}`
                    : `best-task-${candidates.length}`
            });
            if (ranked.length > 0 && ranked[0]._candidate) {
                const chosen = { ...ranked[0]._candidate };
                delete chosen._catWeight;
                delete chosen._originalIndex;
                return chosen;
            }
        } catch {
            // fallback para ordenação determinística abaixo
        }
    }

    candidates.sort((a, b) => {
        const pa = priorityWeight[normalizePriority(a.priority)] ?? 2;
        const pb = priorityWeight[normalizePriority(b.priority)] ?? 2;
        if (pb !== pa) return pb - pa;
        const aa = a.analysis ? 1 : 0;
        const ab = b.analysis ? 1 : 0;
        if (ab !== aa) return ab - aa;
        return (a._originalIndex ?? 0) - (b._originalIndex ?? 0);
    });

    const best = { ...candidates[0] };
    delete best._catWeight;
    delete best._originalIndex;
    return best;
};

export function getCombinedHistory(history, simulados, maxScore = 100, minScore = 0, defaultPenalty = 0) {
    const parsedMax = parseOptionalFinite(maxScore);
    const safeMaxScore = parsedMax !== null && parsedMax > 0 ? parsedMax : 100;
    const parsedMin = parseOptionalFinite(minScore);
    const safeMinScore = parsedMin !== null ? Math.min(parsedMin, safeMaxScore - 1e-6) : 0;

    const deduplicatedMap = new Map();
    const manualDays = new Set();
    const manualSummaries = new Set();
    const allSimulados = safeArray(simulados).filter(
        s => s && s.valid !== false && s.validated !== false && s.source !== 'manual-error-notebook'
    );

    allSimulados.forEach((record) => {
        const s = record.penaltyPerWrong == null && defaultPenalty > 0
            ? { ...record, penaltyPerWrong: defaultPenalty } : record;
        const safeScore = getSafeScore(s, safeMaxScore, safeMinScore);
        if (!Number.isFinite(safeScore)) return;
        const safeScoreStr = String(Math.round(safeScore * 100));
        const norm = (v) => (v === undefined || v === null || v === '' ? '_' : String(v));
        const sSub = s.subject || s.categoryName || s.materia || s.disciplina || s.categoryId || 'geral';
        const sTotal = s.total ?? s.questoes ?? s.totalQuestoes ?? s.questions;
        const sCorrect = s.correct ?? s.acertos ?? s.correctCount;
        const sig = `${sSub}|${s.date || s.createdAt}|${safeScoreStr}|${norm(sTotal)}|${norm(sCorrect)}`;
        const key = s.id != null ? `sim:${s.id}:${safeScoreStr}` : `sig:${norm(s.batchId)}|${sig}`;
        const summary = { ...s, type: 'simulado' };
        if (s.type === 'auto-analyzer') manualSummaries.add(summary);
        deduplicatedMap.set(key, summary);
    });

    const coveredBatchIds = new Set();
    const summariesByDay = new Map();
    for (const summary of deduplicatedMap.values()) {
        const day = getDateKey(summary.date || summary.createdAt);
        // The editor produces one daily summary, including manual rows from other batches.
        if (manualSummaries.has(summary) && day) {
            manualDays.add(day);
            continue;
        }
        if (summary.batchId) coveredBatchIds.add(String(summary.batchId));
        if (!day) continue;
        if (!summariesByDay.has(day)) summariesByDay.set(day, []);
        summariesByDay.get(day).push(summary);
    }

    const rowsByGroup = new Map();
    safeArray(history).forEach(r => {
        if (!r || r.valid === false || r.validated === false || r.source === 'manual-error-notebook') return;
        const dKey = getDateKey(r.date || r.createdAt);
        if (!dKey) return;
        const rBatchId = r.batchId ? String(r.batchId) : '';
        const rSubj = r.subject || r.categoryName || r.materia || r.disciplina;
        const rSubjNorm = rSubj ? normalize(String(rSubj)) : '';
        const rCatId = String(r.categoryId ?? '');
        if (manualDays.has(dKey) && !isAISimuladoRow(r)) return;
        const isCoveredBySimulado = coveredBatchIds.has(rBatchId) || (summariesByDay.get(dKey) || []).some(summary => {
            if (rBatchId && summary.batchId) return false;
            if (!rCatId && !rSubjNorm) return true;
            const name = summary.subject || summary.categoryName || summary.materia || summary.disciplina || '';
            const subject = normalize(String(name));
            const id = String(summary.categoryId ?? '');
            const mixed = id.toLowerCase() === 'mixed' || ['simulado misto ia', 'simulado misto'].includes(subject);
            if (mixed) return !summary.batchId;
            if (['', 'simulado geral', 'geral', 'global'].includes(subject) && ['', 'geral', 'global'].includes(id.toLowerCase())) return true;
            if (rCatId && id) return rCatId === id;
            return Boolean(name && rSubj && isSubjectMatch(String(name), String(rSubj)));
        });

        if (!isCoveredBySimulado) {
            const legacyKey = rCatId ? `${dKey}|cat:${rCatId}` : (rSubjNorm ? `${dKey}|subj:${rSubjNorm}` : dKey);
            const groupKey = rBatchId ? `batch:${rBatchId}` : legacyKey;
            if (!rowsByGroup.has(groupKey)) {
                rowsByGroup.set(groupKey, {
                    dKey,
                    batchId: rBatchId,
                    rows: [],
                    subjects: new Set(),
                    categoryIds: new Set(),
                    topics: []
                });
            }
            const bucket = rowsByGroup.get(groupKey);
            bucket.rows.push(r);
            const _toNum = (v) => { const n = Number(v); return Number.isFinite(n) ? n : 0; };
            const rCorrect = getSimuladoRowCorrect(r);
            const rTotal = getSimuladoRowTotal(r);
            const rBlanks = Math.min(Math.max(0, rTotal - rCorrect), Math.max(0, _toNum(r.blanks)));
            const rPenalty = Math.max(0, _toNum(r.penaltyPerWrong ?? defaultPenalty));
            if (rSubj) bucket.subjects.add(String(rSubj).trim());
            if (r.categoryId !== undefined && r.categoryId !== null && r.categoryId !== '') {
                bucket.categoryIds.add(r.categoryId);
            }
            const rTopic = r.topic || r.assunto || r.subtopic || r.topicName;
            if (rTopic) {
                bucket.topics.push({
                    name: String(rTopic).trim(),
                    total: rTotal > 0 ? rTotal : undefined,
                    correct: rTotal > 0 && parseOptionalFinite(r.correct ?? r.acertos ?? r.correctCount) !== null ? rCorrect : undefined,
                    ...(rBlanks > 0 ? { blanks: rBlanks } : {}),
                    ...(rPenalty > 0 ? { penaltyPerWrong: rPenalty } : {}),
                    score: (r.scorePoints ?? r.scorePct ?? r.score ?? r.value) != null ? getSafeScore(r, safeMaxScore, safeMinScore) : undefined,
                    scoreUnit: 'points'
                });
            } else if (Array.isArray(r.topics) && r.topics.length > 0) {
                bucket.topics.push(...r.topics);
            }
        }
    });

    rowsByGroup.forEach((stats, groupKey) => {
        const dKey = stats.dKey;
        const result = summarizeExamRows(stats.rows, safeMaxScore, safeMinScore, defaultPenalty);
        if (result) {
            const { score } = result;
            const safeScoreStr = String(Math.round(score * 100));
            const key = `legacy-${groupKey}|${dKey}|${safeScoreStr}`;
            if (!deduplicatedMap.has(key)) {
                const singleSubject = stats.subjects.size === 1 ? Array.from(stats.subjects)[0] : (stats.subjects.size > 1 ? 'Simulado Misto' : undefined);
                const singleCategoryId = stats.categoryIds.size === 1 ? Array.from(stats.categoryIds)[0] : (stats.categoryIds.size > 1 ? 'mixed' : undefined);
                deduplicatedMap.set(key, {
                    id: groupKey === dKey ? `legacy-${dKey}` : `legacy-${groupKey}`,
                    date: dKey,
                    ...(stats.batchId ? { batchId: stats.batchId } : {}),
                    ...result,
                    sourceMinScore: safeMinScore,
                    sourceMaxScore: safeMaxScore,
                    ...(singleSubject ? { subject: singleSubject, categoryName: singleSubject } : {}),
                    ...(singleCategoryId !== undefined ? { categoryId: singleCategoryId } : {}),
                    ...(stats.topics.length > 0 ? { topics: stats.topics } : {}),
                    type: 'simulado'
                });
            }
        }
    });

    return getSortedHistory(Array.from(deduplicatedMap.values()));
}
