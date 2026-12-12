/**
 * allocationOptimizer.js
 *
 * Otimizador de Alocação de Horas (Fronteira Eficiente tipo Markowitz com Retorno Marginal Decrescente)
 * + Gerador Automático de Grade Semanal Ótima integrado ao Heatmap Circadiano, FSRS e Grafo de Pré-Requisitos.
 */
import { getDateKey, getManausDayRange, toDateMs } from '../../utils/dateHelper.js';
import { addDaysNoon, parseNoonLocal } from '../../utils/parseNoonLocal.js';
import { getSafeScore, isPhantomZeroTimeAttempt, resolveCategoryScoreDomain } from '../../utils/scoreHelper.js';
import { normalize } from '../../utils/normalization.js';
import { reconcileStudyRecords } from '../../utils/studyRecords.js';
import { sanitizeWeightUnit } from '../../utils/weightedSubjectScore.js';
import { retentionFromHalfLife, getLatestStudyMs, MS_PER_DAY } from '../../utils/retentionCore.js';
import { estimateEmpiricalHalfLife } from './empiricalRetention.js';
import { buildCircadianHeatmapData, buildKnowledgeGraphLayout } from '../../utils/advancedChartHelpers.js';
import { generateId } from '../../utils/idGenerator.js';

const safeArr = (v) => (Array.isArray(v) ? v : (v && typeof v === 'object' ? Object.values(v) : [])).filter(Boolean);
const clamp = (v, min, max) => Math.min(max, Math.max(min, v));
const isStrictNum = (v) =>
  v !== null && v !== undefined && typeof v !== 'boolean' && String(v).trim() !== '' && Number.isFinite(Number(v));

const resolveCategoryWeight = cat => sanitizeWeightUnit(cat?.weight, 10);
const subjectName = item => normalize(item.subject || item.categoryName || item.category || item.catName || '');

function createCategoryLookup(categories) {
  const byId = new Map();
  const byName = new Map();
  for (const cat of safeArr(categories)) {
    if (cat.id != null && cat.id !== '') byId.set(String(cat.id), cat);
    const name = normalize(cat.name || '');
    // Um registro antigo sem id não pode ser atribuído a duas disciplinas homônimas.
    if (name) byName.set(name, byName.has(name) ? null : cat);
  }
  return item => {
    const id = item.categoryId ?? item.subjectId;
    return byId.get(String(id ?? '')) || byName.get(subjectName(item));
  };
}

/**
 * Calcula alocação ótima de horas semanais por ganho marginal decrescente + risco de corte
 * e constrói a curva da Fronteira Eficiente (Ganho Esperado × Risco).
 */
export function computeEfficientAllocation(categories = [], studyLogs = [], options = {}) {
  const minScore = isStrictNum(options.minScore) ? Number(options.minScore) : 0;
  const maxScore = Math.max(minScore + 1, isStrictNum(options.maxScore) ? Number(options.maxScore) : 100);
  const range = Math.max(1e-6, maxScore - minScore);
  const targetScore = isStrictNum(options.targetScore) ? Number(options.targetScore) : (minScore + 0.8 * range);
  const now = options.now instanceof Date && Number.isFinite(options.now.getTime()) ? options.now : new Date();
  const nowMs = now.getTime();
  const today = getManausDayRange(now);
  const cutoff28Ms = getManausDayRange(addDaysNoon(now, -27)).start;

  const cats = safeArr(categories);
  if (cats.length === 0) {
    return {
      hasData: false,
      weeklyBudgetHours: 20,
      subjects: [],
      frontier: [],
      currentPortfolio: null,
      optimalPortfolio: null,
    };
  }

  // Weekly hours currently spent per category (average over last 28d) + latest study timestamp per category
  const findCategory = createCategoryLookup(cats);
  const logsByCategory = new Map();
  const minutesByCategory = new Map();
  const latestLogByCategory = new Map();
  let totalMins28 = 0;

  const records = reconcileStudyRecords(studyLogs, options.studySessions, getDateKey(now));
  for (const log of records) {
    const cat = findCategory(log);
    if (!cat || resolveCategoryWeight(cat) === 0) continue;
    const ms = toDateMs(log.date);
    if (!logsByCategory.has(cat)) logsByCategory.set(cat, []);
    logsByCategory.get(cat).push(log);
    latestLogByCategory.set(cat, Math.max(ms, latestLogByCategory.get(cat) || 0));
    if (ms < cutoff28Ms) continue;
    totalMins28 += log.minutes;
    minutesByCategory.set(cat, (minutesByCategory.get(cat) || 0) + log.minutes);
  }

  const inferredWeeklyBudget = totalMins28 > 60 ? clamp(Math.round((totalMins28 / 60) / 4), 6, 56) : 20;
  const weeklyBudgetHours = isStrictNum(options.weeklyBudgetHours)
    ? Math.max(0, Number(options.weeklyBudgetHours)) : inferredWeeklyBudget;

  const totalWeight = cats.reduce((acc, c) => acc + resolveCategoryWeight(c), 0);

  const subjects = cats.map((cat) => {
    const { maxScore: cMax, minScore: cMin } = resolveCategoryScoreDomain(cat, maxScore, minScore);
    const cRange = Math.max(1e-6, cMax - cMin);
    const weight = resolveCategoryWeight(cat);
    const normWeight = totalWeight > 0 ? weight / totalWeight : 0;

    // D7 FIX: ordenar cronologicamente antes de .slice(-5), filtrando datas futuras e 0s phantom bugs
    const hist = safeArr(cat?.simuladoStats?.history)
      .filter((h) => h && h.valid !== false && h.validated !== false && h.source !== 'manual-error-notebook')
      .map((h, idx) => {
        const ms = toDateMs(h.date || h.createdAt);
        const score = getSafeScore(h, cMax, cMin);
        return { h, ms, idx, score };
      })
      .filter((item) => {
        if (!Number.isFinite(item.score)) return false;
        if (Number.isFinite(item.ms) && item.ms >= today.end) return false;
        return !isPhantomZeroTimeAttempt(item.h, item.score);
      })
      .sort((a, b) => {
        const ta = Number.isFinite(a.ms) ? a.ms : -Infinity;
        const tb = Number.isFinite(b.ms) ? b.ms : -Infinity;
        return ta !== tb ? ta - tb : a.idx - b.idx;
      });

    const recentHist = hist.slice(-5).map((item) => item.score);
    const hasSimuladoHistory = recentHist.length > 0;
    const avgRaw = hasSimuladoHistory
      ? recentHist.reduce((a, b) => a + b, 0) / recentHist.length
      : (cMin + 0.55 * cRange);
    const currentPct = clamp(((avgRaw - cMin) / cRange) * 100, 0, 100);

    // Desvio padrão calculado sobre a MESMA janela de avgRaw (evita inflar volatilidade quando o aluno evolui)
    const sdRaw = recentHist.length >= 2
      ? Math.sqrt(recentHist.reduce((acc, v) => acc + Math.pow(v - avgRaw, 2), 0) / (recentHist.length - 1))
      : cRange * 0.1;
    const volPct = clamp((sdRaw / cRange) * 100, 3, 35);

    // Retention urgency (D7 FIX: considera também o estudo mais recente em studyLogs)
    const observedCategory = {
      ...cat,
      simuladoStats: { ...cat.simuladoStats, history: hist.map((item) => item.h) },
    };
    const empRet = estimateEmpiricalHalfLife(observedCategory, {
      minScore: cMin, maxScore: cMax, studyLogs: logsByCategory.get(cat) || [],
    });
    const latestFromLogs = latestLogByCategory.get(cat) || 0;
    const latestMs = Math.max(getLatestStudyMs(observedCategory, cat.tasks) || 0, latestFromLogs) || null;
    const daysSince = latestMs ? Math.max(0, (nowMs - latestMs) / MS_PER_DAY) : 14;
    const currentRetentionPct = retentionFromHalfLife(daysSince, empRet.effectiveHalfLife);

    // Cutoff risk boost when below minCutoff or global target
    const targetPct = ((targetScore - minScore) / range) * 100;
    const explicitCutoff = isStrictNum(cat.minCutoff) && Number(cat.minCutoff) > cMin
      ? ((Number(cat.minCutoff) - cMin) / cRange) * 100
      : targetPct;
    const cutoffDeficit = Math.max(0, explicitCutoff - currentPct);

    // Current weekly hours for this subject (sem fabricar horas falsas quando totalMins28 === 0)
    const catMins = minutesByCategory.get(cat) || 0;
    const currentHours = catMins / 60 / 4;

    // Learning responsiveness k_i (diminishing returns rate per hour/week)
    const k = clamp(0.14 + (100 - currentPct) / 400, 0.12, 0.35);
    const headroomPct = Math.min(100 - currentPct, Math.max(2, 98 - currentPct));

    return {
      id: cat.id ?? cat.name,
      name: cat.name,
      color: cat.color || '#6366f1',
      weight,
      normWeight,
      hasSimuladoHistory,
      currentPct: Number(currentPct.toFixed(1)),
      volPct: Number(volPct.toFixed(1)),
      currentRetentionPct,
      effectiveHalfLife: empRet.effectiveHalfLife,
      cutoffDeficit: Number(cutoffDeficit.toFixed(1)),
      currentHours,
      headroomPct,
      k,
    };
  });

  const activeSubjects = subjects.filter((s) => s.weight > 0);
  const hasEmpiricalData = totalMins28 > 0 || activeSubjects.some((s) => s.hasSimuladoHistory);
  if (activeSubjects.length === 0) {
    return {
      hasData: false,
      hasEmpiricalData: false,
      weeklyBudgetHours,
      subjects: subjects.map((s) => ({ ...s, currentHours: Number(s.currentHours.toFixed(1)), optimalHours: 0, deltaHours: Number((-s.currentHours).toFixed(1)) })),
      frontier: [],
      currentPortfolio: null,
      optimalPortfolio: null,
    };
  }

  // Funções exatas de ganho G_i(h) e risco R_i(h) (mesma equação na otimização e na avaliação
  // -> garante Fronteira Eficiente estritamente Pareto-monotônica e ponderada por normWeight!)
  const subjectGain = (s, h) => s.normWeight * s.headroomPct * (1 - Math.exp(-s.k * h));
  const subjectRisk = (s, h) => {
    const rawGain = s.headroomPct * (1 - Math.exp(-s.k * h));
    const postDeficit = Math.max(0, s.cutoffDeficit - rawGain);
    const retentionGap = Math.max(0, 80 - s.currentRetentionPct);
    return s.normWeight * (s.volPct * 0.6 + postDeficit * 0.8 + retentionGap * 0.25) * Math.exp(-0.08 * h);
  };

  // Optimize allocation in 0.5h greedy marginal-utility increments maximizing G(h) - lambda * R(h)
  const STEP_H = 0.5;
  const solveForRiskAversion = (lambdaRisk) => {
    const canSeedHalfHour = activeSubjects.length * STEP_H <= weeklyBudgetHours;
    const initH = canSeedHalfHour ? STEP_H : 0;
    const hoursMap = new Map(subjects.map((s) => [s.id, s.weight > 0 ? initH : 0]));
    const remainingBudget = Math.max(0, weeklyBudgetHours - activeSubjects.length * initH);
    const steps = Math.floor((remainingBudget + 1e-9) / STEP_H);

    const marginalValue = (s, h) => {
      const dGain = subjectGain(s, h + STEP_H) - subjectGain(s, h);
      const dRiskReduction = subjectRisk(s, h) - subjectRisk(s, h + STEP_H);
      return dGain + lambdaRisk * dRiskReduction;
    };

    for (let step = 0; step < steps; step++) {
      let bestSubj = null;
      let bestVal = -Infinity;
      for (const s of activeSubjects) {
        const curH = hoursMap.get(s.id) || 0;
        if (curH + STEP_H > weeklyBudgetHours * 0.45 && activeSubjects.length >= 3) continue;
        const val = marginalValue(s, curH);
        if (val > bestVal) {
          bestVal = val;
          bestSubj = s;
        }
      }
      if (!bestSubj) {
        // Fallback sem teto de 45% se o orçamento for muito pequeno em relação ao passo
        for (const s of activeSubjects) {
          const curH = hoursMap.get(s.id) || 0;
          const val = marginalValue(s, curH);
          if (val > bestVal) {
            bestVal = val;
            bestSubj = s;
          }
        }
      }
      if (!bestSubj) break;
      hoursMap.set(bestSubj.id, (hoursMap.get(bestSubj.id) || 0) + STEP_H);
    }

    let expectedGainPct = 0;
    let residualRisk = 0;
    activeSubjects.forEach((s) => {
      const h = hoursMap.get(s.id) || 0;
      expectedGainPct += subjectGain(s, h);
      residualRisk += subjectRisk(s, h);
    });

    return {
      hoursMap,
      expectedGainPct: Number(expectedGainPct.toFixed(2)),
      residualRisk: Number(residualRisk.toFixed(2)),
    };
  };

  // Build Efficient Frontier across risk-aversion lambdas
  const lambdas = [0.0, 0.25, 0.5, 0.9, 1.5, 2.4];
  const frontier = lambdas.map((lam, idx) => {
    const sol = solveForRiskAversion(lam);
    return {
      id: `f-${idx}`,
      label: idx === 0 ? 'Máx. Ganho' : idx === lambdas.length - 1 ? 'Mín. Risco' : `Equilíbrio ${idx}`,
      lambda: lam,
      expectedGainPct: sol.expectedGainPct,
      residualRisk: sol.residualRisk,
    };
  });

  // Recommended balanced optimum (lambda = 0.65)
  const balanced = solveForRiskAversion(0.65);

  // M7 FIX: avaliar o mix atual sob o MESMO orçamento weeklyBudgetHours da Fronteira Eficiente
  // quando há horas estudadas; se o aluno ainda não estudou (sumCurrentHours === 0), ganho atual = 0.
  const sumCurrentHours = subjects.reduce((acc, s) => acc + Math.max(0, s.currentHours), 0);
  const budgetScale = sumCurrentHours > 1e-6 ? (weeklyBudgetHours / sumCurrentHours) : 0;
  let currentGainPct = 0;
  let currentRisk = 0;
  activeSubjects.forEach((s) => {
    const h = sumCurrentHours > 1e-6
      ? Math.max(0, s.currentHours) * budgetScale
      : 0;
    currentGainPct += subjectGain(s, h);
    currentRisk += subjectRisk(s, h);
  });

  const enrichedSubjects = subjects
    .map((s) => {
      const optimalHours = Number((balanced.hoursMap.get(s.id) || 0).toFixed(1));
      const deltaHours = Number((optimalHours - s.currentHours).toFixed(1));
      return {
        ...s,
        currentHours: Number(s.currentHours.toFixed(1)),
        optimalHours,
        deltaHours,
      };
    })
    .sort((a, b) => b.optimalHours - a.optimalHours);

  return {
    hasData: true,
    hasEmpiricalData,
    weeklyBudgetHours,
    subjects: enrichedSubjects,
    frontier,
    currentPortfolio: {
      label: 'Sua Alocação Atual',
      expectedGainPct: Number(currentGainPct.toFixed(2)),
      residualRisk: Number(currentRisk.toFixed(2)),
      currentWeeklyHoursTotal: Number(sumCurrentHours.toFixed(1)),
      evaluatedWeeklyHours: sumCurrentHours > 1e-6 ? weeklyBudgetHours : 0,
    },
    optimalPortfolio: {
      label: 'Alocação Ótima Sugerida',
      expectedGainPct: balanced.expectedGainPct,
      residualRisk: balanced.residualRisk,
    },
  };
}

/**
 * Gera uma grade semanal ótima de blocos de 60 min pronta para a Agenda,
 * combinando Markowitz + Cronotipo (Heatmap Circadiano) + FSRS + Grafo + Interleaving.
 */
export function generateOptimalWeeklySchedule(
  categories = [],
  studyLogs = [],
  studySessions = [],
  simuladoRows = [],
  options = {}
) {
  const rawDailyHours = Array.isArray(options.dailyHours) && options.dailyHours.length >= 7
    ? options.dailyHours
    : [2, 3, 3, 3, 3, 3, 4]; // Dom..Sáb
  const dailyHours = rawDailyHours.slice(0, 7).map((h) => Math.min(8, Math.max(0, Math.round(Number(h) || 0))));
  const totalBudget = dailyHours.reduce((a, b) => a + b, 0);
  if (totalBudget <= 0 || !safeArr(categories).length) return { events: [], summary: null };

  const allocation = computeEfficientAllocation(categories, studyLogs, {
    ...options,
    studySessions,
    weeklyBudgetHours: totalBudget,
  });

  if (!allocation.hasData) return { events: [], summary: null };

  const findCategory = createCategoryLookup(categories);
  const enabled = item => resolveCategoryWeight(findCategory(item)) > 0;
  const circadian = buildCircadianHeatmapData(
    safeArr(studyLogs).filter(enabled), safeArr(studySessions).filter(enabled),
    safeArr(simuladoRows).filter(enabled), { ...options, categories }
  );
  const peakSlotHour = circadian.peakAccuracyCell
    ? circadian.peakAccuracyCell.slotIdx * 2
    : (circadian.peakStudyCell ? circadian.peakStudyCell.slotIdx * 2 : 9);
  const baseStartHour = clamp(peakSlotHour >= 6 && peakSlotHour <= 20 ? peakSlotHour : 9, 7, 19);

  // Build pool of 1-hour blocks prioritized by cutoff risk + FSRS urgency + Knowledge Graph blockers
  // Arredondamento por maiores restos (Hamilton) garantindo soma exata === totalBudget sem estouro
  const totalOptHours = allocation.subjects.reduce((acc, s) => acc + Math.max(0, Number(s.optimalHours) || 0), 0) || 1;
  const rawShares = allocation.subjects.filter(s => s.optimalHours > 0).map((subj) => {
    const exact = (Math.max(0, Number(subj.optimalHours) || 0) / totalOptHours) * totalBudget;
    return { subj, floor: Math.floor(exact), frac: exact - Math.floor(exact) };
  });
  let blocksLeft = Math.max(0, Math.round(totalBudget) - rawShares.reduce((acc, x) => acc + x.floor, 0));
  const byRemainder = [...rawShares].sort((a, b) =>
    b.frac - a.frac || b.subj.normWeight - a.subj.normWeight
  );
  for (let idx = 0; idx < byRemainder.length && blocksLeft > 0; idx++) {
    byRemainder[idx].floor += 1;
    blocksLeft -= 1;
  }

  const blockPool = [];
  rawShares.forEach(({ subj, floor: blockCount }) => {
    if (blockCount <= 0) return;
    const catObj = safeArr(categories).find((c) => (c.id ?? c.name) === subj.id);
    const graph = catObj ? buildKnowledgeGraphLayout(catObj, options) : null;
    const blockedNode = graph?.nodes?.find((n) => n.isBlocked);

    for (let i = 0; i < blockCount; i++) {
      let modeTag = 'Questões + Revisão';
      if (i === 0 && subj.currentRetentionPct < 70) modeTag = 'Revisão FSRS Urgente';
      else if (i === 0 && blockedNode) modeTag = `Desbloquear: ${blockedNode.blockedBy[0] || blockedNode.name}`;
      else if (subj.currentPct < 60) modeTag = 'Teoria + Base';

      blockPool.push({
        subjectId: subj.id,
        subject: subj.name,
        categoryId: catObj?.id ?? null,
        modeTag,
        // Usa normWeight * 100 (invariante à escala de pesos 1..10 vs 10..50 vs 0..1)
        priorityScore: subj.cutoffDeficit * 2 + (100 - subj.currentRetentionPct) + (subj.normWeight * 100) - i * 8,
      });
    }
  });

  blockPool.sort((a, b) => b.priorityScore - a.priorityScore);

  const now = options.now instanceof Date ? options.now : new Date();
  const todayKey = getDateKey(now) || new Date().toISOString().slice(0, 10);
  const startNoon = parseNoonLocal(todayKey) || now;

  const events = [];
  const usedIndices = new Set();

  for (let dayOffset = 0; dayOffset < 7; dayOffset++) {
    const d = new Date(startNoon.getTime() + dayOffset * MS_PER_DAY);
    const dateKey = getDateKey(d);
    const weekday = new Date(dateKey).getUTCDay();
    const hoursToday = Math.min(8, Math.max(0, Math.round(Number(dailyHours[weekday]) || 0)));
    let prevSubjectId = null;

    for (let slot = 0; slot < hoursToday; slot++) {
      // Interleaving: avoid picking the exact same subject consecutively if another exists
      let pickIdx = blockPool.findIndex((b, idx) => !usedIndices.has(idx) && b.subjectId !== prevSubjectId);
      if (pickIdx === -1) {
        pickIdx = blockPool.findIndex((_, idx) => !usedIndices.has(idx));
      }
      if (pickIdx === -1) break;
      usedIndices.add(pickIdx);
      const blk = blockPool[pickIdx];
      prevSubjectId = blk.subjectId;

      const effectiveStart = Math.max(6, Math.min(baseStartHour, 23 - hoursToday));
      const hourNum = Math.min(22, effectiveStart + slot);
      const timeStr = `${String(hourNum).padStart(2, '0')}:00`;

      events.push({
        id: generateId('agenda-auto'),
        date: dateKey,
        time: timeStr,
        title: `${blk.subject} — ${blk.modeTag}`,
        subject: blk.subject,
        categoryId: blk.categoryId,
        duration: 60,
        notes: 'Gerado automaticamente pelo Otimizador Adaptativo (Markowitz + Cronotipo + FSRS).',
        autoGenerated: true,
        createdAt: new Date().toISOString(),
      });
    }
  }

  return {
    events,
    summary: {
      totalBlocks: events.length,
      totalHours: events.length,
      peakStartHour: `${String(baseStartHour).padStart(2, '0')}:00`,
      chronotype: circadian.chronotype || 'Manhã (padrão)',
      expectedGainPct: allocation.optimalPortfolio?.expectedGainPct ?? 0,
    },
  };
}

/**
 * Rebalanceia automaticamente o restante da semana quando o aluno perdeu dias anteriores.
 * Identifica blocos planejados em dias anteriores desta semana que não tiveram estudo suficiente,
 * remove blocos auto-gerados futuros obsoletos e redistribui as horas restantes de hoje até domingo
 * preservando Markowitz + Cronotipo + FSRS + Interleaving.
 */
export function rebalanceRemainingWeekSchedule(
  existingEvents = [],
  categories = [],
  studyLogs = [],
  studySessions = [],
  simuladoRows = [],
  options = {}
) {
  const now = options.now instanceof Date ? options.now : new Date();
  const todayKey = getDateKey(now) || new Date().toISOString().slice(0, 10);
  const todayNoon = parseNoonLocal(todayKey) || now;
  const weekdayToday = new Date(todayKey).getUTCDay(); // 0=Dom..6=Sáb
  const mondayIndex = (weekdayToday + 6) % 7; // 0=Seg..6=Dom (padrão Seg→Dom do app)
  const dailyHours = options.dailyHours || [2, 3, 3, 3, 3, 3, 4];

  // Dias restantes incluindo hoje até domingo (Seg=7, ..., Sáb=2, Dom=1)
  const daysRemaining = Math.max(1, 7 - mondayIndex);
  const startOfWeekMs = todayNoon.getTime() - mondayIndex * MS_PER_DAY;

  const safeLogs = reconcileStudyRecords(studyLogs, studySessions, todayKey);
  const findCategory = createCategoryLookup(categories);
  const blockKey = (day, item) => {
    const cat = findCategory(item);
    if (resolveCategoryWeight(cat) === 0) return null;
    const id = cat?.id ?? item.categoryId ?? item.subjectId;
    return JSON.stringify([day, id != null ? 'id:' + id : 'name:' + subjectName(item)]);
  };
  const studyMinutes = new Map();
  safeLogs.forEach((l) => {
    const dk = getDateKey(l.date || l.createdAt);
    const key = blockKey(dk, l);
    if (key) studyMinutes.set(key, (studyMinutes.get(key) || 0) + l.minutes);
  });

  // Consome o estudo da mesma matéria e dia uma única vez antes de somar os minutos em falta.
  const deficitMinsByDay = new Map();
  const safeEvents = safeArr(existingEvents);
  safeEvents.forEach((ev) => {
    if (!ev || !ev.date || ev.date >= todayKey) return;
    const evMs = parseNoonLocal(ev.date)?.getTime();
    if (!Number.isFinite(evMs) || evMs < startOfWeekMs) return;
    const key = blockKey(ev.date, ev);
    if (!key) return;
    const available = studyMinutes.get(key) || 0;
    const rawDuration = Number(ev.duration);
    const duration = Number.isFinite(rawDuration) && rawDuration > 0 ? Math.max(15, rawDuration) : 60;
    const deficit = Math.max(0, duration - available);
    deficitMinsByDay.set(ev.date, (deficitMinsByDay.get(ev.date) || 0) + deficit);
    studyMinutes.set(key, Math.max(0, available - duration));
  });
  let missedBlocks = 0;
  deficitMinsByDay.forEach((deficitMins) => {
    if (deficitMins >= 30) {
      missedBlocks += Math.max(1, Math.round(deficitMins / 60));
    }
  });

  // Redistribui orçamento restante + compensação suave de até +1h/dia (máx 6h/dia)
  const remainingDaily = [0, 0, 0, 0, 0, 0, 0];
  let carry = missedBlocks;
  for (let offset = 0; offset < daysRemaining; offset++) {
    const wd = (weekdayToday + offset) % 7;
    const rawDaily = dailyHours[wd];
    const hasExplicitDaily = rawDaily !== null && rawDaily !== undefined && typeof rawDaily !== 'boolean' && String(rawDaily).trim() !== '' && Number.isFinite(Number(rawDaily));
    const baseH = hasExplicitDaily ? Math.max(0, Math.round(Number(rawDaily))) : 2;
    const extra = (baseH > 0 && carry > 0) ? Math.min(1, carry) : 0;
    carry = Math.max(0, carry - extra);
    remainingDaily[wd] = Math.min(6, baseH + extra);
  }

  const generated = generateOptimalWeeklySchedule(categories, studyLogs, studySessions, simuladoRows, {
    ...options,
    now: todayNoon,
    dailyHours: remainingDaily,
  });

  const endDateKey = getDateKey(new Date(todayNoon.getTime() + (daysRemaining - 1) * MS_PER_DAY));
  const newRemainingEvents = (generated.events || []).filter((e) => e.date >= todayKey && e.date <= endDateKey);

  // Preserva eventos manuais e eventos passados; substitui apenas autoGenerated futuros desta semana
  const preservedEvents = safeEvents.filter((ev) => {
    if (!ev) return false;
    if (!ev.autoGenerated) return true;
    return ev.date < todayKey || ev.date > endDateKey;
  });

  return {
    events: [...preservedEvents, ...newRemainingEvents],
    addedCount: newRemainingEvents.length,
    missedBlocksDetected: missedBlocks,
    daysRemaining,
    summary: generated.summary,
  };
}

export default {
  computeEfficientAllocation,
  generateOptimalWeeklySchedule,
  rebalanceRemainingWeekSchedule,
};
