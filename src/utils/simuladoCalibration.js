import { getDateKey, normalizeDate, toDateMs } from './dateHelper.js';
import { getSafeScore, getSyntheticTotal, isPhantomZeroTimeAttempt } from './scoreHelper.js';
import { weightedSubjectScore, sanitizeWeightUnit } from './weightedSubjectScore.js';
import { isSubjectMatch } from './normalization.js';

const isStrictFiniteNum = v => v != null && typeof v !== 'boolean' && String(v).trim() !== '' && Number.isFinite(Number(v));

function observedExamTime(row) {
  // A retroactive entry belongs to the day of the exam, even when entered after the prediction.
  const created = normalizeDate(row.createdAt ?? row.timestamp);
  const exam = normalizeDate(row.date);
  if (created && (!exam || getDateKey(created) === getDateKey(exam))) return created.getTime();
  return exam?.getTime();
}

function globalExamObservation(evidence, requiredSubjects, windowMs, minScore, maxScore) {
  if (!evidence.length) return null;
  // Find the first window with evidence from enough distinct subjects. An isolated
  // early practice question must not prevent a later multi-subject exam from settling.
  let start = 0;
  let end = 0;
  const counts = new Map();
  for (; start < evidence.length; start++) {
    const limit = evidence[start].time + windowMs;
    while (end < evidence.length && evidence[end].time <= limit) {
      const key = evidence[end++].key;
      counts.set(key, (counts.get(key) || 0) + 1);
    }
    if (counts.size >= requiredSubjects) break;
    const key = evidence[start].key;
    if (counts.get(key) === 1) counts.delete(key);
    else counts.set(key, counts.get(key) - 1);
  }
  if (start === evidence.length) return null;
  const groups = new Map();
  for (let i = start; i < end; i++) {
    const { key, ratio, volume, weight } = evidence[i];
    const group = groups.get(key) || { sum: 0, volume: 0, weight };
    group.sum += ratio * volume;
    group.volume += volume;
    groups.set(key, group);
  }
  // For legacy inputs without category metadata, retain their historical volume weighting.
  const subjects = [...groups.values()].map(g => ({ ratio: g.sum / g.volume, weight: g.weight ?? g.volume }));
  return { score: weightedSubjectScore(subjects, minScore, maxScore), at: evidence[end - 1].time };
}

export function backfillObservedFromSimulados(calibrationEvents = [], simuladoRows = [], categories = [], maxScore = 100, minScore = 0, revision = null) {
  if (!Array.isArray(calibrationEvents)) return [];
  if (!Array.isArray(simuladoRows)) return calibrationEvents;
  if (!calibrationEvents.some(ev => ev?.category && (ev.observed == null || ev.backfillSource === 'simuladoRows'))) return calibrationEvents;
  const globalMin = isStrictFiniteNum(minScore) ? Number(minScore) : 0;
  const globalMax = isStrictFiniteNum(maxScore) && Number(maxScore) > globalMin ? Number(maxScore) : Math.max(100, globalMin + 1);
  const configured = (Array.isArray(categories) ? categories : Object.values(categories || {})).filter(Boolean);
  const weightFor = cat => isStrictFiniteNum(cat?.weight) ? Math.max(0, Number(cat.weight)) : 1;
  const activeCount = configured.filter(c => weightFor(c) > 0).length;
  const timed = [];
  for (const row of simuladoRows) {
    if (!row || row.valid === false || row.validated === false || row.source === 'manual-error-notebook') continue;
    const time = observedExamTime(row);
    if (!Number.isFinite(time)) continue;
    const subject = row.subject || row.categoryName || row.materia || row.disciplina;
    const cat = row.categoryId
      ? configured.find(c => (c.id || c.key) === row.categoryId)
      : configured.find(c => subject && isSubjectMatch(subject, c.name || c.subject || c.categoryName || c.id));
    if (configured.length && !cat) continue;
    const key = cat?.id || cat?.key || cat?.name || row.categoryId || subject;
    const min = isStrictFiniteNum(cat?.minScore) ? Number(cat.minScore) : globalMin;
    const max = isStrictFiniteNum(cat?.maxScore) && Number(cat.maxScore) > min ? Number(cat.maxScore) : globalMax;
    const points = getSafeScore(row, max, min);
    if (max <= min || !Number.isFinite(points) || isPhantomZeroTimeAttempt(row, points)) continue;
    const volume = Number(row.total ?? row.questoes ?? row.totalQuestoes ?? row.questions);
    timed.push({ key, subject: cat?.name || subject, time, points, ratio: (points - min) / (max - min),
      weight: cat ? weightFor(cat) : null, volume: volume > 0 && Number.isFinite(volume) ? volume : getSyntheticTotal(max) });
  }
  timed.sort((a, b) => a.time - b.time);
  return calibrationEvents.map(ev => {
    const generatedHere = ev?.backfillSource === 'simuladoRows';
    // A settled legacy or manually entered outcome without provenance remains authoritative.
    if (!ev?.category || (ev.observed != null && !generatedHere) || !isStrictFiniteNum(ev.timestamp)) return ev;
    const target = isStrictFiniteNum(ev.stepTargetScore) ? Number(ev.stepTargetScore) : ev.targetScore;
    if (!isStrictFiniteNum(target)) return ev;
    const start = Number(ev.timestamp) + Math.max(0, Number(ev.minBackfillDays) || 0) * 86400000;
    let observation;
    if (String(ev.category).toLowerCase() === 'global') {
      const days = isStrictFiniteNum(ev.maxBackfillDays) ? Math.max(0, Number(ev.maxBackfillDays)) : 3;
      const eligible = timed.filter(e => e.time >= start && e.weight !== 0);
      observation = globalExamObservation(eligible, activeCount > 1 ? 2 : 1, days * 86400000, globalMin, globalMax);
    } else {
      const hit = timed.find(e => e.time >= start && (ev.category === e.key || isSubjectMatch(ev.category, e.subject)));
      if (hit) observation = { score: hit.points, at: hit.time };
    }
    if (!observation || !Number.isFinite(observation.score)) {
      if (!generatedHere) return ev;
      return { ...ev, observed: null, observedScore: null, observedAt: null, backfilled: false,
        backfillSource: null, lastUpdated: new Date(Math.max(toDateMs(revision) || 0, toDateMs(ev.lastUpdated) || 0, observation?.at || Number(ev.timestamp))).toISOString() };
    }
    const observed = observation.score >= Number(target) ? 1 : 0;
    if (generatedHere && ev.observed === observed && ev.observedScore === observation.score && ev.observedAt === observation.at) return ev;
    return { ...ev, observed, observedScore: observation.score, observedAt: observation.at, backfilled: true,
      backfillSource: 'simuladoRows', lastUpdated: new Date(Math.max(toDateMs(revision) || 0, toDateMs(ev.lastUpdated) || 0, observation?.at || Number(ev.timestamp))).toISOString() };
  });
}

/** Reconcile derived outcomes against authoritative contest data, preserving user observations. */
export function reconcileContestCalibration(contest, equalWeightsDefault = true) {
  if (!contest?.calibrationEvents) return;
  const events = Array.isArray(contest.calibrationEvents) ? contest.calibrationEvents : Object.values(contest.calibrationEvents);
  if (!events.length) return;
  const rows = Array.isArray(contest.simuladoRows) ? contest.simuladoRows : Object.values(contest.simuladoRows || {});
  const cats = Array.isArray(contest.categories) ? contest.categories : Object.values(contest.categories || {});
  const equal = contest.mcEqualWeights ?? equalWeightsDefault;
  const configured = cats.filter(Boolean).map(c => {
    const stored = contest.mcWeights?.[c.id] ?? contest.mcWeights?.[c.name];
    return { ...c, weight: equal || stored == null || stored === '' ? 1 : sanitizeWeightUnit(stored) };
  });
  const next = backfillObservedFromSimulados(events, rows, configured, contest.maxScore, contest.minScore, contest.lastUpdated);
  if (next.some((event, idx) => event !== events[idx])) contest.calibrationEvents = next;
}
