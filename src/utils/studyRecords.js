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

function normalizeRecord(entry, todayKey) {
  if (!entry || typeof entry !== 'object' || entry.type === 'flashcard') return null;
  const rawMinutes = entry.minutes ?? entry.minutos;
  const minutes = [rawMinutes, entry.duration]
    .filter(value => typeof value === 'number' || typeof value === 'string')
    .map(Number)
    .find(value => Number.isFinite(value) && value > 0);
  if (!minutes) return null;
  const timestamp = getRecordedTimestamp(entry);
  const day = getDateKey(timestamp || entry.date || entry.startTime || entry.timestamp || entry.createdAt || entry.lastUpdated);
  if (!day || day > todayKey) return null;
  return { ...entry, date: timestamp ? timestamp.toISOString() : day, minutes: Math.min(720, minutes) };
}

// Pomodoro saves a log and a session for the same activity. Older versions shared their id.
export function reconcileStudyRecords(studyLogs, studySessions, todayKey = getDateKey(new Date())) {
  const records = [];
  const byLogId = new Map();
  for (const log of Object.values(studyLogs || {})) {
    const record = normalizeRecord(log, todayKey);
    if (!record) continue;
    const key = record.id == null ? null : String(record.id);
    if (key !== null && byLogId.has(key)) continue;
    records.push(record);
    if (key !== null) byLogId.set(key, record);
  }
  for (const session of Object.values(studySessions || {})) {
    const record = normalizeRecord(session, todayKey);
    if (!record) continue;
    const reference = session.logReferenceId ?? session.id;
    const key = reference == null ? null : String(reference);
    const existing = byLogId.get(key);
    if (existing) {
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
