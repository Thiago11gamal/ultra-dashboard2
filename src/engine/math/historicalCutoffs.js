import { kahanSum } from './kahan.js';

export function historicalCutoffDistribution(cutoffs, target, minScore, maxScore) {
    if (!cutoffs.length) return { mean: target, sd: 0 };
    const mean = kahanSum(cutoffs) / cutoffs.length;
    // Com um único corte, a dispersão observada é desconhecida. O prior depende da escala.
    const sd = cutoffs.length === 1
        ? (maxScore - minScore) * 0.025
        : Math.sqrt(kahanSum(cutoffs.map(value => (value - mean) ** 2)) / (cutoffs.length - 1));
    return { mean, sd };
}
