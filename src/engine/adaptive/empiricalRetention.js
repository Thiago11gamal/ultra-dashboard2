/**
 * empiricalRetention.js
 *
 * Auto-Calibração Empírica da Meia-Vida de Esquecimento por Disciplina.
 * Observa pares consecutivos de simulados espaçados por Δt >= 2 dias e estima
 * quanto cada matéria realmente decai na memória daquele aluno, combinando
 * suavemente o prior (`halfLifeFromMastery`) com a taxa empírica via shrinkage bayesiano.
 */
import { toDateMs } from '../../utils/dateHelper.js';
import { getSafeScore, isPhantomZeroTimeAttempt } from '../../utils/scoreHelper.js';
import { normalize } from '../../utils/normalization.js';
import { getMasterySignal, halfLifeFromMastery } from '../../utils/retentionCore.js';
import { blendPriorEmpirical, shrinkageAlpha } from './adaptiveMaturityEngine.js';

const MS_PER_DAY = 86_400_000;
const safeArr = (v) => (Array.isArray(v) ? v : (v && typeof v === 'object' ? Object.values(v) : [])).filter(Boolean);
const clamp = (v, min, max) => Math.min(max, Math.max(min, v));
const isStrictNum = (v) =>
  v !== null && v !== undefined && typeof v !== 'boolean' && String(v).trim() !== '' && Number.isFinite(Number(v));

function realVolume(entry) {
  if (!entry || entry.syntheticVolume || entry.isSynthetic || entry.type === 'percent-only') return 0;
  const q = Number(entry.total ?? entry.questoes ?? entry.totalQuestoes ?? entry.questions);
  return Number.isFinite(q) && q > 0 ? q : 0;
}

function weightedMedian(pairs) {
  const sorted = [...pairs].sort((a, b) => a.value - b.value);
  const totalW = sorted.reduce((acc, p) => acc + p.weight, 0);
  if (totalW <= 0) return sorted[0]?.value ?? 14;
  let cumulative = 0;
  for (let i = 0; i < sorted.length; i++) {
    cumulative += sorted[i].weight;
    if (cumulative > totalW / 2 + 1e-9) return sorted[i].value;
    if (Math.abs(cumulative - totalW / 2) <= 1e-9 && i + 1 < sorted.length) {
      return (sorted[i].value + sorted[i + 1].value) / 2;
    }
  }
  return sorted.at(-1).value;
}

export function estimateEmpiricalHalfLife(category, options = {}) {
  const minScore = isStrictNum(options.minScore)
    ? Number(options.minScore)
    : (isStrictNum(category?.minScore) ? Number(category.minScore) : 0);
  const rawMax = isStrictNum(options.maxScore)
    ? Number(options.maxScore)
    : (isStrictNum(category?.maxScore) ? Number(category.maxScore) : 100);
  const maxScore = Math.max(minScore + 1, rawMax);
  const range = Math.max(1e-6, maxScore - minScore);
  const nowMs = options.now != null ? toDateMs(options.now) : Date.now();
  const futureCutoffMs = Number.isFinite(nowMs) ? nowMs + 0.5 * MS_PER_DAY : Infinity;

  const mastery = getMasterySignal(category, null, { minScore, maxScore });
  const priorHalfLife = halfLifeFromMastery(mastery.masterySignal);

  const history = safeArr(category?.simuladoStats?.history)
    .filter((h) => h && h.valid !== false && h.validated !== false && h.source !== 'manual-error-notebook')
    .map((h) => {
      const ms = toDateMs(h.date || h.createdAt);
      const score = getSafeScore(h, maxScore, minScore);
      const diff = Number(h.difficulty ?? h.dificuldade);
      return {
        h,
        ms,
        score,
        difficulty: Number.isFinite(diff) && diff > 0 ? diff : null,
        volume: realVolume(h),
      };
    })
    .filter((e) =>
      Number.isFinite(e.ms) &&
      e.ms <= futureCutoffMs &&
      Number.isFinite(e.score) &&
      !isPhantomZeroTimeAttempt(e.h, e.score)
    )
    .sort((a, b) => a.ms - b.ms);

  if (history.length < 3) {
    return {
      effectiveHalfLife: Number(priorHalfLife.toFixed(1)),
      priorHalfLife: Number(priorHalfLife.toFixed(1)),
      empiricalHalfLife: null,
      samplePairs: 0,
      shrinkageWeight: 0,
      profile: 'prior',
      profileLabel: 'Calibrando (Prior)',
    };
  }

  // Coleta timestamps de estudo E revisões de flashcards da matéria para não confundir
  // manutenção por revisão ativa (SRS/leitura) com meia-vida natural sem estudo.
  const catIdStr = category?.id != null ? String(category.id) : '';
  const catNameNorm = normalize(category?.name || '');
  const matchesSubject = (itemId, itemName) => {
    const matchId = catIdStr && itemId != null && String(itemId) === catIdStr;
    const matchName = catNameNorm && normalize(itemName || '') === catNameNorm;
    return catIdStr && itemId != null && itemId !== '' ? matchId : matchName;
  };

  const catStudyTimes = safeArr(options.studyLogs)
    .filter((l) => {
      if (!l) return false;
      const isFlashcard = l.type === 'flashcard' || l.source === 'flashcards';
      const minField = Number(l.minutes ?? l.minutos);
      const durField = Number(l.duration);
      const rawMins = (Number.isFinite(minField) && minField > 0)
        ? minField
        : ((Number.isFinite(durField) && durField > 0) ? durField : 0);
      const mins = Math.min(720, rawMins);
      const cardsReviewed = Number(l.cardsReviewed ?? l.reviews ?? l.total) || 0;
      const enoughActivity = isFlashcard ? (mins >= 3 || cardsReviewed > 0) : mins >= 10;
      if (!enoughActivity) return false;
      return matchesSubject(l.categoryId, l.subject || l.categoryName || l.category);
    })
    .map((l) => toDateMs(l.date || l.createdAt))
    .filter(Number.isFinite);

  if (category?.lastFlashcardReview) {
    const fcMs = toDateMs(category.lastFlashcardReview);
    if (Number.isFinite(fcMs)) catStudyTimes.push(fcMs);
  }
  for (const deck of safeArr(options.flashcardDecks)) {
    if (!matchesSubject(deck?.categoryId, deck?.subject || deck?.category || deck?.name)) continue;
    for (const card of safeArr(deck?.cards)) {
      const revMs = toDateMs(card?.lastReviewed || card?.reviewedAt || card?.updatedAt);
      if (Number.isFinite(revMs) && (Number(card?.reviews) || 0) > 0) catStudyTimes.push(revMs);
    }
  }

  // Extract retention ratios from consecutive comparable pairs spaced >= 2 days apart
  const impliedHalfLives = [];
  for (let i = 1; i < history.length; i++) {
    const prev = history[i - 1];
    const curr = history[i];
    const dtDays = (curr.ms - prev.ms) / MS_PER_DAY;
    if (dtDays < 2 || dtDays > 90) continue;
    if (prev.difficulty !== null && curr.difficulty !== null && Math.abs(prev.difficulty - curr.difficulty) >= 0.4) {
      continue;
    }

    const prevNorm = clamp((prev.score - minScore) / range, 0.05, 1);
    const currNorm = clamp((curr.score - minScore) / range, 0.05, 1);
    const ratio = currNorm / prevNorm;
    const studiedInBetween = catStudyTimes.some(
      (t) => t > prev.ms + 0.5 * MS_PER_DAY && t < curr.ms - 0.5 * MS_PER_DAY
    );

    if (studiedInBetween) continue;
    const pairWeight = (prev.volume > 0 && curr.volume > 0)
      ? clamp(Math.min(prev.volume, curr.volume) / 20, 0.3, 1.25)
      : 1.0;

    // Power-law inversion: R = (1 + dt / H)^-1  =>  H = dt / (1/R - 1)
    if (ratio < 0.97) {
      const denom = (1 / Math.max(0.2, ratio)) - 1;
      if (denom > 0.02) {
        const estH = clamp(dtDays / denom, 3, 55);
        impliedHalfLives.push({ value: estH, weight: pairWeight });
      }
    } else if (dtDays >= 2) {
      // Estabilidade genuína sem estudo intermediário => continua monotônica a partir do limite R=0.97
      const boundaryDenom = (1 / 0.97) - 1;
      impliedHalfLives.push({ value: clamp(dtDays / boundaryDenom, 14, 55), weight: pairWeight });
    }
  }

  if (impliedHalfLives.length === 0) {
    return {
      effectiveHalfLife: Number(priorHalfLife.toFixed(1)),
      priorHalfLife: Number(priorHalfLife.toFixed(1)),
      empiricalHalfLife: null,
      samplePairs: 0,
      shrinkageWeight: 0,
      profile: 'prior',
      profileLabel: 'Calibrando (Prior)',
    };
  }

  // Precision-weighted median + mean empirical estimate
  const totalPairWeight = impliedHalfLives.reduce((acc, p) => acc + p.weight, 0);
  const medianH = weightedMedian(impliedHalfLives);
  const meanH = totalPairWeight > 0
    ? impliedHalfLives.reduce((acc, p) => acc + p.value * p.weight, 0) / totalPairWeight
    : medianH;
  const empiricalHalfLife = clamp(medianH * 0.65 + meanH * 0.35, 4, 55);

  const effectiveSample = Math.max(0.5, totalPairWeight);
  const effectiveHalfLife = clamp(
    blendPriorEmpirical(priorHalfLife, empiricalHalfLife, effectiveSample, 4),
    4,
    55
  );
  const weight = shrinkageAlpha(effectiveSample, 4);

  let profile = 'balanced';
  let profileLabel = 'Retenção Equilibrada';
  if (effectiveHalfLife <= 10) {
    profile = 'fast_decay';
    profileLabel = 'Esquecimento Rápido';
  } else if (effectiveHalfLife >= 22) {
    profile = 'high_retention';
    profileLabel = 'Memória Sólida';
  }

  return {
    effectiveHalfLife: Number(effectiveHalfLife.toFixed(1)),
    priorHalfLife: Number(priorHalfLife.toFixed(1)),
    empiricalHalfLife: Number(empiricalHalfLife.toFixed(1)),
    samplePairs: impliedHalfLives.length,
    shrinkageWeight: Number(weight.toFixed(2)),
    profile,
    profileLabel,
  };
}

export default {
  estimateEmpiricalHalfLife,
};
