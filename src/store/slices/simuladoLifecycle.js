import { getDateKey, normalizeDate } from '../../utils/dateHelper.js';
import { isAISimuladoRow, isRealSimuladoRow, resolveCategoryScoreDomain, summarizeExamRows } from '../../utils/simuladoReconciler.js';
import { resolveExamScoreDomain } from '../../utils/scoreHelper.js';
import { simuladoRecordKey } from '../../utils/tombstones.js';
import { isSubjectMatch } from '../../utils/normalization.js';
import { resolveExamWeight, weightedSubjectScore } from '../../utils/weightedSubjectScore.js';

export const simuladoDay = row => getDateKey(normalizeDate(row?.date || row?.createdAt));
const manualRow = row => isRealSimuladoRow(row) && !isAISimuladoRow(row);
export const manualDays = rows => new Set(rows.filter(manualRow).map(simuladoDay).filter(Boolean));

export function computeDailySummaryMetrics(group, contest, min, max) {
  const result = summarizeExamRows(group, max, min, contest?.penaltyPerWrong);
  const { total = 0, correct, blanks = 0, penaltyPerWrong = 0, netPoints } = result || {};
  const range = Math.max(1e-9, max - min);
  let ratio = result ? (result.score - min) / range : 0;

  if (contest?.mcEqualWeights === false) {
    const cats = (Array.isArray(contest?.categories) ? contest.categories : Object.values(contest?.categories || {})).filter(Boolean);
    if (cats.length > 0) {
      const byCat = new Map();
      for (const r of group) {
        const cat = r?.categoryId != null
          ? cats.find(c => String(c.id) === String(r.categoryId))
          : cats.find(c => isSubjectMatch(r?.subject || r?.categoryName || '', c.name));
        if (!cat) continue;
        const key = cat.id ?? cat.name;
        const w = resolveExamWeight(cat, contest.mcWeights);
        if (w <= 0) continue;
        const entry = byCat.get(key) || { rows: [], weight: w, cat };
        entry.rows.push(r);
        byCat.set(key, entry);
      }
      const subjects = [];
      for (const { rows: catRows, weight, cat } of byCat.values()) {
        const domain = resolveCategoryScoreDomain(cat, max, min);
        const subject = summarizeExamRows(catRows, domain.maxScore, domain.minScore, contest?.penaltyPerWrong);
        if (subject) subjects.push({ ratio: (subject.score - domain.minScore) / domain.range, weight });
      }
      const weightedPts = weightedSubjectScore(subjects, min, max);
      if (weightedPts !== null && max > min) {
        ratio = Math.max(0, Math.min(1, (weightedPts - min) / (max - min)));
      }
    }
  }

  const score = Number((min + ratio * (max - min)).toFixed(2));
  const scorePct = Number((100 * ratio).toFixed(2));
  const eff = { ratio, blanks, penaltyApplied: netPoints != null, netPoints };
  return { total, correct, blanks, penaltyPerWrong, eff, score, scorePct, hasScore: Boolean(result) };
}

// The editor keeps one auto-analyzer report per day, even for several manual batches.
export function refreshDailySummaries(sims, rows, days, contest, stamp) {
  const { minScore: min, maxScore: max } = resolveExamScoreDomain(
    contest.categories, contest.maxScore ?? contest.settings?.maxScore, contest.minScore ?? contest.settings?.minScore
  );
  return sims.flatMap(sim => {
    const day = simuladoDay(sim);
    if (sim?.type !== 'auto-analyzer' || !days.has(day)) return [sim];
    const group = rows.filter(r => manualRow(r) && simuladoDay(r) === day);
    const { total, correct, penaltyPerWrong, eff, score, scorePct, hasScore } = computeDailySummaryMetrics(group, contest, min, max);
    if (!hasScore) return [];
    const next = { ...sim, total, score, scorePoints: score, scorePct, lastUpdated: stamp, sourceMaxScore: max, sourceMinScore: min };
    if (correct == null) delete next.correct;
    else next.correct = correct;
    if (eff.blanks) next.blanks = eff.blanks;
    else delete next.blanks;
    if (eff.penaltyApplied) Object.assign(next, {penaltyPerWrong, netPoints:eff.netPoints});
    else { delete next.penaltyPerWrong; delete next.netPoints; }
    return [next];
  });
}

export function markSimuladoDeletions(contest, rows, sims, deletedAt) {
  for (const [key, items] of [['deletedSimuladoRowIds', rows], ['deletedSimuladoIds', sims]]) {
    const marked = new Map();
    for (const record of Object.values(items || {})) {
      const id = simuladoRecordKey(record);
      if (!id) continue;
      const recordTime = Date.parse(record.lastUpdated || record.updatedAt || record.createdAt) || 0;
      marked.set(id, {id, deletedAt:new Date(Math.max(Date.parse(deletedAt), recordTime)).toISOString()});
    }
    if (!marked.size) continue;
    contest[key] = [...(contest[key] || []).filter(t => !marked.has(t.id)), ...marked.values()].slice(-2000);
  }
}

export function markReplacedManualRows(contest, previousRows, keptRows, submittedRows, stamp) {
  // Compare before retention limits are applied. Evicting old rows from a device is not a deletion.
  const retained = new Set([...keptRows, ...submittedRows].map(simuladoRecordKey));
  const replaced = previousRows.filter(row => row?.id && !retained.has(simuladoRecordKey(row)));
  markSimuladoDeletions(contest, replaced, [], stamp);
}
