/**
 * Utilitários de Matemática Adaptativa para o Motor Estatístico
 */
import { bootstrapCI } from '../engine/math/bootstrap.js';
import { kahanSum, kahanMean } from '../engine/math/kahan.js';
import { safeDateParse } from './dateHelper.js';
import { clamp, toFiniteNumber } from './retentionCore.js';

// t crítico bicaudal 95% (quantil 0.975) para amostras pequenas.
// Evita subestimar IC quando n é baixo.
const SMALL_SAMPLE_T_CRITICAL = {
    1: 12.706,
    2: 4.303,
    3: 3.182,
    4: 2.776,
    5: 2.571,
    6: 2.447,
    7: 2.365,
    8: 2.306,
    9: 2.262,
    10: 2.228,
    11: 2.201,
    12: 2.179,
    13: 2.160,
    14: 2.145,
    15: 2.131,
    16: 2.120,
    17: 2.110,
    18: 2.101,
    19: 2.093,
    20: 2.086,
    21: 2.080,
    22: 2.074,
    23: 2.069,
    24: 2.064,
    25: 2.060,
    26: 2.056,
    27: 2.052,
    28: 2.048,
    29: 2.045,
    30: 2.042
};

/**
 * Calcula o multiplicador de confiança (T-Student aproximado).
 * @param {number} sampleSize - Tamanho da amostra.
 * @param {Object} options 
 * @param {boolean} [options.allowFractional=false] - Se true, permite N fracionário (útil apenas para N Efetivo de Kish). Se false, força um número inteiro para manter a consistência da T-Student em contagens de amostras reais.
 */
export function getConfidenceMultiplier(sampleSize, options = {}) {
    const nRaw = Number(sampleSize);
    const allowFractional = options?.allowFractional === true;
    const nBase = Number.isFinite(nRaw) ? nRaw : 1;
    const n = Math.max(1, allowFractional ? nBase : Math.round(nBase));
    const df = Math.max(allowFractional ? 0.1 : 1, n - 1);

    if (df <= 30) {
        const lowDf = Math.max(1, Math.floor(df)); 
        const highDf = Math.ceil(df);
        const lowT = SMALL_SAMPLE_T_CRITICAL[lowDf] ?? SMALL_SAMPLE_T_CRITICAL[1];
        const highT = SMALL_SAMPLE_T_CRITICAL[highDf] ?? (highDf > 30 ? 1.96 : SMALL_SAMPLE_T_CRITICAL[30]);
        
        if (lowDf === highDf) return lowT;
        
        // CORREÇÃO: Em vez de interpolação harmónica reversa instável, 
        // usamos interpolação log-linear no espaço dos Graus de Liberdade.
        // É estatisticamente superior para o decaimento em cauda pesada.
        const logDenom = Math.log(highDf) - Math.log(lowDf);
        if (Math.abs(logDenom) < 1e-15) return lowT;
        const w = (Math.log(df) - Math.log(lowDf)) / logDenom;
        return (lowT * (1 - w)) + (highT * w);
    }

    // Aproximação assintótica para df altos (erro pequeno para df > 30)
    const z = 1.959963984540054;
    const c1 = (Math.pow(z, 3) + z) / (4 * df);
    const c2 = (5 * Math.pow(z, 5) + 16 * Math.pow(z, 3) + 3 * z) / (96 * df * df);
    const tApprox = z + c1 + c2;

    // Limites de sanidade (sem truncar agressivamente amostras pequenas)
    return Math.max(1.96, Math.min(6.0, tApprox));
}

export function winsorizeSeries(values, lowerPct = 0.05, upperPct = 0.95) {
    if (!Array.isArray(values)) return [];

    // Sanitiza percentis para evitar intervalos inválidos (ex: lower > upper)
    const lowerClamped = Number.isFinite(lowerPct) ? Math.min(1, Math.max(0, lowerPct)) : 0.05;
    const upperClamped = Number.isFinite(upperPct) ? Math.min(1, Math.max(0, upperPct)) : 0.95;
    const lowQ = Math.min(lowerClamped, upperClamped);
    const highQ = Math.max(lowerClamped, upperClamped);

    const nullCount = values.filter(v => !Number.isFinite(v)).length;
    if (nullCount > values.length * 0.5) {
        // OTIMIZAÇÃO DE MEMÓRIA: Se mais de 50% for lixo, retornar a referência original
        // em vez de criar um novo array map com NaNs. Evita alocação desnecessária.
        return values; 
    }
 
    const finiteValues = values.filter(v => Number.isFinite(v));
    // BUGFIX (data-shape): preservar o comprimento da série mesmo sem valores finitos.
    // Alguns consumidores assumem alinhamento 1:1 com a série original.
    // [FIX 4] Jamais force um 0 em domínios não triviais. Deixe o filtro NaN tratar jusante.
    if (finiteValues.length === 0) return values;
    if (finiteValues.length < 5) {
        return values; 
    }

    const sorted = [...finiteValues].sort((a, b) => a - b);
    const lowIndex = Math.floor((sorted.length - 1) * lowQ);
    const highIndex = Math.ceil((sorted.length - 1) * highQ);
    const low = sorted[Math.max(0, lowIndex)];
    const high = sorted[Math.min(sorted.length - 1, highIndex)];

    return values.map((v) => {
        // CORREÇÃO: Em vez de injetar uma mediana falsa (o que destrói a variância em séries com poucos dados),
        // preservamos o valor inválido original para que os filtros a jusante lidem com a lacuna naturalmente.
        if (!Number.isFinite(v)) return v; 
        return Math.max(low, Math.min(high, v));
    });
}

export function deriveAdaptiveConfig(scores = []) {
    const finiteScores = Array.isArray(scores) ? scores.filter(v => Number.isFinite(v)) : [];
    const n = finiteScores.length;
    const mean = kahanMean(finiteScores);
    const variance = n > 1 ? kahanSum(finiteScores.map(s => Math.pow(s - mean, 2))) / (n - 1) : 0;
    const sd = Math.sqrt(Math.max(0, variance));
    let spread = 0;
    if (n > 1) {
        let minVal = Infinity;
        let maxVal = -Infinity;
        for (let i = 0; i < n; i++) {
            if (finiteScores[i] < minVal) minVal = finiteScores[i];
            if (finiteScores[i] > maxVal) maxVal = finiteScores[i];
        }
        spread = Math.max(0, maxVal - minVal);
    }
    // Dispersão invariante a escalas centradas em zero (ex: Cebraspe -120..120 onde mean ≈ 0)
    const denom = Math.max(10, spread, Math.abs(mean));
    const cv = n > 1 ? Math.min(2, sd / denom) : 0;

    // Meia-vida dinâmica baseada em n e volatilidade
    const halfLife = Math.max(2, Math.round(Math.min(14, Math.sqrt(Math.max(1, n)) * (1 + cv))));
    const lambda = Math.pow(0.5, 1 / halfLife);
    const dynamicTail = Math.min(0.12, Math.max(0.03, 0.08 * (1 / Math.sqrt(Math.max(1, n))) + (cv * 0.02)));
    // BUGFIX: sensibilidade mínima muito alta ampliava ruído em séries curtas.
    const trendSensitivity = 0.03 + Math.min(0.06, cv * 0.04);
    const maxCIInflation = 1.1 + Math.min(0.25, cv * 0.12);

    return {
        lambda,
        lowWinsor: dynamicTail,
        highWinsor: 1 - dynamicTail,
        trendSensitivity,
        maxCIInflation
    };
}

/**
 * Calcula a regressão linear incluindo o Erro Padrão da Inclinação (Standard Error) e o T-Stat.
 * Atualizado para suportar deltas de tempo reais (x) em vez de assumir índices estáticos.
 */
export const calcSlopeWithSignificance = (dados) => {
    if (!Array.isArray(dados)) return { slope: 0, se: 0, tStat: 0 };

    const n = dados.length;
    if (n < 3) return { slope: 0, se: 0, tStat: 0 };
    
    // FIX-M01: para séries com n >= 5, aplicar pesos exponenciais
    // com meia-vida de 30 dias. Isso reduz o impacto de simulados antigos
    // e captura melhor a tendência recente.
    // Extração bruta
    const rawXs = dados.map((d, i) => {
        const rawX = (d && typeof d === 'object' && d.x !== undefined) ? d.x : i;
        const x = Number(rawX);
        return Number.isFinite(x) ? x : i;
    });
    
    const Ys = dados.map(d => {
        const val = typeof d === 'number' ? d : (d && typeof d === 'object' ? d.y : 0);
        return Number.isFinite(Number(val)) ? Number(val) : 0;
    });

    // FIX 1: Centralização dos eixos X (Mean Centering) para anular a perda de precisão
    // em matrizes de ponto flutuante durante a elevação ao quadrado de datas gigantes.
    let minX = Infinity;
    let maxX = -Infinity;
    for (let i = 0; i < n; i++) {
        if (rawXs[i] < minX) minX = rawXs[i];
        if (rawXs[i] > maxX) maxX = rawXs[i];
    }
    const Xs = rawXs.map(x => x - minX);

    if (n >= 5) {
        // WLS com decaimento exponencial (meia-vida de 30 dias) e SE sandwich invariante à escala dos pesos
        const isMs = maxX > 1e11;
        const lambda = Math.LN2 / 30; // ~0.0231
        const weights = rawXs.map((rx) => {
            const ageDays = isMs ? Math.max(0, (maxX - rx) / 86400000) : Math.max(0, maxX - rx);
            return Math.exp(-lambda * ageDays);
        });

        const sumW = kahanSum(weights);
        const sumW2 = kahanSum(weights.map(w => w * w));
        const nEff = sumW2 > 1e-12 ? (sumW * sumW) / sumW2 : n;
        if (sumW > 1e-9 && nEff > 2.05) {
            const meanX_w = kahanSum(Xs.map((x, i) => weights[i] * x)) / sumW;
            const meanY_w = kahanSum(Ys.map((y, i) => weights[i] * y)) / sumW;
            const covXY = kahanSum(Xs.map((x, i) => weights[i] * (x - meanX_w) * (Ys[i] - meanY_w)));
            const varX = kahanSum(Xs.map((x, i) => weights[i] * Math.pow(x - meanX_w, 2)));

            if (varX > 1e-12) {
                const slope = covXY / varX;
                const intercept = meanY_w - slope * meanX_w;
                const predYs = Xs.map((x) => intercept + slope * x);
                const ssRes = kahanSum(Ys.map((y, i) => weights[i] * Math.pow(y - predYs[i], 2)));
                const effectiveDf = Math.max(1, nEff - 2);
                const sigma2 = (ssRes / sumW) * (nEff / effectiveDf);
                const sumW2Dx2 = kahanSum(Xs.map((x, i) => (weights[i] * weights[i]) * Math.pow(x - meanX_w, 2)));
                const seSlope = Math.sqrt(Math.max(0, (sigma2 * sumW2Dx2) / (varX * varX)));
                const tStat = seSlope > 0 ? slope / seSlope : 0;
                return { slope, se: seSlope, tStat };
            }
        }
    }
    
    // OLS padrão para n < 5 ou fallback
    const sumX = kahanSum(Xs);
    const sumY = kahanSum(Ys);
    const sumXY = kahanSum(Xs.map((x, i) => x * Ys[i]));
    const sumXX = kahanSum(Xs.map(x => x * x));
    
    const meanX = sumX / n;
    const det = n * sumXX - sumX * sumX;
    
    const slope = det === 0 ? 0 : (n * sumXY - sumX * sumY) / det;
    const intercept = (sumY - slope * sumX) / n;
    
    const predYs = Xs.map((x) => intercept + slope * x);
    const ssRes = kahanSum(Ys.map((y, i) => Math.pow(y - predYs[i], 2)));
    const ssX = kahanSum(Xs.map(x => Math.pow(x - meanX, 2)));
    
    const varRes = ssRes / (n - 2);
    const seSlope = ssX > 0 ? Math.sqrt(varRes / ssX) : 0;
    const tStat = seSlope > 0 ? slope / seSlope : 0;
    
    return { slope, se: seSlope, tStat };
};

export function computeAdaptiveSignal(historyOrScores = []) {
    const validTimesMs = historyOrScores
        .map(item => (item && typeof item === 'object' ? safeDateParse(item.date || item.createdAt)?.getTime() : NaN))
        .filter(Number.isFinite);
    const anchorMs = validTimesMs.length > 0 ? validTimesMs.reduce((earliest, ms) => Math.min(earliest, ms)) : Date.now();

    // Extrai scores e datas por elemento sem fabricar 0 quando score/value estiver ausente ou nulo
    const parsedData = historyOrScores.map((item, i) => {
        if (item !== null && item !== undefined && typeof item === 'object') {
            const rawScore = item.score ?? item.value;
            const numScore = (rawScore === null || rawScore === undefined || String(rawScore).trim() === '' || typeof rawScore === 'boolean')
                ? NaN
                : Number(rawScore);
            const rawDate = safeDateParse(item.date || item.createdAt);
            const rawTime = rawDate ? rawDate.getTime() : NaN;
            return {
                score: numScore,
                time: Number.isFinite(rawTime) ? rawTime : anchorMs - (historyOrScores.length - i) * 86400000
            };
        }
        // Fallback legado para elementos numéricos sem data
        const numScore = (item === null || item === undefined || String(item).trim() === '' || typeof item === 'boolean')
            ? NaN
            : Number(item);
        return { score: numScore, time: anchorMs - (historyOrScores.length - i) * 86400000 };
    }).filter(d => Number.isFinite(d.score));
    
    // ADAPT-SORT: Força ordenação cronológica para garantir que ages (referenceNow - time) sejam sempre >= 0.
    parsedData.sort((a, b) => a.time - b.time);

    if (parsedData.length === 0) {
        return { effectiveN: 1, trendStrength: 0, adaptiveWinsor: { low: 0.05, high: 0.95 }, ciInflation: 1 };
    }

    const finiteScores = parsedData.map(d => d.score);
    const cfg = deriveAdaptiveConfig(finiteScores);
    const referenceNow = parsedData[parsedData.length - 1].time; // O tempo do último evento

    const weighted = [];
    for (let i = 0; i < parsedData.length; i++) {
        // FIX BUG: Idade baseada no delta real de dias (Entropia do Tempo), não em índices
        let ageInDays = Math.max(0, (referenceNow - parsedData[i].time) / (1000 * 60 * 60 * 24));
        
        // CORREÇÃO: Blindagem contra envenenamento matemático por datas ausentes
        if (Number.isNaN(ageInDays)) ageInDays = 0; 
        
        const dailyDecay = cfg.lambda; 
        weighted.push(Math.pow(dailyDecay, ageInDays));
    }

    const sumW = kahanSum(weighted);
    const sumW2 = kahanSum(weighted.map(w => w * w));
    const weightsCollapsed = sumW < 1e-6; // ✅ FIX: flag única p/ média E variância

    // ✅ FIX: Se os pesos decaíram para zero, fazer fallback para média simples.
    let effectiveN;
    let weightedMean;

    if (weightsCollapsed) {
      effectiveN = finiteScores.length;
      weightedMean = kahanMean(finiteScores);
    } else {
      const rawEffN = (sumW * sumW) / Math.max(1e-9, sumW2);
      effectiveN = Number.isFinite(rawEffN) ? Math.max(1, rawEffN) : 1;
      weightedMean = kahanSum(finiteScores.map((s, i) => s * weighted[i])) / sumW;
    }
    
    // FIX: Garantir que weightedMean nunca é NaN/Infinity
    if (!Number.isFinite(weightedMean)) {
        weightedMean = kahanMean(finiteScores) || 0;
    }

    // Robustez adaptativa: Huber-like clipping guiado por MAD para reduzir impacto de outliers
    const sorted = [...finiteScores].sort((a, b) => a - b);
    const median = sorted.length % 2 === 0
        ? (sorted[sorted.length / 2 - 1] + sorted[sorted.length / 2]) / 2
        : sorted[Math.floor(sorted.length / 2)];
    const absDev = sorted.map(v => Math.abs(v - median)).sort((a, b) => a - b);
    const mad = absDev.length % 2 === 0
        ? (absDev[absDev.length / 2 - 1] + absDev[absDev.length / 2]) / 2
        : absDev[Math.floor(absDev.length / 2)];
    const robustSigma = Math.max(0.5, 1.4826 * mad);
    const huberK = 2.5 * robustSigma;

    // ✅ FIX (BUG-MATH-04): Variância ponderada com correção de Bessel para pesos de confiabilidade
    let weightedVariance;
    if (weightsCollapsed) {
        const denom = Math.max(1, finiteScores.length - 1);
        const num = kahanSum(finiteScores.map((s) => {
            const d = s - weightedMean;
            const clipped = Math.max(-huberK, Math.min(huberK, d));
            return clipped * clipped;
        }));
        weightedVariance = num / denom;
    } else {
        const denom = sumW - (sumW2 / Math.max(1e-9, sumW));
        const safeDenom = denom > 1e-6 ? denom : sumW;
        const weightedVarNumerator = kahanSum(finiteScores.map((s, i) => {
            const d = s - weightedMean;
            const clipped = Math.max(-huberK, Math.min(huberK, d));
            return weighted[i] * clipped * clipped;
        }));
        weightedVariance = weightedVarNumerator / Math.max(1e-9, safeDenom);
    }

    const sd = Math.sqrt(Math.max(0, weightedVariance));

    // Passo temporal típico (mediana de dias entre avaliações) para unificar unidades de N<5 e N>=5
    let medianStepDays = 1;
    if (parsedData.length >= 2) {
        const stepDays = [];
        for (let i = 1; i < parsedData.length; i++) {
            stepDays.push(Math.max(0.5, (parsedData[i].time - parsedData[i - 1].time) / 86400000));
        }
        stepDays.sort((a, b) => a - b);
        medianStepDays = stepDays.length % 2 === 0
            ? (stepDays[stepDays.length / 2 - 1] + stepDays[stepDays.length / 2]) / 2
            : stepDays[Math.floor(stepDays.length / 2)];
    }

    let trueTrendStrength = 0;
    let isPlateau = false;

    if (finiteScores.length >= 5) {
        const recentItems = parsedData.slice(-8);
        const recentDeltas = [];
        for (let i = 1; i < recentItems.length; i++) {
            const dtDays = Math.max(0.5, (recentItems[i].time - recentItems[i - 1].time) / 86400000);
            const normalizedDelta = ((recentItems[i].score - recentItems[i - 1].score) / dtDays) * medianStepDays;
            recentDeltas.push(normalizedDelta);
        }
        
        const momentumCI = bootstrapCI(recentDeltas, (arr) => arr.reduce((a, b) => a + b, 0) / arr.length, { iterations: 500 });
        const amplitudeCI = momentumCI.high - momentumCI.low;
        
        if (recentDeltas.length > 0 && Number.isFinite(momentumCI.low) && Number.isFinite(momentumCI.high) && momentumCI.low <= 0 && momentumCI.high >= 0 && amplitudeCI >= 0) {
            isPlateau = true;
            trueTrendStrength = 0;
        } else {
            trueTrendStrength = Math.abs(momentumCI.estimate) / (sd > 0 ? sd : 1);
        }
    } else if (finiteScores.length >= 3) {
        // Fallback em unidades consistentes (variação por avaliação típica / SD)
        const slopeData = finiteScores.map((score, i) => ({ x: parsedData[i].time / 86400000, y: score }));
        const { slope: shortSlopePerDay } = calcSlopeWithSignificance(slopeData);
        const shortSlopePerExam = shortSlopePerDay * medianStepDays;
        trueTrendStrength = sd > 1e-9 ? Math.min(3.0, Math.abs(shortSlopePerExam) / sd) : 0;
    }

    const ciInflationRaw = 1 + (trueTrendStrength * cfg.trendSensitivity);
    const ciInflation = Math.max(1, Math.min(cfg.maxCIInflation, ciInflationRaw));

    return { 
        effectiveN, 
        trendStrength: trueTrendStrength, 
        isPlateau, 
        adaptiveWinsor: { low: cfg.lowWinsor, high: cfg.highWinsor }, 
        ciInflation 
    };
}

// ─────────────────────────────────────────────────────────────────
// ADAPT-03: Unified Adaptive Confidence Shrinkage
// ─────────────────────────────────────────────────────────────────
export function adaptiveConfidenceShrinkage(options = {}) {
    const {
        sampleSize = 1,
        calibrationPenalty = 0,
        trendStrength = 0,
        neutralValue = 50,
        maxShrink = 0.6
    } = options;

    const n = Math.max(1, Number(sampleSize) || 1);
    const calPen = Math.max(0, Math.min(1, Number(calibrationPenalty) || 0));
    const trend = Math.max(0, Math.min(5, Number(trendStrength) || 0));

    const sampleShrink = Math.max(0, 1 / Math.sqrt(n));
    const calibShrink = calPen * 0.8;
    const trendPenaltyFactor = Math.min(1.0, trend * 0.25); 

    const rawShrink = (sampleShrink * 0.50) + (calibShrink * 0.35) + (trendPenaltyFactor * 0.15); 
    const safeMaxShrink = Number.isFinite(Number(maxShrink)) ? Number(maxShrink) : 0.6;
    const finalShrink = Math.max(0, Math.min(safeMaxShrink, rawShrink));

    return {
        shrinkFactor: Number(finalShrink.toFixed(4)),
        trendUncertaintyPenalty: Number(trendPenaltyFactor.toFixed(4)),
        components: {
            sampleShrink: Number(sampleShrink.toFixed(4)),
            calibShrink: Number(calibShrink.toFixed(4)),
            trendShrink: Number(trendPenaltyFactor.toFixed(4))
        },
        apply: (value) => {
            const v = Number(value);
            if (!Number.isFinite(v)) return neutralValue;
            return v * (1 - finalShrink) + neutralValue * finalShrink;
        }
    };
}

// ─────────────────────────────────────────────────────────────────
// IMP-MATH-07: Ponte entre computeAdaptiveSignal e o pipeline do Coach
// ─────────────────────────────────────────────────────────────────
export function computeAdaptiveCoachWeight(scores = []) {
    const signal = computeAdaptiveSignal(scores);
    
    // Rampa contínua C⁰ a partir de effectiveN = 1 (elimina salto 0 → 0.37 em effectiveN = 1.5)
    if (signal.effectiveN <= 1.05) {
        return {
            confidenceWeight: 0,
            effectiveN: Number(signal.effectiveN.toFixed(2)),
            trendStrength: 0,
            ciInflation: 1,
            adaptiveWinsor: signal.adaptiveWinsor
        };
    }

    const sampleOnsetGate = Math.min(1, Math.max(0, (signal.effectiveN - 1) / 1.5));
    const nConfidence = Math.min(1, signal.effectiveN / 15);
    const trendUncertainty = Math.min(1, signal.trendStrength / 2.5); 
    
    const rawWeight = nConfidence * 0.7 + (1 - trendUncertainty) * 0.3;
    const confidenceWeight = Math.max(0, Math.min(1, rawWeight * sampleOnsetGate));

    return {
        confidenceWeight: Number(confidenceWeight.toFixed(4)),
        effectiveN: Number(signal.effectiveN.toFixed(2)),
        trendStrength: Number(signal.trendStrength.toFixed(4)),
        ciInflation: Number(signal.ciInflation.toFixed(4)),
        adaptiveWinsor: signal.adaptiveWinsor
    };
}
/**
 * Calcula a retenção real usando o algoritmo FSRS (Free Spaced Repetition Scheduler).
 */
export const calculateSafeRetention = (horasDesdeEstudo, forcaMemoria, dificuldade = 0.5) => {
    const baseline = 0.2;
    
    const safeHoras = toFiniteNumber(horasDesdeEstudo, 0);
    const safeForca = toFiniteNumber(forcaMemoria, 1);
    const safeDiff = toFiniteNumber(dificuldade, 0.5);

    const tempoDias = Math.max(0, safeHoras / 24);
    
    const difficultyFactor = 1 - (clamp(safeDiff, 0.1, 1.0) * 0.35); 
    
    const baseStability = Math.exp(safeForca * 0.45) * difficultyFactor;
    // T-010 FIX: Estabilidade não deve ser infinita e deve ter piso realista.
    const stability = clamp(baseStability, 0.5, 365);
    
    const retrievability = Math.pow(1 + tempoDias / (9 * stability), -1);
    
    const finalRetention = Number.isFinite(retrievability) ? retrievability : 0; 
    
    return clamp(finalRetention, baseline, 1.0);
};
