const finite = value => (typeof value === 'number' || (typeof value === 'string' && value.trim()))
  && Number.isFinite(Number(value));

// A mesma regra orienta o ranqueamento e a leitura do intervalo no gráfico.
export function assessCausalEvidence(estimate) {
  const n = estimate?.sampleSize ?? estimate?.diagnostics?.n;
  const sampleSize = finite(n) ? Math.max(0, Number(n)) : 0;
  const hasSample = sampleSize > 0 && finite(estimate?.uplift)
    && !['none', 'insufficient_arms'].includes(estimate?.method);
  const low = estimate?.ci?.low;
  const high = estimate?.ci?.high;
  const hasCi = finite(low) && finite(high) && Number(low) <= Number(high);
  const uplift = finite(estimate?.uplift) ? Number(estimate.uplift) : 0;
  const conclusive = hasSample && hasCi && ((low > 0 && uplift > 0) || (high < 0 && uplift < 0));
  // Sem intervalo, limite a influência. Se o intervalo incluir zero, conserve a utilidade original.
  const precision = conclusive
    ? Math.abs(uplift) / (Math.abs(uplift) + (high - low) / 2)
    : (hasCi || !uplift ? 0 : 0.5);
  return { sampleSize, hasCi, conclusive, influence: hasSample ? precision * sampleSize / (sampleSize + 20) : 0 };
}
