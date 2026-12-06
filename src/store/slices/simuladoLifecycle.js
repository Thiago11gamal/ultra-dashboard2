import { getDateKey, normalizeDate } from '../../utils/dateHelper.js';
import { combinedPenaltyPerWrong, getSimuladoRowTotal, getSimuladoRowCorrect, isAISimuladoRow, isRealSimuladoRow } from '../../utils/simuladoReconciler.js';
import { computeEffectiveScoreRatio } from '../../utils/scoreHelper.js';
import { simuladoRecordKey } from '../../utils/tombstones.js';
import { isSubjectMatch } from '../../utils/normalization.js';
import { sanitizeWeightUnit, weightedSubjectScore } from '../../utils/weightedSubjectScore.js';

export const simuladoDay = row => getDateKey(normalizeDate(row?.date || row?.createdAt));
const manualRow = row => isRealSimuladoRow(row) && !isAISimuladoRow(row);
export const manualDays = rows => new Set(rows.filter(manualRow).map(simuladoDay).filter(Boolean));

export function computeDailySummaryMetrics(group, contest, min, max) {
  const total = group.reduce((n, r) => n + getSimuladoRowTotal(r), 0);
  const correct = group.reduce((n, r) => n + getSimuladoRowCorrect(r), 0);
  const blanks = group.reduce((n, r) => n + Math.min(getSimuladoRowTotal(r) - getSimuladoRowCorrect(r), Math.max(0, Number(r.blanks) || 0)), 0);
  const penaltyPerWrong = combinedPenaltyPerWrong(group, contest?.penaltyPerWrong);
  const eff = computeEffectiveScoreRatio(correct, total, { blanks, penaltyPerWrong, minScore: min, maxScore: max });
  let ratio = eff.ratio;

  if (contest?.mcEqualWeights === false) {
    const cats = (Array.isArray(contest?.categories) ? contest.categories : Object.values(contest?.categories || {})).filter(Boolean);
    if (cats.length > 0) {
      const byCat = new Map();
      for (const r of group) {
        const cat = r?.categoryId
          ? cats.find(c => String(c.id) === String(r.categoryId))
          : cats.find(c => isSubjectMatch(r?.subject || r?.categoryName || '', c.name));
        if (!cat) continue;
        const key = cat.id || cat.name;
        const storedW = contest.mcWeights?.[cat.id] ?? contest.mcWeights?.[cat.name] ?? cat.weight;
        const w = storedW == null || storedW === '' ? 1 : sanitizeWeightUnit(storedW);
        if (w <= 0) continue;
        const entry = byCat.get(key) || { rows: [], weight: w };
        entry.rows.push(r);
        byCat.set(key, entry);
      }
      const subjects = [];
      for (const { rows: catRows, weight } of byCat.values()) {
        const cT = catRows.reduce((n, r) => n + getSimuladoRowTotal(r), 0);
        if (cT <= 0) continue;
        const cC = catRows.reduce((n, r) => n + getSimuladoRowCorrect(r), 0);
        const cB = catRows.reduce((n, r) => n + Math.min(getSimuladoRowTotal(r) - getSimuladoRowCorrect(r), Math.max(0, Number(r.blanks) || 0)), 0);
        const cPen = combinedPenaltyPerWrong(catRows, contest?.penaltyPerWrong);
        const cEff = computeEffectiveScoreRatio(cC, cT, { blanks: cB, penaltyPerWrong: cPen, minScore: 0, maxScore: 100 });
        subjects.push({ ratio: cEff.ratio, weight });
      }
      const weightedPts = weightedSubjectScore(subjects, min, max);
      if (weightedPts !== null && max > min) {
        ratio = Math.max(0, Math.min(1, (weightedPts - min) / (max - min)));
      }
    }
  }

  const score = Number((min + ratio * (max - min)).toFixed(2));
  const scorePct = Number((100 * ratio).toFixed(2));
  return { total, correct, blanks, penaltyPerWrong, eff, score, scorePct };
}

// The editor keeps one auto-analyzer report per day, even for several manual batches.
export function refreshDailySummaries(sims, rows, days, contest, stamp) {
  const min = Number(contest.minScore) || 0;
  const max = Number(contest.maxScore) > 0 ? Number(contest.maxScore) : 100;
  return sims.flatMap(sim => {
    const day = simuladoDay(sim);
    if (sim?.type !== 'auto-analyzer' || !days.has(day)) return [sim];
    const group = rows.filter(r => manualRow(r) && simuladoDay(r) === day);
    const { total, correct, penaltyPerWrong, eff, score, scorePct } = computeDailySummaryMetrics(group, contest, min, max);
    if (!total) return [];
    const next = {...sim, total, correct, score, scorePoints: score, scorePct, lastUpdated:stamp};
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
