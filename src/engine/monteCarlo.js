import { getSafeScore } from '../utils/scoreHelper.js';
import { mulberry32 } from './random.js';
import {
    normalCDF_complement,
    generateKDE,
    sampleTruncatedNormal,
    truncatedNormalMean,
    ensurePositiveSemiDefinite,
    choleskyDecomposition,
    applyCovariance,
    inverseNormalCDF,
    truncatedNormalFromUniform
} from './math/gaussian.js';
import { monteCarloSimulation } from './projection.js';
export { monteCarloSimulation, sampleTruncatedNormal };

import { getPercentile } from './math/percentile.js';
import { kahanSum } from './math/kahan.js';
import { getConfidenceMultiplier } from '../utils/adaptiveMath.js';
import { buildCovarianceMatrix, INTER_SUBJECT_CORRELATION } from './variance.js';
import { getDateKey } from '../utils/dateHelper.js';
import { getCachedSimulation, setCachedSimulation, clearSimulationCache } from './simulationCache.js';

export { getPercentile };

const DEFAULT_SIMULATIONS = 5000;
const MAX_SIMULATIONS = 50000;
const TARGET_PROB_SE = 0.008;
const DEFAULT_DOMAIN_MIN = 0;
const DEFAULT_DOMAIN_MAX = 100;

function toFiniteNumber(value, fallback = 0) {
    if (value === null || value === undefined || typeof value === 'boolean' || String(value).trim() === '') return fallback;
    const num = Number(value);
    return Number.isFinite(num) ? num : fallback;
}

function clamp(value, min, max) {
    return Math.max(min, Math.min(max, value));
}

function sanitizeDomain(minScore, maxScore) {
    const rawMin = toFiniteNumber(minScore, DEFAULT_DOMAIN_MIN);
    const rawMax = toFiniteNumber(maxScore, DEFAULT_DOMAIN_MAX);

    if (rawMin <= rawMax) {
        return { minScore: rawMin, maxScore: rawMax };
    }

    return { minScore: rawMax, maxScore: rawMin };
}

/**
 * Solves for the underlying Gaussian location parameter `mu` such that the truncated normal
 * on [domainMin, domainMax] matches `targetMean`.
 */
function solveTruncatedNormalMu(targetMean, sd, domainMin, domainMax) {
    const safeTarget = clamp(toFiniteNumber(targetMean, (domainMin + domainMax) / 2), domainMin, domainMax);
    if (!Number.isFinite(sd) || sd <= 0) return safeTarget;

    const distMin = safeTarget - domainMin;
    const distMax = domainMax - safeTarget;
    if (distMin >= sd * 1.5 && distMax >= sd * 1.5) return safeTarget;

    const domainSpan = Math.max(1e-9, domainMax - domainMin);
    const spread = Math.max(sd * 30, domainSpan * 3);
    let muLow = domainMin - spread;
    let muHigh = domainMax + spread;
    let muParam = safeTarget;
    const tol = Math.max(1e-7, domainSpan * 0.0001);

    for (let iter = 0; iter < 35; iter++) {
        const currentTruncMean = truncatedNormalMean(muParam, sd, domainMin, domainMax);
        if (!Number.isFinite(currentTruncMean)) break;

        const error = currentTruncMean - safeTarget;
        if (Math.abs(error) < tol) break;

        if (error > 0) muHigh = muParam;
        else muLow = muParam;

        muParam = (muLow + muHigh) / 2;
    }

    return Number.isFinite(muParam) ? muParam : safeTarget;
}

function sanitizeSimulations(simulations) {
    const normalized = Math.floor(toFiniteNumber(simulations, DEFAULT_SIMULATIONS));
    return clamp(normalized, 1, MAX_SIMULATIONS);
}

function sanitizeSubjects(subjects, defaultMin = DEFAULT_DOMAIN_MIN, defaultMax = DEFAULT_DOMAIN_MAX) {
    if (!Array.isArray(subjects)) return [];

    return subjects.filter(Boolean).map(s => {
        const safeMean = toFiniteNumber(s?.mean, 0);
        const safeSd = Math.max(1e-6, toFiniteNumber(s?.sd, 1));
        const hasMinCutoff = s?.minCutoff !== undefined && s?.minCutoff !== null && s?.minCutoff !== '';
        const safeMinCutoff = hasMinCutoff ? toFiniteNumber(s.minCutoff, 0) : null;
        const safeMinScore = toFiniteNumber(s?.minScore, defaultMin);
        const safeMaxScore = toFiniteNumber(s?.maxScore, defaultMax);
        const safeImmunity = toFiniteNumber(s?.immunityFactor, 1.0);
        const safeWeight = Math.max(1e-6, toFiniteNumber(s?.weight, 1));   // ✅ LOTE-01

        return {
            ...s,
            mean: safeMean,
            sd: safeSd,
            hasMinCutoff,
            minCutoff: safeMinCutoff,
            minScore: safeMinScore,
            maxScore: safeMaxScore,
            immunityFactor: safeImmunity,
            weight: safeWeight                                              // ✅ LOTE-01
        };
    });
}

export function recommendSimulationCount(targetProb = 0.7, targetSE = TARGET_PROB_SE, minSims = 2000, maxSims = MAX_SIMULATIONS) {
    const p = Math.max(0.05, Math.min(0.95, targetProb));
    const varBernoulli = p * (1 - p);
    const needed = Math.ceil(varBernoulli / (targetSE * targetSE));
    return clamp(needed, minSims, maxSims);
}

function hashSeedString(seedText) {
    let h = 2166136261;
    for (let i = 0; i < seedText.length; i++) {
        h ^= seedText.charCodeAt(i);
        h = Math.imul(h, 16777619);
    }
    return h >>> 0;
}

function generateStableSeed(historyCount, categoryName, _targetScore, _currentMean) {
    let h = 2166136261;

    const safeCatId = typeof categoryName === 'object' && categoryName !== null
        ? String(categoryName.id || categoryName.name || 'global')
        : String(categoryName || 'global');

    const safeHistoryCount = toFiniteNumber(historyCount, 0);
    const safeTarget = toFiniteNumber(_targetScore, 0);
    const safeMeanInt = Number.isFinite(Number(_currentMean)) ? Math.floor(Number(_currentMean) * 10) : 0;

    const seedStr = `${safeHistoryCount}-${safeCatId}-${safeTarget}-${safeMeanInt}`;

    for (let i = 0; i < seedStr.length; i++) {
        h ^= seedStr.charCodeAt(i);
        h = Math.imul(h, 16777619);
    }

    return h >>> 0;
}

export function simulateNormalDistribution(
    meanOrObj,
    sd,
    targetScore,
    simulations,
    seed,
    currentMean,
    categoryName,
    bayesianCI,
    historyLength = 0
) {
    let mean = typeof meanOrObj === 'number' ? meanOrObj : 0;
    let minScore = DEFAULT_DOMAIN_MIN;
    let maxScore = DEFAULT_DOMAIN_MAX;

    let subjects = [];
    let historicalCutoffs = [];
    let flashcardImmunity = 1.0;

    if (typeof meanOrObj === 'object' && meanOrObj !== null) {
        mean = meanOrObj.mean ?? mean;
        sd = meanOrObj.sd ?? sd;
        targetScore = meanOrObj.targetScore ?? targetScore;
        simulations = meanOrObj.simulations ?? simulations;
        seed = meanOrObj.seed ?? seed;
        currentMean = meanOrObj.currentMean ?? currentMean;
        categoryName = meanOrObj.categoryName ?? categoryName;
        bayesianCI = meanOrObj.bayesianCI ?? bayesianCI;
        minScore = meanOrObj.minScore ?? minScore;
        maxScore = meanOrObj.maxScore ?? maxScore;
        historyLength = meanOrObj.historyLength ?? 0;
        subjects = meanOrObj.subjects ?? [];
        historicalCutoffs = meanOrObj.historicalCutoffs ?? [];
        flashcardImmunity = meanOrObj.flashcardImmunity ?? 1.0;
    }

    const sanitizedBounds = sanitizeDomain(minScore, maxScore);
    minScore = sanitizedBounds.minScore;
    maxScore = sanitizedBounds.maxScore;

    mean = Number(mean);
    if (!Number.isFinite(mean)) mean = (minScore + maxScore) / 2;

    subjects = sanitizeSubjects(subjects, minScore, maxScore);

    const rawCutoffs = Array.isArray(historicalCutoffs)
        ? historicalCutoffs
        : Object.values(historicalCutoffs || {});
    historicalCutoffs = rawCutoffs
        .filter(v => v !== null && v !== undefined && typeof v !== 'boolean' && String(v).trim() !== '')
        .map(Number)
        .filter(n => Number.isFinite(n) && n >= minScore && n <= maxScore);

    flashcardImmunity = toFiniteNumber(flashcardImmunity, 1.0);
    historyLength = Math.max(0, Math.floor(toFiniteNumber(historyLength, 0)));

    if (!meanOrObj?.simulations && !simulations) {
        const refMean = Number.isFinite(currentMean) ? currentMean
            : Number.isFinite(mean) ? mean
                : (minScore + maxScore) / 2;
        const domain = Math.max(1, maxScore - minScore);
        const roughProb = Math.max(0.1, Math.min(0.9, (refMean - minScore) / domain));
        simulations = recommendSimulationCount(roughProb);
    }

    const safeDomain = sanitizeDomain(minScore, maxScore);
    minScore = safeDomain.minScore;
    maxScore = safeDomain.maxScore;

    const safeMean = clamp(toFiniteNumber(mean, (minScore + maxScore) / 2), minScore, maxScore);
    const safeCurrentMean = toFiniteNumber(currentMean, safeMean);

    const sdNum = toFiniteNumber(sd, NaN);
    const hasExplicitDeterministicSD = Number.isFinite(sdNum) && sdNum <= 0;
    const isExplicitCoachSD = Number.isFinite(sdNum) && sdNum > 0;

    let safeSD = Number.isFinite(sdNum) && sdNum > 0 ? sdNum : 0;

    if (bayesianCI) {
        const directBayesianSD = toFiniteNumber(bayesianCI.sd, NaN);
        if (Number.isFinite(directBayesianSD) && directBayesianSD > 0) {
            safeSD = directBayesianSD;
        } else {
            const hasUnclampedBounds = bayesianCI.unclampedHigh !== undefined && bayesianCI.unclampedLow !== undefined;
            let high = bayesianCI.unclampedHigh !== undefined ? bayesianCI.unclampedHigh : bayesianCI.ciHigh;
            let low = bayesianCI.unclampedLow !== undefined ? bayesianCI.unclampedLow : bayesianCI.ciLow;

            high = toFiniteNumber(high, NaN);
            low = toFiniteNumber(low, NaN);

            if (Number.isFinite(high) && Number.isFinite(low) && high < low) {
                const tmp = high;
                high = low;
                low = tmp;
            }

            if (Number.isFinite(high) && Number.isFinite(low)) {
                const effectiveN = Math.max(1, toFiniteNumber(bayesianCI.n, historyLength || 1));
                const tMultiplier = getConfidenceMultiplier(effectiveN, { allowFractional: true });

                let inferredSD = (high - low) / (tMultiplier * 2);
                const distToBoundary = Math.min(safeMean - minScore, maxScore - safeMean);

                // Só compensar truncamento de borda se os limites vieram truncados (sem unclampedLow/unclampedHigh)
                if (!hasUnclampedBounds && Number.isFinite(inferredSD) && inferredSD >= 1e-10) {
                    if (distToBoundary < inferredSD * 1.5) {
                        const correctionFactor = 1 + (1 - distToBoundary / (inferredSD * 1.5));
                        inferredSD *= Math.min(1.5, correctionFactor);
                    }
                }

                if (Number.isFinite(inferredSD) && inferredSD > 0) {
                    safeSD = inferredSD;
                }
            }
        }
    }

    if (!Number.isFinite(safeSD) || safeSD < 0) safeSD = 0;

    if (!hasExplicitDeterministicSD && historyLength < 15 && !bayesianCI && !isExplicitCoachSD) {
        const rangeMassa = (maxScore - minScore) > 0 ? (maxScore - minScore) : maxScore;
        const floorVolatility = rangeMassa * 0.04;
        const confidence = Math.min(1, historyLength / 8);
        safeSD = (safeSD * confidence) + (floorVolatility * (1 - confidence));
    }

    const safeFlashcardImmunity = toFiniteNumber(flashcardImmunity, 1.0);

    if (safeFlashcardImmunity < 1.0 && safeSD > 0) {
        safeSD = safeSD * Math.max(0.80, safeFlashcardImmunity);
    }

    if (!Number.isFinite(safeSD) || safeSD < 0) safeSD = 0;

    const effectiveTarget = clamp(toFiniteNumber(targetScore, minScore), minScore, maxScore);
    const safeSimulations = sanitizeSimulations(simulations);

    if (safeSD < 1e-5) {
        // ✅ FIX: Com sd ≈ 0, a distribuição é degenerada.
        // Usar comparação com tolerância relativa ao domínio.
        const domainWidth = Math.max(1e-9, maxScore - minScore);
        const EPS = domainWidth * 1e-6;
        let prob;
        if (safeMean > effectiveTarget + EPS) {
            prob = 100;
        } else if (safeMean < effectiveTarget - EPS) {
            prob = 0;
        } else {
            prob = 50; // Fronteira exata
        }

        const kdeOffset = Math.max(1e-4, domainWidth * 0.001);
        return {
            simulationCount: safeSimulations,
            probability: prob,
            analyticalProbability: prob,
            recommendedProbability: prob,
            probabilityPolicy: 'deterministic',
            mean: safeMean,
            sd: 0,
            sdVisual: 0,
            sdLeft: 0,
            sdRight: 0,
            ci95StatLow: safeMean,
            ci95StatHigh: safeMean,
            ci95Low: safeMean,
            ci95High: safeMean,
            ci95VisualLow: safeMean,
            ci95VisualHigh: safeMean,
            ci95VisualClamped: false,
            currentMean: safeCurrentMean,
            projectedMean: safeMean,
            projectedSD: 0,
            kdeData: [
                safeMean > minScore ? { x: safeMean - kdeOffset, y: 0, density: 0 } : null,
                { x: safeMean, y: 1, density: 1 },
                safeMean < maxScore ? { x: safeMean + kdeOffset, y: 0, density: 0 } : null
            ].filter(Boolean),
            drift: 0,
            volatility: 0,
            minScore,
            maxScore,
            method: bayesianCI ? 'bayesian_static_hybrid' : 'deterministic'
        };
    }

    const hasCustomSeed = seed !== undefined && seed !== null && typeof seed !== 'boolean' && String(seed).trim() !== '';
    const numericSeed = toFiniteNumber(seed, NaN);
    const stableSeed = Number.isFinite(numericSeed)
        ? (numericSeed >>> 0)
        : (hasCustomSeed
            ? hashSeedString(String(seed).trim())
            : generateStableSeed(historyLength, categoryName, targetScore, safeCurrentMean));

    const rng = mulberry32(stableSeed);

    let success = 0;
    let welfordMean = 0;
    let welfordM2 = 0;
    let welfordCount = 0;

    const allScores = new Float64Array(safeSimulations);

    const muParam = solveTruncatedNormalMu(safeMean, safeSD, minScore, maxScore);

    let cutoffsMean = 0;
    let cutoffsSD = 0;
    let cutoffsMuParam = 0;

    const numericCutoffs = historicalCutoffs;
    const hasCutoffs = numericCutoffs.length > 0;

    if (hasCutoffs) {
        cutoffsMean = kahanSum(numericCutoffs) / numericCutoffs.length;

        if (numericCutoffs.length > 1) {
            const devs = numericCutoffs.map(v => Math.pow(v - cutoffsMean, 2));
            cutoffsSD = Math.sqrt(Math.max(0, kahanSum(devs) / (numericCutoffs.length - 1)));
        } else {
            cutoffsSD = Math.max(1e-6, (maxScore - minScore) * 0.025, Math.abs(cutoffsMean) * 0.05);
        }

        if (!Number.isFinite(cutoffsSD) || cutoffsSD <= 0) {
            cutoffsSD = Math.max(1e-6, (maxScore - minScore) * 0.025, Math.abs(cutoffsMean) * 0.05);
        }
        cutoffsMuParam = solveTruncatedNormalMu(cutoffsMean, cutoffsSD, minScore, maxScore);
    }

    // ✅ LOTE-01 FIX (C1): o score composto deve amostrar TODAS as matérias.
    // Antes, apenas matérias com minCutoff > 0 entravam aqui, e o score global
    // era sobrescrito pela média SÓ delas — as demais eram descartadas da
    // probabilidade silenciosamente. minCutoff agora só afeta a restrição de
    // aprovação (passedMins), nunca a composição do score.
    const allSubjects = sanitizeSubjects(subjects, minScore, maxScore).filter(s => {
        const w = Number(s?.weight);
        return Number.isFinite(w) && w > 1e-6;
    });
    const subjectStats = allSubjects.map(s => {
        const safeSd = Math.max(1e-6, toFiniteNumber(s.sd, 1));
        const safeImmunity = toFiniteNumber(s.immunityFactor, 1.0);
        return {
            ...s,
            sd: safeSd * Math.min(1, Math.max(0.80, safeImmunity))
        };
    });

    let subjectCholesky = null;

    if (subjectStats.length > 1) {
        const adaptiveRhoContext = meanOrObj?.simuladoRows
            ? {
                simuladoRows: meanOrObj.simuladoRows,
                categoryNames: subjectStats.map(s => String(s?.name ?? s?.id ?? 'subject')),
                minScore,
                maxScore
            }
            : null;

        try {
            // Gaussian Copula: decompor a matriz de CORRELAÇÃO R (sd = 1).
            // Desta forma, Z = L*W possui variância unitária e u = Phi(Z) é genuinamente
            // uniforme em (0, 1), permitindo que truncatedNormalFromUniform aplique
            // o desvio padrão real de cada matéria sem inflar a variância ao quadrado.
            const corrStats = subjectStats.map(s => ({ ...s, sd: 1 }));
            const corr = buildCovarianceMatrix(corrStats, null, INTER_SUBJECT_CORRELATION, adaptiveRhoContext);
            const psdCorr = ensurePositiveSemiDefinite(corr);
            subjectCholesky = choleskyDecomposition(psdCorr);
        } catch (err) {
            console.warn('[MonteCarlo] Cholesky falhou, usando disciplinas independentes:', err?.message || err);
            subjectCholesky = null;
        }

        // ✅ FIX BUG-06: Validar e substituir elementos quase-zero na diagonal da Cholesky
        // Previne singularidades na multiplicação downstream que arruínam as simulações
        if (subjectCholesky) {
            for (let i = 0; i < subjectCholesky.length; i++) {
                let modifiedRow = false;
                if (!Number.isFinite(subjectCholesky[i][i]) || subjectCholesky[i][i] < 1e-8) {
                    subjectCholesky[i][i] = 1e-8;
                    modifiedRow = true;
                }
                if (modifiedRow) {
                    let rowSq = 0;
                    for (let k = 0; k <= i; k++) {
                        const v = Number.isFinite(subjectCholesky[i][k]) ? subjectCholesky[i][k] : 0;
                        subjectCholesky[i][k] = v;
                        rowSq += v * v;
                    }
                    const rowNorm = Math.sqrt(rowSq);
                    if (rowNorm > 1e-12) {
                        for (let k = 0; k <= i; k++) subjectCholesky[i][k] /= rowNorm;
                    }
                }
            }
        }
    }

    const choleskySize = subjectStats.length;

    // Buffers pré-alocados (reutilizados em todas as 5000 simulações)
    const independentBuffer = choleskySize > 0 ? new Float64Array(choleskySize) : null;
    const latentBuffer = choleskySize > 0 ? new Float64Array(choleskySize) : null;
    const sampledSubjectsBuffer = choleskySize > 0 ? new Float64Array(choleskySize) : null;

    const globalRange = Math.max(1e-9, maxScore - minScore);

    // Pré-computar parâmetros das marginais mantendo o domínio nativo de cada matéria
    const subjectParams = subjectStats.map(s => {
        const subjDomain = sanitizeDomain(
            toFiniteNumber(s.minScore, minScore),
            toFiniteNumber(s.maxScore, maxScore)
        );
        const sRange = Math.max(1e-9, subjDomain.maxScore - subjDomain.minScore);
        const effMean = clamp(toFiniteNumber(s.mean, subjDomain.minScore), subjDomain.minScore, subjDomain.maxScore);
        const effSd = Math.max(1e-6, toFiniteNumber(s.sd, 1));
        return {
            id: (s.id !== null && s.id !== undefined && s.id !== '') ? s.id : (s.name || 'subject'),
            name: s.name || s.id || 'Disciplina',
            examGroup: s.examGroup || null,
            mean: effMean,
            muParam: solveTruncatedNormalMu(effMean, effSd, subjDomain.minScore, subjDomain.maxScore),
            sd: effSd,
            minScore: subjDomain.minScore,
            maxScore: subjDomain.maxScore,
            sRange,
            hasMinCutoff: s.hasMinCutoff ?? (s?.minCutoff !== undefined && s?.minCutoff !== null && s?.minCutoff !== ''),
            minCutoff: toFiniteNumber(s.minCutoff, 0),
            weight: Math.max(1e-6, toFiniteNumber(s.weight, 1)),
            immunityFactor: toFiniteNumber(s.immunityFactor, 1.0)
        };
    });

    const groupCutoffs = (meanOrObj && typeof meanOrObj === 'object' && meanOrObj.examGroupCutoffs && typeof meanOrObj.examGroupCutoffs === 'object')
        ? meanOrObj.examGroupCutoffs
        : null;
    const subjectFailCounts = new Uint32Array(choleskySize);
    const groupFailCounts = new Map();
    let failedGlobalOnly = 0;
    let failedMinOnly = 0;
    let failedBoth = 0;

    for (let i = 0; i < safeSimulations; i++) {
        let currentTarget = effectiveTarget;

        if (hasCutoffs) {
            currentTarget = sampleTruncatedNormal(cutoffsMuParam, cutoffsSD, minScore, maxScore, rng);
            if (!Number.isFinite(currentTarget)) currentTarget = effectiveTarget;
        }

        let score = clamp(safeMean, minScore, maxScore);
        if (subjectParams.length === 0) {
            const drawnScore = sampleTruncatedNormal(muParam, safeSD, minScore, maxScore, rng);
            if (Number.isFinite(drawnScore)) score = drawnScore;
        }

        let passedMins = true;
        const groupSums = groupCutoffs ? new Map() : null;
        const groupWeights = groupCutoffs ? new Map() : null;

        if (subjectParams.length > 0) {
            let subjectSum = 0;
            let weightSum = 0;

            if (subjectCholesky && choleskySize > 1) {
                for (let k = 0; k < choleskySize; k++) {
                    const rawU = rng();
                    const u = Number.isFinite(rawU) ? Math.max(1e-12, Math.min(1 - 1e-12, rawU)) : 0.5;
                    independentBuffer[k] = inverseNormalCDF(u);
                }

                applyCovariance(subjectCholesky, independentBuffer, latentBuffer);

                for (let j = 0; j < choleskySize; j++) {
                    const sp = subjectParams[j];
                    const u = 1 - normalCDF_complement(latentBuffer[j]);
                    sampledSubjectsBuffer[j] = truncatedNormalFromUniform(
                        sp.muParam, sp.sd, sp.minScore, sp.maxScore, u
                    );
                }
            } else {
                for (let j = 0; j < choleskySize; j++) {
                    const sp = subjectParams[j];
                    sampledSubjectsBuffer[j] = sampleTruncatedNormal(
                        sp.muParam, sp.sd, sp.minScore, sp.maxScore, rng
                    );
                }
            }

            for (let j = 0; j < choleskySize; j++) {
                const sp = subjectParams[j];
                const rawSample = sampledSubjectsBuffer[j];
                const subjScore = Number.isFinite(rawSample)
                    ? clamp(rawSample, sp.minScore, sp.maxScore)
                    : sp.mean;
                if (!Number.isFinite(rawSample) || (sp.hasMinCutoff && sp.minCutoff !== null && subjScore < sp.minCutoff)) {
                    passedMins = false;
                    subjectFailCounts[j] += 1;
                }
                const globalSubjScore = (sp.minScore === minScore && sp.maxScore === maxScore)
                    ? subjScore
                    : minScore + ((subjScore - sp.minScore) / sp.sRange) * globalRange;
                subjectSum += globalSubjScore * sp.weight;
                weightSum += sp.weight;
                if (groupSums && sp.examGroup) {
                    groupSums.set(sp.examGroup, (groupSums.get(sp.examGroup) || 0) + globalSubjScore * sp.weight);
                    groupWeights.set(sp.examGroup, (groupWeights.get(sp.examGroup) || 0) + sp.weight);
                }
            }

            if (groupCutoffs && groupSums) {
                for (const [grp, gCut] of Object.entries(groupCutoffs)) {
                    const cutNum = Number(gCut);
                    const gW = groupWeights.get(grp) || 0;
                    if (Number.isFinite(cutNum) && cutNum > minScore && gW > 0) {
                        const gScore = groupSums.get(grp) / gW;
                        if (gScore < cutNum) {
                            passedMins = false;
                            groupFailCounts.set(grp, (groupFailCounts.get(grp) || 0) + 1);
                        }
                    }
                }
            }

            score = weightSum > 0 ? subjectSum / weightSum : score;
        }

        const passedGlobal = score >= currentTarget;
        if (passedGlobal && passedMins) {
            success++;
        } else if (!passedGlobal && passedMins) {
            failedGlobalOnly++;
        } else if (passedGlobal && !passedMins) {
            failedMinOnly++;
        } else {
            failedBoth++;
        }

        allScores[i] = score;

        welfordCount++;
        const delta = score - welfordMean;
        welfordMean += delta / welfordCount;
        welfordM2 += delta * (score - welfordMean);
    }

    const projectedMeanRaw = welfordMean;
    const projectedMean = Number.isFinite(projectedMeanRaw) ? projectedMeanRaw : safeMean;

    const rawProjectedVar = welfordCount > 1 ? welfordM2 / (welfordCount - 1) : 0;
    const projectedSD = Math.sqrt(Math.max(0, Number.isFinite(rawProjectedVar) ? rawProjectedVar : 0));

    allScores.sort();

    const statisticalCi95Low = getPercentile(allScores, 0.025, true);
    const statisticalCi95High = getPercentile(allScores, 0.975, true);
    const empMedian = getPercentile(allScores, 0.5, true);
    const rawLeft = getPercentile(allScores, 0.158655, true);
    const rawRight = getPercentile(allScores, 0.841345, true);

    let rawLow = statisticalCi95Low;
    let rawHigh = statisticalCi95High;

    const empiricalProbability = (success / safeSimulations) * 100;

    const posteriorAlpha = success + 0.5;
    const posteriorBeta = (safeSimulations - success) + 0.5;
    const bayesEmpiricalProbability = (posteriorAlpha / (posteriorAlpha + posteriorBeta)) * 100;

    const displayMeanRaw = bayesianCI ? safeMean : projectedMean;
    const safeDisplayMean = clamp(toFiniteNumber(displayMeanRaw, safeMean), minScore, maxScore);

    const range = (maxScore - minScore) > 0 ? (maxScore - minScore) : maxScore;
    const MIN_SPREAD = Math.max(0.5, range * 0.005);

    const clampedDisplayMean = safeDisplayMean;
    const wasVisualCIClamped = (rawHigh - rawLow < MIN_SPREAD);

    if (wasVisualCIClamped) {
        const availableSpan = maxScore - minScore;

        if (availableSpan < MIN_SPREAD) {
            rawLow = minScore;
            rawHigh = maxScore;
        } else {
            rawLow = Math.max(minScore, clampedDisplayMean - MIN_SPREAD / 2);
            rawHigh = Math.min(maxScore, clampedDisplayMean + MIN_SPREAD / 2);

            if (rawHigh === maxScore && rawHigh - rawLow < MIN_SPREAD) {
                rawLow = Math.max(minScore, maxScore - MIN_SPREAD);
            } else if (rawLow === minScore && rawHigh - rawLow < MIN_SPREAD) {
                rawHigh = Math.min(maxScore, minScore + MIN_SPREAD);
            }
        }
    }

    if (!Number.isFinite(rawLow)) rawLow = minScore;
    if (!Number.isFinite(rawHigh)) rawHigh = maxScore;

    const displayLow = rawLow;
    const displayHigh = rawHigh;

    const effectiveNForSD = bayesianCI
        ? Math.max(1, toFiniteNumber(bayesianCI.n, historyLength || 1))
        : Math.max(1, historyLength || 1);

    const tMultiplierForSDRaw = getConfidenceMultiplier(effectiveNForSD, { allowFractional: true });
    const tMultiplierForSD = Number.isFinite(tMultiplierForSDRaw) && tMultiplierForSDRaw > 0
        ? tMultiplierForSDRaw
        : 3.92;

    const rawVisualSD = wasVisualCIClamped
        ? (rawHigh - rawLow) / (tMultiplierForSD * 2)
        : projectedSD;

    const visualSD = Number.isFinite(rawVisualSD) ? Math.max(0, rawVisualSD) : projectedSD;

    const safePhi = (v) => Number.isFinite(v) ? v : 0;

    const phiMin = safePhi(normalCDF_complement((minScore - muParam) / safeSD));
    const phiMax = safePhi(normalCDF_complement((maxScore - muParam) / safeSD));
    const phiTarget = safePhi(normalCDF_complement((effectiveTarget - muParam) / safeSD));

    let rawTruncNormFactor = phiMin - phiMax;
    if (!Number.isFinite(rawTruncNormFactor)) rawTruncNormFactor = 0;

    const isUnderflowStress = rawTruncNormFactor < 1e-15;

    const clampedPhiTarget = Number.isFinite(phiTarget)
        ? Math.max(phiMax, Math.min(phiMin, phiTarget))
        : phiMax;

    let truncNormFactor = isUnderflowStress ? 1e-6 : rawTruncNormFactor;
    if (!Number.isFinite(truncNormFactor) || truncNormFactor <= 0) truncNormFactor = 1e-6;

    let analyticalProbability;
    const hasSubjOrGroupCutoffs = Boolean(groupCutoffs && Object.keys(groupCutoffs).length > 0) ||
        subjectParams.some(s => s.hasMinCutoff && Number.isFinite(s.minCutoff) && s.minCutoff > s.minScore);

    if (effectiveTarget >= maxScore && !hasCutoffs) {
        analyticalProbability = 0;
    } else if (effectiveTarget <= minScore && !hasCutoffs && !hasSubjOrGroupCutoffs) {
        analyticalProbability = 100;
    } else {
        analyticalProbability = (isUnderflowStress || hasCutoffs || subjectParams.length > 0)
            ? bayesEmpiricalProbability
            : ((clampedPhiTarget - phiMax) / truncNormFactor) * 100;
    }

    if (!Number.isFinite(analyticalProbability)) analyticalProbability = empiricalProbability;

    const finalAnalyticalProbability = analyticalProbability;

    const finiteEmpiricalProbability = Number.isFinite(bayesEmpiricalProbability) ? bayesEmpiricalProbability : 0;
    const finiteAnalyticalProbability = Number.isFinite(finalAnalyticalProbability) ? finalAnalyticalProbability : 0;

    const empiricalVsAnalyticalGap = Math.abs(finiteEmpiricalProbability - finiteAnalyticalProbability);

    const lowSimulation = safeSimulations < 1200;
    const highTruncationStress = isUnderflowStress || truncNormFactor < 1e-6;

    const pHat = finiteEmpiricalProbability / 100;
    const empiricalStdErrRaw = Math.sqrt(Math.max(1e-12, (pHat * (1 - pHat)) / Math.max(1, safeSimulations))) * 100;
    const empiricalStdErr = Number.isFinite(empiricalStdErrRaw) ? empiricalStdErrRaw : 0;

    const GOLD_STANDARD_SIMS = 15000;
    const empiricalConfidence = Math.min(1, Math.max(0, safeSimulations / GOLD_STANDARD_SIMS));
    const truncationPenalty = highTruncationStress ? 0.55 : 1;
    const uncertaintyScaledGap = empiricalVsAnalyticalGap / Math.max(1, empiricalStdErr * 2.2);
    const disagreementPenalty = Math.max(0.35, 1 - (uncertaintyScaledGap / 6));

    // Quando há notas de corte por disciplina (hasCutoffs) ou composição multivariada de matérias,
    // a CDF normal univariada ignora eliminações conjuntas e truncamentos heterogêneos.
    const analyticalCap = hasCutoffs || hasSubjOrGroupCutoffs ? 0 : (subjectParams.length > 0 ? 0.25 : 0.9);
    const analyticalWeight = Math.min(analyticalCap, Math.max(0, (1 - empiricalConfidence) * truncationPenalty * disagreementPenalty));

    const blendedProbability = (finiteAnalyticalProbability * analyticalWeight)
        + (finiteEmpiricalProbability * (1 - analyticalWeight));

    const recommendedProbability = Number.isFinite(blendedProbability) ? blendedProbability : finiteEmpiricalProbability;

    const safeEmpMedian = toFiniteNumber(empMedian, safeMean);
    const safeRawLeft = toFiniteNumber(rawLeft, safeMean);
    const safeRawRight = toFiniteNumber(rawRight, safeMean);

    const diagnostics = {
        simulationCount: safeSimulations,
        empiricalStdErr: Number(empiricalStdErr.toFixed(3)),
        analyticalWeight: Number(analyticalWeight.toFixed(3)),
        rhoUsed: null,
        effectiveN: Math.max(1, toFiniteNumber(historyLength, safeSimulations / 10)),
        shrinkageApplied: null,
        volatilitySources: {
            withinSubject: Number(safeSD.toFixed(2)),
            betweenSubjectContribution: 0
        },
        convergence: {
            targetSE: TARGET_PROB_SE,
            achievedSE: Number((empiricalStdErr / 100).toFixed(4)),
            sufficient: (empiricalStdErr / 100) < TARGET_PROB_SE * 1.5
        },
        policy: lowSimulation ? 'low_sample' : (highTruncationStress ? 'truncated' : 'standard'),
        flashcardImmunityApplied: safeFlashcardImmunity < 1.0 ? Number(safeFlashcardImmunity.toFixed(3)) : null
    };

    return {
        simulationCount: safeSimulations,
        probability: finiteEmpiricalProbability,
        analyticalProbability: finiteAnalyticalProbability,
        recommendedProbability,
        probabilityPolicy: lowSimulation
            ? 'blended_low_sample_policy'
            : (highTruncationStress ? 'blended_truncated_policy' : 'blended_adaptive_policy'),
        analyticalWeight,
        empiricalStdErr,
        empiricalProbabilityRaw: empiricalProbability,
        empiricalProbabilityBayes: finiteEmpiricalProbability,
        mean: safeDisplayMean,
        sd: projectedSD,
        sdVisual: visualSD,
        sdLeft: Math.max(
            Math.max((maxScore - minScore) * 0.001, 1e-6),
            Math.max(0, safeEmpMedian - safeRawLeft)
        ),
        sdRight: Math.max(
            Math.max((maxScore - minScore) * 0.001, 1e-6),
            Math.max(0, safeRawRight - safeEmpMedian)
        ),
        ci95StatLow: statisticalCi95Low,
        ci95StatHigh: statisticalCi95High,
        ci95Low: displayLow,
        ci95High: displayHigh,
        ci95VisualLow: displayLow,
        ci95VisualHigh: displayHigh,
        ci95VisualClamped: wasVisualCIClamped,
        ciConformalLow: statisticalCi95Low,
        ciConformalHigh: statisticalCi95High,
        currentMean: safeCurrentMean,
        projectedMean,
        projectedSD,
        kdeData: generateKDE(allScores, projectedMean, projectedSD, safeSimulations, minScore, maxScore),
        drift: 0,
        volatility: safeSD,
        minScore,
        maxScore,
        method: bayesianCI ? 'bayesian_static_hybrid' : 'normal',
        riskDecomposition: {
            passedAllPct: Number(((success / safeSimulations) * 100).toFixed(1)),
            failedGlobalOnlyPct: Number(((failedGlobalOnly / safeSimulations) * 100).toFixed(1)),
            failedMinCutoffOnlyPct: Number(((failedMinOnly / safeSimulations) * 100).toFixed(1)),
            failedBothPct: Number(((failedBoth / safeSimulations) * 100).toFixed(1)),
            subjectEliminationRates: subjectParams
                .map((sp, idx) => ({
                    id: sp.id,
                    name: sp.name,
                    minCutoff: sp.hasMinCutoff ? sp.minCutoff : null,
                    eliminationPct: Number(((subjectFailCounts[idx] / safeSimulations) * 100).toFixed(1)),
                }))
                .filter((r) => r.eliminationPct > 0 || r.minCutoff !== null)
                .sort((a, b) => b.eliminationPct - a.eliminationPct),
            groupEliminationRates: Array.from(groupFailCounts.entries())
                .map(([group, count]) => ({
                    group,
                    minCutoff: Number.isFinite(Number(groupCutoffs?.[group])) ? Number(groupCutoffs[group]) : null,
                    eliminationPct: Number(((count / safeSimulations) * 100).toFixed(1)),
                }))
                .sort((a, b) => b.eliminationPct - a.eliminationPct),
        },
        diagnostics
    };
}

/**
 * Análise de Sensibilidade (Diagrama de Tornado + Simulador What-If).
 * Varia cada disciplina em ±deltaPct sobre o mesmo motor Cholesky + minCutoff.
 */
export function runTornadoSensitivity({
    subjects = [],
    targetScore = 80,
    minScore = 0,
    maxScore = 100,
    historicalCutoffs = [],
    examGroupCutoffs = null,
    simuladoRows = null,
    deltaPct = 10,
    simulations = 1500,
    overrides = {},
} = {}) {
    const safeSubjects = sanitizeSubjects(subjects, minScore, maxScore);
    if (!safeSubjects.length) {
        return { baseProbability: 0, baseMean: 0, baseRisk: null, items: [] };
    }

    const applyOverrides = (list) => list.map((s) => {
        const rawKey = (s.id !== null && s.id !== undefined && s.id !== '') ? s.id : s.name;
        const key = String(rawKey);
        const shift = Number(overrides[rawKey] ?? overrides[key] ?? 0);
        const sRange = Math.max(1e-6, s.maxScore - s.minScore);
        const deltaPoints = (shift / 100) * sRange;
        return {
            ...s,
            mean: clamp(s.mean + deltaPoints, s.minScore, s.maxScore),
        };
    });

    const baseSubjects = applyOverrides(safeSubjects);
    const totalWeight = baseSubjects.reduce((acc, s) => acc + s.weight, 0) || 1;
    const weightedMean = (list) => {
        const gRange = Math.max(1e-6, maxScore - minScore);
        return list.reduce((acc, s) => {
            const sRange = Math.max(1e-6, s.maxScore - s.minScore);
            const norm = minScore + ((s.mean - s.minScore) / sRange) * gRange;
            return acc + (norm * s.weight) / totalWeight;
        }, 0);
    };

    // Common Random Numbers (CRN): mesma seed entre base / up / down elimina ruído MC (~±4pp)
    // e garante monotonicidade estrita P(up) >= P(base) >= P(down).
    const crnSeed = `tornado-crn-${baseSubjects.length}-${Math.round(targetScore)}-${Math.round(deltaPct)}`;
    const runOne = (list) => simulateNormalDistribution({
        mean: weightedMean(list),
        sd: Math.max(1, (maxScore - minScore) * 0.08),
        targetScore,
        simulations,
        seed: crnSeed,
        minScore,
        maxScore,
        subjects: list,
        historicalCutoffs,
        examGroupCutoffs,
        ...(Array.isArray(simuladoRows) && simuladoRows.length > 0 ? { simuladoRows } : {}),
    });

    const baseRes = runOne(baseSubjects);
    const baseProbRaw = baseRes.probability;
    const baseProb = Number(baseProbRaw.toFixed(1));

    const items = baseSubjects.map((subj, idx) => {
        const sRange = Math.max(1e-6, subj.maxScore - subj.minScore);
        const stepPts = (Math.abs(deltaPct) / 100) * sRange;

        const upList = baseSubjects.map((s, j) => (j === idx ? { ...s, mean: clamp(s.mean + stepPts, s.minScore, s.maxScore) } : s));
        const downList = baseSubjects.map((s, j) => (j === idx ? { ...s, mean: clamp(s.mean - stepPts, s.minScore, s.maxScore) } : s));

        const upRes = runOne(upList);
        const downRes = runOne(downList);

        const upside = Number((upRes.probability - baseProbRaw).toFixed(1));
        const downside = Number((downRes.probability - baseProbRaw).toFixed(1));
        const swing = Number((upRes.probability - downRes.probability).toFixed(1));

        return {
            id: (subj.id !== null && subj.id !== undefined && subj.id !== '') ? subj.id : (subj.name || `s-${idx}`),
            name: subj.name ?? subj.id ?? `Matéria ${idx + 1}`,
            weight: subj.weight,
            currentMean: Number(subj.mean.toFixed(1)),
            probUp: Number(upRes.probability.toFixed(1)),
            probDown: Number(downRes.probability.toFixed(1)),
            upside,
            downside,
            swing: Math.abs(swing),
        };
    }).sort((a, b) => b.swing - a.swing);

    return {
        baseProbability: baseProb,
        baseMean: Number(baseRes.projectedMean.toFixed(1)),
        baseRisk: baseRes.riskDecomposition,
        deltaPct: Math.abs(deltaPct),
        items,
    };
}


function hashObject(obj) {
    try {
        return JSON.stringify(obj, (key, value) => {
            if (typeof value === 'function') return `[fn:${key}]`;
            if (value === undefined) return `[undefined:${key}]`;
            if (typeof value === 'bigint') return value.toString();
            return value;
        });
    } catch {
        return null;
    }
}

export function runMonteCarloAnalysis(params = {}, ...legacyArgs) {
    let resolvedParams = params;
    if (Array.isArray(params)) {
        const [meta, projectionDays, simulations, options] = legacyArgs;
        resolvedParams = {
            values: params,
            meta,
            projectionDays,
            simulations,
            ...(options && typeof options === 'object' ? options : {})
        };
    } else if (!params || typeof params !== 'object') {
        console.warn("[MC Engine] Fallback acionado. 'runMonteCarloAnalysis' requer objeto. Ignorando chamada bruta.");
        return monteCarloSimulation([], 85, 90, 5000, {});
    }

    // ✅ LOTE-04 FIX (A4): aceitar chave pré-computada (ex.: pureStatsHash do hook)
    // para evitar JSON.stringify de payloads enormes a cada chamada.
    const cacheKey = (typeof resolvedParams.cacheKey === 'string' && resolvedParams.cacheKey.length > 0)
        ? resolvedParams.cacheKey
        : hashObject(resolvedParams);
    const cached = getCachedSimulation(cacheKey);
    if (cached) return cached;

    const {
        values = [],
        dates = [],
        meta = 0,
        targetScore: objTargetScore,
        simulations = 5000,
        projectionDays = 90,
        forcedVolatility: objForcedVolatility,
        forcedBaseline: objForcedBaseline,
        currentMean: objCurrentMean,
        minScore: objMinScore,
        maxScore: objMaxScore,
        subjects: objSubjects,
        historicalCutoffs: objHistoricalCutoffs,
        cacheKey: _providedCacheKey, // ✅ LOTE-04: não vazar para mergedOptions
        ...options
    } = resolvedParams;

    const safeDomain = sanitizeDomain(objMinScore, objMaxScore);
    const domainMin = safeDomain.minScore;
    const domainMax = safeDomain.maxScore;

    const rawResolvedTarget = objTargetScore ?? Number(meta || 0);
    const resolvedTarget = clamp(toFiniteNumber(rawResolvedTarget, domainMin), domainMin, domainMax);

    const safeSimulations = sanitizeSimulations(simulations);
    // ✅ LOTE-03 FIX: "simular hoje" é um caso de uso válido (effectiveSimulateToday)
    const safeProjectionDays = Math.max(0, Math.floor(toFiniteNumber(projectionDays, 90)));

    const safeSubjects = objSubjects === undefined ? undefined : sanitizeSubjects(objSubjects, domainMin, domainMax);

    const safeHistoricalCutoffs = objHistoricalCutoffs === undefined
        ? undefined
        : (Array.isArray(objHistoricalCutoffs)
            ? objHistoricalCutoffs
                .filter(v => v !== null && v !== undefined && typeof v !== 'boolean' && String(v).trim() !== '')
                .map(Number)
                .filter(n => Number.isFinite(n) && n >= domainMin && n <= domainMax)
            : []);

    const mergedOptions = {
        forcedVolatility: objForcedVolatility,
        forcedBaseline: objForcedBaseline,
        currentMean: objCurrentMean,
        minScore: domainMin,
        maxScore: domainMax,
        subjects: safeSubjects,
        historicalCutoffs: safeHistoricalCutoffs,
        ...options,
    };

    const extractScore = (value) => {
        if (value === null || value === undefined || typeof value === 'boolean') return NaN;
        if (typeof value === 'number') return Number.isFinite(value) ? value : NaN;
        if (typeof value === 'string' && value.trim() === '') return NaN;
        if (value && typeof value === 'object') {
            return getSafeScore(value, domainMax, domainMin);
        }
        return Number(value);
    };

    const safeDates = dates || [];
    const safeValues = values || [];

    const syntheticNowMs = Date.now();
    const history = safeValues
        .map((score, index) => {
            const rawScore = extractScore(score);
            const isNuloOuVazio = rawScore === null || rawScore === undefined || String(rawScore).trim() === '';

            const baseObj = (typeof score === 'object' && score !== null) ? score : {};
            const syntheticDate = getDateKey(new Date(syntheticNowMs - (Math.max(1, safeValues.length) - 1 - index) * 7 * 86400000));
            const cleanedBase = { ...baseObj };
            delete cleanedBase.isPercentage;
            delete cleanedBase.unit;
            delete cleanedBase.scorePct;
            delete cleanedBase.scorePoints;
            delete cleanedBase.sourceMinScore;
            delete cleanedBase.sourceMaxScore;

            return {
                ...cleanedBase,
                score: isNuloOuVazio ? NaN : Number(rawScore),
                date: safeDates[index] || baseObj.date || syntheticDate
            };
        })
        .filter(row => Number.isFinite(row.score));

    const result = monteCarloSimulation(history, resolvedTarget, safeProjectionDays, safeSimulations, mergedOptions);

    if (cacheKey) {
        setCachedSimulation(cacheKey, result);
    }

    return result;
}

export function clearEngineMcCache() {
    clearSimulationCache();
}

export default {
    runMonteCarloAnalysis,
    clearEngineMcCache
};

