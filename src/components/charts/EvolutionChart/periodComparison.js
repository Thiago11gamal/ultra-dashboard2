import { getDateKey } from '../../../utils/dateHelper';
import { getSafeScore, getSyntheticTotal, extractTopicsTotals, isPhantomZeroTimeAttempt, resolveCategoryScoreDomain } from '../../../utils/scoreHelper';

const DAY = 86400000;
const dayIndex = key => Date.parse(key + 'T00:00:00Z') / DAY;
const dateKey = day => new Date(day * DAY).toISOString().slice(0, 10);

// Adjacent, non-overlapping calendar windows. Unknown results remain missing.
export function compareRadarPeriods(category, days, today, minScore, maxScore) {
    const domain = resolveCategoryScoreDomain(category, maxScore, minScore);
    const asOf = dayIndex(today);
    const periods = [{ points: 0, volume: 0 }, { points: 0, volume: 0 }];
    for (const entry of Object.values(category?.simuladoStats?.history || {})) {
        if (!entry || entry.valid === false || entry.validated === false ||
            entry.source === 'manual-error-notebook' || entry.materia === 'Simulado Personalizado') continue;
        const age = asOf - dayIndex(getDateKey(entry.date || entry.createdAt));
        if (!Number.isFinite(age) || age < 0 || age >= 2 * days) continue;
        let score = getSafeScore(entry, domain.maxScore, domain.minScore);
        let volume = Number(entry.total ?? entry.questoes ?? entry.totalQuestoes ?? entry.questions);
        if (entry.topics && (!Number.isFinite(score) || !(volume > 0))) {
            const topics = extractTopicsTotals(entry, domain.maxScore, domain.minScore);
            if (!Number.isFinite(score) && (topics.hasTopicsScore || topics.total > 0)) score = topics.score;
            if (!(volume > 0)) volume = topics.total;
        }
        if (!Number.isFinite(score) || isPhantomZeroTimeAttempt(entry, score)) continue;
        if (!(volume > 0) || !Number.isFinite(volume)) volume = getSyntheticTotal(domain.maxScore);
        const bucket = periods[age < days ? 0 : 1];
        bucket.points += volume * Math.max(0, Math.min(1, (score - domain.minScore) / domain.range));
        bucket.volume += volume;
    }
    return periods.map(p => p.volume ? Number((minScore + (maxScore - minScore) * p.points / p.volume).toFixed(2)) : null);
}

// Only compare the same visible series and fully closed Monday–Sunday weeks.
export function compareClosedWeeks(rows, keys, hiddenKeys, count, today, timeWindow = 'all') {
    const asOf = dayIndex(today);
    const monday = asOf - ((new Date(asOf * DAY).getUTCDay() + 6) % 7);
    const start = monday - 14 * count;
    if (!Number.isFinite(monday) || !(count > 0) || (timeWindow !== 'all' && start <= asOf - Number(timeWindow))) return null;
    const indexed = new Map(rows.map(row => [row.week, row]));
    const weeks = Array.from({ length: count * 2 }, (_, i) => indexed.get(dateKey(start + i * 7)));
    const common = keys.filter(key => !hiddenKeys[key] && weeks.every(week => Number.isFinite(week?.[key])));
    if (!common.length) return null;
    const average = values => values.reduce((sum, value) => sum + value, 0) / values.length;
    const levels = weeks.map(week => average(common.map(key => week[key])));
    const previous = average(levels.slice(0, count));
    const current = average(levels.slice(count));
    return { previous, current, delta: current - previous, matched: common.length,
        previousStart: dateKey(start), currentStart: dateKey(monday - 7 * count), end: dateKey(monday - 1) };
}
