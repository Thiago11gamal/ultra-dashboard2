export function syllabusWeight(value) {
    if (typeof value === 'string') {
        const text = value.trim();
        value = text.includes(',') ? text.replace(/\./g, '').replace(',', '.')
            : (/^[1-9]\d{0,2}(\.\d{3}){2,}$/.test(text) ? text.replace(/\./g, '') : text);
    }
    const parsed = Number(value);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 5;
}

export function relativeWeight(weight, categories) {
    if (!categories.length) return Math.min(10, Math.max(1, weight));
    const weights = categories.filter(Boolean).map(category => syllabusWeight(category.weight));
    const average = weights.length ? weights.reduce((sum, value) => sum + value, 0) / weights.length : weight;
    return Math.min(10, Math.max(1, 5 * weight / average));
}

export function forecastText(probability, simulatedTarget, finalTarget, days) {
    const points = value => value.toLocaleString('pt-BR', { maximumFractionDigits: 2 });
    const intermediate = simulatedTarget < finalTarget - 0.000001;
    const horizon = days === 0 ? ' hoje' : Number.isFinite(days)
        ? ` em ${days} ${days === 1 ? 'dia' : 'dias'}` : '';
    const chance = `Chance estimada de atingir ${points(simulatedTarget)} pts${horizon}: ${Math.round(probability)}%.`;
    return intermediate ? `${chance} Essa é uma etapa intermediária. A meta final é ${points(finalTarget)} pts.` : chance;
}

export function rotateTiedSubjects(ranked, dateKey) {
    const day = Math.floor(Date.parse(dateKey) / 86400000);
    if (!Number.isFinite(day)) return ranked;
    const result = [];
    for (let start = 0; start < ranked.length;) {
        let end = start + 1;
        const first = ranked[start].urgency;
        while (end < ranked.length && ranked[end].urgency?.normalizedScore === first?.normalizedScore
            && ranked[end].urgency?.score === first?.score) end++;
        const size = end - start;
        const offset = ((day % size) + size) % size;
        result.push(...ranked.slice(start + offset, end), ...ranked.slice(start, start + offset));
        start = end;
    }
    return result;
}
