import { expect, it } from 'vitest';
import { reconcileStudyRecords } from '../studyRecords.js';

it('counts linked Pomodoro records once and includes sessions without a log', () => {
  const today = '2026-11-30';
  const timestamp = '2026-11-29T18:30:00.000Z';
  const logs = { first: { id: 'a', date: '2026-11-29', minutos: 25 } };
  const sessions = [
    { id: 'b', logReferenceId: 'a', startTime: timestamp, duration: 25 },
    { id: 'c', startTime: timestamp, duration: 10 },
    { id: 'd', date: '2026-12-01', duration: 15 },
    { id: 'e', duration: 40 },
    { id: 'f', date: today, type: 'flashcard', minutes: 5 },
  ];

  const records = reconcileStudyRecords(logs, sessions, today);
  expect(records.map(({ id, date, minutes }) => [id, date, minutes])).toEqual([
    ['a', timestamp, 25], ['c', timestamp, 10],
  ]);
  expect(logs.first.date).toBe('2026-11-29');
});
