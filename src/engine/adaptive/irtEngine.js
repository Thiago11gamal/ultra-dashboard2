/**
 * irtEngine.js
 *
 * Motor Psicométrico TRI / IRT (2PL / Rasch) + Controle Adaptativo (CAT)
 * + Simulador de Valor Esperado de Chute para Bancas com Penalidade (Cebraspe/FGV/etc.).
 */
import { getSafeScore } from '../../utils/scoreHelper.js';

const safeArr = (v) => (Array.isArray(v) ? v : (v && typeof v === 'object' ? Object.values(v) : [])).filter(Boolean);
const clamp = (v, min, max) => Math.min(max, Math.max(min, v));
const PRIOR_SD = 1.2;
const MAX_EFFECTIVE_ITEMS_PER_TIER = 80;
const isSynthetic = (entry) => entry.syntheticVolume || entry.isSynthetic || entry.type === 'percent-only';

// Intervalo de Wilson de 95% para a proporção de acertos de um grupo com total positivo.
function wilsonInterval(correct, total) {
  const z = 1.96;
  const p = correct / total;
  const denominator = 1 + z ** 2 / total;
  const center = (p + z ** 2 / (2 * total)) / denominator;
  const margin = z * Math.sqrt((p * (1 - p) + z ** 2 / (4 * total)) / total) / denominator;
  return { low: center - margin, high: center + margin };
}

export const DIFFICULTY_TIERS = [
  { key: 'facil', label: 'Fácil', numeric: 0.7, b: -1.2, a: 1.25 },
  { key: 'medio', label: 'Médio', numeric: 1.0, b: 0.0, a: 1.35 },
  { key: 'dificil', label: 'Difícil', numeric: 1.3, b: 1.0, a: 1.45 },
  { key: 'expert', label: 'Expert', numeric: 1.6, b: 1.85, a: 1.5 },
];

export const EXAM_BOARDS = [
  { id: 'PADRAO', label: 'Padrão (sem penalidade)', penaltyPerWrong: 0 },
  { id: 'CEBRASPE', label: 'CEBRASPE / CESPE (1 errada anula 1 certa)', penaltyPerWrong: 1.0 },
  { id: 'FGV', label: 'FGV (múltipla escolha densa)', penaltyPerWrong: 0 },
  { id: 'FCC', label: 'FCC (letra de lei + agilidade)', penaltyPerWrong: 0 },
  { id: 'VUNESP', label: 'VUNESP (direta / contextualizada)', penaltyPerWrong: 0 },
  { id: 'CESGRANRIO', label: 'CESGRANRIO', penaltyPerWrong: 0 },
  { id: 'PENALIDADE_025', label: 'Penalidade 0,25 (4 erradas anulam 1)', penaltyPerWrong: 0.25 },
  { id: 'PENALIDADE_050', label: 'Penalidade 0,50 (2 erradas anulam 1)', penaltyPerWrong: 0.5 },
];

export function resolveDifficultyTier(rawDiff) {
  if (rawDiff === null || rawDiff === undefined || typeof rawDiff === 'boolean') {
    return DIFFICULTY_TIERS[1];
  }
  if (typeof rawDiff === 'string') {
    const clean = rawDiff
      .trim()
      .toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '');
    if (!clean) return DIFFICULTY_TIERS[1];
    const byKey = DIFFICULTY_TIERS.find((t) => t.key === clean);
    if (byKey) return byKey;
  }
  const num = Number(rawDiff);
  if (!Number.isFinite(num)) return DIFFICULTY_TIERS[1];
  if (num <= 0.85) return DIFFICULTY_TIERS[0];
  if (num <= 1.15) return DIFFICULTY_TIERS[1];
  if (num <= 1.45) return DIFFICULTY_TIERS[2];
  return DIFFICULTY_TIERS[3];
}

export function irtProbability(theta, b, a = 1.35) {
  const z = clamp(a * (theta - b), -15, 15);
  return 1 / (1 + Math.exp(-z));
}

/**
 * Estima habilidade latente θ ∈ [-3, +3] por MAP (prior normal de média 0 e desvio 1,2)
 * via Newton-Raphson a partir de simuladoRows / history entries com campo `difficulty`.
 */
export function estimateIRTAbility(entries = [], options = {}) {
  const isStrictNum = (v) =>
    v !== null && v !== undefined && typeof v !== 'boolean' && String(v).trim() !== '' && Number.isFinite(Number(v));
  const minScore = isStrictNum(options.minScore) ? Number(options.minScore) : 0;
  const maxScore = Math.max(minScore + 1, isStrictNum(options.maxScore) ? Number(options.maxScore) : 100);

  const tierStats = new Map(
    DIFFICULTY_TIERS.map((t) => [t.key, { ...t, total: 0, correct: 0 }])
  );

  let scoreOnlyEntries = 0;
  safeArr(entries).forEach((entry) => {
    if (!entry || entry.valid === false || entry.validated === false) return;
    const eMin = isStrictNum(entry.minScore) ? Number(entry.minScore) : minScore;
    const eMax = isStrictNum(entry.maxScore) && Number(entry.maxScore) > eMin ? Number(entry.maxScore) : maxScore;
    const eRange = Math.max(1e-6, eMax - eMin);
    const tier = resolveDifficultyTier(entry.difficulty ?? entry.dificuldade);
    const bucket = tierStats.get(tier.key);

    const isSynthEntry = isSynthetic(entry);
    let rawTotal = isSynthEntry ? 0 : Number(entry.total ?? entry.questoes ?? entry.totalQuestoes ?? entry.questions);
    const rawCorrectField = entry.correct ?? entry.acertos ?? entry.correctCount;
    const hasExplicitCorrect = !isSynthEntry && !entry.isPercentage && isStrictNum(rawCorrectField);
    let explicitCorrect = hasExplicitCorrect ? Number(rawCorrectField) : NaN;
    let rawBlanks = Math.max(0, Number(entry.blanks) || 0);
    if ((!Number.isFinite(rawTotal) || rawTotal <= 0) && !isSynthEntry && entry.topics != null) {
      let topicTotal = 0;
      let topicCorrect = 0;
      let topicBlanks = 0;
      for (const topic of safeArr(entry.topics)) {
        if (topic.valid === false || topic.validated === false || isSynthetic(topic)) continue;
        const count = Number(topic.total ?? topic.questoes ?? topic.totalQuestoes ?? topic.questions);
        if (!Number.isFinite(count) || count <= 0) continue;
        const blanks = clamp(Number(topic.blanks) || 0, 0, count);
        const reportedCorrect = topic.correct ?? topic.acertos ?? topic.correctCount;
        const correct = !topic.isPercentage && isStrictNum(reportedCorrect)
          ? Number(reportedCorrect)
          : ((getSafeScore(topic, eMax, eMin) - eMin) / eRange) * count;
        if (!Number.isFinite(correct) && blanks < count) continue;
        topicTotal += count;
        topicBlanks += blanks;
        if (blanks < count) topicCorrect += clamp(correct, 0, count - blanks);
      }
      if (topicTotal > 0) {
        rawTotal = topicTotal;
        explicitCorrect = topicCorrect;
        // O cabeçalho pode repetir os mesmos brancos já contabilizados por tópico.
        rawBlanks = Math.max(rawBlanks, topicBlanks);
      }
    }
    if (!Number.isFinite(rawTotal) || rawTotal <= 0) {
      if (Number.isFinite(getSafeScore(entry, eMax, eMin))) scoreOnlyEntries++;
      return;
    }
    const attempted = rawTotal - rawBlanks;
    if (attempted <= 0) return;
    const correct = Number.isFinite(explicitCorrect)
      ? explicitCorrect
      : ((getSafeScore(entry, eMax, eMin) - eMin) / eRange) * rawTotal;
    if (!Number.isFinite(correct)) return;
    bucket.total += attempted;
    bucket.correct += clamp(correct, 0, attempted);
  });

  const tiersWithData = Array.from(tierStats.values()).filter((t) => t.total > 0);
  const totalItems = tiersWithData.reduce((acc, t) => acc + t.total, 0);

  if (totalItems === 0) {
    return {
      hasData: false,
      theta: 0,
      thetaSe: PRIOR_SD,
      totalItems: 0,
      effectiveItems: 0,
      scoreOnlyEntries,
      recommendedDifficulty: 'medio',
      pedagogicalIncoherence: false,
      incoherenceMessage: null,
      tierBreakdown: Array.from(tierStats.values()).map((t) => ({
        ...t,
        observedPct: null,
        predictedPct: Math.round(irtProbability(0, t.b, t.a) * 100),
      })),
      iccCurve: [],
    };
  }

  // MAP Newton-Raphson with N(0, 1.2^2) prior so extreme 0% or 100% never diverges
  const priorVar = PRIOR_SD ** 2;
  const effectiveItems = tiersWithData.reduce((sum, tier) => sum + Math.min(tier.total, MAX_EFFECTIVE_ITEMS_PER_TIER), 0);
  let theta = 0;
  let fisherInfo = 1 / priorVar;

  for (let iter = 0; iter < 25; iter++) {
    let grad = -theta / priorVar;
    let hess = -1 / priorVar;

    tiersWithData.forEach((t) => {
      // Cap effective weight per tier to avoid a single huge batch dominating curvature
      const effN = Math.min(t.total, MAX_EFFECTIVE_ITEMS_PER_TIER);
      const effC = (t.correct / t.total) * effN;
      const p = irtProbability(theta, t.b, t.a);
      grad += t.a * (effC - effN * p);
      hess -= t.a * t.a * effN * p * (1 - p);
    });

    fisherInfo = Math.max(1e-6, -hess);
    const step = clamp(grad / fisherInfo, -0.75, 0.75);
    theta = clamp(theta + step, -3, 3);
    if (Math.abs(step) < 1e-4) break;
  }

  const thetaSe = Number((1 / Math.sqrt(fisherInfo)).toFixed(2));

  // Build smooth ICC curve covering [-2.2, +2.4] and always spanning current theta & optional targetTheta
  const targetThetaOpt = isStrictNum(options.targetTheta) ? Number(options.targetTheta) : theta;
  const curveMinB = Math.min(-2.2, Math.floor((Math.min(theta, targetThetaOpt) - 0.4) * 5) / 5);
  const curveMaxB = Math.max(2.4, Math.ceil((Math.max(theta, targetThetaOpt) + 0.4) * 5) / 5);
  const iccCurve = [];
  const maxFisherInfo = 1.35 * 1.35 * 0.25;
  for (let b = curveMinB; b <= curveMaxB + 0.01; b += 0.2) {
    const p = irtProbability(theta, b, 1.35);
    const info = 1.35 * 1.35 * p * (1 - p);
    iccCurve.push({
      b: Number(b.toFixed(2)),
      predictedPct: Number((p * 100).toFixed(1)),
      information: Number(info.toFixed(3)),
      informationPct: Number(((info / maxFisherInfo) * 100).toFixed(1)),
    });
  }

  const tierBreakdown = Array.from(tierStats.values()).map((t) => ({
    ...t,
    total: Math.round(t.total),
    correct: Number(t.correct.toFixed(1)),
    observedPct: t.total > 0 ? Number(((t.correct / t.total) * 100).toFixed(1)) : null,
    predictedPct: Number((irtProbability(theta, t.b, t.a) * 100).toFixed(1)),
  }));

  // Compare taxas somente com amostras suficientes, diferença material e intervalos separados.
  const easy = tierStats.get('facil');
  const higherTier = easy.total >= 20 && tiersWithData.find(t => t.key !== 'facil' && t.total >= 20 &&
    t.correct / t.total > easy.correct / easy.total + 0.08 &&
    wilsonInterval(t.correct, t.total).low > wilsonInterval(easy.correct, easy.total).high);
  const pedagogicalIncoherence = Boolean(higherTier);

  // Proximal Development Zone: choose difficulty whose predicted P is closest to 70%
  let recommendedDifficulty = 'medio';
  let bestDist = Infinity;
  DIFFICULTY_TIERS.forEach((t) => {
    const p = irtProbability(theta, t.b, t.a);
    const dist = Math.abs(p - 0.7);
    if (dist < bestDist) {
      bestDist = dist;
      recommendedDifficulty = t.key;
    }
  });

  return {
    hasData: true,
    theta: Number(theta.toFixed(2)),
    thetaSe,
    totalItems: Math.round(totalItems),
    effectiveItems,
    scoreOnlyEntries,
    recommendedDifficulty,
    pedagogicalIncoherence,
    incoherenceMessage: pedagogicalIncoherence
      ? `Incoerência TRI detectada. Acertos no nível fácil (${(100 * easy.correct / easy.total).toFixed(1)}%) ficaram abaixo do nível ${higherTier.label.toLowerCase()} (${(100 * higherTier.correct / higherTier.total).toFixed(1)}%).`
      : null,
    tierBreakdown,
    iccCurve,
  };
}

/**
 * Controlador adaptativo CAT (Computerized Adaptive Testing) entre rodadas do Simulado IA.
 */
export function nextAdaptiveDifficulty(currentDifficulty = 'medio', accuracyPct = 70, avgSecPerQ = null) {
  const order = ['facil', 'medio', 'dificil', 'expert'];
  const idx = Math.max(0, order.indexOf(String(currentDifficulty).toLowerCase()));
  const acc = Number(accuracyPct);
  if (!Number.isFinite(acc)) return order[idx];

  const fastEnough = avgSecPerQ == null || Number(avgSecPerQ) <= 150;
  if (acc >= 80 && fastEnough && idx < order.length - 1) {
    return order[idx + 1];
  }
  if (acc <= 45 && idx > 0) {
    return order[idx - 1];
  }
  return order[idx];
}

/**
 * Simulador de Valor Esperado de Chute para Bancas com Penalidade (ex.: CEBRASPE p=1.0).
 * Usa a acurácia real observada por nível de confiança (`certeza`, `duvida`, `chute`).
 */
export function computeGuessingStrategy(questionTelemetry = [], options = {}) {
  const rawPen = options.penaltyPerWrong;
  const parsedPen = (rawPen !== null && rawPen !== undefined && typeof rawPen !== 'boolean' && String(rawPen).trim() !== '' && Number.isFinite(Number(rawPen)))
    ? Number(rawPen)
    : 1.0;
  const penalty = Math.max(0, parsedPen);
  const breakEven = penalty / (1 + penalty);
  const breakEvenPct = Number((breakEven * 100).toFixed(1));

  const buckets = {
    certeza: { key: 'certeza', label: 'Certeza', total: 0, correct: 0 },
    duvida: { key: 'duvida', label: 'Dúvida', total: 0, correct: 0 },
    chute: { key: 'chute', label: 'Chute', total: 0, correct: 0 },
  };

  safeArr(questionTelemetry).forEach((q) => {
    // Questões deixadas em branco (wasAnswered === false) não sofrem penalidade nem entram como erro de chute
    if (!q || q.wasAnswered === false || !q.confidence) return;
    const confKey = String(q.confidence)
      .trim()
      .toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '');
    if (!Object.hasOwn(buckets, confKey)) return;
    buckets[confKey].total += 1;
    if (q.correct ?? q.wasCorrect) buckets[confKey].correct += 1;
  });

  const totalTagged = buckets.certeza.total + buckets.duvida.total + buckets.chute.total;
  const levels = Object.values(buckets).map((b) => {
    const acc = b.total > 0 ? b.correct / b.total : null;
    const evPerQuestion = acc !== null ? acc - (1 - acc) * penalty : null;
    const netPoints = b.correct - (b.total - b.correct) * penalty;
    let shouldAnswer = null;
    if (penalty === 0) {
      shouldAnswer = true;
    } else if (b.total >= 10) {
      const interval = wilsonInterval(b.correct, b.total);
      if (interval.low > breakEven) shouldAnswer = true;
      if (interval.high < breakEven) shouldAnswer = false;
    }
    return {
      ...b,
      accuracyPct: acc !== null ? Number((acc * 100).toFixed(1)) : null,
      evPerQuestion: evPerQuestion !== null ? Number(evPerQuestion.toFixed(3)) : null,
      netPoints: Number(netPoints.toFixed(1)),
      shouldAnswer,
    };
  });

  const netMarkAll = Number(levels.reduce((sum, l) => sum + l.netPoints, 0).toFixed(1));
  const netSkipGuesses = Number(
    levels.filter((l) => l.key !== 'chute').reduce((sum, l) => sum + l.netPoints, 0).toFixed(1)
  );
  const netOnlyCertain = Number((levels.find((l) => l.key === 'certeza')?.netPoints || 0).toFixed(1));

  const strategies = [
    { id: 'mark_all', label: 'Marcar Tudo', netPoints: netMarkAll },
    { id: 'skip_chute', label: 'Deixar Chutes em Branco', netPoints: netSkipGuesses },
    { id: 'only_certeza', label: 'Só Marcar Certezas', netPoints: netOnlyCertain },
  ].sort((a, b) => b.netPoints - a.netPoints);

  // Todas as estratégias oferecidas incluem certezas. Só recomendamos uma se as
  // decisões dos três níveis coincidirem com as ações daquela estratégia.
  const bestStrategy = strategies.find(strategy => levels.every(level => {
    const marksLevel = level.key === 'certeza' || strategy.id === 'mark_all' ||
      (strategy.id === 'skip_chute' && level.key === 'duvida');
    return level.shouldAnswer === marksLevel;
  })) ?? null;

  return {
    hasData: totalTagged >= 3,
    totalTagged,
    penaltyPerWrong: penalty,
    breakEvenPct,
    levels,
    strategies,
    bestStrategy,
  };
}

export default {
  DIFFICULTY_TIERS,
  EXAM_BOARDS,
  resolveDifficultyTier,
  irtProbability,
  estimateIRTAbility,
  nextAdaptiveDifficulty,
  computeGuessingStrategy,
};
