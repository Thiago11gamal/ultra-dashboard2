import { kahanSum } from '../engine/math/kahan.js';
import { logBeta } from '../engine/math/gaussian.js';
import { getDateKey, normalizeDate } from './dateHelper.js';
import { getSafeScore } from './scoreHelper.js';
import { isSubjectMatch } from './normalization.js';
import { generateId } from './idGenerator.js';

const isStrictFiniteNum = (v) =>
  v !== null && v !== undefined && typeof v !== 'boolean' && String(v).trim() !== '' && Number.isFinite(Number(v));

const clamp01 = (v) => Math.max(0, Math.min(1, Number(v) || 0));

// [LOTE 5] PAV extraído para reuso com restrição de bloco mínimo
function pavBlocks(blocks) {
  let i = 0;
  let iterations = 0;
  const maxIterations = Math.max(100, blocks.length * 10); // ✅ FIX #3: Guard contra loop infinito

  while (i < blocks.length - 1 && iterations < maxIterations) {
    iterations++;
    if (blocks[i].mean <= blocks[i + 1].mean) { i++; continue; }
    const a = blocks[i], b = blocks[i + 1];
    // ✅ FIX #3: Check sumW > 0 para evitar divisão por zero
    const sumW = a.sumW + b.sumW;
    if (sumW <= 0) { i++; continue; }
    const merged = { minX: a.minX, maxX: b.maxX, sumWY: a.sumWY + b.sumWY, sumW: sumW, mean: 0 };
    merged.mean = merged.sumWY / sumW;
    blocks.splice(i, 2, merged);
    if (i > 0) i--;
  }

  if (iterations >= maxIterations) {
    console.warn('[calibration] pavBlocks atingiu limite de iterações, possível convergência lenta');

    blocks.sort((a, b) => Number(a.minX ?? a.x ?? 0) - Number(b.minX ?? b.x ?? 0));

    for (let j = 1; j < blocks.length; j++) {
      const prevMean = Number(blocks[j - 1]?.mean ?? blocks[j - 1]?.y ?? 0);
      const currMean = Number(blocks[j]?.mean ?? blocks[j]?.y ?? 0);

      if (currMean < prevMean) {
        if ('mean' in blocks[j] || blocks[j].mean !== undefined) blocks[j].mean = prevMean;
        if ('y' in blocks[j] || blocks[j].y !== undefined) blocks[j].y = prevMean;
        blocks[j].forcedMonotonic = true;
      }
    }
  }
  return blocks;
}

export function computeBrierScore(probability01, observedBinary) {
  const rawP = Number(probability01);
  if (!Number.isFinite(rawP)) return null;
  const p = Math.max(0, Math.min(1, rawP));
  const y = observedBinary === true || observedBinary === 1 || observedBinary === '1' || observedBinary === 'true' ? 1 : 0;
  return (p - y) ** 2;
}

export function computeLogLoss(probability01, observedBinary) {
  const epsilon = 1e-15;
  const rawP = Number(probability01);
  const safeP = Number.isFinite(rawP) ? rawP : 0.5;
  const p = Math.max(epsilon, Math.min(1 - epsilon, safeP));
  const y = observedBinary === true || observedBinary === 1 || observedBinary === '1' || observedBinary === 'true' ? 1 : 0;
  return -(y * Math.log(p) + (1 - y) * Math.log(1 - p));
}

export function summarizeCalibration(scores = [], options = {}) {
  const maxPenalty = Math.max(0, Math.min(1, isStrictFiniteNum(options.maxPenalty) ? Number(options.maxPenalty) : 0.25));
  const baseline = Number.isFinite(options.baseline) ? options.baseline : 0.18;
  if (!Array.isArray(scores) || scores.length === 0) {
    return { avgBrier: null, calibrationPenalty: 0, sampleSize: 0 };
  }
  const finiteScores = scores.filter(isStrictFiniteNum).map(v => Number(v));
  if (finiteScores.length === 0) return { avgBrier: null, calibrationPenalty: 0, sampleSize: 0 };
  // Sem trimming simétrico: Brier é assimétrico à direita e o trim ocultaria os piores erros
  const avgBrier = kahanSum(finiteScores) / finiteScores.length;
  const calibrationPenalty = Math.min(maxPenalty, Math.max(0, avgBrier - baseline));
  return { avgBrier, calibrationPenalty, sampleSize: finiteScores.length };
}

export function computeCalibrationDiagnostics(pairs = [], options = {}) {
  // ✅ FIX (BUG-CAL-6): retornar null para ece/mce quando não há dados,
  // em vez de 0 que sinaliza falsamente "calibração perfeita"
  if (!Array.isArray(pairs) || pairs.length === 0) return { ece: null, mce: null, reliability: [], brierDecomposition: null };
  const cleanPairs = pairs
    .filter((p) => p && isStrictFiniteNum(p.probability) && (typeof p.observed === 'boolean' || isStrictFiniteNum(p.observed)))
    .map((p) => ({
      probability: Math.max(0, Math.min(1, Number(p.probability))),
      observed: Math.max(0, Math.min(1, typeof p.observed === 'boolean' ? (p.observed ? 1 : 0) : Number(p.observed)))
    }))
    .filter((p) => Number.isFinite(p.probability) && Number.isFinite(p.observed));
  if (cleanPairs.length === 0) return { ece: null, mce: null, reliability: [], brierDecomposition: null };

  // Regra de Sturges adaptada quando bins não for especificado explicitamente
  const bins = options.bins != null
    ? Math.max(2, Number(options.bins))
    : Math.max(3, Math.min(12, Math.round(Math.log2(cleanPairs.length) + 1)));

  const sorted = [...cleanPairs].sort((a, b) => a.probability - b.probability);
  let ece = 0;
  let mce = 0;
  const reliability = [];
  const overallObserved = kahanSum(cleanPairs.map(p => p.observed)) / cleanPairs.length;
  let relTerm = 0;
  let resTerm = 0;
  // [LOTE 5] ECE equal-frequency quando n < 20 ou n >= 100; equal-width para n intermediário
  const strategy = options.binStrategy || 'auto';
  const useQuantile = strategy === 'quantile' || (strategy === 'auto' && (cleanPairs.length < 20 || cleanPairs.length >= 100));

  let edges = [];
  if (!useQuantile) {
    for (let i = 0; i <= bins; i++) {
      if (i === 0) edges.push(-0.01);
      else if (i === bins) edges.push(1.01);
      else edges.push(i / bins);
    }
  } else {
    // Usar quantis reais com interpolação e garantir bins não-vazios
    const quantile = (arr, q) => {
      const pos = (arr.length - 1) * q;
      const lo = Math.floor(pos), hi = Math.ceil(pos);
      if (lo === hi) return arr[lo];
      return arr[lo] * (hi - pos) + arr[hi] * (pos - lo);
    };
    const probs = sorted.map(p => p.probability);
    const interiorEdges = [];
    for (let i = 1; i < bins; i++) {
      interiorEdges.push(quantile(probs, i / bins));
    }
    // Remover edges duplicados em vez de adicionar epsilon
    const uniqueInterior = [...new Set(interiorEdges.map(e => Number(e.toFixed(6))))].sort((a, b) => a - b);
    edges = [-0.01, ...uniqueInterior, 1.01];
  }

  for (let i = 0; i < edges.length - 1; i++) {
    const binMin = edges[i];
    const binMax = edges[i + 1];
    const slice = sorted.filter(p => p.probability >= binMin && p.probability < binMax);
    if (slice.length === 0) continue;
    const meanPred = kahanSum(slice.map(p => p.probability)) / slice.length;
    const observedRate = kahanSum(slice.map(p => p.observed)) / slice.length;
    const gap = Math.abs(meanPred - observedRate);
    const weight = slice.length / cleanPairs.length;
    ece += weight * gap;
    mce = Math.max(mce, gap);
    relTerm += weight * ((meanPred - observedRate) ** 2);
    resTerm += weight * ((observedRate - overallObserved) ** 2);
    reliability.push({ bin: i + 1, binMin, binMax, count: slice.length, meanPred, observedRate, gap });
  }
  const uncertainty = overallObserved * (1 - overallObserved);
  return {
    ece: reliability.length > 0 ? ece : null,
    mce: reliability.length > 0 ? mce : null,
    reliability,
    brierDecomposition: { reliability: relTerm, resolution: resTerm, uncertainty }
  };
}

export function shrinkProbabilityToNeutral(probabilityPct, penalty, neutralPct = 50, maxAppliedPenalty = 0.5) {
  const rawP = probabilityPct;
  const neutral = Number.isFinite(Number(neutralPct)) ? Math.max(0, Math.min(100, Number(neutralPct))) : 50;
  const p = Number.isFinite(Number(rawP))
    ? Math.max(0, Math.min(100, Number(rawP)))
    : neutral;
  const limit = Math.max(0, Math.min(1, Number.isFinite(Number(maxAppliedPenalty)) ? Number(maxAppliedPenalty) : 0.5));
  const k = Math.max(0, Math.min(limit, Number.isFinite(Number(penalty)) ? Number(penalty) : 0));
  return p * (1 - k) + neutral * k;
}

export function shrinkProbabilityLogistic(probabilityPct, penalty, neutralPct = 50, maxPenalty = 0.5) {
  const p = clamp01(Number(probabilityPct) / 100);
  const neutral = clamp01(Number(neutralPct) / 100);
  const limit = Math.max(0, Math.min(1, Number.isFinite(Number(maxPenalty)) ? Number(maxPenalty) : 0.5));
  const k = Math.min(limit, Math.max(0, Number(penalty) || 0));

  // Transformar para log-odds, encolher, transformar de volta (preserva caudas)
  const logitP = Math.log(Math.max(1e-6, p) / Math.max(1e-6, 1 - p));
  const logitNeutral = Math.log(Math.max(1e-6, neutral) / Math.max(1e-6, 1 - neutral));
  const shrunkLogit = logitP * (1 - k) + logitNeutral * k;
  const shrunkP = 1 / (1 + Math.exp(-shrunkLogit));

  return shrunkP * 100;
}

// FIX: sem storeUpdateFn — retorna evento validado (loop de aprendizagem)
export function recordPredictionEvent(prediction = {}) {
  const prob = clamp01(prediction.probability);
  const event = {
    id: prediction.id || generateId('calib'),
    timestamp: Number.isFinite(Number(prediction.timestamp)) ? Number(prediction.timestamp) : Date.now(),
    probability: prob,
    probabilityRaw: Number.isFinite(Number(prediction.probabilityRaw)) ? clamp01(prediction.probabilityRaw) : prob,
    observed: prediction.observed != null ? (prediction.observed ? 1 : 0) : null,
    targetScore: Number.isFinite(Number(prediction.targetScore)) ? Number(prediction.targetScore) : null,
    sims: Number(prediction.sims) || 5000,
    category: prediction.category || 'global',
    effectiveN: Number.isFinite(Number(prediction.effectiveN)) ? Number(prediction.effectiveN) : null
  };
  if (prediction.minBackfillDays !== undefined && prediction.minBackfillDays !== null && Number.isFinite(Number(prediction.minBackfillDays))) {
    event.minBackfillDays = Math.max(0, Number(prediction.minBackfillDays));
  }
  if (prediction.maxBackfillDays !== undefined && prediction.maxBackfillDays !== null && Number.isFinite(Number(prediction.maxBackfillDays))) {
    event.maxBackfillDays = Math.max(0, Number(prediction.maxBackfillDays));
  }
  if (prediction.stepTargetScore !== undefined && prediction.stepTargetScore !== null && Number.isFinite(Number(prediction.stepTargetScore))) {
    event.stepTargetScore = Number(prediction.stepTargetScore);
  }
  return event;
}

export function computeCalibrationSummary(events = [], options = {}) {
  const filterCat = options?.category != null ? String(options.category).toLowerCase() : null;
  const clean = (events || [])
    .filter(e => {
      if (!Number.isFinite(e?.probability) || !(e?.observed === 0 || e?.observed === 1)) return false;
      if (filterCat && String(e?.category || 'global').toLowerCase() !== filterCat) return false;
      return true;
    })
    .slice()
    .sort((a, b) => (Number(a?.timestamp) || 0) - (Number(b?.timestamp) || 0));
  if (clean.length < 3) {
    return { n: clean.length, ece: null, avgBrier: null, reliability: [], trend: 'insufficient_data' };
  }
  const diag = computeCalibrationDiagnostics(clean.map(e => ({ probability: e.probability, observed: e.observed })), { bins: options.bins || 6 });
  const briers = clean.map(e => computeBrierScore(e.probability, e.observed));
  const avgBrier = kahanSum(briers) / briers.length;
  const mid = Math.floor(clean.length / 2);
  const firstHalf = briers.slice(0, mid);
  const secondHalf = briers.slice(mid);
  const firstAvg = firstHalf.length ? kahanSum(firstHalf) / firstHalf.length : avgBrier;
  const secondAvg = secondHalf.length ? kahanSum(secondHalf) / secondHalf.length : avgBrier;
  const trend = secondAvg < firstAvg * 0.92 ? 'improving' : (secondAvg > firstAvg * 1.08 ? 'degrading' : 'stable');
  return {
    n: clean.length, ece: diag.ece, mce: diag.mce,
    avgBrier: Number(avgBrier.toFixed(4)),
    reliability: diag.reliability, trend, brierDecomposition: diag.brierDecomposition
  };
}

export function backfillObservedFromSimulados(calibrationEvents = [], simuladoRows = [], categories = [], maxScore = 100, minScore = 0) {
  if (!Array.isArray(calibrationEvents)) return [];
  if (!Array.isArray(simuladoRows) || simuladoRows.length === 0) return calibrationEvents;
  const timed = simuladoRows
    .map(row => {
      if (!row || row.valid === false || row.validated === false || row.source === 'manual-error-notebook') return null;
      // Priorizar createdAt se disponível para timestamp exato; fallback para date
      const parsed = normalizeDate(row?.createdAt || row?.timestamp || row?.date);
      return { row, ts: parsed ? parsed.getTime() : NaN };
    })
    .filter(x => x && Number.isFinite(x.ts))
    .sort((a, b) => a.ts - b.ts);
  if (timed.length === 0) return calibrationEvents;
  return calibrationEvents.map(ev => {
    if (!ev || ev.observed != null || !ev.category) return ev;
    if (ev.targetScore == null || !Number.isFinite(Number(ev.timestamp))) return ev;
    const minHorizonMs = isStrictFiniteNum(ev.minBackfillDays)
      ? Number(ev.minBackfillDays) * 86400000
      : 0;
    const target = isStrictFiniteNum(ev.stepTargetScore)
      ? Number(ev.stepTargetScore)
      : (isStrictFiniteNum(ev.targetScore) ? Number(ev.targetScore) : 70);
    // ✅ LOTE-03 FIX (C6): eventos com category 'global' NUNCA casavam porque
    // simuladoRows são registros POR MATÉRIA — o loop de aprendizagem global
    // estava morto (observed ficava null para sempre).
    let score = null;
    let observedAt = null;
    if (String(ev.category).toLowerCase() === 'global') {
      // FIX-I05: agregar eventos do mesmo ciclo/fim-de-semana sem cruzar meses futuros.
      const horizonUpperMs = Number.isFinite(Number(ev.maxBackfillDays))
        ? Number(ev.maxBackfillDays) * 86400000
        : (3 * 86400000);
      const candidates = timed.filter(x => x.ts >= Number(ev.timestamp) + minHorizonMs);
      if (candidates.length > 0) {
        const windowEndTs = candidates[0].ts + horizonUpperMs;
        const boundedCandidates = candidates.filter(x => x.ts <= windowEndTs);
        // Coletar dias distintos dentro da janela do primeiro simulado encontrado
        const dayKeys = [...new Set(boundedCandidates.map(x => getDateKey(x.row.date || x.row.createdAt)).filter(Boolean))];
        if (dayKeys.length === 0) return { ...ev, backfilled: false };
        const allDays = boundedCandidates.filter(x => {
          const key = getDateKey(x.row.date || x.row.createdAt);
          return key !== null && dayKeys.includes(key);
        });
        const safeGlobalMin = Number.isFinite(Number(minScore)) ? Number(minScore) : 0;
        const safeGlobalMax = Number.isFinite(Number(maxScore)) && Number(maxScore) > safeGlobalMin ? Number(maxScore) : Math.max(safeGlobalMin + 1, 100);
        const globalRange = Math.max(1e-9, safeGlobalMax - safeGlobalMin);

        let sumScore = 0;
        let sumWeight = 0;
        allDays.forEach(x => {
          const rowSubj = x.row.subject || x.row.categoryName || x.row.materia || x.row.disciplina;
          const catMeta = Array.isArray(categories) && rowSubj
            ? categories.find(c => isSubjectMatch(rowSubj, c?.name || c?.id || c?.subject || c?.categoryName))
            : null;
          const catMin = catMeta?.minScore != null && Number.isFinite(Number(catMeta.minScore)) ? Number(catMeta.minScore) : safeGlobalMin;
          const catMax = catMeta?.maxScore != null && Number.isFinite(Number(catMeta.maxScore)) && Number(catMeta.maxScore) > catMin ? Number(catMeta.maxScore) : safeGlobalMax;
          const rawScore = getSafeScore(x.row, catMax, catMin);
          if (!Number.isFinite(rawScore)) return;
          const catRange = Math.max(1e-9, catMax - catMin);
          const s = (catMin === safeGlobalMin && catMax === safeGlobalMax)
            ? rawScore
            : safeGlobalMin + Math.max(0, Math.min(1, (rawScore - catMin) / catRange)) * globalRange;
          const w = Math.max(1, Number(x.row.total ?? x.row.questoes ?? x.row.totalQuestoes) || 1);
          sumScore += s * w;
          sumWeight += w;
        });
        if (sumWeight > 0) {
          score = sumScore / sumWeight;
          observedAt = candidates[0].ts;
        }
      }
    } else {
      const hit = timed.find(x =>
        x.ts >= Number(ev.timestamp) + minHorizonMs &&
        isSubjectMatch(ev.category, x.row.subject || x.row.categoryName || x.row.materia || x.row.disciplina)
      );
      if (hit) {
        const catMeta = Array.isArray(categories)
          ? categories.find(c => isSubjectMatch(ev.category, c?.name || c?.id || c?.subject || c?.categoryName))
          : null;
        const hasCatMax = catMeta?.maxScore !== null && catMeta?.maxScore !== undefined && typeof catMeta?.maxScore !== 'boolean' && String(catMeta?.maxScore).trim() !== '' && Number.isFinite(Number(catMeta?.maxScore));
        const hasCatMin = catMeta?.minScore !== null && catMeta?.minScore !== undefined && typeof catMeta?.minScore !== 'boolean' && String(catMeta?.minScore).trim() !== '' && Number.isFinite(Number(catMeta?.minScore));
        const catMin = hasCatMin ? Number(catMeta.minScore) : minScore;
        const catMax = hasCatMax && Number(catMeta.maxScore) > catMin ? Number(catMeta.maxScore) : maxScore;
        score = getSafeScore(hit.row, catMax, catMin);
        observedAt = hit.ts;
      }
    }
    if (score === null || !Number.isFinite(score)) return { ...ev, backfilled: false };
    return { ...ev, observed: score >= target ? 1 : 0, observedScore: score, backfilled: true, observedAt };
  });
}

// FIX F1: baseline posterior que aprende (fallback avgBrier + pesos corretos)
export function computeRollingCalibrationParams(history = [], cfg = {}) {
  const safeHistory = Array.isArray(history) ? history : [];
  const windowDays = Number(cfg.windowDays) || 60;
  const cutoff = Date.now() - windowDays * 86400000;
  const maxSamples = Number(cfg.maxSamples) || 20;

  const isSignalEvent = (h) => {
    if (!h || !isStrictFiniteNum(h?.timestamp)) return false;
    const hasObserved = isStrictFiniteNum(h.probability) && (h.observed === 0 || h.observed === 1);
    const hasBrier = isStrictFiniteNum(h.avgBrier);
    return hasObserved || hasBrier;
  };

  const recent = safeHistory
    .filter(h => isSignalEvent(h) && Number(h.timestamp) >= cutoff)
    .sort((a, b) => Number(a.timestamp) - Number(b.timestamp))
    .slice(-maxSamples);

  const minSamples = Number(cfg.minSamples) || 4;
  if (recent.length < minSamples) {
    return { baseline: cfg.baseline ?? 0.2, maxPenalty: cfg.maxPenalty ?? 0.3, confidenceFactor: 0 };
  }
  const now = Date.now();
  const LAMBDA = Math.log(2) / (14 * 86400000);
  let sw = 0, swb = 0;
  for (const h of recent) {
    let b = null;
    if (isStrictFiniteNum(h.probability) && (h.observed === 0 || h.observed === 1)) {
      const rawP = Number(h.probability);
      // FIX-I06: auto-detecção de escala + flag explícita.
      // Se rawP > 1, é escala percentual (0-100). Se cfg.scale='pct', força divisão.
      // Se cfg.scale='ratio', força uso direto. Sem flag, auto-detecta.
      let p;
      if (cfg.scale === 'pct') {
        p = rawP / 100;
      } else if (cfg.scale === 'ratio') {
        p = rawP;
      } else {
        p = rawP > 1 ? rawP / 100 : rawP;
      }
      p = Math.max(0, Math.min(1, p));
      b = (p - h.observed) ** 2;
    } else if (isStrictFiniteNum(h.avgBrier)) {
      b = Number(h.avgBrier);
    }
    if (b === null) continue;
    const w = Math.exp(-LAMBDA * Math.max(0, now - Number(h.timestamp)));
    swb += b * w; sw += w;
  }
  if (sw <= 1e-9) return { baseline: cfg.baseline ?? 0.2, maxPenalty: cfg.maxPenalty ?? 0.3, confidenceFactor: 0 };
  const kappa = Number(cfg.priorStrength) || 6;
  const mu0 = Number(cfg.baseline) || 0.2;
  const baseline = (swb + kappa * mu0) / (sw + kappa);
  const avgBrier = swb / sw;
  const confidenceFactor = Math.min(1, recent.length / (Number(cfg.targetSamples) || 12));
  const maxPenalty = (avgBrier > 0.25 ? 0.35 : 0.25) * confidenceFactor
    + (cfg.maxPenalty ?? 0.3) * (1 - confidenceFactor);
  return { baseline, maxPenalty, confidenceFactor, avgBrier };
}

export const CRITICAL_BRIER_THRESHOLD = 0.28;
export const HIGH_PENALTY_THRESHOLD = 0.20;
export const MIN_PENALTY_DISPLAY = 0.05;
export const ALERT_COOLDOWN_MS = 1000 * 60 * 60 * 12;

// [LOTE 5] PAV com bloco mínimo anti-escada
export function fitIsotonicCalibration(pairs = [], options = {}) {
  const clean = (pairs || [])
    .filter(p => p && isStrictFiniteNum(p.probability) && (typeof p.observed === 'boolean' || isStrictFiniteNum(p.observed)))
    .map(p => ({ x: clamp01(Number(p.probability)), y: clamp01(typeof p.observed === 'boolean' ? (p.observed ? 1 : 0) : Number(p.observed)) }))
    .sort((a, b) => (a.x - b.x) || (b.y - a.y));
  if (clean.length === 0) return [];
  // Pré-agregar empates exatos em x para que o PAVA seja invariante à ordem de entrada
  const tiedBlocks = [];
  for (const pt of clean) {
    const prev = tiedBlocks[tiedBlocks.length - 1];
    if (prev && Math.abs(prev.minX - pt.x) <= 1e-12) {
      prev.sumWY += pt.y;
      prev.sumW += 1;
      prev.mean = prev.sumWY / prev.sumW;
    } else {
      tiedBlocks.push({ minX: pt.x, maxX: pt.x, sumWY: pt.y, sumW: 1, mean: pt.y });
    }
  }
  let blocks = pavBlocks(tiedBlocks);
  const minBlock = Math.max(2, Math.floor(clean.length / (Number(options.maxBlocks) || 6)));
  let guard = 0;
  // ✅ FIX #6: Guard++ ANTES da condição para evitar iterações extras
  while (++guard <= 24 && blocks.length > 1 && blocks.some(b => b.sumW < minBlock)) {
    const idx = blocks.findIndex(b => b.sumW < minBlock);
    const left = blocks[idx - 1];
    const right = blocks[idx + 1];
    const useLeft = left && (!right || Math.abs(left.mean - blocks[idx].mean) <= Math.abs(right.mean - blocks[idx].mean));
    const j = useLeft ? idx - 1 : idx + 1;
    const a = blocks[Math.min(idx, j)];
    const b = blocks[Math.max(idx, j)];
    blocks.splice(Math.min(idx, j), 2, {
      minX: a.minX, maxX: b.maxX,
      sumWY: a.sumWY + b.sumWY, sumW: a.sumW + b.sumW,
      mean: (a.sumWY + b.sumWY) / (a.sumW + b.sumW)
    });
    blocks = pavBlocks(blocks);
  }
  return blocks.map(b => ({ minX: b.minX, maxX: b.maxX, value: b.mean }));
}

// Interpolação linear entre blocos (monotônica)
export function predictIsotonicProbability(probability01, model = []) {
  const p = clamp01(probability01);
  if (!Array.isArray(model) || model.length === 0) return p;
  if (p <= model[0].minX) return clamp01(model[0].value);
  const last = model[model.length - 1];
  if (p >= last.maxX) return clamp01(last.value);
  for (let i = 0; i < model.length; i++) {
    const b = model[i];
    if (p >= b.minX && p <= b.maxX) return clamp01(b.value);
    if (p > b.maxX && i + 1 < model.length && p < model[i + 1].minX) {
      const t = (p - b.maxX) / Math.max(1e-9, model[i + 1].minX - b.maxX);
      return clamp01(b.value * (1 - t) + model[i + 1].value * t);
    }
  }
  return clamp01(last.value);
}

/**
 * Bayesian Binning into Quantiles (BBQ - Naeini, Cooper & Hauskrecht 2015).
 * Realiza Bayesian Model Averaging sobre múltiplas partições por quantis,
 * ponderadas pela verossimilhança marginal Beta-Binomial e blindadas contra
 * empates nas fronteiras de probabilidade.
 */
export function calibrateWithBBQ(probability01, pairs = [], options = {}) {
  const p = clamp01(probability01);
  const clean = (pairs || [])
    .filter(x => x && isStrictFiniteNum(x.probability) && (typeof x.observed === 'boolean' || isStrictFiniteNum(x.observed)))
    .map(x => ({
      probability: clamp01(Number(x.probability)),
      observed: clamp01(typeof x.observed === 'boolean' ? (x.observed ? 1 : 0) : Number(x.observed))
    }));
  if (clean.length < 4) return p;
  const sorted = [...clean].sort((a, b) => a.probability - b.probability);
  const alpha0 = Math.max(0.1, Number(options.alpha0) || 0.5);
  const beta0 = Math.max(0.1, Number(options.beta0) || 0.5);
  const priorLogBeta = logBeta(alpha0, beta0);

  const explicitBins = Number(options.bins);
  const schemeCounts = Number.isFinite(explicitBins) && explicitBins >= 2
    ? [Math.max(2, Math.min(10, Math.round(explicitBins)))]
    : (() => {
      const maxBins = Math.min(8, Math.max(2, Math.floor(sorted.length / 2)));
      const list = [];
      for (let b = 2; b <= maxBins; b++) list.push(b);
      return list;
    })();

  const seenEdgeSignatures = new Set();
  const models = [];

  for (const bins of schemeCounts) {
    const rawCuts = [];
    for (let i = 1; i < bins; i++) {
      const idx = Math.min(sorted.length - 1, Math.max(0, Math.floor((i * sorted.length) / bins)));
      rawCuts.push(Number(sorted[idx].probability.toFixed(8)));
    }
    const uniqueCuts = [...new Set(rawCuts)].sort((a, b) => a - b);
    const edges = [-0.01, ...uniqueCuts, 1.01];
    const sig = edges.join('|');
    if (seenEdgeSignatures.has(sig)) continue;
    seenEdgeSignatures.add(sig);

    let logMarginal = 0;
    let predForScheme = p;
    let matchedBin = false;

    for (let i = 0; i < edges.length - 1; i++) {
      const lo = edges[i];
      const hi = edges[i + 1];
      const isLastBin = i === edges.length - 2;
      const slice = sorted.filter(x => x.probability >= lo && (isLastBin ? x.probability <= hi : x.probability < hi));
      if (slice.length === 0) continue;

      const succ = Math.max(0, Math.min(slice.length, kahanSum(slice.map(x => x.observed))));
      const fail = Math.max(0, slice.length - succ);
      logMarginal += logBeta(succ + alpha0, fail + beta0) - priorLogBeta;

      if (!matchedBin && p >= lo && (isLastBin ? p <= hi : p < hi)) {
        predForScheme = (succ + alpha0) / (slice.length + alpha0 + beta0);
        matchedBin = true;
      }
    }

    if (matchedBin && Number.isFinite(logMarginal)) {
      models.push({ logMarginal, prediction: clamp01(predForScheme) });
    }
  }

  if (models.length === 0) return p;
  if (models.length === 1) return models[0].prediction;

  const maxLog = Math.max(...models.map(m => m.logMarginal));
  const rawWeights = models.map(m => Math.exp(m.logMarginal - maxLog));
  const weightSum = kahanSum(rawWeights) || 1;
  let blended = 0;
  for (let i = 0; i < models.length; i++) {
    blended += (rawWeights[i] / weightSum) * models[i].prediction;
  }
  return clamp01(blended);
}

// FIX F4: conformal real (resíduos) + teto 0.35 + piso = ruído amostral
export function conformalizedCalibrationInterval(probability01, pairs = [], alpha = 0.1, options = {}) {
  const p = clamp01(probability01);
  const clean = (pairs || [])
    .filter(x => x && isStrictFiniteNum(x.probability) && (typeof x.observed === 'boolean' || isStrictFiniteNum(x.observed)))
    .map(x => ({
      probability: clamp01(Number(x.probability)),
      observed: clamp01(typeof x.observed === 'boolean' ? (x.observed ? 1 : 0) : Number(x.observed))
    }));
  if (clean.length < 8) {
    let low = p - 0.15;
    let high = p + 0.15;
    if (high > 1) { low -= (high - 1); high = 1; }
    if (low < 0) { high += (0 - low); low = 0; }
    return { low: Math.max(0, low), high: Math.min(1, high), qHat: 0.15 };
  }
  const n = clean.length;
  const residuals = clean.map(x => {
    const rawResidual = Math.abs(x.probability - x.observed);
    const bernoulliStd = Math.sqrt(x.probability * (1 - x.probability));
    // Isola o erro de calibração excedente
    return Math.max(0, rawResidual - 0.5 * bernoulliStd);
  }).sort((a, b) => a - b);
  // ✅ FIX: Quantil conformal de cobertura finita correta ceil((n + 1)(1 - alpha)) / n
  const conformalLevel = Math.min(1, Math.ceil((n + 1) * (1 - alpha)) / n);
  const idx = Math.max(0, Math.min(n - 1, Math.ceil(conformalLevel * n) - 1));
  const qConformal = residuals[idx];
  const smoothedP = (p * n + 0.5) / (n + 1);
  const standardError = Math.sqrt((smoothedP * (1 - smoothedP)) / n);
  const zScore = alpha <= 0.05 ? 1.96 : (alpha <= 0.1 ? 1.645 : 1.28);
  // FIX-M02: teto adaptativo (diminui com n).
  // Antes, teto fixo de 0.35 podia ser muito largo para n grande
  // ou muito estreito para n pequeno com alta variabilidade.
  const adaptiveMaxQ = Math.min(0.5, 1.5 / Math.sqrt(n));
  const maxQ = Number.isFinite(options?.maxQ) ? Number(options.maxQ) : adaptiveMaxQ;
  const qHat = Math.min(maxQ, Math.max(qConformal, standardError * zScore));
  let low = p - qHat;
  let high = p + qHat;
  if (high > 1) { low -= (high - 1); high = 1; }
  if (low < 0) { high += (0 - low); low = 0; }
  // Include the observed success rate of comparable forecasts when calibration is biased.
  const bin = value => Math.min(9, Math.floor(value * 10));
  const local = clean.filter(pair => bin(pair.probability) === bin(p));
  if (local.length >= 8 && !Number.isFinite(options?.maxQ)) {
    const count = local.length;
    const rate = kahanSum(local.map(pair => pair.observed)) / count;
    const z2 = zScore ** 2;
    const center = (rate + z2 / (2 * count)) / (1 + z2 / count);
    const margin = zScore * Math.sqrt(rate * (1 - rate) / count + z2 / (4 * count ** 2)) / (1 + z2 / count);
    low = Math.min(low, center - margin);
    high = Math.max(high, center + margin);
  }
  low = Math.max(0, low);
  high = Math.min(1, high);
  return { low, high, qHat: Number.isFinite(options?.maxQ) ? qHat : Math.max(qHat, p - low, high - p) };
}

// FIX F3: Akaike weights + complexidade + shrink p/ uniforme
export function computeStackingWeights(candidateProbs = [], observed = [], complexityParams = [0, 4, 6]) {
  const k = Array.isArray(candidateProbs) ? candidateProbs.length : 0;
  if (k === 0) return [];
  const n = Array.isArray(observed) ? observed.length : 0;
  if (n === 0) return new Array(k).fill(1 / k);
  const logLoss = candidateProbs.map(series => {
    if (!Array.isArray(series) || series.length !== n) return 1e6;
    let acc = 0;
    for (let i = 0; i < n; i++) acc += computeLogLoss(series[i], observed[i]);
    return acc / n;
  });
  const aic = logLoss.map((lossValue, m) => {
    const loss = Number.isFinite(lossValue) ? lossValue : 1e6;
    const lossSum = loss * n;
    const kParam = Number(complexityParams?.[m]) || 0;
    const base = 2 * lossSum + 2 * kParam;
    const effectiveDenom = Math.max(1, n - kParam - 1);
    const aicc = base + ((2 * kParam * (kParam + 1)) / effectiveDenom);
    return Number.isFinite(aicc) ? aicc : base;
  });
  const minAic = Math.min(...aic);
  const raw = aic.map(a => Math.exp(-0.5 * (a - minAic)));
  const z = kahanSum(raw) || 1;
  const maxLoss = Math.max(...logLoss);
  const isSeverePenalty = maxLoss > 2.0;
  // FIX-C06: regularização proporcional (antes: n=3 → lambda=0.158, 84% uniforme).
  // Agora: n=3 → reg=7.5 → lambda=0.286; n=5 → reg=4.5 → lambda=0.526.
  const regularization = isSeverePenalty ? 0.2 : Math.max(2, 12 - n * 1.5);
  const lambda = Math.min(1, Math.max(0, n / (n + regularization)));
  return raw.map(w => lambda * (w / z) + (1 - lambda) / k);
}

export function buildCalibrationDashboardSeries(events = []) {
  const toFiniteOrNull = (val) => (val !== null && val !== undefined && val !== '' && Number.isFinite(Number(val))) ? Number(val) : null;
  const clean = (events || [])
    .map(e => ({
      timestamp: Number(e?.timestamp),
      avgBrier: toFiniteOrNull(e?.avgBrier),
      ece: toFiniteOrNull(e?.ece),
      calibrationPenalty: toFiniteOrNull(e?.calibrationPenalty),
      probability: toFiniteOrNull(e?.probability)
    }))
    .filter(e => Number.isFinite(e.timestamp))
    .sort((a, b) => a.timestamp - b.timestamp);
  if (clean.length === 0) {
    return { trend: [], rolling7: [], controlLimits: { brierMean: null, brierUpper95: null, brierLower95: null }, driftSignals: [] };
  }
  const briers = clean.map(e => e.avgBrier).filter(v => v !== null);
  const mean = briers.length > 0 ? kahanSum(briers) / briers.length : null;
  const sd = briers.length > 1
    ? Math.sqrt(kahanSum(briers.map(v => (v - mean) ** 2)) / (briers.length - 1))
    : 0;
  const trend = clean.map(e => ({
    timestamp: e.timestamp,
    date: getDateKey(new Date(e.timestamp)),
    avgBrier: e.avgBrier,
    ece: e.ece,
    penalty: e.calibrationPenalty,
    probability: e.probability
  }));
  // FIX-I07: média móvel exclusivamente passada (sem o ponto atual).
  // Incluir o ponto atual cria autocorrelação e mascara drift real.
  const rolling7 = trend.map((row, idx) => {
    const startTs = row.timestamp - (7 * 24 * 60 * 60 * 1000);
    const win = trend.slice(0, idx).filter(r => r.timestamp >= startTs && Number.isFinite(r.avgBrier));
    const winMean = win.length > 0 ? (win.reduce((a, b) => a + b.avgBrier, 0) / win.length) : null;
    return { timestamp: row.timestamp, date: row.date, avgBrier7d: winMean };
  });
  const controlLimits = mean === null
    ? { brierMean: null, brierUpper95: null, brierLower95: null }
    : { brierMean: mean, brierUpper95: mean + 2 * sd, brierLower95: Math.max(0, mean - 2 * sd) };
  const driftSignals = trend.map((row) => ({
    timestamp: row.timestamp,
    date: row.date,
    outOfControl: mean !== null && Number.isFinite(row.avgBrier)
      ? row.avgBrier > (controlLimits.brierUpper95 ?? Infinity)
      : false
  }));
  return { trend, rolling7, controlLimits, driftSignals };
}

export function computeContinuousMcBoost(mcProbability, danger, safe, options = {}) {
  // BUG: probability/danger/safe inválidos produziam boost NaN e contaminavam adaptiveRisk.
  if (!isStrictFiniteNum(mcProbability) || !isStrictFiniteNum(danger) || !isStrictFiniteNum(safe)) return 0;
  const p = Number(mcProbability);
  const d = Number(danger);
  const s = Number(safe);

  const safeProbability = Math.max(0, Math.min(100, p));
  const safeDanger = Math.max(0, Math.min(99, d));
  const safeSafe = Math.max(safeDanger + 1, Math.min(100, s));
  const dangerBase = Number.isFinite(Number(options?.dangerBase ?? options?.MC_BOOST_DANGER_BASE))
    ? Number(options.dangerBase ?? options.MC_BOOST_DANGER_BASE)
    : 8;
  const dangerRange = Number.isFinite(Number(options?.dangerRange ?? options?.MC_BOOST_DANGER_RANGE))
    ? Number(options.dangerRange ?? options.MC_BOOST_DANGER_RANGE)
    : 14;
  const safePenalty = Number.isFinite(Number(options?.safePenalty ?? options?.MC_BOOST_SAFE_PENALTY))
    ? Number(options.safePenalty ?? options.MC_BOOST_SAFE_PENALTY)
    : -6;
  const maxBoost = dangerBase + dangerRange;
  const minBoost = Math.min(-10, safePenalty);

  let rawBoost = 0;
  if (safeProbability <= safeDanger) {
    const t = Math.max(0, Math.min(1, (safeDanger - safeProbability) / Math.max(1, safeDanger)));
    const smooth = t * t * (3 - 2 * t);
    rawBoost = dangerBase + dangerRange * smooth;
  } else if (safeProbability < safeSafe) {
    const t = Math.max(0, Math.min(1, (safeProbability - safeDanger) / Math.max(1, safeSafe - safeDanger)));
    const smooth = t * t * (3 - 2 * t);
    rawBoost = dangerBase * (1 - smooth) + safePenalty * smooth;
  } else {
    rawBoost = safePenalty;
  }

  const volRatio = Number.isFinite(Number(options?.volatilityRatio))
    ? Math.max(0, Math.min(1, Number(options.volatilityRatio)))
    : 0;
  const volSmooth = volRatio * volRatio * (3 - 2 * volRatio);
  const boost = rawBoost * (1 - 0.5 * volSmooth);

  if (!Number.isFinite(boost)) return 0;

  return Math.max(minBoost, Math.min(maxBoost, Number(boost.toFixed(2))));
}
