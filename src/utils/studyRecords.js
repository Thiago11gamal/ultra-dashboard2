import { getDateKey, normalizeDate, toDateMs } from './dateHelper.js';

function timestampWithClock(value) {
  const epoch = typeof value === 'number' || (typeof value === 'string' && /^\d{10,13}$/.test(value.trim()));
  if (epoch) {
    const date = new Date(toDateMs(value));
    return Number.isFinite(date.getTime()) ? date : null;
  }
  // normalizeDate represents a calendar-only date as noon. That is never a recorded clock time.
  if (typeof value === 'string' && !/\d{1,2}:\d{2}/.test(value)) return null;
  return normalizeDate(value);
}

export function getRecordedTimestamp(entry) {
  for (const value of [entry.startTime, entry.timestamp, entry.date]) {
    const timestamp = timestampWithClock(value);
    if (timestamp) return timestamp;
  }
  const created = timestampWithClock(entry.createdAt);
  const declaredDay = entry.date || entry.startTime || entry.timestamp;
  return created && (!declaredDay || getDateKey(declaredDay) === getDateKey(created)) ? created : null;
}

export function getStudyRecordMinutes(entry) {
  if (!entry || typeof entry !== 'object') return 0;
  for (const value of [entry.minutes, entry.minutos, entry.duration]) {
    if (typeof value !== 'number' && typeof value !== 'string') continue;
    const minutes = Number(value);
    if (Number.isFinite(minutes) && minutes > 0) return Math.min(720, minutes);
  }
  // Older timers sometimes saved the interval without its duration.
  const start = timestampWithClock(entry.startTime);
  const end = timestampWithClock(entry.endTime);
  return start && end && end > start ? Math.min(720, (end - start) / 60000) : 0;
}

export function studyEntries(collection) {
  if (Array.isArray(collection)) return collection;
  return Object.entries(collection || {}).map(([key, entry]) =>
    entry && typeof entry === 'object' && (entry.id == null || entry.id === '')
      ? { ...entry, id: key }
      : entry);
}

function normalizeRecord(entry, todayKey) {
  if (entry?.type === 'flashcard') return null;
  const minutes = getStudyRecordMinutes(entry);
  if (!minutes) return null;
  const timestamp = getRecordedTimestamp(entry);
  const day = getDateKey(timestamp || entry.date || entry.startTime || entry.timestamp || entry.createdAt || entry.lastUpdated);
  if (!day || day > todayKey) return null;
  return { ...entry, date: timestamp ? timestamp.toISOString() : day, minutes };
}

function studyLogKey(record) {
  const reference = record.logReferenceId;
  const id = reference == null || reference === '' ? record.id : reference;
  return id == null || id === '' ? null : String(id);
}

// Pomodoro saves a log and a session for the same activity. Older versions shared their id.
export function reconcileStudyRecords(studyLogs, studySessions, todayKey = getDateKey(new Date()), { includeSession = false } = {}) {
  const records = [];
  const byLogId = new Map();
  for (const log of studyEntries(studyLogs)) {
    const record = normalizeRecord(log, todayKey);
    if (!record) continue;
    const key = studyLogKey(record);
    if (key !== null && byLogId.has(key)) continue;
    if (includeSession) record.studySession = null;
    records.push(record);
    if (key !== null) byLogId.set(key, record);
  }
  const seenSessions = new Set();
  for (const session of studyEntries(studySessions)) {
    const record = normalizeRecord(session, todayKey);
    if (!record) continue;
    const sessionKey = session.id == null || session.id === '' ? null : String(session.id);
    if (sessionKey !== null) {
      if (seenSessions.has(sessionKey)) continue;
      seenSessions.add(sessionKey);
    }
    const key = studyLogKey(session);
    const existing = byLogId.get(key);
    if (includeSession) (existing ?? record).studySession = session;
    if (existing) {
      for (const field of ['categoryId', 'categoryName', 'subject', 'taskId', 'taskTitle', 'studyMode', 'energyLevel']) {
        if ((existing[field] == null || existing[field] === '') && record[field] != null) existing[field] = record[field];
      }
      if (existing.date.length === 10 && record.date.length > 10 && getDateKey(record.date) === existing.date) {
        existing.date = record.date;
      }
    } else {
      records.push(record);
      if (key !== null) byLogId.set(key, record);
    }
  }
  return records;
}

// Reviews maintain a streak but contribute zero minutes to the workload.
export function collectStudyActivity(studyLogs, studySessions, todayKey = getDateKey(new Date())) {
  const logs = studyEntries(studyLogs);
  const records = reconcileStudyRecords(logs, studySessions, todayKey);
  const seen = new Set();
  for (const log of logs) {
    if (log?.type !== 'flashcard') continue;
    const date = log.date || log.createdAt || log.timestamp || log.lastUpdated;
    if (getDateKey(date) > todayKey) continue;
    if (log.id != null && log.id !== '') {
      if (seen.has(String(log.id))) continue;
      seen.add(String(log.id));
    }
    records.push({ ...log, date, minutes: 0 });
  }
  return records;
}
