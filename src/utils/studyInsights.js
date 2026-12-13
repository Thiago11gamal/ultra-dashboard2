import { getDateKey } from './dateHelper.js';
import { getSafeScore, resolveCategoryScoreDomain, toFiniteNumber } from './scoreHelper.js';
import { getSimuladoRowTotal, isRealSimuladoRow, summarizeExamRows } from './simuladoReconciler.js';
import { normalize } from './normalization.js';
import { resolveExamWeight } from './weightedSubjectScore.js';

const validId = value => value != null && value !== '';
const place = (map, key, init) => {
  if (!map.has(key)) map.set(key, init());
  return map.get(key);
};

export function resolveRowCategory(categories, row) {
  if (validId(row.categoryId)) return categories.find(c => String(c.id) === String(row.categoryId));
  const subject = normalize(row.subject || row.categoryName || row.disciplina || row.materia || '');
  if (!subject) return null;
  const named = categories.filter(c => normalize(c.name || '') === subject);
  return named.length === 1 ? named[0] : null;
}

export function buildStudyInsights({ rows, categories = [], today, minScore = 0, maxScore = 100, penalty = 0,
  target = 80, weights = null, equalMode = true } = {}) {
  const safeCats = Array.isArray(categories) ? categories : Object.values(categories || {});
  const topics = new Map(), levels = new Map(), disciplines = new Map(), ids = new Set();
  const checks = { invalid: 0, future: 0, duplicates: 0, unmatched: 0, unknownCounts: 0, scored: 0 };
  for (const raw of Object.values(rows || {})) {
    if (!raw || raw.source === 'manual-error-notebook') continue;
    const date = getDateKey(raw.date || raw.createdAt);
    if (!isRealSimuladoRow(raw) || !date) { checks.invalid++; continue; }
    if (date > today) { checks.future++; continue; }
    const cat = resolveRowCategory(safeCats, raw);
    const subject = cat?.name || raw.subject || raw.categoryName || raw.disciplina || raw.materia || 'Geral';
    const key = String(cat?.id ?? raw.categoryId ?? normalize(subject));
    const domain = resolveCategoryScoreDomain(cat || raw, maxScore, minScore);
    const r = raw.penaltyPerWrong == null ? { ...raw, penaltyPerWrong: penalty } : raw;
    const total = getSimuladoRowTotal(r);
    const correct = toFiniteNumber(r.correct ?? r.acertos ?? r.correctCount, null);
    if (!Number.isFinite(getSafeScore(r, domain.maxScore, domain.minScore)) ||
        Number(r.total ?? r.questoes) < 0 || (correct != null && (correct < 0 || correct > total))) {
      checks.invalid++; continue;
    }
    if (validId(raw.id)) {
      if (ids.has(String(raw.id))) { checks.duplicates++; continue; }
      ids.add(String(raw.id));
    }
    checks.scored++;
    if (!total || correct == null) checks.unknownCounts++;
    if (!cat) checks.unmatched++;
    const subjectInfo = { categoryId: cat?.id ?? raw.categoryId, subject, key, domain };
    const discipline = place(disciplines, key, () => ({ ...subjectInfo, cat, groups: new Map() }));
    place(discipline.groups, date, () => []).push(r);
    const level = toFiniteNumber(r.difficulty, null);
    if (level > 0) {
      const group = place(levels, level, () => new Map());
      place(group, key, () => ({ domain, rows: [] })).rows.push(r);
    }
    const details = Object.values(r.topics || {}).filter(t => t && isRealSimuladoRow(t));
    for (const detail of details.length ? details : [r]) {
      const topic = String(detail.topic || detail.name || detail.title || r.topic || 'Geral').trim();
      const topicKey = JSON.stringify([key, detail.topicId ?? detail.taskId ?? normalize(topic)]);
      const entry = place(topics, topicKey, () => ({ ...subjectInfo, topic, topicKey, groups: new Map() }));
      place(entry.groups, date, () => []).push({ ...detail, penaltyPerWrong: detail.penaltyPerWrong ?? r.penaltyPerWrong });
    }
  }
  const grade = (list, domain) => {
    const summary = summarizeExamRows(list, domain.maxScore, domain.minScore, penalty);
    if (!summary) return null;
    return { pct: 100 * (summary.score - domain.minScore) / domain.range, total: summary.total || 0 };
  };
  const ordered = item => [...item.groups.entries()].sort(([a], [b]) => a.localeCompare(b))
    .flatMap(([day, list]) => {
      const result = grade(list, item.domain);
      return result ? [{ day, ...result }] : [];
    });
  const goalPct = 100 * (target - minScore) / Math.max(1e-9, maxScore - minScore);
  const recovery = [...topics.values()].flatMap(item => {
    const history = ordered(item);
    if (!history.length) return [];
    const latest = history.at(-1).pct;
    const previous = history.slice(0, -1);
    const wasBelow = previous.some(x => x.pct < goalPct);
    const wasAbove = previous.some(x => x.pct >= goalPct);
    const status = latest >= goalPct ? (wasBelow ? 'Recuperado' : 'Na meta')
      : wasAbove ? 'Recaída' : previous.length ? 'Abaixo da meta' : 'Primeiro registro';
    return [{ ...item, history, latest, status }];
  }).sort((a, b) => a.latest - b.latest || a.topic.localeCompare(b.topic));
  const difficulty = [...levels.entries()].sort(([a], [b]) => a - b).map(([level, groups]) => {
    let sum = 0, mass = 0, attempts = 0;
    for (const item of groups.values()) {
      const result = grade(item.rows, item.domain);
      if (!result) continue;
      const volume = result.total || item.rows.length;
      sum += volume * result.pct;
      mass += volume;
      attempts += item.rows.length;
    }
    return { level, attempts, pct: mass ? sum / mass : null };
  }).filter(row => row.pct != null);
  const gaps = [...disciplines.values()].flatMap(item => {
    const last = ordered(item).at(-1);
    const weight = resolveExamWeight(item.cat, weights, equalMode);
    if (!last || weight <= 0 || !item.cat) return [];
    const localCut = toFiniteNumber(item.cat.minCutoff, null);
    const cutoff = localCut == null || localCut <= item.domain.minScore ? 0
      : 100 * (localCut - item.domain.minScore) / item.domain.range;
    const gap = (Math.max(goalPct, cutoff) - last.pct) * item.domain.range / 100;
    return [{ ...item, ...last, weight, gap: Math.max(0, gap) }];
  }).sort((a, b) => (b.gap / b.domain.range) * b.weight - (a.gap / a.domain.range) * a.weight);
  return { recovery, difficulty, gaps, checks, goalPct };
}
