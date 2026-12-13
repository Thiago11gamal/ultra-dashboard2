import { getDateKey, normalizeDate, toDateMs } from './dateHelper.js';
import { getSafeScore, getSyntheticTotal, isPhantomZeroTimeAttempt, resolveExamScoreDomain, resolveCategoryScoreDomain } from './scoreHelper.js';
import { weightedSubjectScore, resolveExamWeight } from './weightedSubjectScore.js';
import { isSubjectMatch } from './normalization.js';
import { summarizeExamRows } from './simuladoScoring.js';

const isStrictFiniteNum = v => v != null && typeof v !== 'boolean' && String(v).trim() !== '' && Number.isFinite(Number(v));

function observedExamTime(row) {
  // A retroactive entry belongs to the day of the exam, even when entered after the prediction.
  const created = normalizeDate(row.createdAt ?? row.timestamp);
  const exam = normalizeDate(row.date);
  if (created && (!exam || getDateKey(created) === getDateKey(exam))) return created.getTime();
  return exam?.getTime();
}

function pooledScore(items) {
  const { min, max } = items[0];
  if (items.length === 1) return items[0].points;
  return summarizeExamRows(items.map(e => e.row), max, min)?.score;
}

function subjectExamObservation(evidence, category, start) {
  const requested = String(category);
  const byId = evidence.some(e => String(e.key) === requested);
  const hit = evidence.find(e => e.time >= start &&
    (byId ? requested === String(e.key) : isSubjectMatch(requested, e.subject)));
  if (!hit) return null;
  // A single exam can contain several topic rows. Keep later attempts separate.
  const exam = evidence.filter(e => e.key === hit.key && e.time >= start &&
    (hit.row.batchId ? e.row.batchId === hit.row.batchId : !e.row.batchId && e.time === hit.time));
  return { score: pooledScore(exam), at: exam[exam.length - 1].time };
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
    const item = evidence[i];
    if (!groups.has(item.key)) groups.set(item.key, []);
    groups.get(item.key).push(item);
  }
  // For legacy inputs without category metadata, retain their historical volume weighting.
  const subjects = [...groups.values()].map(group => {
    const { min, max, weight } = group[0];
    return {
      ratio: (pooledScore(group) - min) / (max - min),
      weight: weight ?? group.reduce((sum, item) => sum + item.volume, 0)
    };
  });
  return { score: weightedSubjectScore(subjects, minScore, maxScore), at: evidence[end - 1].time };
}

export function backfillObservedFromSimulados(calibrationEvents = [], simuladoRows = [], categories = [], maxScore = 100, minScore = 0, revision = null) {
  if (!Array.isArray(calibrationEvents)) return [];
  if (!Array.isArray(simuladoRows)) return calibrationEvents;
  if (!calibrationEvents.some(ev => ev?.category != null && (ev.observed == null || ev.backfillSource === 'simuladoRows'))) return calibrationEvents;
  const globalMin = isStrictFiniteNum(minScore) ? Number(minScore) : 0;
  const globalMax = isStrictFiniteNum(maxScore) && Number(maxScore) > globalMin ? Number(maxScore) : Math.max(100, globalMin + 1);
  const configured = (Array.isArray(categories) ? categories : Object.values(categories || {})).filter(Boolean);
  const weightFor = cat => isStrictFiniteNum(cat?.weight) ? Math.max(0, Number(cat.weight)) : 1;
  const activeCount = configured.filter(c => weightFor(c) > 0).length;
  const timed = [];
  const today = getDateKey(new Date());
  for (const row of simuladoRows) {
    if (!row || row.valid === false || row.validated === false || row.source === 'manual-error-notebook') continue;
    const time = observedExamTime(row);
    if (!Number.isFinite(time) || getDateKey(new Date(time)) > today) continue;
    const subject = row.subject || row.categoryName || row.materia || row.disciplina;
    const cat = row.categoryId != null && row.categoryId !== ''
      ? configured.find(c => String(c.id ?? c.key) === String(row.categoryId))
      : configured.find(c => subject && isSubjectMatch(subject, c.name || c.subject || c.categoryName || c.id));
    if (configured.length && !cat) continue;
    const key = cat?.id ?? cat?.key ?? cat?.name ?? row.categoryId ?? subject;
    const { minScore: min, maxScore: max } = resolveCategoryScoreDomain(cat, globalMax, globalMin);
    const points = getSafeScore(row, max, min);
    if (max <= min || !Number.isFinite(points) || isPhantomZeroTimeAttempt(row, points)) continue;
    const volume = Number(row.total ?? row.questoes ?? row.totalQuestoes ?? row.questions);
    timed.push({ row, key, subject: cat?.name || subject, time, day: getDateKey(new Date(time)), points, min, max,
      weight: cat ? weightFor(cat) : null, volume: volume > 0 && Number.isFinite(volume) ? volume : getSyntheticTotal(max) });
  }
  timed.sort((a, b) => a.time - b.time);
  const days = new Map();
  for (const item of timed) {
    if (!days.has(item.day)) days.set(item.day, []);
    days.get(item.day).push(item);
  }
  return calibrationEvents.map(ev => {
    const generatedHere = ev?.backfillSource === 'simuladoRows';
    // A settled legacy or manually entered outcome without provenance remains authoritative.
    if (ev?.category == null || ev.category === '' || (ev.observed != null && !generatedHere) || !isStrictFiniteNum(ev.timestamp)) return ev;
    const target = isStrictFiniteNum(ev.stepTargetScore) ? Number(ev.stepTargetScore) : ev.targetScore;
    if (!isStrictFiniteNum(target)) return ev;
    // New forecasts describe one calendar day. Legacy events retain their original window.
    const evidence = ev.forecastDay ? (days.get(ev.forecastDay) || []) : timed;
    const start = Number(ev.timestamp) + (ev.forecastDay ? 0 : Math.max(0, Number(ev.minBackfillDays) || 0) * 86400000);
    let observation;
    if (ev.categoryId == null && String(ev.category).toLowerCase() === 'global') {
      const windowDays = isStrictFiniteNum(ev.maxBackfillDays) ? Math.max(0, Number(ev.maxBackfillDays)) : 3;
      const frozen = Array.isArray(ev.subjects) && ev.subjects.length
        ? new Map(ev.subjects.map(s => [String(s.key), s.weight])) : null;
      const eligible = evidence.filter(e => e.time >= start && (frozen ? frozen.has(String(e.key)) : e.weight !== 0));
      const rows = frozen ? eligible.map(e => ({ ...e, weight: frozen.get(String(e.key)) })) : eligible;
      observation = globalExamObservation(rows, frozen?.size ?? (activeCount > 1 ? 2 : 1),
        windowDays * 86400000, ev.minScore ?? globalMin, ev.maxScore ?? globalMax);
    } else {
      const rows = ev.categoryId == null ? evidence : evidence.filter(e => String(e.key) === String(ev.categoryId));
      const comparable = ev.forecastDay ? rows.filter(e =>
        (ev.minScore == null || e.min === ev.minScore) && (ev.maxScore == null || e.max === ev.maxScore)) : rows;
      observation = subjectExamObservation(comparable, ev.categoryId ?? ev.category, start);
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
  const configured = cats.filter(Boolean).map(c => ({ ...c, weight: resolveExamWeight(c, contest.mcWeights, equal) }));
  const { maxScore, minScore } = resolveExamScoreDomain(configured,
    contest.maxScore ?? contest.settings?.maxScore, contest.minScore ?? contest.settings?.minScore);
  const scoredRows = contest.penaltyPerWrong > 0
    ? rows.map(row => row && row.penaltyPerWrong == null ? { ...row, penaltyPerWrong: contest.penaltyPerWrong } : row)
    : rows;
  const next = backfillObservedFromSimulados(events, scoredRows, configured, maxScore, minScore, contest.lastUpdated);
  if (next.some((event, idx) => event !== events[idx])) contest.calibrationEvents = next;
}
