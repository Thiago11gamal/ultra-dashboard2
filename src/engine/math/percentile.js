// ==========================================
// SHARED STATISTICAL UTILITIES
// ==========================================

/**
 * Linear interpolation percentile calculator.
 * B1 FIX: Shared between simulateNormalDistribution (monteCarlo.js) and
 * monteCarloSimulation (projection.js) for consistent CI percentile calculation.
 * 
 * @param {Float64Array|Float32Array|number[]} arr - Sorted array of values
 * @param {number} p - Percentile (0 to 1, e.g. 0.025 for 2.5th percentile)
 * @returns {number} Interpolated percentile value
 */
export const getPercentile = (arr, p, isAlreadySorted = false) => {
    if (!arr || arr.length === 0) return 0;

    let sorted;
    if (isAlreadySorted) {
        if (arr instanceof Float64Array || arr instanceof Float32Array) {
            let hasNaN = false;
            for (let i = 0; i < arr.length; i++) {
                if (!Number.isFinite(arr[i])) {
                    hasNaN = true;
                    break;
                }
            }
            if (!hasNaN) {
                sorted = arr;
            } else {
                const finiteData = [];
                for (let i = 0; i < arr.length; i++) {
                    if (Number.isFinite(arr[i])) finiteData.push(arr[i]);
                }
                if (finiteData.length === 0) return 0;
                // Ordenar explicitamente — a ordem original NÃO é confiável com NaNs
                finiteData.sort((a, b) => a - b);
                sorted = new arr.constructor(finiteData);
            }
        } else {
            const toStrictNum = (v) => (v !== null && v !== undefined && typeof v !== 'boolean' && String(v).trim() !== '' && Number.isFinite(Number(v))) ? Number(v) : NaN;
            const hasNaN = arr.some(v => !Number.isFinite(toStrictNum(v)));
            if (!hasNaN && arr.every(v => typeof v === 'number')) {
                sorted = arr;
            } else {
                const finite = Array.from(arr).map(toStrictNum).filter(Number.isFinite);
                if (finite.length === 0) return 0;
                sorted = finite.sort((a, b) => a - b);
            }
        }
    } else if (arr instanceof Float64Array || arr instanceof Float32Array) {
        const finiteData = [];
        for (let i = 0; i < arr.length; i++) {
            if (Number.isFinite(arr[i])) finiteData.push(arr[i]);
        }
        if (finiteData.length === 0) return 0;
        sorted = new arr.constructor(finiteData).sort();
    } else {
        const toStrictNum = (v) => (v !== null && v !== undefined && typeof v !== 'boolean' && String(v).trim() !== '' && Number.isFinite(Number(v))) ? Number(v) : NaN;
        const finite = Array.from(arr).map(toStrictNum).filter(Number.isFinite);
        if (finite.length === 0) return 0;
        sorted = [...finite].sort((a, b) => a - b);
    }

    // NOVAS PROTEÇÕES
    if (!Number.isFinite(Number(p))) return 0;
    const safeP = Number(p);
    if (safeP <= 0) return sorted[0]; // Retorna primeiro elemento se percentil <= 0
    if (safeP >= 1) return sorted[sorted.length - 1]; // Retorna último elemento se percentil >= 1
    
    const idx = (sorted.length - 1) * safeP;
    const lower = Math.floor(idx);
    const upper = Math.ceil(idx);
    if (lower === upper) return sorted[lower];
    const weight = idx - lower;
    return sorted[lower] * (1 - weight) + sorted[upper] * weight;
};

/**
 * Algoritmo Quickselect In-place (Média O(N), Memória O(1))
 * Encontra o k-ésimo menor elemento sem ordenar o array inteiro.
 */
// BUG-AUDIT-09 FIX: Cria cópia defensiva para não corromper o array original.
// O particionamento in-place reordenava o Float64Array do chamador, fazendo
// chamadas subsequentes (ex: iLow, iMedian, iHigh) retornarem valores incorretos.
export const quickSelect = (arr, k) => {
    if (!arr || arr.length === 0) return 0;

    let copy;
    if (arr instanceof Float64Array || arr instanceof Float32Array) {
        let allFinite = true;
        const finite = [];
        for (let i = 0; i < arr.length; i++) {
            if (Number.isFinite(arr[i])) {
                finite.push(arr[i]);
            } else {
                allFinite = false;
            }
        }
        if (finite.length === 0) return 0;
        copy = allFinite ? new arr.constructor(arr) : new arr.constructor(finite);
    } else {
        copy = [];
        for (const value of arr) {
            if (value == null || typeof value === 'boolean' || String(value).trim() === '') continue;
            const numeric = Number(value);
            if (Number.isFinite(numeric)) copy.push(numeric);
        }
        if (copy.length === 0) return 0;
    }

    const rawK = Math.floor(Number(k));
    const safeK = Number.isFinite(rawK)
        ? Math.max(0, Math.min(copy.length - 1, rawK))
        : 0;
    return _quickSelectInPlace(copy, safeK, 0, copy.length - 1);
};

const _quickSelectInPlace = (arr, k, left = 0, right = arr.length - 1) => {
    while (left < right) {
        let pivotIndex = partition(arr, left, right);
        if (pivotIndex === k) return arr[k];
        if (k < pivotIndex) right = pivotIndex - 1;
        else left = pivotIndex + 1;
    }
    return arr[k];
};

function partition(arr, left, right) {
    const pivotIndex = Math.floor((left + right) / 2);
    const pivot = arr[pivotIndex];
    let temp = arr[pivotIndex];
    arr[pivotIndex] = arr[right];
    arr[right] = temp;

    let storeIndex = left;
    for (let i = left; i < right; i++) {
        if (arr[i] < pivot) {
            temp = arr[storeIndex];
            arr[storeIndex] = arr[i];
            arr[i] = temp;
            storeIndex++;
        }
    }

    temp = arr[storeIndex];
    arr[storeIndex] = arr[right];
    arr[right] = temp;
    return storeIndex;
}

export function findScoreForPercentile(targetPercentile, minScore, maxScore, cdfFunction, tolerance = 0.0001) {
  let low = minScore;
  let high = maxScore;
  let maxIter = 100; // Bailout / Trava de segurança
  
  // Tratamento de ponta (Edge case high performers)
  if (targetPercentile >= 0.9999) return maxScore;
  if (targetPercentile <= 0.0001) return minScore;

  for (let i = 0; i < maxIter; i++) {
    const mid = low + (high - low) / 2;
    const currentPercentile = cdfFunction(mid);

    if (!Number.isFinite(currentPercentile)) {
      return mid;
    }

    if (Math.abs(currentPercentile - targetPercentile) <= tolerance) {
      return mid;
    }

    if (currentPercentile < targetPercentile) {
      low = mid;
    } else {
      high = mid;
    }
  }
  
  return low + (high - low) / 2; // Retorna a melhor aproximação ao atingir maxIter
}


