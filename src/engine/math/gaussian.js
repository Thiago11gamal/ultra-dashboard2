// src/engine/math/gaussian.js
import { getPercentile } from './percentile.js';
import { MIN_SD_FLOOR } from './constants.js';
import { mulberry32 } from '../random.js';

/**
 * Standard normal survival probability P(X > z). Uses Abramowitz & Stegun
 * 26.2.17 for |z| <= 8 and a continued fraction in the tails.
 */
export function normalCDF_complement(z) {
    if (z === Number.POSITIVE_INFINITY) return 0;
    if (z === Number.NEGATIVE_INFINITY) return 1;
    if (Number.isNaN(z)) return 0.5;
    if (z > 37) return 0;
    if (z < -37) return 1;
    const absZ = Math.abs(z);
    if (absZ > 8) {
        let cf = absZ;
        for (let k = 15; k >= 1; k--) {
            cf = absZ + k / cf;
        }
        const pTail = (0.3989422804014327 * Math.exp(-0.5 * absZ * absZ)) / cf;
        return z > 0 ? pTail : 1 - pTail;
    }
    const t = 1 / (1 + 0.2316419 * absZ);
    const d = 0.3989422804014327 * Math.exp(-z * z / 2);
    let p = d * t * (0.3193815 + t * (-0.3565638 + t * (1.781478 + t * (-1.821256 + t * 1.330274))));
    return z > 0 ? p : 1 - p;
}

/**
 * Standard Normal PDF: φ(z) = (1/√(2π)) · exp(-z²/2)
 */
export function normalPDF(z) {
    if (!Number.isFinite(z)) return 0;
    return 0.3989422804014327 * Math.exp(-0.5 * z * z);
}

/**
 * Média Exata da Normal Truncada em [a, b] com parâmetros (μ, σ).
 */
export function truncatedNormalMean(mean, sd, a, b) {
    if (!Number.isFinite(sd) || sd <= 1e-10) return Math.max(a, Math.min(b, mean));
    
    const alpha = (a - mean) / sd;
    const beta = (b - mean) / sd;
    
    let denominator;
    let phiAlpha;

    if (alpha > 0 && beta > 0) {
        // Evita cancelamento catastrófico na cauda direita usando a Função de Sobrevivência (S)
        const sAlpha = normalCDF_complement(alpha);
        const sBeta = normalCDF_complement(beta);
        denominator = sAlpha - sBeta;
        phiAlpha = 1 - sAlpha;
    } else if (alpha < 0 && beta < 0) {
        // Evita cancelamento catastrófico na cauda esquerda usando simetria: Φ(z) = S(-z)
        const sNegBeta = normalCDF_complement(-beta);
        const sNegAlpha = normalCDF_complement(-alpha);
        denominator = sNegBeta - sNegAlpha;
        phiAlpha = sNegAlpha;
    } else {
        phiAlpha = 1 - normalCDF_complement(alpha);
        const phiBeta = 1 - normalCDF_complement(beta);
        denominator = phiBeta - phiAlpha;
    }
    
    if (denominator < 1e-15) return Math.max(a, Math.min(b, mean));
    
    const pdfAlpha = normalPDF(alpha);
    const pdfBeta = normalPDF(beta);
    
    const truncMean = mean + sd * (pdfAlpha - pdfBeta) / denominator;
    return Math.max(a, Math.min(b, truncMean));
}
// ✅ LOTE-04 FIX: `let` para permitir reset real (o worker chama a cada mensagem)
let rngCache = new WeakMap();

export const generateGaussian = (rng = Math.random) => {
    if (typeof rng !== 'function') rng = Math.random;
    if (rngCache.has(rng)) {
        const result = rngCache.get(rng);
        rngCache.delete(rng);
        return result;
    }

    let u1 = 0, u2 = 0;
    let attempts = 0;
    
    while (u1 === 0 && attempts < 100) {
        u1 = rng(); 
        attempts++;
    }
    if (u1 === 0) u1 = 1e-15;
    
    let attemptsU2 = 0;
    while (u2 === 0 && attemptsU2 < 100) {
        u2 = rng();
        attemptsU2++;
    }
    if (u2 === 0) u2 = 1e-15;
    
    const mag = Math.sqrt(-2.0 * Math.log(u1));
    const z0 = mag * Math.cos(2.0 * Math.PI * u2);
    const z1 = mag * Math.sin(2.0 * Math.PI * u2);
    
    rngCache.set(rng, z1);
    return z0;
};

// ✅ LOTE-04 FIX: antes era no-op. Agora descarta sobras de Box-Muller
// (2º valor cacheado) entre execuções do worker, garantindo isolamento.
export function resetGaussianCache() {
    rngCache = new WeakMap();
}

export function asymmetricGaussian(x, mean, sdLeft, sdRight, heightFactor = 1) {
    const rawSd = x < mean ? sdLeft : sdRight;
    const currentSd = Math.max(1e-6, rawSd);
    // Removemos o normFactor do cálculo final para normalizar o pico visual (Peak = heightFactor),
    // de forma idêntica à normalização (invMaxY) feita pelo gerador KDE, evitando achatamento total.
    return heightFactor * Math.exp(-0.5 * Math.pow((x - mean) / currentSd, 2));
}

export function generateGaussianPoints(xMin, xMax, steps, mean, sdLeft, sdRight, heightFactor, xp, yp) {
    const points = [];
    const safeXp = typeof xp === 'function' ? xp : (v) => v;
    const safeYp = typeof yp === 'function' ? yp : (v) => v;
    const safeSteps = Number.isFinite(steps) ? Math.max(1, Math.floor(steps)) : 1;
    const stepSize = (xMax - xMin) / safeSteps;

    for (let i = 0; i <= safeSteps; i++) {
        const x = xMin + stepSize * i;
        const y = asymmetricGaussian(x, mean, sdLeft, sdRight, heightFactor);
        points.push({ x, y });
    }

    if (mean >= xMin && mean <= xMax) {
        points.push({ x: mean, y: asymmetricGaussian(mean, mean, sdLeft, sdRight, heightFactor) });
    }

    return points
        .sort((a, b) => a.x - b.x)
        .map(p => ({ x: safeXp(p.x), y: safeYp(p.y) }));
}

export function generateKDE(allScores, projectedMean, projectedSD, safeSimulations, minScore = 0, maxScore = 100) {
    if (!Number.isFinite(minScore) || !Number.isFinite(maxScore) || minScore >= maxScore) {
        return [];
    }
    if (!allScores || allScores.length === 0) return [];

    const safeDomain = Math.max(1e-6, maxScore - minScore);
    const safeMean = Number.isFinite(projectedMean) ? projectedMean : ((minScore + maxScore) / 2);
    const safeSD = (Number.isFinite(projectedSD) && projectedSD > 0) ? projectedSD : (safeDomain * 0.1);

    const slack = Math.max(safeDomain * 0.05, safeSD * 0.5, 1.0);
    let plotMin = Math.max(minScore - slack, safeMean - 3.5 * safeSD);
    let plotMax = Math.min(maxScore + slack, safeMean + 3.5 * safeSD);

    const vMin = minScore - slack;
    const vMax = maxScore + slack;

    if (plotMax - plotMin < 1) {
        plotMin = Math.max(vMin, safeMean - 0.5);
        plotMax = Math.min(vMax, safeMean + 0.5);

        if (plotMax >= maxScore && maxScore - minScore >= 1) plotMin = Math.max(vMin, plotMax - 1);
        if (plotMin <= minScore && maxScore - minScore >= 1) plotMax = Math.min(vMax, plotMin + 1);
    }

    const plotSteps = 200; 
    const stepSize = (plotMax - plotMin) / plotSteps;

    const safeSimCount = Number.isFinite(safeSimulations) && safeSimulations > 0
        ? safeSimulations
        : Math.max(1, allScores.length);
    const iqr = getPercentile(allScores, 0.75, true) - getPercentile(allScores, 0.25, true);
    const scottFactor = iqr > 0 ? Math.min(safeSD, iqr / 1.34) : safeSD;
    const h = 0.9 * scottFactor * Math.pow(safeSimCount, -0.2);

    const BIN_COUNT = 300;
    const binWidth = (plotMax - plotMin) / BIN_COUNT;

    const finiteH = Number.isFinite(h) && h > 0 ? h : 0;
    
    const minPhysicalBandwidth = Math.max(1e-9, (plotMax - plotMin) * 0.015); 
    
    const bandwidth = Math.max(minPhysicalBandwidth, finiteH, binWidth * 2, safeSD * 0.15);
    const bins = new Float32Array(BIN_COUNT);

    for (let i = 0; i < allScores.length; i++) {
        let s = Math.max(minScore, Math.min(maxScore, allScores[i]));
        if (s > plotMax || s < plotMin) continue;
        const idx = Math.min(BIN_COUNT - 1, Math.floor((s - plotMin) / binWidth));
        bins[idx]++;
    }

    const invBandwidth = 1 / bandwidth;

    const normFactor = 1 / (Math.max(1, safeSimCount) * Math.max(1e-10, bandwidth) * 2.506628274631);

    const xOut = new Float64Array(plotSteps + 1);
    const densityOut = new Float64Array(plotSteps + 1);
    let maxY = 0;

    for (let i = 0; i <= plotSteps; i++) {
        const x = plotMin + i * stepSize;
        let density = 0;
        if (x < minScore || x > maxScore) {
            density = 0;
        } else {
            for (let j = 0; j < BIN_COUNT; j++) {
                if (bins[j] === 0) continue;
                const binX = plotMin + (j + 0.5) * binWidth;

                const dist = (x - binX) * invBandwidth;
                const distReflMin = (x - (2 * minScore - binX)) * invBandwidth;
                const distReflMax = (x - (2 * maxScore - binX)) * invBandwidth;

                if (Math.abs(dist) < 4.0 || Math.abs(distReflMin) < 4.0 || Math.abs(distReflMax) < 4.0) {
                    let localDensity = Math.exp(-0.5 * dist * dist);
                    localDensity += Math.exp(-0.5 * distReflMin * distReflMin);
                    localDensity += Math.exp(-0.5 * distReflMax * distReflMax);
                    density += bins[j] * localDensity;
                }
            }
            density *= normFactor;
        }

        if (density > maxY) maxY = density;
        xOut[i] = x;
        densityOut[i] = density;
    }

    let totalArea = 0;
    let kahanC = 0;
    for (let i = 1; i <= plotSteps; i++) {
        const area = (densityOut[i] + densityOut[i-1]) * stepSize * 0.5;
        const y = area - kahanC;
        const t = totalArea + y;
        kahanC = (t - totalArea) - y;
        totalArea = t;
    }
        
    const normFactor2 = totalArea > 1e-15 ? 1 / totalArea : 1;
    const invMaxY = maxY > 1e-15 ? 1 / maxY : 0;

    const finalPlot = new Array(plotSteps + 1);
    for (let i = 0; i <= plotSteps; i++) {
        const den = Math.max(0, densityOut[i]);
        finalPlot[i] = {
            x: Number(xOut[i].toFixed(2)),
            y: Number((den * invMaxY).toFixed(4)), 
            density: den * normFactor2
        };
    }
    
    return finalPlot;
}

// Coeficientes da aproximação racional de Peter Acklam para a CDF normal inversa
const ACKLAM_A = [-3.969683028665376e+01, 2.209460984245205e+02, -2.759285104469687e+02, 1.383577518672690e+02, -3.066479806614716e+01, 2.506628277459239e+00];
const ACKLAM_B = [-5.447609879822406e+01, 1.615858368580409e+02, -1.556989798598866e+02, 6.680131188771972e+01, -1.328068155288572e+01];
const ACKLAM_C = [-7.784894002430293e-03, -3.223964580411365e-01, -2.400758277161838e+00, -2.549732539343734e+00, 4.374664141464968e+00, 2.938163982698783e+00];
const ACKLAM_D = [7.784695709041462e-03, 3.224671290700398e-01, 2.445134137142996e+00, 3.754408661907416e+00];

export function inverseNormalCDF(p) {
    if (!Number.isFinite(p)) return 0;
    if (p <= 0) return -8; 
    if (p >= 1) return 8;  

    const pLow = 0.02425;
    const pHigh = 1 - pLow;

    if (p < pLow) {
        const q = Math.sqrt(-2 * Math.log(p));
        return (((((ACKLAM_C[0] * q + ACKLAM_C[1]) * q + ACKLAM_C[2]) * q + ACKLAM_C[3]) * q + ACKLAM_C[4]) * q + ACKLAM_C[5]) /
               ((((ACKLAM_D[0] * q + ACKLAM_D[1]) * q + ACKLAM_D[2]) * q + ACKLAM_D[3]) * q + 1);
    }
    if (p <= pHigh) {
        const q = p - 0.5;
        const r = q * q;
        return (((((ACKLAM_A[0] * r + ACKLAM_A[1]) * r + ACKLAM_A[2]) * r + ACKLAM_A[3]) * r + ACKLAM_A[4]) * r + ACKLAM_A[5]) * q /
               (((((ACKLAM_B[0] * r + ACKLAM_B[1]) * r + ACKLAM_B[2]) * r + ACKLAM_B[3]) * r + ACKLAM_B[4]) * r + 1);
    }
    const q = Math.sqrt(-2 * Math.log(1 - p));
    return -(((((ACKLAM_C[0] * q + ACKLAM_C[1]) * q + ACKLAM_C[2]) * q + ACKLAM_C[3]) * q + ACKLAM_C[4]) * q + ACKLAM_C[5]) /
            ((((ACKLAM_D[0] * q + ACKLAM_D[1]) * q + ACKLAM_D[2]) * q + ACKLAM_D[3]) * q + 1);
}

export function sampleTruncatedNormal(mean, sd, min, max, rng, options = {}) {
    // BUG: parâmetros inválidos precisam retornar valor determinístico e dentro do range.
    const rawLo = Number.isFinite(min) ? min : 0;
    const rawHi = Number.isFinite(max) ? max : 100;
    const lo = Math.min(rawLo, rawHi);
    const hi = Math.max(rawLo, rawHi);

    const safeMean = Number.isFinite(mean) ? mean : (lo + hi) / 2;
    const safeSd = Number.isFinite(sd) && sd > MIN_SD_FLOOR ? sd : MIN_SD_FLOOR;

    if (hi - lo < 1e-12) {
        return Math.max(lo, Math.min(hi, safeMean));
    }

    if (safeSd <= MIN_SD_FLOOR) {
        return Math.max(lo, Math.min(hi, safeMean));
    }

    const alpha = (lo - safeMean) / safeSd;
    const beta = (hi - safeMean) / safeSd;
    let diff;
    let cdfMin;

    if (alpha > 0 && beta > 0) {
        const sAlpha = normalCDF_complement(alpha);
        const sBeta = normalCDF_complement(beta);
        diff = sAlpha - sBeta;
        cdfMin = 1 - sAlpha;
    } else if (alpha < 0 && beta < 0) {
        const sNegBeta = normalCDF_complement(-beta);
        const sNegAlpha = normalCDF_complement(-alpha);
        diff = sNegBeta - sNegAlpha;
        cdfMin = sNegAlpha;
    } else {
        cdfMin = 1 - normalCDF_complement(alpha);
        const cdfMax = 1 - normalCDF_complement(beta);
        diff = cdfMax - cdfMin;
    }

    // BUG: diff minúsculo em caudas extremas podia gerar p inválido/NaN.
    if (!Number.isFinite(diff) || diff < 1e-16) {
        return Math.max(lo, Math.min(hi, safeMean));
    }

    const strictDeterminism = options && options.strict === true;
    let effectiveRng = rng;
    if (typeof effectiveRng !== 'function') {
        if (strictDeterminism) {
            throw new Error('STRICT_DETERMINISM: sampleTruncatedNormal requires a deterministic RNG function');
        }
        if (!globalThis.__MC_WARNED_FALLBACK_RNG__) {
            console.warn('sampleTruncatedNormal: no RNG provided, using deterministic fallback');
            globalThis.__MC_WARNED_FALLBACK_RNG__ = true;
        }
        effectiveRng = mulberry32(42);
    }

    let sampledU;
    try {
        sampledU = effectiveRng();
    } catch {
        sampledU = 0.5;
    }

    const u = Number.isFinite(sampledU) ? Math.max(0, Math.min(1, sampledU)) : 0.5;
    const p = cdfMin + u * diff;

    // BUG: p exatamente 0/1 pode estourar inverseNormalCDF.
    const safeP = Math.min(1 - 1e-12, Math.max(1e-12, p));
    const zScore = inverseNormalCDF(safeP);

    if (!Number.isFinite(zScore)) {
        return Math.max(lo, Math.min(hi, (lo + hi) / 2));
    }

    const rawScore = safeMean + (zScore * safeSd);
    return Math.max(lo, Math.min(hi, rawScore));
}

export function truncatedNormalFromUniform(mean, sd, min, max, u) {
    const rawLo = Number.isFinite(min) ? min : 0;
    const rawHi = Number.isFinite(max) ? max : 100;
    const lo = Math.min(rawLo, rawHi);
    const hi = Math.max(rawLo, rawHi);

    const safeMean = Number.isFinite(mean) ? mean : (lo + hi) / 2;
    const safeSd = Number.isFinite(sd) && sd > MIN_SD_FLOOR ? sd : MIN_SD_FLOOR;

    if (hi - lo < 1e-12) return Math.max(lo, Math.min(hi, safeMean));
    if (safeSd <= MIN_SD_FLOOR) return Math.max(lo, Math.min(hi, safeMean));

    const safeU = Number.isFinite(u) ? Math.max(0, Math.min(1, u)) : 0.5;

    const alpha = (lo - safeMean) / safeSd;
    const beta = (hi - safeMean) / safeSd;

    let diff;
    let cdfMin;

    if (alpha > 0 && beta > 0) {
        const sAlpha = normalCDF_complement(alpha);
        const sBeta = normalCDF_complement(beta);
        diff = sAlpha - sBeta;
        cdfMin = 1 - sAlpha;
    } else if (alpha < 0 && beta < 0) {
        const sNegBeta = normalCDF_complement(-beta);
        const sNegAlpha = normalCDF_complement(-alpha);
        diff = sNegBeta - sNegAlpha;
        cdfMin = sNegAlpha;
    } else {
        cdfMin = 1 - normalCDF_complement(alpha);
        const cdfMax = 1 - normalCDF_complement(beta);
        diff = cdfMax - cdfMin;
    }

    if (!Number.isFinite(diff) || diff < 1e-16) {
        return Math.max(lo, Math.min(hi, safeMean));
    }

    const p = cdfMin + safeU * diff;
    const safeP = Math.min(1 - 1e-12, Math.max(1e-12, p));
    const zScore = inverseNormalCDF(safeP);

    if (!Number.isFinite(zScore)) {
        return Math.max(lo, Math.min(hi, (lo + hi) / 2));
    }

    const rawScore = safeMean + (zScore * safeSd);
    return Math.max(lo, Math.min(hi, rawScore));
}

export function ensurePositiveSemiDefinite(matrix, baseJitter = 1e-9) {
    // BUG: matriz inválida podia propagar undefined/NaN para Kalman/covariância.
    if (!Array.isArray(matrix) || matrix.length === 0) return [];

    const size = matrix.length;
    const safeMatrix = matrix.map(row => Array.isArray(row) ? row.slice() : []);

    for (let i = 0; i < size; i++) {
        if (!Array.isArray(safeMatrix[i]) || safeMatrix[i].length !== size) {
            safeMatrix[i] = new Array(size).fill(0);
        }
    }

    // Simetrizar e limpar valores não-finitos.
    for (let i = 0; i < size; i++) {
        for (let j = 0; j < size; j++) {
            const a = Number.isFinite(safeMatrix[i][j]) ? safeMatrix[i][j] : 0;
            const b = Number.isFinite(safeMatrix[j][i]) ? safeMatrix[j][i] : 0;
            const v = (a + b) / 2;
            safeMatrix[i][j] = v;
            safeMatrix[j][i] = v;
        }
    }

    let jitter = Number.isFinite(baseJitter) && baseJitter > 0 ? baseJitter : 1e-9;

    // Reforço diagonal progressivo.
    for (let attempt = 0; attempt < 6; attempt++) {
        const candidate = safeMatrix.map((row, idx) =>
            row.map((v, jdx) => (idx === jdx ? v + jitter : v))
        );

        try {
            const L = choleskyDecomposition(candidate);
            let ok = true;
            for (let k = 0; k < L.length; k++) {
                if (!Number.isFinite(L[k][k]) || L[k][k] <= 0) { ok = false; break; }
            }
            if (ok) return candidate;
        } catch {
            // continue
        }
        jitter *= 10;
    }

    // Fallback: matriz diagonal com variâncias positivas.
    return safeMatrix.map((row, idx) =>
        row.map((v, jdx) => (idx === jdx ? Math.max(Math.abs(v), jitter) : 0))
    );
}

export function choleskyDecomposition(matrix) {
    if (!Array.isArray(matrix) || matrix.length === 0) return [];
    const n = matrix.length;
    if (matrix.some(row => !Array.isArray(row) || row.length !== n)) {
        throw new Error('CHOLESKY_INVALID_MATRIX: matriz deve ser quadrada');
    }

    const lower = Array.from({ length: n }, () => Array(n).fill(0));
    const EPS = 1e-12;

    // ✅ PERF FIX: buffer pré-alocado para soma de Kahan
    // Evita alocação de new Array(j) a cada iteração
    const sumBuffer = new Float64Array(n);

    for (let i = 0; i < n; i++) {
        for (let j = 0; j <= i; j++) {
            let sum = 0;
            let c = 0; // compensador Kahan

            if (j > 0) {
                // Preencher buffer e somar com Kahan inline
                for (let k = 0; k < j; k++) {
                    sumBuffer[k] = lower[i][k] * lower[j][k];
                }
                for (let k = 0; k < j; k++) {
                    const y = sumBuffer[k] - c;
                    const t = sum + y;
                    c = (t - sum) - y;
                    sum = t;
                }
            }

            if (j === i) {
                const diag = Number(matrix[i][i]) - sum;
                if (!Number.isFinite(diag) || diag <= EPS) {
                    throw new Error(`CHOLESKY_NOT_POSITIVE_DEFINITE: pivot ${i} = ${diag}`);
                }
                lower[i][j] = Math.sqrt(diag);
            } else {
                const denom = lower[j][j];
                if (!(denom > EPS)) {
                    throw new Error(`CHOLESKY_ZERO_PIVOT: pivot ${j}`);
                }
                const value = (Number(matrix[i][j]) - sum) / denom;
                if (!Number.isFinite(value)) {
                    throw new Error(`CHOLESKY_NONFINITE: elemento ${i},${j}`);
                }
                lower[i][j] = value;
            }
        }
    }

    return lower;
}

export function applyCovariance(choleskyLower, zVector, targetVector) {
    if (!choleskyLower || !zVector || choleskyLower.length !== zVector.length) {
        if (targetVector && zVector && targetVector !== zVector) {
            for(let i=0; i<zVector.length; i++) targetVector[i] = zVector[i];
            return targetVector;
        }
        return zVector ? (targetVector === zVector ? targetVector : [...zVector]) : [];
    }
    const n = zVector.length;
    const isInPlace = (targetVector === zVector);
    const result = targetVector || Array(n).fill(0);
    
    if (isInPlace) {
        // Iteração reversa garante estabilidade na mutação do próprio buffer em modo in-place
        for (let i = n - 1; i >= 0; i--) {
            let sum = 0;
            for (let j = 0; j <= i; j++) {
                sum += choleskyLower[i][j] * zVector[j];
            }
            result[i] = sum;
        }
    } else {
        for (let i = 0; i < n; i++) result[i] = 0;
        for (let i = 0; i < n; i++) {
            for (let j = 0; j <= i; j++) {
                result[i] += choleskyLower[i][j] * zVector[j];
            }
        }
    }
    return result;
}

const LANCZOS_COEFFS = [
    676.5203681218851,
    -1259.1392167224028,
    771.32342877765313,
    -176.61502916214059,
    12.507343278686905,
    -0.13857109526572012,
    9.9843695780195716e-6,
    1.5056327351493116e-7,
];

/**
 * Log-Gamma function ln(Γ(z)) via Lanczos approximation (g=7, n=9) + Euler reflection for z < 0.5.
 */
export function logGamma(z) {
    const x = Number(z);
    if (!Number.isFinite(x) || x <= 0) return 0;
    if (x < 0.5) {
        return Math.log(Math.PI) - Math.log(Math.sin(Math.PI * x)) - logGamma(1 - x);
    }
    const shifted = x - 1;
    let sum = 0.99999999999980993;
    for (let i = 0; i < LANCZOS_COEFFS.length; i++) {
        sum += LANCZOS_COEFFS[i] / (shifted + i + 1);
    }
    const t = shifted + 7.5;
    return 0.5 * Math.log(2 * Math.PI) + (shifted + 0.5) * Math.log(t) - t + Math.log(sum);
}

export function logBeta(a, b) {
    return logGamma(a) + logGamma(b) - logGamma(a + b);
}

function betacf(a, b, x) {
    const MAXIT = 200;
    const EPS = 3e-14;
    const FPMIN = 1e-30;
    const qab = a + b;
    const qap = a + 1.0;
    const qam = a - 1.0;
    let c = 1.0;
    let d = 1.0 - (qab * x) / qap;
    if (Math.abs(d) < FPMIN) d = FPMIN;
    d = 1.0 / d;
    let h = d;

    for (let m = 1; m <= MAXIT; m++) {
        const m2 = 2 * m;
        let aa = (m * (b - m) * x) / ((qam + m2) * (a + m2));
        d = 1.0 + aa * d;
        if (Math.abs(d) < FPMIN) d = FPMIN;
        c = 1.0 + aa / c;
        if (Math.abs(c) < FPMIN) c = FPMIN;
        d = 1.0 / d;
        h *= d * c;

        aa = (-(a + m) * (qab + m) * x) / ((a + m2) * (qap + m2));
        d = 1.0 + aa * d;
        if (Math.abs(d) < FPMIN) d = FPMIN;
        c = 1.0 + aa / c;
        if (Math.abs(c) < FPMIN) c = FPMIN;
        d = 1.0 / d;
        const del = d * c;
        h *= del;
        if (Math.abs(del - 1.0) < EPS) break;
    }
    return h;
}

/**
 * Regularized Incomplete Beta function I_x(a, b) via Lentz's continued fraction.
 */
export function regularizedIncompleteBeta(x, a, b) {
    if (x <= 0) return 0;
    if (x >= 1) return 1;
    const lnBeta = logBeta(a, b);
    const bt = Math.exp(a * Math.log(x) + b * Math.log(1.0 - x) - lnBeta);
    if (x < (a + 1.0) / (a + b + 2.0)) {
        return (bt * betacf(a, b, x)) / a;
    }
    return 1.0 - (bt * betacf(b, a, 1.0 - x)) / b;
}

/**
 * Quantil exato da distribuição Beta(a, b) via aproximação inicial de Wilson-Hilferty
 * refinada por Newton-Raphson salvaguardado com bisseção.
 */
export function betaQuantile(p, alpha, beta) {
    const a = Math.max(1e-4, Number(alpha) || 1);
    const b = Math.max(1e-4, Number(beta) || 1);
    const prob = Math.max(1e-6, Math.min(1 - 1e-6, Number(p) || 0.5));

    const mean = a / (a + b);
    const variance = (a * b) / ((a + b) ** 2 * (a + b + 1));
    const sd = Math.sqrt(Math.max(1e-12, variance));

    const z = inverseNormalCDF(prob);
    let x = Math.max(1e-6, Math.min(1 - 1e-6, mean + z * sd));

    const lnB = logBeta(a, b);
    let lo = 1e-9;
    let hi = 1 - 1e-9;

    for (let iter = 0; iter < 25; iter++) {
        const cdf = regularizedIncompleteBeta(x, a, b);
        const err = cdf - prob;
        if (Math.abs(err) < 1e-9) break;
        if (err < 0) lo = Math.max(lo, x);
        else hi = Math.min(hi, x);

        const logPdf = (a - 1) * Math.log(x) + (b - 1) * Math.log(1 - x) - lnB;
        const pdf = Math.exp(logPdf);
        if (Number.isFinite(pdf) && pdf > 1e-12) {
            const nextX = x - err / pdf;
            if (nextX > lo && nextX < hi) {
                x = nextX;
            } else {
                x = 0.5 * (lo + hi);
            }
        } else {
            x = 0.5 * (lo + hi);
        }
    }

    return Math.max(0, Math.min(1, x));
}


